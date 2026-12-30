import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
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
import { MAX_UPLOAD_URL_TTL_SECONDS } from "@/lib/v1/media/signing";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const BILLING_UPLOADABLE_FILE_PURPOSES = [
  "billing_logo",
  "billing_signature",
  "wht_cert_50tawi",
] as const;

export type BillingUploadableFilePurpose =
  (typeof BILLING_UPLOADABLE_FILE_PURPOSES)[number];

export const ALL_BILLING_FILE_PURPOSES = [
  "billing_logo",
  "billing_signature",
  "billing_pdf_qt",
  "billing_pdf_rc",
  "wht_cert_50tawi",
] as const;

export type AllBillingFilePurpose = (typeof ALL_BILLING_FILE_PURPOSES)[number];

export type BillingFileState =
  | "quarantined"
  | "processing"
  | "ready"
  | "rejected"
  | "deleted";

export interface ScopedBillingFileDto {
  id: string;
  workspaceId: string;
  purpose: AllBillingFilePurpose;
  originalName: string;
  mime: string;
  sizeBytes: number;
  sourceSha256: string;
  state: BillingFileState;
  createdAt: number;
  readyAt: number | null;
}

interface RawBillingFileRow {
  id: string;
  workspace_id: string;
  uploader_id: string;
  purpose: AllBillingFilePurpose;
  original_name: string;
  mime: string;
  size_bytes: number;
  source_sha256: string;
  object_key: string;
  state: BillingFileState;
  created_at: number;
  ready_at: number | null;
  deleted_at: number | null;
}

const BILLING_ADMIN_ROLES: readonly WorkspaceRole[] = ["owner", "manager"];
const BILLING_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

const MAX_BRANDING_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB for logo / signature
const PLACEHOLDER_SHA256 = "0".repeat(64);
const SIGNING_ISSUER = "gridq-v1-r2";
const BILLING_SIGNING_AUDIENCE = "gridq-v1-billing-files";

const ALLOWED_IMAGE_DECLARED_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const ALLOWED_PDF_DECLARED_MIMES = new Set(["application/pdf"]);

function getUploadAllowedRolesForPurpose(
  purpose: BillingUploadableFilePurpose
): readonly WorkspaceRole[] {
  if (purpose === "billing_logo" || purpose === "billing_signature") {
    return BILLING_ADMIN_ROLES;
  }
  return BILLING_STAFF_ROLES;
}

function getMaxBytesForPurpose(purpose: BillingUploadableFilePurpose): number {
  if (purpose === "billing_logo" || purpose === "billing_signature") {
    return MAX_BRANDING_IMAGE_BYTES;
  }
  return MAX_FILE_SIZE_BYTES;
}

function isDeclaredMimeAllowed(
  purpose: BillingUploadableFilePurpose,
  declaredMime: string
): boolean {
  if (purpose === "billing_logo" || purpose === "billing_signature") {
    return ALLOWED_IMAGE_DECLARED_MIMES.has(declaredMime);
  }
  return ALLOWED_PDF_DECLARED_MIMES.has(declaredMime);
}

function sanitizeOriginalFileName(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t\\/\x00-\x1f\x7f]+/g, "_")
    .trim()
    .slice(0, 180);
  return cleaned || "upload";
}

function buildBillingQuarantineKey(workspaceId: string, fileId: string): string {
  return `workspaces/${workspaceId}/billing/quarantine/${fileId}/source`;
}

function buildBillingReadyKey(
  workspaceId: string,
  purpose: BillingUploadableFilePurpose,
  fileId: string
): string {
  switch (purpose) {
    case "billing_logo":
      return `workspaces/${workspaceId}/billing/logo/${fileId}/logo.webp`;
    case "billing_signature":
      return `workspaces/${workspaceId}/billing/signature/${fileId}/signature.webp`;
    case "wht_cert_50tawi":
      return `workspaces/${workspaceId}/billing/wht-cert/${fileId}/50tawi.pdf`;
  }
}

