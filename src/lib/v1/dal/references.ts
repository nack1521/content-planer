import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import {
  buildIdempotencyStatements,
  checkIdempotencyReplay,
  resolveIdempotencyConflict,
} from "@/lib/v1/dal/idempotency";
import { V1_PLATFORMS, type V1Platform } from "@/lib/v1/dal/preferences";
import { DEFAULT_PAGE_SIZE, normalizePageLimit } from "@/lib/v1/dal/query";
import {
  assertValidScope,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import {
  assertEnumValue,
  assertExpectedVersion,
  assertNoUnknownKeys,
  assertOptionalText,
  assertRequiredText,
  assertSafeHttpUrl,
} from "@/lib/v1/dal/validation";

const REF_READ_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
  "viewer",
];

const REF_WRITE_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

export interface ReferenceAccountDto {
  id: string;
  workspaceId: string;
  platform: V1Platform;
  accountLabel: string;
  url: string;
  notes: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

interface RawReferenceRow {
  id: string;
  workspace_id: string;
  platform: V1Platform;
  account_label: string;
  url: string;
  notes: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

function projectReference(row: RawReferenceRow): ReferenceAccountDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    platform: row.platform,
    accountLabel: row.account_label,
    url: row.url,
    notes: row.notes,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function assertCanReadReferences(scope: Scope): void {
  assertValidScope(scope);
  // KOL is denied access to the team idea bank & reference accounts (§2 / SEC05).
  if (!REF_READ_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

function assertCanWriteReferences(scope: Scope): void {
  assertValidScope(scope);
  if (!REF_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export async function getScopedReferenceAccount(
  scope: Scope,
  referenceId: string
): Promise<ReferenceAccountDto> {
  assertCanReadReferences(scope);
  const id = referenceId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let row: RawReferenceRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id, workspace_id, platform, account_label, url, notes,
                archived_at, created_at, updated_at, version
         FROM reference_accounts
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawReferenceRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  return projectReference(row);
}

export async function listScopedReferenceAccounts(
  scope: Scope,
  params?: {
    search?: string;
    platform?: string;
    archived?: "active" | "archived" | "all";
    page?: number;
    limit?: number;
  }
): Promise<{
  items: ReferenceAccountDto[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}> {
  assertCanReadReferences(scope);
  const pageSize = normalizePageLimit(
    params?.limit ?? DEFAULT_PAGE_SIZE,
    scope.requestId
  );
  const rawPage = params?.page ?? 1;
  if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > 10000) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid page");
  }

  const whereParts = ["workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  const archivedMode = params?.archived ?? "active";
  if (archivedMode === "active") {
    whereParts.push("archived_at IS NULL");
  } else if (archivedMode === "archived") {
    whereParts.push("archived_at IS NOT NULL");
  } else if (archivedMode !== "all") {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid archived filter");
  }

  if (params?.platform) {
    whereParts.push("platform = ?");
    bindings.push(
      assertEnumValue(params.platform, V1_PLATFORMS, scope.requestId, "platform")
    );
  }

  const search = params?.search?.trim() ?? "";
  if (search.length > 0) {
    const pattern = `%${escapeLike(search.slice(0, 100))}%`;
    whereParts.push(
      "(account_label LIKE ? ESCAPE '\\' OR COALESCE(notes, '') LIKE ? ESCAPE '\\')"
    );
    bindings.push(pattern, pattern);
  }

  const whereSql = whereParts.join(" AND ");
  let totalCount: number;
  try {
    const countRow = await scope.bindings.db
      .prepare(`SELECT COUNT(*) AS cnt FROM reference_accounts WHERE ${whereSql}`)
      .bind(...bindings)
      .first<{ cnt: number }>();
    totalCount = Number(countRow?.cnt ?? 0);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const clampedPage = Math.min(rawPage, totalPages);
  const offset = (clampedPage - 1) * pageSize;

  let rows: RawReferenceRow[];
  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT id, workspace_id, platform, account_label, url, notes,
                archived_at, created_at, updated_at, version
         FROM reference_accounts
         WHERE ${whereSql}
         ORDER BY platform ASC, account_label ASC, id ASC
         LIMIT ? OFFSET ?`
      )
      .bind(...bindings, pageSize, offset)
      .all<RawReferenceRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    items: rows.map(projectReference),
    totalCount,
    page: clampedPage,
    pageSize,
    totalPages,
  };
}

const CREATE_REF_KEYS = new Set([
  "platform",
  "accountLabel",
  "url",
  "notes",
  "idempotencyKey",
]);

export async function createScopedReferenceAccount(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ reference: ReferenceAccountDto; replayed: boolean }> {
  assertCanWriteReferences(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "version",
    "archived_at",
    "archivedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, CREATE_REF_KEYS, scope.requestId);

  const platform = assertEnumValue(
    body.platform,
    V1_PLATFORMS,
    scope.requestId,
    "platform"
  );
  const accountLabel = assertRequiredText(
    body.accountLabel,
    120,
    scope.requestId,
    "accountLabel"
  );
  const url = assertSafeHttpUrl(body.url, scope.requestId);
  const notes = assertOptionalText(body.notes, 2000, scope.requestId, "notes");

  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const canonicalPayload = { platform, accountLabel, url, notes };
  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: "reference.create",
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resourceId) => {
        await getScopedReferenceAccount(scope, resourceId);
      },
    });
    if (replay.replayed && replay.resourceId) {
      return {
        reference: await getScopedReferenceAccount(scope, replay.resourceId),
        replayed: true,
      };
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  const refId = randomUUID();
  const db = scope.bindings.db;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO reference_accounts (
           id, workspace_id, platform, account_label, url, notes,
           created_by, created_at, updated_at, version
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(REF_WRITE_ROLES)}`
      )
      .bind(
        refId,
        scope.workspaceId,
        platform,
        accountLabel,
        url,
        notes,
        scope.userId,
        nowMs,
        nowMs,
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
    buildAuditEventStatement(scope, {
      action: "reference_account.create",
      entityType: "reference_account",
      entityId: refId,
      diff: { platform, accountLabel, url },
      occurredAt: nowMs,
    }),
  ];

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: "reference.create",
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: refId,
        result: { id: refId },
        nowMs,
      })
    );
  }

  try {
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 403,
      onGuardFailCode: "FORBIDDEN",
    });
  } catch (error) {
    if (idemMeta) {
      const resolved = await resolveIdempotencyConflict<{ id: string }>(
        scope,
        error,
        {
          operation: "reference.create",
          requestKey: idemMeta.requestKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resourceId) => {
            await getScopedReferenceAccount(scope, resourceId);
          },
        }
      );
      if (resolved.resourceId) {
        return {
          reference: await getScopedReferenceAccount(scope, resolved.resourceId),
          replayed: true,
        };
      }
    }
    throw error;
  }

  return {
    reference: await getScopedReferenceAccount(scope, refId),
    replayed: false,
  };
}

