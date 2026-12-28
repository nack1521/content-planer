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
import {
  assertValidScope,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import {
  assertExpectedVersion,
  assertNoUnknownKeys,
  assertOptionalText,
  assertRequiredText,
} from "@/lib/v1/dal/validation";

const STAKEHOLDER_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

const STAKEHOLDER_FORBIDDEN_FIELDS = [
  "id",
  "version",
  "archived_at",
  "archivedAt",
  "created_at",
  "createdAt",
  "updated_at",
  "updatedAt",
];

export interface StakeholderDto {
  id: string;
  workspaceId: string;
  name: string;
  roleLabel: string | null;
  note: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

interface RawStakeholderRow {
  id: string;
  workspace_id: string;
  name: string;
  role_label: string | null;
  note: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

const STAKEHOLDER_SELECT_SQL = `
  id, workspace_id, name, role_label, note,
  archived_at, created_at, updated_at, version
`;

function projectStakeholderRow(row: RawStakeholderRow): StakeholderDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    roleLabel: row.role_label,
    note: row.note,
    archivedAt: row.archived_at === null ? null : Number(row.archived_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

function assertStakeholderRole(scope: Scope): void {
  assertValidScope(scope);
  if (!STAKEHOLDER_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /UNIQUE constraint failed/i.test(msg);
}

export async function getScopedStakeholderById(
  scope: Scope,
  stakeholderId: string
): Promise<StakeholderDto> {
  assertStakeholderRole(scope);
  const id = stakeholderId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let row: RawStakeholderRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT ${STAKEHOLDER_SELECT_SQL}
         FROM workspace_stakeholders
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawStakeholderRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  return projectStakeholderRow(row);
}

export async function listScopedStakeholders(
  scope: Scope,
  params?: { includeArchived?: boolean }
): Promise<StakeholderDto[]> {
  assertStakeholderRole(scope);
  const includeArchived = params?.includeArchived === true;

  const whereSql = includeArchived
    ? "workspace_id = ?"
    : "workspace_id = ? AND archived_at IS NULL";

  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT ${STAKEHOLDER_SELECT_SQL}
         FROM workspace_stakeholders
         WHERE ${whereSql}
         ORDER BY (archived_at IS NOT NULL) ASC, lower(name) ASC, name ASC, id ASC
         LIMIT 500`
      )
      .bind(scope.workspaceId)
      .all<RawStakeholderRow>();
    return (res.results ?? []).map(projectStakeholderRow);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function createScopedStakeholder(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ stakeholder: StakeholderDto; replayed: boolean }> {
  assertStakeholderRole(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, STAKEHOLDER_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["name", "roleLabel", "note", "idempotencyKey"]),
    scope.requestId
  );

  const name = assertRequiredText(body.name, 80, scope.requestId, "name");
  const roleLabel = assertOptionalText(
    body.roleLabel,
    60,
    scope.requestId,
    "roleLabel"
  );
  const note = assertOptionalText(body.note, 300, scope.requestId, "note");
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const nowMs = meta?.nowMs ?? Date.now();
  const opName = "stakeholder.create.v1";
  const canonicalPayload = { name, roleLabel, note };

  let validatedKey: string | null = null;
  let payloadHash: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ stakeholderId: string }>(
      scope,
      {
        operation: opName,
        requestKey: idempotencyKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async (resId) => {
          await getScopedStakeholderById(scope, resId);
        },
      }
    );
    if (replay.replayed) {
      const stakeholder = await getScopedStakeholderById(
        scope,
        replay.result.stakeholderId
      );
      return { stakeholder, replayed: true };
    }
    validatedKey = replay.requestKey;
    payloadHash = replay.payloadHash;
  }

  const db = scope.bindings.db;
  const dup = await db
    .prepare(
      `SELECT id FROM workspace_stakeholders
       WHERE workspace_id = ?
         AND archived_at IS NULL
         AND lower(trim(name)) = lower(trim(?))
       LIMIT 1`
    )
    .bind(scope.workspaceId, name)
    .first<{ id: string }>();

  if (dup) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "An active stakeholder with this name already exists"
    );
  }

  const stakeholderId = randomUUID();
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO workspace_stakeholders (
           id, workspace_id, name, role_label, note,
           created_by, archived_at, created_at, updated_at, version
         )
         SELECT ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(STAKEHOLDER_STAFF_ROLES)}`
      )
      .bind(
        stakeholderId,
        scope.workspaceId,
        name,
        roleLabel,
        note,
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
      action: "stakeholder.create",
      entityType: "stakeholder",
      entityId: stakeholderId,
      diff: { name, roleLabel },
      occurredAt: nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: stakeholderId,
        result: { stakeholderId },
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
    if (validatedKey) {
      const recovered = await resolveIdempotencyConflict<{
        stakeholderId: string;
      }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async (resId) => {
          await getScopedStakeholderById(scope, resId);
        },
      });
      const stakeholder = await getScopedStakeholderById(
        scope,
        recovered.result.stakeholderId
      );
      return { stakeholder, replayed: true };
    }
    if (isUniqueConstraintError(error)) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "An active stakeholder with this name already exists"
      );
    }
    throw error;
  }

  const created = await getScopedStakeholderById(scope, stakeholderId);
  return { stakeholder: created, replayed: false };
}

