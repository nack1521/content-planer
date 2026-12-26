import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import { assertKvFlagEnabled } from "@/lib/v1/dal/flags";
import {
  assertValidScope,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import {
  assertEnumValue,
  assertNoUnknownKeys,
  assertRequiredText,
} from "@/lib/v1/dal/validation";
import {
  MAX_FILE_SIZE_BYTES,
  MAX_WORKSPACE_QUOTA_BYTES,
  processQuarantinedUpload,
} from "@/lib/v1/media/image-processor";
import {
  createSignedDownloadUrl,
  createSignedUploadUrl,
  FILE_PURPOSES,
  MAX_DOWNLOAD_URL_TTL_SECONDS,
  MAX_UPLOAD_URL_TTL_SECONDS,
  verifySignedDownloadToken,
  verifySignedUploadToken,
  type FilePurpose,
} from "@/lib/v1/media/signing";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export type FileState =
  | "quarantined"
  | "processing"
  | "ready"
  | "rejected"
  | "deleted";

export interface ScopedFileDto {
  id: string;
  workspaceId: string;
  purpose: FilePurpose;
  originalName: string;
  mime: string;
  sizeBytes: number;
  sourceSha256: string;
  state: FileState;
  createdAt: number;
  readyAt: number | null;
}

interface RawFileRow {
  id: string;
  workspace_id: string;
  uploader_id: string;
  purpose: FilePurpose;
  original_name: string;
  mime: string;
  size_bytes: number;
  source_sha256: string;
  object_key: string;
  state: FileState;
  created_at: number;
  ready_at: number | null;
  deleted_at: number | null;
}

const FILE_UPLOAD_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

const STALE_FILE_AGE_MS = 24 * 60 * 60 * 1000;

export async function getWorkspaceStorageQuota(
  scope: Scope
): Promise<{ usedBytes: number; limitBytes: number }> {
  assertValidScope(scope);
  try {
    const row = await scope.bindings.db
      .prepare(
        `SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes
         FROM files
         WHERE workspace_id = ?
           AND state IN ('quarantined', 'processing', 'ready')`
      )
      .bind(scope.workspaceId)
      .first<{ used_bytes: number }>();
    return {
      usedBytes: Number(row?.used_bytes ?? 0),
      limitBytes: MAX_WORKSPACE_QUOTA_BYTES,
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

function projectFileRow(row: RawFileRow): ScopedFileDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    purpose: row.purpose,
    originalName: row.original_name,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes),
    sourceSha256: row.source_sha256,
    state: row.state,
    createdAt: row.created_at,
    readyAt: row.ready_at,
  };
}

export function buildQuarantineObjectKey(
  workspaceId: string,
  fileId: string
): string {
  return `workspaces/${workspaceId}/quarantine/${fileId}/source`;
}

export function buildReadyObjectKey(
  workspaceId: string,
  purpose: FilePurpose,
  targetId: string,
  fileId: string
): string {
  switch (purpose) {
    case "item_image":
      return `workspaces/${workspaceId}/items/${targetId}/${fileId}/image.webp`;
    case "expense_slip":
      return `workspaces/${workspaceId}/expenses/${targetId}/${fileId}/slip.webp`;
    case "invoice":
      return `workspaces/${workspaceId}/finances/${targetId}/${fileId}/invoice.pdf`;
    case "receive":
      return `workspaces/${workspaceId}/finances/${targetId}/${fileId}/receive.webp`;
  }
}

function sanitizeOriginalFileName(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t\\/\x00-\x1f\x7f]+/g, "_")
    .trim()
    .slice(0, 180);
  return cleaned || "upload";
}

function getParentTableForPurpose(
  purpose: FilePurpose
): "items" | "expenses" | "finances" {
  switch (purpose) {
    case "item_image":
      return "items";
    case "expense_slip":
      return "expenses";
    case "invoice":
    case "receive":
      return "finances";
  }
}