function projectBillingFileRow(row: RawBillingFileRow): ScopedBillingFileDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    purpose: row.purpose,
    originalName: row.original_name,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes),
    sourceSha256: row.source_sha256,
    state: row.state,
    createdAt: Number(row.created_at),
    readyAt: row.ready_at !== null ? Number(row.ready_at) : null,
  };
}

async function deriveBillingSigningKey(secret: string): Promise<Uint8Array> {
  const input = new TextEncoder().encode(
    `gridq:v1:billing-r2-signed-url:v1:${secret}`
  );
  const digest = await crypto.subtle.digest("SHA-256", input);
  return new Uint8Array(digest);
}

function isCanonicalBillingKey(key: string, workspaceId: string): boolean {
  if (!key || key.includes("..") || key.includes("\\") || key.startsWith("/")) {
    return false;
  }
  return key.startsWith(`workspaces/${workspaceId}/billing/`);
}

interface SignedBillingUploadClaims {
  typ: "billing_r2_put";
  wid: string;
  fid: string;
  key: string;
  pur: BillingUploadableFilePurpose;
  max: number;
  uid: string;
}

async function createSignedBillingUploadUrl(params: {
  bindings: V1RuntimeBindings;
  workspaceId: string;
  fileId: string;
  objectKey: string;
  purpose: BillingUploadableFilePurpose;
  maxBytes: number;
  uploaderUserId: string;
  ttlSeconds?: number;
  nowSeconds?: number;
}): Promise<{ url: string; token: string; expiresAt: number }> {
  if (!isCanonicalBillingKey(params.objectKey, params.workspaceId)) {
    throw new Error("Non-canonical billing R2 key");
  }
  const requested = params.ttlSeconds ?? MAX_UPLOAD_URL_TTL_SECONDS;
  const ttl = Math.min(
    Math.max(1, Math.floor(Number.isFinite(requested) ? requested : MAX_UPLOAD_URL_TTL_SECONDS)),
    MAX_UPLOAD_URL_TTL_SECONDS
  );
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expSec = nowSec + ttl;
  const key = await deriveBillingSigningKey(params.bindings.betterAuthSecret);

  const token = await new SignJWT({
    typ: "billing_r2_put",
    wid: params.workspaceId,
    fid: params.fileId,
    key: params.objectKey,
    pur: params.purpose,
    max: params.maxBytes,
    uid: params.uploaderUserId,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(SIGNING_ISSUER)
    .setAudience(BILLING_SIGNING_AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt(nowSec)
    .setExpirationTime(expSec)
    .sign(key);

  const base = params.bindings.betterAuthUrl.replace(/\/+$/, "");
  return {
    url: `${base}/api/v1/workspaces/${encodeURIComponent(params.workspaceId)}/billing/files/upload/${encodeURIComponent(token)}`,
    token,
    expiresAt: expSec * 1000,
  };
}

async function verifySignedBillingUploadToken(
  token: string,
  bindings: V1RuntimeBindings,
  nowMs?: number
): Promise<SignedBillingUploadClaims | null> {
  if (!token || token.length > 4096) {
    return null;
  }
  try {
    const key = await deriveBillingSigningKey(bindings.betterAuthSecret);
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      issuer: SIGNING_ISSUER,
      audience: BILLING_SIGNING_AUDIENCE,
      currentDate: nowMs !== undefined ? new Date(nowMs) : undefined,
      clockTolerance: 0,
    });
    if (
      payload.typ !== "billing_r2_put" ||
      typeof payload.wid !== "string" ||
      typeof payload.fid !== "string" ||
      typeof payload.key !== "string" ||
      typeof payload.pur !== "string" ||
      typeof payload.max !== "number" ||
      typeof payload.uid !== "string" ||
      !(BILLING_UPLOADABLE_FILE_PURPOSES as readonly string[]).includes(
        payload.pur
      ) ||
      !isCanonicalBillingKey(payload.key, payload.wid)
    ) {
      return null;
    }
    return {
      typ: "billing_r2_put",
      wid: payload.wid,
      fid: payload.fid,
      key: payload.key,
      pur: payload.pur as BillingUploadableFilePurpose,
      max: payload.max,
      uid: payload.uid,
    };
  } catch {
    return null;
  }
}

async function assertBillingFilesModuleEnabled(
  scope: Scope,
  requireUploadsFlag: boolean
): Promise<void> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "finance");
  if (requireUploadsFlag) {
    await assertKvFlagEnabled(scope, "uploads");
  }
  let row: { enabled: number } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT enabled
         FROM workspace_modules
         WHERE workspace_id = ? AND module_key = 'finance'
         LIMIT 1`
      )
      .bind(scope.workspaceId)
      .first<{ enabled: number }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row || row.enabled !== 1) {
    throw new DalError(404, "MODULE_DISABLED", scope.requestId);
  }
}

async function getCombinedWorkspaceUsedBytes(
  db: D1Database,
  workspaceId: string,
  excludeBillingFileId?: string
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT
         COALESCE((
           SELECT SUM(size_bytes) FROM files
           WHERE workspace_id = ? AND state IN ('quarantined', 'processing', 'ready')
         ), 0) +
         COALESCE((
           SELECT SUM(size_bytes) FROM billing_files
           WHERE workspace_id = ?
             AND state IN ('quarantined', 'processing', 'ready')
             AND (? IS NULL OR id != ?)
         ), 0) AS used_bytes`
    )
    .bind(
      workspaceId,
      workspaceId,
      excludeBillingFileId ?? null,
      excludeBillingFileId ?? null
    )
    .first<{ used_bytes: number }>();
  return Number(row?.used_bytes ?? 0);
}

