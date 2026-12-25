import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  buildInvariantGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import {
  assertValidScope,
  MODULE_KEYS,
  type ModuleKey,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import {
  assertEnumValue,
  assertExpectedVersion,
  assertNoUnknownKeys,
  assertRequiredText,
  PILLAR_COLOR_TOKENS,
  type PillarColorToken,
} from "@/lib/v1/dal/validation";

const PILLAR_WRITE_ROLES: readonly WorkspaceRole[] = ["owner", "manager"];

export interface ContentPillarDto {
  id: string;
  workspaceId: string;
  nameTh: string;
  nameEn: string;
  colorToken: PillarColorToken;
  sortOrder: number;
  archivedAt: number | null;
  version: number;
}

export interface WorkspaceMemberItemDto {
  userId: string;
  displayName: string;
  email: string;
  role: WorkspaceRole;
  joinedAt: number;
  version: number;
}

export interface PendingInviteItemDto {
  id: string;
  emailNormalized: string;
  role: "manager" | "secretary" | "kol" | "viewer";
  expiresAt: number;
  createdAt: number;
}

interface RawPillarRow {
  id: string;
  workspace_id: string;
  name_th: string;
  name_en: string;
  color_token: string;
  sort_order: number;
  archived_at: number | null;
  version: number;
}

function projectPillar(row: RawPillarRow): ContentPillarDto {
  const token = (PILLAR_COLOR_TOKENS as readonly string[]).includes(row.color_token)
    ? (row.color_token as PillarColorToken)
    : "neutral";
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    nameTh: row.name_th,
    nameEn: row.name_en,
    colorToken: token,
    sortOrder: row.sort_order,
    archivedAt: row.archived_at,
    version: row.version,
  };
}

/**
 * Enforces P0-P1-SPEC §4.2 workspace_modules dependency invariants:
 * - jobs requires planner
 * - calendar requires planner
 * - ideas requires planner
 * - finance requires planner AND expenses
 * Rejects inconsistent configurations with 422 INVALID_INPUT without deleting data.
 */
export function validateWorkspaceModuleDependencies(
  modules: Record<ModuleKey, boolean>,
  requestId: string
): void {
  if (modules.jobs && !modules.planner) {
    throw new DalError(422, "INVALID_INPUT", requestId, "jobs module requires planner");
  }
  if (modules.calendar && !modules.planner) {
    throw new DalError(422, "INVALID_INPUT", requestId, "calendar module requires planner");
  }
  if (modules.ideas && !modules.planner) {
    throw new DalError(422, "INVALID_INPUT", requestId, "ideas module requires planner");
  }
  if (modules.finance && (!modules.planner || !modules.expenses)) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "finance module requires planner and expenses"
    );
  }
}