async function assertFileModuleEnabled(
  scope: Scope,
  moduleKey: "items" | "expenses" | "finance"
): Promise<void> {
  await assertKvFlagEnabled(scope, moduleKey);
  let row: { enabled: number } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT enabled FROM workspace_modules WHERE workspace_id = ? AND module_key = ? LIMIT 1`
      )
      .bind(scope.workspaceId, moduleKey)
      .first<{ enabled: number }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row || row.enabled !== 1) {
    throw new DalError(404, "MODULE_DISABLED", scope.requestId);
  }
}

async function assertPurposeModuleEnabled(
  scope: Scope,
  purpose: FilePurpose
): Promise<void> {
  await assertKvFlagEnabled(scope, "uploads");
  if (purpose === "item_image") {
    await assertFileModuleEnabled(scope, "items");
  } else if (purpose === "expense_slip") {
    await assertFileModuleEnabled(scope, "expenses");
  } else if (purpose === "invoice" || purpose === "receive") {
    await assertFileModuleEnabled(scope, "finance");
  }
}

async function assertActiveTargetParent(
  scope: Scope,
  purpose: FilePurpose,
  targetId: string
): Promise<void> {
  const table = getParentTableForPurpose(purpose);
  let row: { id: string } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id FROM ${table}
         WHERE workspace_id = ? AND id = ? AND archived_at IS NULL
         LIMIT 1`
      )
      .bind(scope.workspaceId, targetId)
      .first<{ id: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
}

/**
 * Step 1: Atomically reserves workspace storage quota (100 MiB/workspace) in D1
 * and issues a short-lived signed PUT URL (<= 120s) to the canonical quarantine path (§6).
 * Rejects arbitrary client keys/prefixes (SEC16), >10 MiB files, and over-quota uploads (SEC17).
 */
export async function initiateScopedFileUpload(
  scope: Scope,
  rawBody: unknown,
  meta?: { nowMs?: number; ttlSeconds?: number }
): Promise<{
  file: ScopedFileDto;
  uploadUrl: string;
  expiresAt: number;
  quotaUsedBytes: number;
  quotaLimitBytes: number;
}> {
  assertValidScope(scope);
  if (!FILE_UPLOAD_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "object_key",
    "objectKey",
    "key",
    "prefix",
    "path",
    "state",
    "source_sha256",
    "sourceSha256",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["purpose", "targetId", "originalName", "declaredMime", "sizeBytes"]),
    scope.requestId
  );

  const purpose = assertEnumValue(
    body.purpose,
    FILE_PURPOSES,
    scope.requestId,
    "purpose"
  );
  const targetId = assertRequiredText(body.targetId, 64, scope.requestId, "targetId");
  const originalName = sanitizeOriginalFileName(
    assertRequiredText(body.originalName, 200, scope.requestId, "originalName")
  );
  const sizeBytes = body.sizeBytes;
  if (
    typeof sizeBytes !== "number" ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes < 1 ||
    sizeBytes > MAX_FILE_SIZE_BYTES
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "sizeBytes must be between 1 and 10485760"
    );
  }

  const declaredMime =
    typeof body.declaredMime === "string" && body.declaredMime.trim().length > 0
      ? body.declaredMime.trim().toLowerCase().slice(0, 80)
      : purpose === "invoice"
        ? "application/pdf"
        : "application/octet-stream";

  await assertPurposeModuleEnabled(scope, purpose);
  await assertActiveTargetParent(scope, purpose, targetId);

  const db = scope.bindings.db;
  const nowMs = meta?.nowMs ?? Date.now();

  // Pre-check quota for a clear QUOTA_EXCEEDED error (enforced again atomically in SQL WHERE).
  const usageRow = await db
    .prepare(
      `SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes
       FROM files
       WHERE workspace_id = ?
         AND state IN ('quarantined', 'processing', 'ready')`
    )
    .bind(scope.workspaceId)
    .first<{ used_bytes: number }>();
  const currentUsed = Number(usageRow?.used_bytes ?? 0);
  if (currentUsed + sizeBytes > MAX_WORKSPACE_QUOTA_BYTES) {
    throw new DalError(
      422,
      "QUOTA_EXCEEDED",
      scope.requestId,
      "Workspace 100 MiB storage quota exceeded"
    );
  }

  const fileId = randomUUID();
  const quarantineKey = buildQuarantineObjectKey(scope.workspaceId, fileId);
  const parentTable = getParentTableForPurpose(purpose);

  // Atomic quota reservation + active parent + active role check in D1 batch (§6 / SEC17).
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `INSERT INTO files (
             id, workspace_id, uploader_id, purpose, original_name,
             mime, size_bytes, source_sha256, object_key, state, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'quarantined', ?
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(FILE_UPLOAD_ROLES)}
             AND EXISTS (
               SELECT 1 FROM ${parentTable} p
               WHERE p.workspace_id = ? AND p.id = ? AND p.archived_at IS NULL
             )
             AND (
               SELECT COALESCE(SUM(f.size_bytes), 0)
               FROM files f
               WHERE f.workspace_id = ?
                 AND f.state IN ('quarantined', 'processing', 'ready')
             ) + ? <= ?`
        )
        .bind(
          fileId,
          scope.workspaceId,
          scope.userId,
          purpose,
          originalName,
          declaredMime,
          sizeBytes,
          quarantineKey,
          nowMs,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId,
          scope.workspaceId,
          targetId,
          scope.workspaceId,
          sizeBytes,
          MAX_WORKSPACE_QUOTA_BYTES
        ),
      buildBatchGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "file.upload_initiate",
        entityType: "file",
        entityId: fileId,
        diff: { purpose, targetId, reservedBytes: sizeBytes },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 422,
      onGuardFailCode: "QUOTA_EXCEEDED",
    }
  );

  const signed = await createSignedUploadUrl({
    bindings: scope.bindings,
    workspaceId: scope.workspaceId,
    fileId,
    objectKey: quarantineKey,
    purpose,
    maxBytes: Math.min(sizeBytes, MAX_FILE_SIZE_BYTES),
    uploaderUserId: scope.userId,
    ttlSeconds: Math.min(meta?.ttlSeconds ?? MAX_UPLOAD_URL_TTL_SECONDS, MAX_UPLOAD_URL_TTL_SECONDS),
    nowSeconds: Math.floor(nowMs / 1000),
  });

  const row = await db
    .prepare(
      `SELECT id, workspace_id, uploader_id, purpose, original_name, mime,
              size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
       FROM files WHERE workspace_id = ? AND id = ? LIMIT 1`
    )
    .bind(scope.workspaceId, fileId)
    .first<RawFileRow>();
  if (!row) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    file: projectFileRow(row),
    uploadUrl: signed.url,
    expiresAt: signed.expiresAt,
    quotaUsedBytes: currentUsed + sizeBytes,
    quotaLimitBytes: MAX_WORKSPACE_QUOTA_BYTES,
  };
}