export async function updateScopedStakeholder(
  scope: Scope,
  stakeholderId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{ stakeholder: StakeholderDto }> {
  assertStakeholderRole(scope);
  const id = stakeholderId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, STAKEHOLDER_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["expectedVersion", "name", "roleLabel", "note", "restore"]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(
    body.expectedVersion,
    scope.requestId
  );
  if (body.restore !== undefined && typeof body.restore !== "boolean") {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "restore must be a boolean"
    );
  }

  const current = await getScopedStakeholderById(scope, id);
  if (current.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const restore = body.restore === true;
  if (current.archivedAt !== null && !restore) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Archived stakeholder must be restored before editing"
    );
  }

  const nextName =
    body.name !== undefined
      ? assertRequiredText(body.name, 80, scope.requestId, "name")
      : current.name;
  const nextRoleLabel =
    body.roleLabel !== undefined
      ? assertOptionalText(body.roleLabel, 60, scope.requestId, "roleLabel")
      : current.roleLabel;
  const nextNote =
    body.note !== undefined
      ? assertOptionalText(body.note, 300, scope.requestId, "note")
      : current.note;
  const nextArchivedAt = restore ? null : current.archivedAt;

  const db = scope.bindings.db;
  const nowMs = meta?.nowMs ?? Date.now();

  if (nextArchivedAt === null) {
    const dup = await db
      .prepare(
        `SELECT id FROM workspace_stakeholders
         WHERE workspace_id = ?
           AND id != ?
           AND archived_at IS NULL
           AND lower(trim(name)) = lower(trim(?))
         LIMIT 1`
      )
      .bind(scope.workspaceId, id, nextName)
      .first<{ id: string }>();
    if (dup) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "An active stakeholder with this name already exists"
      );
    }
  }

  try {
    // Historical payer_name_snapshot values are intentionally preserved on expenses/transactions.
    await executeGuardedBatch(
      scope,
      [
        db
          .prepare(
            `UPDATE workspace_stakeholders
             SET name = ?,
                 role_label = ?,
                 note = ?,
                 archived_at = ?,
                 updated_at = ?,
                 version = version + 1
             WHERE workspace_id = ?
               AND id = ?
               AND version = ?
               AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(STAKEHOLDER_STAFF_ROLES)}`
          )
          .bind(
            nextName,
            nextRoleLabel,
            nextNote,
            nextArchivedAt,
            nowMs,
            scope.workspaceId,
            id,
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
          action: restore ? "stakeholder.restore" : "stakeholder.update",
          entityType: "stakeholder",
          entityId: id,
          diff: { name: nextName, roleLabel: nextRoleLabel, restore },
          occurredAt: nowMs,
        }),
      ],
      {
        onGuardFailStatus: 409,
        onGuardFailCode: "VERSION_CONFLICT",
      }
    );
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "An active stakeholder with this name already exists"
      );
    }
    throw error;
  }

  const updated = await getScopedStakeholderById(scope, id);
  return { stakeholder: updated };
}

export async function archiveScopedStakeholder(
  scope: Scope,
  stakeholderId: string,
  meta: { expectedVersion: number; nowMs?: number }
): Promise<{ stakeholder: StakeholderDto }> {
  assertStakeholderRole(scope);
  const id = stakeholderId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const expectedVersion = assertExpectedVersion(
    meta.expectedVersion,
    scope.requestId
  );

  const current = await getScopedStakeholderById(scope, id);
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (current.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const db = scope.bindings.db;
  const nowMs = meta.nowMs ?? Date.now();

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE workspace_stakeholders
           SET archived_at = ?,
               updated_at = ?,
               version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(STAKEHOLDER_STAFF_ROLES)}`
        )
        .bind(
          nowMs,
          nowMs,
          scope.workspaceId,
          id,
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
        action: "stakeholder.archive",
        entityType: "stakeholder",
        entityId: id,
        diff: { archivedAt: nowMs },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  const archived = await getScopedStakeholderById(scope, id);
  return { stakeholder: archived };
}

export async function assertActiveStakeholderInWorkspace(
  scope: Scope,
  stakeholderId: string
): Promise<{ id: string; name: string }> {
  let row: { id: string; name: string; archived_at: number | null } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id, name, archived_at
         FROM workspace_stakeholders
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, stakeholderId)
      .first<{ id: string; name: string; archived_at: number | null }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row || row.archived_at !== null) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Stakeholder must be an active record in this workspace"
    );
  }
  return { id: row.id, name: row.name };
}