export async function updateWorkspaceSettings(
  scope: Scope,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{
  workspace: { id: string; name: string; version: number };
  modules: Record<ModuleKey, boolean>;
}> {
  assertValidScope(scope);
  if (scope.role !== "owner") {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "kind",
    "state",
    "personal_user_id",
    "personalUserId",
    "timezone",
    "currency",
    "version",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["name", "expectedVersion", "modules"]),
    scope.requestId
  );

  if (body.name === undefined && body.modules === undefined) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "No workspace settings provided");
  }

  const db = scope.bindings.db;
  const nowMs = meta?.nowMs ?? Date.now();

  let wsRow: { id: string; name: string; version: number } | null;
  let modRows: Array<{ module_key: ModuleKey; enabled: number }>;
  try {
    const [wsRes, modsRes] = await Promise.all([
      db
        .prepare(
          `SELECT id, name, version
           FROM workspaces
           WHERE id = ? AND state = 'active'
           LIMIT 1`
        )
        .bind(scope.workspaceId)
        .first<{ id: string; name: string; version: number }>(),
      db
        .prepare(
          `SELECT module_key, enabled
           FROM workspace_modules
           WHERE workspace_id = ?`
        )
        .bind(scope.workspaceId)
        .all<{ module_key: ModuleKey; enabled: number }>(),
    ]);
    wsRow = wsRes;
    modRows = modsRes.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!wsRow) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const currentModules = {} as Record<ModuleKey, boolean>;
  for (const key of MODULE_KEYS) {
    currentModules[key] = false;
  }
  for (const row of modRows) {
    if (row.module_key in currentModules) {
      currentModules[row.module_key] = row.enabled === 1;
    }
  }

  const nextModules: Record<ModuleKey, boolean> = { ...currentModules };
  const changedModuleKeys: ModuleKey[] = [];

  if (body.modules !== undefined) {
    if (
      !body.modules ||
      typeof body.modules !== "object" ||
      Array.isArray(body.modules)
    ) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid modules map");
    }
    const modPatch = body.modules as Record<string, unknown>;
    const moduleKeySet = new Set<string>(MODULE_KEYS);
    for (const [key, val] of Object.entries(modPatch)) {
      if (!moduleKeySet.has(key)) {
        throw new DalError(
          422,
          "MASS_ASSIGNMENT_REJECTED",
          scope.requestId,
          `Unknown module key: ${key}`
        );
      }
      if (typeof val !== "boolean") {
        throw new DalError(422, "INVALID_INPUT", scope.requestId, "Module toggle must be boolean");
      }
      const mk = key as ModuleKey;
      if (nextModules[mk] !== val) {
        nextModules[mk] = val;
        changedModuleKeys.push(mk);
      }
    }
    validateWorkspaceModuleDependencies(nextModules, scope.requestId);
  }

  const nextName =
    body.name !== undefined
      ? assertRequiredText(body.name, 120, scope.requestId, "name")
      : wsRow.name;
  const expectedVersion =
    body.expectedVersion !== undefined
      ? assertExpectedVersion(body.expectedVersion, scope.requestId)
      : wsRow.version;

  const statements: D1PreparedStatement[] = [];
  let resultVersion = wsRow.version;

  if (body.name !== undefined || body.expectedVersion !== undefined) {
    statements.push(
      db
        .prepare(
          `UPDATE workspaces
           SET name = ?, updated_at = ?, version = version + 1
           WHERE id = ?
             AND state = 'active'
             AND version = ?
             AND ${buildActiveMemberWithRolesSql(["owner"])}`
        )
        .bind(
          nextName,
          nowMs,
          scope.workspaceId,
          expectedVersion,
          scope.workspaceId,
          scope.userId
        ),
      buildBatchGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      })
    );
    resultVersion = expectedVersion + 1;
  } else {
    statements.push(
      buildInvariantGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        conditionSql: `${ACTIVE_WORKSPACE_EXISTS_SQL} AND ${buildActiveMemberWithRolesSql(["owner"])}`,
        conditionBindings: [scope.workspaceId, scope.workspaceId, scope.userId],
        nowMs,
      })
    );
  }

  for (const mk of changedModuleKeys) {
    statements.push(
      db
        .prepare(
          `INSERT INTO workspace_modules (
             workspace_id, module_key, enabled, updated_by, created_at, updated_at, version
           )
           VALUES (?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT(workspace_id, module_key) DO UPDATE SET
             enabled = excluded.enabled,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at,
             version = workspace_modules.version + 1`
        )
        .bind(
          scope.workspaceId,
          mk,
          nextModules[mk] ? 1 : 0,
          scope.userId,
          nowMs,
          nowMs
        )
    );
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "workspace.settings.updated",
      entityType: "workspace",
      entityId: scope.workspaceId,
      diff: {
        name: nextName,
        changedModules: changedModuleKeys.reduce<Record<string, boolean>>((acc, mk) => {
          acc[mk] = nextModules[mk];
          return acc;
        }, {}),
      },
      occurredAt: nowMs,
    })
  );

  await executeGuardedBatch(scope, statements, {
    onGuardFailStatus: 409,
    onGuardFailCode: "VERSION_CONFLICT",
  });

  return {
    workspace: {
      id: scope.workspaceId,
      name: nextName,
      version: resultVersion,
    },
    modules: nextModules,
  };
}