/**
 * Step 2 (Signed PUT handler): verifies short-lived upload token (<=120s),
 * verifies D1 quarantine state, enforces <=10 MiB hard byte cap, and writes raw
 * bytes to R2 quarantine only (never directly readable).
 */
export async function executeSignedQuarantineUpload(params: {
  bindings: V1RuntimeBindings;
  token: string;
  bodyBytes: Uint8Array;
  requestId: string;
  nowMs?: number;
}): Promise<{ fileId: string; uploadedBytes: number }> {
  const claims = await verifySignedUploadToken(
    params.token,
    params.bindings,
    params.nowMs
  );
  if (!claims) {
    throw new DalError(401, "UNAUTHENTICATED", params.requestId, "Invalid or expired upload URL");
  }

  const maxAllowed = Math.min(claims.max, MAX_FILE_SIZE_BYTES);
  if (params.bodyBytes.byteLength === 0 || params.bodyBytes.byteLength > MAX_FILE_SIZE_BYTES) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      params.requestId,
      "Upload payload outside 1B..10MiB limit"
    );
  }
  if (params.bodyBytes.byteLength > maxAllowed) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      params.requestId,
      "Upload payload exceeds reserved size"
    );
  }

  const row = await params.bindings.db
    .prepare(
      `SELECT f.id, f.state, f.object_key
       FROM files f
       INNER JOIN workspaces w ON w.id = f.workspace_id AND w.state = 'active'
       INNER JOIN workspace_members wm
         ON wm.workspace_id = f.workspace_id AND wm.user_id = f.uploader_id AND wm.state = 'active'
       INNER JOIN users u ON u.id = f.uploader_id AND u.state = 'active'
       WHERE f.workspace_id = ? AND f.id = ?
       LIMIT 1`
    )
    .bind(claims.wid, claims.fid)
    .first<{ id: string; state: FileState; object_key: string }>();

  if (!row || row.state !== "quarantined" || row.object_key !== claims.key) {
    throw new DalError(403, "FORBIDDEN", params.requestId, "Upload slot is no longer active");
  }

  await params.bindings.mediaBucket.put(claims.key, params.bodyBytes, {
    httpMetadata: { contentType: "application/octet-stream" },
  });

  return { fileId: claims.fid, uploadedBytes: params.bodyBytes.byteLength };
}

async function markFileRejectedAndPurgeQuarantine(
  bindings: V1RuntimeBindings,
  workspaceId: string,
  fileId: string,
  keysToDelete: readonly string[]
): Promise<void> {
  await bindings.db
    .prepare(
      `UPDATE files
       SET state = 'rejected'
       WHERE workspace_id = ? AND id = ? AND state IN ('quarantined', 'processing')`
    )
    .bind(workspaceId, fileId)
    .run()
    .catch(() => {});

  for (const key of keysToDelete) {
    await bindings.mediaBucket.delete(key).catch(() => {});
  }
}