/**
 * Step 1: Initiates a private R2 upload for `billing_files` (never touches legacy `files`).
 * - `billing_logo` & `billing_signature`: PNG/JPEG/WebP <= 2 MiB, owner|manager ONLY (secretary/kol/viewer -> 403)
 * - `wht_cert_50tawi`: PDF <= 10 MiB, owner|manager|secretary (kol/viewer -> 403)
 */
export async function initiateScopedBillingFileUpload(
  scope: Scope,
  rawBody: unknown,
  meta?: { nowMs?: number; ttlSeconds?: number }
): Promise<{
  file: ScopedBillingFileDto;
  uploadUrl: string;
  expiresAt: number;
  quotaUsedBytes: number;
  quotaLimitBytes: number;
}> {
  await assertBillingFilesModuleEnabled(scope, true);
  if (!BILLING_STAFF_ROLES.includes(scope.role)) {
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
    new Set(["purpose", "originalName", "declaredMime", "sizeBytes"]),
    scope.requestId
  );

  const purpose = assertEnumValue(
    body.purpose,
    BILLING_UPLOADABLE_FILE_PURPOSES,
    scope.requestId,
    "purpose"
  );

  const allowedRoles = getUploadAllowedRolesForPurpose(purpose);
  if (!allowedRoles.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

  const originalName = sanitizeOriginalFileName(
    assertRequiredText(body.originalName, 200, scope.requestId, "originalName")
  );
  const declaredMime =
    typeof body.declaredMime === "string"
      ? body.declaredMime.trim().toLowerCase()
      : "";
  if (!isDeclaredMimeAllowed(purpose, declaredMime)) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      `Unsupported MIME type for ${purpose}`
    );
  }

  const maxBytes = getMaxBytesForPurpose(purpose);
  const sizeBytes = body.sizeBytes;
  if (
    typeof sizeBytes !== "number" ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes < 1 ||
    sizeBytes > maxBytes
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      `sizeBytes must be between 1 and ${maxBytes}`
    );
  }

  const db = scope.bindings.db;
  const nowMs = meta?.nowMs ?? Date.now();
  const currentUsed = await getCombinedWorkspaceUsedBytes(db, scope.workspaceId);
  if (currentUsed + sizeBytes > MAX_WORKSPACE_QUOTA_BYTES) {
    throw new DalError(
      422,
      "QUOTA_EXCEEDED",
      scope.requestId,
      "Workspace storage quota exceeded"
    );
  }

  const fileId = randomUUID();
  const quarantineKey = buildBillingQuarantineKey(scope.workspaceId, fileId);

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `INSERT INTO billing_files (
             id, workspace_id, uploader_id, purpose, original_name, mime,
             size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
           )
           SELECT
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, 'quarantined', ?, NULL, NULL
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(allowedRoles)}
             AND (
               COALESCE((
                 SELECT SUM(f.size_bytes) FROM files f
                 WHERE f.workspace_id = ? AND f.state IN ('quarantined', 'processing', 'ready')
               ), 0) +
               COALESCE((
                 SELECT SUM(bf.size_bytes) FROM billing_files bf
                 WHERE bf.workspace_id = ? AND bf.state IN ('quarantined', 'processing', 'ready')
               ), 0) + ?
             ) <= ?`
        )
        .bind(
          fileId,
          scope.workspaceId,
          scope.userId,
          purpose,
          originalName,
          declaredMime,
          sizeBytes,
          PLACEHOLDER_SHA256,
          quarantineKey,
          nowMs,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId,
          scope.workspaceId,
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
        action: "billing.file_upload_init",
        entityType: "billing_file",
        entityId: fileId,
        diff: { purpose, sizeBytes, declaredMime },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 422,
      onGuardFailCode: "QUOTA_EXCEEDED",
    }
  );

  const signed = await createSignedBillingUploadUrl({
    bindings: scope.bindings,
    workspaceId: scope.workspaceId,
    fileId,
    objectKey: quarantineKey,
    purpose,
    maxBytes: sizeBytes,
    uploaderUserId: scope.userId,
    ttlSeconds: meta?.ttlSeconds,
    nowSeconds: Math.floor(nowMs / 1000),
  });

  const row = await db
    .prepare(
      `SELECT
         id, workspace_id, uploader_id, purpose, original_name, mime,
         size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
       FROM billing_files
       WHERE workspace_id = ? AND id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, fileId)
    .first<RawBillingFileRow>();
  if (!row) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    file: projectBillingFileRow(row),
    uploadUrl: signed.url,
    expiresAt: signed.expiresAt,
    quotaUsedBytes: currentUsed + sizeBytes,
    quotaLimitBytes: MAX_WORKSPACE_QUOTA_BYTES,
  };
}

/**
 * Step 2: Executes signed quarantine upload for `billing_files`.
 * Verifies token signature, workspace match, active quarantine row, and byte limit.
 */
export async function executeSignedBillingQuarantineUpload(params: {
  bindings: V1RuntimeBindings;
  routeWorkspaceId: string;
  token: string;
  bodyBytes: Uint8Array;
  requestId: string;
  nowMs?: number;
}): Promise<{ fileId: string; uploadedBytes: number }> {
  const claims = await verifySignedBillingUploadToken(
    params.token,
    params.bindings,
    params.nowMs
  );
  if (!claims || claims.wid !== params.routeWorkspaceId.trim()) {
    throw new DalError(
      401,
      "UNAUTHENTICATED",
      params.requestId,
      "Invalid or expired billing upload URL"
    );
  }

  const maxAllowed = Math.min(claims.max, getMaxBytesForPurpose(claims.pur));
  if (
    params.bodyBytes.byteLength === 0 ||
    params.bodyBytes.byteLength > maxAllowed
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      params.requestId,
      "Upload payload outside reserved size limit"
    );
  }

  const row = await params.bindings.db
    .prepare(
      `SELECT bf.id, bf.state, bf.object_key
       FROM billing_files bf
       INNER JOIN workspaces w ON w.id = bf.workspace_id AND w.state = 'active'
       INNER JOIN workspace_members wm
         ON wm.workspace_id = bf.workspace_id
        AND wm.user_id = bf.uploader_id
        AND wm.state = 'active'
       INNER JOIN users u ON u.id = bf.uploader_id AND u.state = 'active'
       WHERE bf.workspace_id = ? AND bf.id = ?
       LIMIT 1`
    )
    .bind(claims.wid, claims.fid)
    .first<{ id: string; state: BillingFileState; object_key: string }>();

  if (!row || row.state !== "quarantined" || row.object_key !== claims.key) {
    throw new DalError(
      403,
      "FORBIDDEN",
      params.requestId,
      "Billing upload slot is no longer active"
    );
  }

  await params.bindings.mediaBucket.put(claims.key, params.bodyBytes, {
    httpMetadata: { contentType: "application/octet-stream" },
  });

  return { fileId: claims.fid, uploadedBytes: params.bodyBytes.byteLength };
}

async function markBillingFileRejectedAndPurge(
  bindings: V1RuntimeBindings,
  workspaceId: string,
  fileId: string,
  keysToDelete: readonly string[]
): Promise<void> {
  await bindings.db
    .prepare(
      `UPDATE billing_files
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
 * Step 3: Validates magic bytes, strips EXIF & re-encodes images as WebP (or validates PDF),
 * moves clean object to canonical ready R2 path, and atomically marks `billing_files.state = 'ready'`.
 */
export async function finalizeScopedBillingFileUpload(
  scope: Scope,
  fileId: string,
  meta?: { nowMs?: number }
): Promise<{
  file: ScopedBillingFileDto;
  replayed: boolean;
  dimensions?: {
    width: number;
    height: number;
    originalWidth: number;
    originalHeight: number;
  };
}> {
  await assertBillingFilesModuleEnabled(scope, true);
  if (!BILLING_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

  const id = fileId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  const nowMs = meta?.nowMs ?? Date.now();
  const current = await db
    .prepare(
      `SELECT
         id, workspace_id, uploader_id, purpose, original_name, mime,
         size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
       FROM billing_files
       WHERE workspace_id = ? AND id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, id)
    .first<RawBillingFileRow>();

  if (!current) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  if (
    !(BILLING_UPLOADABLE_FILE_PURPOSES as readonly string[]).includes(
      current.purpose
    )
  ) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  const purpose = current.purpose as BillingUploadableFilePurpose;
  const allowedRoles = getUploadAllowedRolesForPurpose(purpose);
  if (!allowedRoles.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

  if (current.state === "ready") {
    return { file: projectBillingFileRow(current), replayed: true };
  }
  if (current.state === "rejected" || current.state === "deleted") {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Billing file was already rejected or deleted"
    );
  }

  // Lock quarantined -> processing atomically
  try {
    await executeGuardedBatch(
      scope,
      [
        db
          .prepare(
            `UPDATE billing_files
             SET state = 'processing'
             WHERE workspace_id = ?
               AND id = ?
               AND state = 'quarantined'
               AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(allowedRoles)}`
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
    const raced = await db
      .prepare(
        `SELECT
           id, workspace_id, uploader_id, purpose, original_name, mime,
           size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
         FROM billing_files
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawBillingFileRow>();
    if (raced?.state === "ready") {
      return { file: projectBillingFileRow(raced), replayed: true };
    }
    throw error;
  }

  const quarantineKey = buildBillingQuarantineKey(scope.workspaceId, id);
  const r2Obj = await scope.bindings.mediaBucket.get(quarantineKey);
  if (!r2Obj) {
    await markBillingFileRejectedAndPurge(scope.bindings, scope.workspaceId, id, [
      quarantineKey,
    ]);
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Uploaded file bytes not found in quarantine"
    );
  }

  const rawBytes = new Uint8Array(await r2Obj.arrayBuffer());
  const maxBytes = getMaxBytesForPurpose(purpose);
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > maxBytes) {
    await markBillingFileRejectedAndPurge(scope.bindings, scope.workspaceId, id, [
      quarantineKey,
    ]);
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Uploaded file exceeds size limit"
    );
  }

  let processed;
  try {
    const mappedPurpose =
      purpose === "wht_cert_50tawi" ? "invoice" : "item_image";
    processed = await processQuarantinedUpload(rawBytes, mappedPurpose);
  } catch (err) {
    await markBillingFileRejectedAndPurge(scope.bindings, scope.workspaceId, id, [
      quarantineKey,
    ]);
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      err instanceof Error ? err.message : "Invalid file content"
    );
  }

  const readyKey = buildBillingReadyKey(scope.workspaceId, purpose, id);
  await scope.bindings.mediaBucket.put(readyKey, processed.outputBytes, {
    httpMetadata: {
      contentType: processed.outputMime,
      contentDisposition:
        processed.outputMime === "application/pdf"
          ? 'attachment; filename="50tawi.pdf"'
          : undefined,
    },
  });

  try {
    await executeGuardedBatch(
      scope,
      [
        db
          .prepare(
            `UPDATE billing_files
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
               AND ${buildActiveMemberWithRolesSql(allowedRoles)}
               AND (
                 COALESCE((
                   SELECT SUM(f.size_bytes) FROM files f
                   WHERE f.workspace_id = ? AND f.state IN ('quarantined', 'processing', 'ready')
                 ), 0) +
                 COALESCE((
                   SELECT SUM(bf.size_bytes) FROM billing_files bf
                   WHERE bf.workspace_id = ? AND bf.id != ? AND bf.state IN ('quarantined', 'processing', 'ready')
                 ), 0) + ?
               ) <= ?`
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
        buildAuditEventStatement(scope, {
          action: "billing.file_finalize",
          entityType: "billing_file",
          entityId: id,
          diff: {
            purpose,
            mime: processed.outputMime,
            sizeBytes: processed.outputBytes.byteLength,
          },
          occurredAt: nowMs,
        }),
      ],
      {
        onGuardFailStatus: 409,
        onGuardFailCode: "CONFLICT",
      }
    );
  } catch (error) {
    await markBillingFileRejectedAndPurge(scope.bindings, scope.workspaceId, id, [
      readyKey,
      quarantineKey,
    ]);
    throw error;
  }

  await scope.bindings.mediaBucket.delete(quarantineKey).catch(() => {});

  const readyRow = await db
    .prepare(
      `SELECT
         id, workspace_id, uploader_id, purpose, original_name, mime,
         size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
       FROM billing_files
       WHERE workspace_id = ? AND id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, id)
    .first<RawBillingFileRow>();
  if (!readyRow) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    file: projectBillingFileRow(readyRow),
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
 * Step 4: Session-authenticated private download of a `ready` billing_files object.
 * - Enforces owner|manager|secretary RBAC (kol/viewer -> 403)
 * - Cross-workspace or non-ready file -> 404
 */
export async function readScopedBillingFileBytes(
  scope: Scope,
  fileId: string
): Promise<{
  file: ScopedBillingFileDto;
  bytes: ArrayBuffer;
  downloadName: string;
}> {
  await assertBillingFilesModuleEnabled(scope, false);
  if (!BILLING_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

  const id = fileId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let row: RawBillingFileRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT
           id, workspace_id, uploader_id, purpose, original_name, mime,
           size_bytes, source_sha256, object_key, state, created_at, ready_at, deleted_at
         FROM billing_files
         WHERE workspace_id = ? AND id = ? AND state = 'ready'
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawBillingFileRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row || !isCanonicalBillingKey(row.object_key, scope.workspaceId)) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const obj = await scope.bindings.mediaBucket.get(row.object_key);
  if (!obj) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const bytes = await obj.arrayBuffer();
  return {
    file: projectBillingFileRow(row),
    bytes,
    downloadName: row.original_name,
  };
}