const UPDATE_REF_KEYS = new Set([...CREATE_REF_KEYS, "expectedVersion"]);

export async function updateScopedReferenceAccount(
  scope: Scope,
  referenceId: string,
  rawBody: unknown,
  meta?: { expectedVersion?: number; nowMs?: number }
): Promise<ReferenceAccountDto> {
  assertCanWriteReferences(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "version",
    "archived_at",
    "archivedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, UPDATE_REF_KEYS, scope.requestId);

  const expectedVersion = assertExpectedVersion(
    meta?.expectedVersion ?? body.expectedVersion,
    scope.requestId
  );
  const current = await getScopedReferenceAccount(scope, referenceId);
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nextPlatform =
    body.platform !== undefined
      ? assertEnumValue(body.platform, V1_PLATFORMS, scope.requestId, "platform")
      : current.platform;
  const nextLabel =
    body.accountLabel !== undefined
      ? assertRequiredText(body.accountLabel, 120, scope.requestId, "accountLabel")
      : current.accountLabel;
  const nextUrl =
    body.url !== undefined
      ? assertSafeHttpUrl(body.url, scope.requestId)
      : current.url;
  const nextNotes =
    body.notes !== undefined
      ? assertOptionalText(body.notes, 2000, scope.requestId, "notes")
      : current.notes;

  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE reference_accounts
           SET platform = ?, account_label = ?, url = ?, notes = ?,
               updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(REF_WRITE_ROLES)}`
        )
        .bind(
          nextPlatform,
          nextLabel,
          nextUrl,
          nextNotes,
          nowMs,
          scope.workspaceId,
          current.id,
          expectedVersion,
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
      buildAuditEventStatement(scope, {
        action: "reference_account.update",
        entityType: "reference_account",
        entityId: current.id,
        diff: { platform: nextPlatform, accountLabel: nextLabel, version: expectedVersion + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return getScopedReferenceAccount(scope, current.id);
}

export async function archiveScopedReferenceAccount(
  scope: Scope,
  referenceId: string,
  meta: { expectedVersion: number; nowMs?: number }
): Promise<{ id: string; archivedAt: number; version: number }> {
  assertCanWriteReferences(scope);
  const expectedVersion = assertExpectedVersion(meta.expectedVersion, scope.requestId);
  const current = await getScopedReferenceAccount(scope, referenceId);
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const nowMs = meta.nowMs ?? Date.now();
  const db = scope.bindings.db;

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE reference_accounts
           SET archived_at = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(REF_WRITE_ROLES)}`
        )
        .bind(
          nowMs,
          nowMs,
          scope.workspaceId,
          current.id,
          expectedVersion,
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
      buildAuditEventStatement(scope, {
        action: "reference_account.archive",
        entityType: "reference_account",
        entityId: current.id,
        diff: { archivedAt: nowMs, version: expectedVersion + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return { id: current.id, archivedAt: nowMs, version: expectedVersion + 1 };
}