/**
 * Step 3: Server-side finalization on Cloudflare Worker (§6 / SEC17 / SEC19):
 * - Idempotent when already `ready`
 * - Locks `quarantined -> processing` atomically
 * - Validates magic bytes + real byte size <= 10 MiB + SHA-256 on raw source bytes
 * - Decodes JPEG/PNG/WebP, strips EXIF, downsizes longest edge <= 2048px, re-encodes WebP
 * - Enforces tenant-scoped `slip_claims` PK(workspace_id, source_sha256) for `expense_slip` (409 DUPLICATE_SLIP)
 * - Writes clean object to canonical ready R2 path, commits `ready` atomically in D1, and deletes quarantine object.
 */
export async function finalizeScopedFileUpload(
  scope: Scope,
  fileId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{
  file: ScopedFileDto;
  replayed: boolean;
  dimensions?: { width: number; height: number; originalWidth: number; originalHeight: number };
}> {
  assertValidScope(scope);
  if (!FILE_UPLOAD_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = fileId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "object_key",
    "objectKey",
    "state",
    "source_sha256",
    "sourceSha256",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, new Set(["targetId", "attachToTarget"]), scope.requestId);

  const targetId = assertRequiredText(body.targetId, 64, scope.requestId, "targetId");
  const attachToTarget = body.attachToTarget === true;
  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;

  const current = await db
    .prepare(
      `SELECT id, workspace_id, uploader_id, purpose, original_name, mime,
              size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
       FROM files
       WHERE workspace_id = ? AND id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, id)
    .first<RawFileRow>();
  if (!current) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  await assertPurposeModuleEnabled(scope, current.purpose);
  await assertActiveTargetParent(scope, current.purpose, targetId);

  // Repeated finalization is strictly idempotent once ready (§6 / SEC17).
  if (current.state === "ready") {
    return { file: projectFileRow(current), replayed: true };
  }
  if (current.state === "rejected" || current.state === "deleted") {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "File upload was already rejected or deleted");
  }

  // Atomically claim processing lock: quarantined -> processing.
  try {
    await executeGuardedBatch(
      scope,
      [
        db
          .prepare(
            `UPDATE files
             SET state = 'processing'
             WHERE workspace_id = ?
               AND id = ?
               AND state = 'quarantined'
               AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(FILE_UPLOAD_ROLES)}`
          )
          .bind(
            scope.workspaceId,
            id,
            scope.workspaceId,
            scope.workspaceId,
            scope.userId
          ),
        buildBatchGuardStatement(db, {
          workspaceId: scope.workspaceId,
          requestId: scope.requestId,
          expectedChanges: 1,
          nowMs,
        }),
      ],
      {
        onGuardFailStatus: 409,
        onGuardFailCode: "CONFLICT",
      }
    );
  } catch (error) {
    // Re-read in case a concurrent finalize already committed `ready`.
    const raced = await db
      .prepare(
        `SELECT id, workspace_id, uploader_id, purpose, original_name, mime,
                size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
         FROM files WHERE workspace_id = ? AND id = ? LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawFileRow>();
    if (raced?.state === "ready") {
      return { file: projectFileRow(raced), replayed: true };
    }
    throw error;
  }

  const quarantineKey = buildQuarantineObjectKey(scope.workspaceId, id);
  const r2Obj = await scope.bindings.mediaBucket.get(quarantineKey);
  if (!r2Obj) {
    await markFileRejectedAndPurgeQuarantine(scope.bindings, scope.workspaceId, id, [
      quarantineKey,
    ]);
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Uploaded file bytes not found in quarantine");
  }

  const rawBuffer = await r2Obj.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);

  let processed;
  try {
    processed = await processQuarantinedUpload(rawBytes, current.purpose);
  } catch (err) {
    await markFileRejectedAndPurgeQuarantine(scope.bindings, scope.workspaceId, id, [
      quarantineKey,
    ]);
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      err instanceof Error ? err.message : "Invalid file content"
    );
  }

  // SEC19: Tenant-scoped duplicate slip detection on source_sha256 (never discloses other tenants).
  let existingSlipClaimForSameExpense = false;
  if (current.purpose === "expense_slip") {
    const claim = await db
      .prepare(
        `SELECT expense_id, file_id
         FROM slip_claims
         WHERE workspace_id = ? AND source_sha256 = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, processed.sourceSha256)
      .first<{ expense_id: string; file_id: string }>();
    if (claim) {
      if (claim.expense_id !== targetId) {
        await markFileRejectedAndPurgeQuarantine(
          scope.bindings,
          scope.workspaceId,
          id,
          [quarantineKey]
        );
        throw new DalError(
          409,
          "DUPLICATE_SLIP",
          scope.requestId,
          "Duplicate slip detected in this workspace"
        );
      }
      existingSlipClaimForSameExpense = true;
    }
  }

  const readyKey = buildReadyObjectKey(
    scope.workspaceId,
    current.purpose,
    targetId,
    id
  );

  // Put clean processed bytes to canonical ready path before committing D1 `ready`.
  await scope.bindings.mediaBucket.put(readyKey, processed.outputBytes, {
    httpMetadata: {
      contentType: processed.outputMime,
      contentDisposition:
        processed.outputMime === "application/pdf"
          ? 'attachment; filename="invoice.pdf"'
          : undefined,
    },
  });

  const parentTable = getParentTableForPurpose(current.purpose);
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE files
         SET state = 'ready',
             mime = ?,
             size_bytes = ?,
             source_sha256 = ?,
             object_key = ?,
             ready_at = ?
         WHERE workspace_id = ?
           AND id = ?
           AND state = 'processing'
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(FILE_UPLOAD_ROLES)}
           AND EXISTS (
             SELECT 1 FROM ${parentTable} p
             WHERE p.workspace_id = ? AND p.id = ? AND p.archived_at IS NULL
           )
           AND (
             SELECT COALESCE(SUM(f.size_bytes), 0)
             FROM files f
             WHERE f.workspace_id = ?
               AND f.id != ?
               AND f.state IN ('quarantined', 'processing', 'ready')
           ) + ? <= ?`
      )
      .bind(
        processed.outputMime,
        processed.outputBytes.byteLength,
        processed.sourceSha256,
        readyKey,
        nowMs,
        scope.workspaceId,
        id,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        scope.workspaceId,
        targetId,
        scope.workspaceId,
        id,
        processed.outputBytes.byteLength,
        MAX_WORKSPACE_QUOTA_BYTES
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
  ];

  if (current.purpose === "expense_slip") {
    if (existingSlipClaimForSameExpense) {
      statements.push(
        db
          .prepare(
            `UPDATE slip_claims
             SET file_id = ?
             WHERE workspace_id = ? AND source_sha256 = ? AND expense_id = ?`
          )
          .bind(id, scope.workspaceId, processed.sourceSha256, targetId),
        buildBatchGuardStatement(db, {
          workspaceId: scope.workspaceId,
          requestId: scope.requestId,
          expectedChanges: 1,
          nowMs,
        })
      );
    } else {
      statements.push(
        db
          .prepare(
            `INSERT INTO slip_claims (workspace_id, source_sha256, expense_id, file_id, created_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .bind(scope.workspaceId, processed.sourceSha256, targetId, id, nowMs)
      );
    }
  }

  if (attachToTarget && current.purpose === "item_image") {
    statements.push(
      db
        .prepare(
          `UPDATE items
           SET image_file_id = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ? AND id = ? AND archived_at IS NULL`
        )
        .bind(id, nowMs, scope.workspaceId, targetId),
      buildBatchGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      })
    );
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "file.finalize",
      entityType: "file",
      entityId: id,
      diff: {
        purpose: current.purpose,
        targetId,
        mime: processed.outputMime,
        sizeBytes: processed.outputBytes.byteLength,
      },
      occurredAt: nowMs,
    })
  );

  try {
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 409,
      onGuardFailCode: "CONFLICT",
    });
  } catch (error) {
    await markFileRejectedAndPurgeQuarantine(scope.bindings, scope.workspaceId, id, [
      readyKey,
      quarantineKey,
    ]);
    if (
      current.purpose === "expense_slip" &&
      error instanceof DalError &&
      error.code === "CONFLICT"
    ) {
      // Check if PK(workspace_id, source_sha256) collided with another expense.
      const collided = await db
        .prepare(
          `SELECT expense_id FROM slip_claims WHERE workspace_id = ? AND source_sha256 = ? LIMIT 1`
        )
        .bind(scope.workspaceId, processed.sourceSha256)
        .first<{ expense_id: string }>();
      if (collided && collided.expense_id !== targetId) {
        throw new DalError(
          409,
          "DUPLICATE_SLIP",
          scope.requestId,
          "Duplicate slip detected in this workspace"
        );
      }
    }
    throw error;
  }

  // Delete raw quarantine object after D1 `ready` commit succeeds.
  await scope.bindings.mediaBucket.delete(quarantineKey).catch(() => {});

  const readyRow = await db
    .prepare(
      `SELECT id, workspace_id, uploader_id, purpose, original_name, mime,
              size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
       FROM files WHERE workspace_id = ? AND id = ? LIMIT 1`
    )
    .bind(scope.workspaceId, id)
    .first<RawFileRow>();
  if (!readyRow) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    file: projectFileRow(readyRow),
    replayed: false,
    dimensions:
      processed.kind === "image"
        ? {
            width: processed.width,
            height: processed.height,
            originalWidth: processed.originalWidth,
            originalHeight: processed.originalHeight,
          }
        : undefined,
  };
}

/**
 * Authorizes and issues a short-lived signed GET URL (<= 60s) for a `ready` private R2 file (§6).
 * - Cross-tenant or non-ready file -> 404 (SEC03 / SEC16)
 * - KOL & Viewer denied invoice / expense_slip / receive -> 403 (SEC16 / SEC18)
 * - KOL allowed `item_image` ONLY when attached to an active item linked to own visible assigned content
 *   on an active `job_assignments` row (immediately denied after assignment removal SEC08/SEC18).
 */
export async function createScopedFileDownloadUrl(
  scope: Scope,
  fileId: string,
  meta?: { ttlSeconds?: number; nowMs?: number }
): Promise<{ url: string; expiresAt: number; mime: string; purpose: FilePurpose }> {
  assertValidScope(scope);
  const id = fileId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  const row = await db
    .prepare(
      `SELECT id, workspace_id, uploader_id, purpose, original_name, mime,
              size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
       FROM files
       WHERE workspace_id = ? AND id = ? AND state = 'ready'
       LIMIT 1`
    )
    .bind(scope.workspaceId, id)
    .first<RawFileRow>();

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  // Purpose-based authorization (SEC16 / SEC18 / SEC21).
  if (row.purpose === "expense_slip") {
    if (!FILE_UPLOAD_ROLES.includes(scope.role)) {
      throw new DalError(403, "FORBIDDEN", scope.requestId);
    }
    await assertFileModuleEnabled(scope, "expenses");
  } else if (row.purpose === "invoice" || row.purpose === "receive") {
    if (!FILE_UPLOAD_ROLES.includes(scope.role)) {
      throw new DalError(403, "FORBIDDEN", scope.requestId);
    }
    await assertFileModuleEnabled(scope, "finance");
  } else if (row.purpose === "item_image") {
    await assertFileModuleEnabled(scope, "items");
    if (scope.role === "kol") {
      const visible = await db
        .prepare(
          `SELECT i.id
           FROM items i
           INNER JOIN content_items_items cii
             ON cii.workspace_id = i.workspace_id
            AND cii.item_id = i.id
           INNER JOIN content_items c
             ON c.workspace_id = cii.workspace_id
            AND c.id = cii.content_id
           INNER JOIN job_assignments ja
             ON ja.workspace_id = c.workspace_id
            AND ja.job_id = c.job_id
            AND ja.user_id = ?
            AND ja.state = 'active'
           WHERE i.workspace_id = ?
             AND i.image_file_id = ?
             AND i.archived_at IS NULL
             AND c.archived_at IS NULL
             AND c.assigned_to = ?
           LIMIT 1`
        )
        .bind(scope.userId, scope.workspaceId, id, scope.userId)
        .first<{ id: string }>();
      if (!visible) {
        throw new DalError(404, "NOT_FOUND", scope.requestId);
      }
    }
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const safeName =
    row.purpose === "invoice"
      ? "invoice.pdf"
      : `${row.purpose}.webp`;

  const signed = await createSignedDownloadUrl({
    bindings: scope.bindings,
    workspaceId: scope.workspaceId,
    fileId: row.id,
    objectKey: row.object_key,
    purpose: row.purpose,
    mime: row.mime,
    downloadName: safeName,
    ttlSeconds: Math.min(meta?.ttlSeconds ?? MAX_DOWNLOAD_URL_TTL_SECONDS, MAX_DOWNLOAD_URL_TTL_SECONDS),
    nowSeconds: Math.floor(nowMs / 1000),
  });

  return {
    url: signed.url,
    expiresAt: signed.expiresAt,
    mime: row.mime,
    purpose: row.purpose,
  };
}

/**
 * Step 4 (Signed GET handler): verifies short-lived download token (<=60s),
 * confirms file row is still `ready` with matching key, and streams from private R2.
 */
export async function executeSignedReadyDownload(params: {
  bindings: V1RuntimeBindings;
  token: string;
  requestId: string;
  nowMs?: number;
}): Promise<{
  bytes: ArrayBuffer;
  mime: string;
  purpose: FilePurpose;
  downloadName: string;
}> {
  const claims = await verifySignedDownloadToken(
    params.token,
    params.bindings,
    params.nowMs
  );
  if (!claims) {
    throw new DalError(401, "UNAUTHENTICATED", params.requestId, "Invalid or expired download URL");
  }

  const row = await params.bindings.db
    .prepare(
      `SELECT f.id, f.state, f.object_key, f.mime, f.purpose
       FROM files f
       INNER JOIN workspaces w ON w.id = f.workspace_id AND w.state = 'active'
       WHERE f.workspace_id = ? AND f.id = ?
       LIMIT 1`
    )
    .bind(claims.wid, claims.fid)
    .first<{
      id: string;
      state: FileState;
      object_key: string;
      mime: string;
      purpose: FilePurpose;
    }>();

  if (!row || row.state !== "ready" || row.object_key !== claims.key) {
    throw new DalError(404, "NOT_FOUND", params.requestId);
  }

  const obj = await params.bindings.mediaBucket.get(claims.key);
  if (!obj) {
    throw new DalError(404, "NOT_FOUND", params.requestId);
  }

  return {
    bytes: await obj.arrayBuffer(),
    mime: row.mime,
    purpose: row.purpose,
    downloadName: claims.name,
  };
}

const UNREFERENCED_READY_PREDICATE_SQL = `
  NOT EXISTS (
    SELECT 1 FROM items i WHERE i.workspace_id = files.workspace_id AND i.image_file_id = files.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM expenses e WHERE e.workspace_id = files.workspace_id AND e.slip_file_id = files.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM finances fin WHERE fin.workspace_id = files.workspace_id AND fin.invoice_file_id = files.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM finance_receipts fr WHERE fr.workspace_id = files.workspace_id AND fr.receive_file_id = files.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM slip_claims sc WHERE sc.workspace_id = files.workspace_id AND sc.file_id = files.id
  )
`;

/**
 * Durable replay-safe cleanup for stale quarantine/processing files (>24h),
 * rejected uploads (including retries after transient R2 failures), and
 * unreferenced orphan ready files (>24h) (§6 / §8.5).
 * Phase A claims each eligible row atomically in D1 BEFORE touching R2.
 * Phase B deletes R2 objects without swallowing transient errors.
 * Phase C transitions claimed rows to 'deleted' only after R2 confirms.
 */
export async function reconcileWorkspaceFilesCleanup(
  scope: Scope,
  meta?: { nowMs?: number; maxAgeMs?: number }
): Promise<{
  deletedIds: string[];
  quarantineCleaned: number;
  orphanReadyCleaned: number;
  rejectedCleaned: number;
}> {
  assertValidScope(scope);
  if (scope.role !== "owner" && scope.role !== "manager") {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const cutoffMs = nowMs - (meta?.maxAgeMs ?? STALE_FILE_AGE_MS);
  const db = scope.bindings.db;

  const candidates = await db
    .prepare(
      `SELECT f.id, f.object_key, f.state, f.deleted_at
       FROM files f
       WHERE f.workspace_id = ?
         AND (
           (f.state IN ('quarantined', 'processing') AND f.created_at < ?)
           OR f.state = 'rejected'
           OR (
             f.state = 'ready'
             AND COALESCE(f.ready_at, f.created_at) < ?
             AND NOT EXISTS (
               SELECT 1 FROM items i WHERE i.workspace_id = f.workspace_id AND i.image_file_id = f.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM expenses e WHERE e.workspace_id = f.workspace_id AND e.slip_file_id = f.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM finances fin WHERE fin.workspace_id = f.workspace_id AND fin.invoice_file_id = f.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM finance_receipts fr WHERE fr.workspace_id = f.workspace_id AND fr.receive_file_id = f.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM slip_claims sc WHERE sc.workspace_id = f.workspace_id AND sc.file_id = f.id
             )
           )
         )
       ORDER BY f.created_at ASC, f.id ASC
       LIMIT 100`
    )
    .bind(scope.workspaceId, cutoffMs, cutoffMs)
    .all<{
      id: string;
      object_key: string;
      state: FileState;
      deleted_at: number | null;
    }>();

  const rows = candidates.results ?? [];
  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  let quarantineCleaned = 0;
  let orphanReadyCleaned = 0;
  let rejectedCleaned = 0;

  for (const row of rows) {
    // Phase A: Atomically claim row in D1 with active workspace/role and
    // unreferenced/age guards BEFORE touching R2.
    let claimChanges = 0;
    if (row.state === "rejected" && row.deleted_at !== null) {
      const claimRes = await db
        .prepare(
          `UPDATE files
           SET deleted_at = ?
           WHERE workspace_id = ?
             AND id = ?
             AND state = 'rejected'
             AND deleted_at IS NOT NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(["owner", "manager"])}`
        )
        .bind(
          nowMs,
          scope.workspaceId,
          row.id,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        )
        .run();
      claimChanges = claimRes.meta?.changes ?? 0;
    } else if (row.state === "ready") {
      const claimRes = await db
        .prepare(
          `UPDATE files
           SET state = 'rejected', deleted_at = ?
           WHERE workspace_id = ?
             AND id = ?
             AND state = 'ready'
             AND deleted_at IS NULL
             AND COALESCE(ready_at, created_at) < ?
             AND ${UNREFERENCED_READY_PREDICATE_SQL}
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(["owner", "manager"])}`
        )
        .bind(
          nowMs,
          scope.workspaceId,
          row.id,
          cutoffMs,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        )
        .run();
      claimChanges = claimRes.meta?.changes ?? 0;
    } else if (row.state === "quarantined" || row.state === "processing") {
      const claimRes = await db
        .prepare(
          `UPDATE files
           SET state = 'rejected', deleted_at = ?
           WHERE workspace_id = ?
             AND id = ?
             AND state = ?
             AND deleted_at IS NULL
             AND created_at < ?
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(["owner", "manager"])}`
        )
        .bind(
          nowMs,
          scope.workspaceId,
          row.id,
          row.state,
          cutoffMs,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        )
        .run();
      claimChanges = claimRes.meta?.changes ?? 0;
    } else {
      const claimRes = await db
        .prepare(
          `UPDATE files
           SET state = 'rejected', deleted_at = ?
           WHERE workspace_id = ?
             AND id = ?
             AND state = 'rejected'
             AND deleted_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(["owner", "manager"])}`
        )
        .bind(
          nowMs,
          scope.workspaceId,
          row.id,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        )
        .run();
      claimChanges = claimRes.meta?.changes ?? 0;
    }

    if (claimChanges === 0) {
      continue;
    }

    // Phase B: Delete canonical key and any residual quarantine key in R2
    // without swallowing transient storage errors.
    try {
      await scope.bindings.mediaBucket.delete(row.object_key);
      const qKey = buildQuarantineObjectKey(scope.workspaceId, row.id);
      if (qKey !== row.object_key) {
        await scope.bindings.mediaBucket.delete(qKey);
      }
    } catch {
      failedIds.push(row.id);
      continue;
    }

    // Phase C: Transition to 'deleted' only after R2 confirms deletion.
    const res = await db
      .prepare(
        `UPDATE files
         SET state = 'deleted', deleted_at = ?
         WHERE workspace_id = ?
           AND id = ?
           AND state = 'rejected'
           AND deleted_at IS NOT NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(["owner", "manager"])}`
      )
      .bind(
        nowMs,
        scope.workspaceId,
        row.id,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId
      )
      .run();

    if ((res.meta?.changes ?? 0) > 0) {
      deletedIds.push(row.id);
      if (row.state === "quarantined" || row.state === "processing") {
        quarantineCleaned += 1;
      } else if (row.state === "ready") {
        orphanReadyCleaned += 1;
      } else if (row.state === "rejected") {
        rejectedCleaned += 1;
      }
    }
  }

  if (deletedIds.length > 0) {
    await db
      .batch([
        buildAuditEventStatement(scope, {
          action: "file.cleanup_reconcile",
          entityType: "workspace",
          entityId: scope.workspaceId,
          diff: {
            deletedCount: deletedIds.length,
            quarantineCleaned,
            orphanReadyCleaned,
            rejectedCleaned,
          },
          occurredAt: nowMs,
        }),
      ])
      .catch(() => {});
  }

  if (failedIds.length > 0) {
    throw new DalError(
      503,
      "SERVICE_UNAVAILABLE",
      scope.requestId,
      "Temporary storage cleanup failure; retry required"
    );
  }

  return {
    deletedIds,
    quarantineCleaned,
    orphanReadyCleaned,
    rejectedCleaned,
  };
}