export async function listScopedPillars(
  scope: Scope,
  options?: { includeArchived?: boolean }
): Promise<ContentPillarDto[]> {
  assertValidScope(scope);
  const where = options?.includeArchived
    ? "workspace_id = ?"
    : "workspace_id = ? AND archived_at IS NULL";
  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT id, workspace_id, name_th, name_en, color_token, sort_order, archived_at, version
         FROM content_pillars
         WHERE ${where}
         ORDER BY sort_order ASC, name_th ASC, id ASC
         LIMIT 100`
      )
      .bind(scope.workspaceId)
      .all<RawPillarRow>();
    return (res.results ?? []).map(projectPillar);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function createScopedPillar(
  scope: Scope,
  rawBody: unknown,
  nowMs = Date.now()
): Promise<ContentPillarDto> {
  assertValidScope(scope);
  if (!PILLAR_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  assertNoForbiddenFields(rawBody, scope.requestId, ["id", "version", "archived_at"]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["nameTh", "nameEn", "colorToken", "sortOrder"]),
    scope.requestId
  );

  const nameTh = assertRequiredText(body.nameTh, 80, scope.requestId, "nameTh");
  const nameEn = assertRequiredText(body.nameEn, 80, scope.requestId, "nameEn");
  const colorToken =
    body.colorToken === undefined
      ? "blue"
      : assertEnumValue(body.colorToken, PILLAR_COLOR_TOKENS, scope.requestId, "colorToken");
  const sortOrder =
    body.sortOrder === undefined
      ? 0
      : typeof body.sortOrder === "number" &&
          Number.isInteger(body.sortOrder) &&
          body.sortOrder >= 0 &&
          body.sortOrder <= 1000
        ? body.sortOrder
        : (() => {
            throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid sortOrder");
          })();

  const id = randomUUID();
  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `INSERT INTO content_pillars (
             id, workspace_id, name_th, name_en, color_token, sort_order,
             created_by, created_at, updated_at, version
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(PILLAR_WRITE_ROLES)}`
        )
        .bind(
          id,
          scope.workspaceId,
          nameTh,
          nameEn,
          colorToken,
          sortOrder,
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
        action: "pillar.create",
        entityType: "content_pillar",
        entityId: id,
        diff: { nameTh, nameEn, colorToken },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 403,
      onGuardFailCode: "FORBIDDEN",
    }
  );

  return {
    id,
    workspaceId: scope.workspaceId,
    nameTh,
    nameEn,
    colorToken,
    sortOrder,
    archivedAt: null,
    version: 1,
  };
}

export async function updateScopedPillar(
  scope: Scope,
  pillarId: string,
  rawBody: unknown,
  nowMs = Date.now()
): Promise<ContentPillarDto> {
  assertValidScope(scope);
  if (!PILLAR_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = pillarId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  assertNoForbiddenFields(rawBody, scope.requestId, ["id", "version", "archived_at"]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["nameTh", "nameEn", "colorToken", "sortOrder", "expectedVersion"]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const db = scope.bindings.db;

  let existing: RawPillarRow | null;
  try {
    existing = await db
      .prepare(
        `SELECT id, workspace_id, name_th, name_en, color_token, sort_order, archived_at, version
         FROM content_pillars
         WHERE workspace_id = ? AND id = ? AND archived_at IS NULL
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawPillarRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!existing) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nextNameTh =
    body.nameTh !== undefined
      ? assertRequiredText(body.nameTh, 80, scope.requestId, "nameTh")
      : existing.name_th;
  const nextNameEn =
    body.nameEn !== undefined
      ? assertRequiredText(body.nameEn, 80, scope.requestId, "nameEn")
      : existing.name_en;
  const nextColor =
    body.colorToken !== undefined
      ? assertEnumValue(body.colorToken, PILLAR_COLOR_TOKENS, scope.requestId, "colorToken")
      : ((PILLAR_COLOR_TOKENS as readonly string[]).includes(existing.color_token)
          ? (existing.color_token as PillarColorToken)
          : "neutral");
  const nextSort =
    body.sortOrder !== undefined
      ? typeof body.sortOrder === "number" &&
        Number.isInteger(body.sortOrder) &&
        body.sortOrder >= 0 &&
        body.sortOrder <= 1000
        ? body.sortOrder
        : (() => {
            throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid sortOrder");
          })()
      : existing.sort_order;

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE content_pillars
           SET name_th = ?, name_en = ?, color_token = ?, sort_order = ?,
               updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(PILLAR_WRITE_ROLES)}`
        )
        .bind(
          nextNameTh,
          nextNameEn,
          nextColor,
          nextSort,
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
        action: "pillar.update",
        entityType: "content_pillar",
        entityId: id,
        diff: { nameTh: nextNameTh, nameEn: nextNameEn, version: expectedVersion + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return {
    id,
    workspaceId: scope.workspaceId,
    nameTh: nextNameTh,
    nameEn: nextNameEn,
    colorToken: nextColor,
    sortOrder: nextSort,
    archivedAt: null,
    version: expectedVersion + 1,
  };
}

export async function archiveScopedPillar(
  scope: Scope,
  pillarId: string,
  expectedVersion: number,
  nowMs = Date.now()
): Promise<{ id: string; archivedAt: number; version: number }> {
  assertValidScope(scope);
  if (!PILLAR_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = pillarId.trim();
  const ver = assertExpectedVersion(expectedVersion, scope.requestId);
  const db = scope.bindings.db;

  let existing: { id: string } | null;
  try {
    existing = await db
      .prepare(
        `SELECT id FROM content_pillars
         WHERE workspace_id = ? AND id = ? AND archived_at IS NULL
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<{ id: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!existing) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE content_pillars
           SET archived_at = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(PILLAR_WRITE_ROLES)}`
        )
        .bind(
          nowMs,
          nowMs,
          scope.workspaceId,
          id,
          ver,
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
        action: "pillar.archive",
        entityType: "content_pillar",
        entityId: id,
        diff: { archivedAt: nowMs, version: ver + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return { id, archivedAt: nowMs, version: ver + 1 };
}

export async function listWorkspaceMembersAndInvites(
  scope: Scope
): Promise<{
  members: WorkspaceMemberItemDto[];
  pendingInvites: PendingInviteItemDto[];
}> {
  assertValidScope(scope);
  const db = scope.bindings.db;

  // KOL only sees self in member list to avoid disclosing other team KOLs (SEC05).
  const memberSql =
    scope.role === "kol"
      ? `SELECT wm.user_id, u.display_name, u.email_normalized, wm.role, wm.joined_at, wm.version
         FROM workspace_members wm
         INNER JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = ? AND wm.state = 'active' AND wm.user_id = ?
         LIMIT 1`
      : `SELECT wm.user_id, u.display_name, u.email_normalized, wm.role, wm.joined_at, wm.version
         FROM workspace_members wm
         INNER JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = ? AND wm.state = 'active'
         ORDER BY CASE wm.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 WHEN 'secretary' THEN 2 WHEN 'kol' THEN 3 ELSE 4 END, wm.joined_at ASC
         LIMIT 100`;
  const memberBindings =
    scope.role === "kol"
      ? [scope.workspaceId, scope.userId]
      : [scope.workspaceId];

  try {
    const membersRes = await db
      .prepare(memberSql)
      .bind(...memberBindings)
      .all<{
        user_id: string;
        display_name: string;
        email_normalized: string;
        role: WorkspaceRole;
        joined_at: number;
        version: number;
      }>();

    let pendingInvites: PendingInviteItemDto[] = [];
    if (scope.workspaceKind === "team" && scope.role === "owner") {
      const nowMs = Date.now();
      const invitesRes = await db
        .prepare(
          `SELECT id, email_normalized, role, expires_at, created_at
           FROM workspace_invites
           WHERE workspace_id = ?
             AND accepted_at IS NULL
             AND revoked_at IS NULL
             AND expires_at > ?
           ORDER BY created_at DESC
           LIMIT 50`
        )
        .bind(scope.workspaceId, nowMs)
        .all<{
          id: string;
          email_normalized: string;
          role: "manager" | "secretary" | "kol" | "viewer";
          expires_at: number;
          created_at: number;
        }>();
      pendingInvites = (invitesRes.results ?? []).map((inv) => ({
        id: inv.id,
        emailNormalized: inv.email_normalized,
        role: inv.role,
        expiresAt: inv.expires_at,
        createdAt: inv.created_at,
      }));
    }

    return {
      members: (membersRes.results ?? []).map((m) => ({
        userId: m.user_id,
        displayName: m.display_name,
        email: m.email_normalized,
        role: m.role,
        joinedAt: m.joined_at,
        version: m.version,
      })),
      pendingInvites,
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}
