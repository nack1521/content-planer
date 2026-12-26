import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  buildInvariantGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import {
  CONTENT_PLANNER_SORT_ALLOWLIST,
  createScopedContentItem,
  getScopedContentDetail,
} from "@/lib/v1/dal/content";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import { createScopedJob } from "@/lib/v1/dal/jobs";
import {
  listReauthorizedFavourites,
  V1_PLATFORMS,
  type ReauthorizedFavouriteDto,
  type V1Platform,
} from "@/lib/v1/dal/preferences";
import { assertActiveParentInWorkspace } from "@/lib/v1/dal/query";
import {
  assertValidScope,
  MODULE_KEYS,
  type ModuleKey,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import { createScopedTask, TASK_SORT_ALLOWLIST } from "@/lib/v1/dal/tasks";
import {
  assertEnumValue,
  assertExpectedVersion,
  assertHashtagsArray,
  assertNoUnknownKeys,
  assertOptionalEnumValue,
  assertOptionalText,
  assertPlatformsArray,
  assertRequiredText,
  CONTENT_FORMATS,
  CONTENT_GOALS,
  CONTENT_STATUSES,
  CONTENT_TYPES,
  MEDIA_KINDS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TASK_TYPES,
} from "@/lib/v1/dal/validation";

export const SAVED_VIEW_TYPES = ["table", "card", "kanban", "calendar"] as const;
export type SavedViewType = (typeof SAVED_VIEW_TYPES)[number];

export const SAVED_VIEW_VISIBILITIES = ["private", "workspace"] as const;
export type SavedViewVisibility = (typeof SAVED_VIEW_VISIBILITIES)[number];

export const TEMPLATE_MODULES = ["content", "task", "job"] as const;
export type TemplateModuleKey = (typeof TEMPLATE_MODULES)[number];

export const TEMPLATE_AUDIENCES = [
  "creator",
  "manager",
  "kol",
  "secretary",
] as const;
export type TemplateAudience = (typeof TEMPLATE_AUDIENCES)[number];

const SHARED_WRITE_ROLES: readonly WorkspaceRole[] = ["owner", "manager"];
const ALL_ACTIVE_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
  "kol",
  "viewer",
];

const KOL_RESTRICTED_MODULES = new Set<ModuleKey>([
  "ideas",
  "expenses",
  "finance",
]);
const VIEWER_RESTRICTED_MODULES = new Set<ModuleKey>(["expenses", "finance"]);

const MODULE_COLUMN_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  planner: ["code", "title", "status", "platforms", "pillar", "publishDate", "format", "goal"],
  tasks: ["title", "status", "priority", "taskType", "dueDate", "content", "assignedTo"],
  calendar: ["publishDate", "title", "status", "platforms"],
  ideas: ["title", "platforms", "pillar", "format", "goal"],
  summary: ["title", "status", "publishDate"],
  jobs: ["code", "title", "brand", "status", "deadlineDate"],
  items: ["code", "name", "brand", "status"],
  expenses: ["payee", "category", "status"],
  finance: ["dueDate"],
};

const MODULE_SORT_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  planner: Object.keys(CONTENT_PLANNER_SORT_ALLOWLIST),
  tasks: Object.keys(TASK_SORT_ALLOWLIST),
  calendar: ["publish_date", "title", "status"],
  ideas: ["created_at", "updated_at", "title"],
  summary: ["created_at", "publish_date"],
  jobs: ["created_at", "deadline_date", "status", "title"],
  items: ["name", "status"],
  expenses: ["created_at", "status"],
  finance: ["due_date"],
};

const SAVED_VIEW_CONFIG_KEYS = new Set([
  "search",
  "status",
  "platform",
  "pillarId",
  "format",
  "goal",
  "priority",
  "taskType",
  "archived",
  "sortField",
  "sortDirection",
  "columns",
]);

const SQL_INJECTION_SIGNAL =
  /(\bSELECT\b|\bUNION\b|\bDROP\b|\bDELETE\b|\bINSERT\b|\bUPDATE\b|--|;\s*\w)/i;

export interface SavedViewConfigDto {
  search?: string;
  status?: string;
  platform?: V1Platform;
  pillarId?: string;
  format?: string;
  goal?: string;
  priority?: string;
  taskType?: string;
  archived?: "active" | "archived" | "all";
  sortField?: string;
  sortDirection?: "asc" | "desc";
  columns?: string[];
}

export interface SavedViewDto {
  id: string;
  workspaceId: string;
  moduleKey: ModuleKey;
  ownerUserId: string | null;
  visibility: SavedViewVisibility;
  name: string;
  viewType: SavedViewType;
  config: SavedViewConfigDto;
  version: number;
}

interface RawSavedViewRow {
  id: string;
  workspace_id: string;
  module_key: ModuleKey;
  owner_user_id: string | null;
  visibility: SavedViewVisibility;
  name: string;
  view_type: SavedViewType;
  config_json: string;
  archived_at: number | null;
  version: number;
}

function projectSavedView(row: RawSavedViewRow): SavedViewDto {
  let config: SavedViewConfigDto = {};
  try {
    const parsed = JSON.parse(row.config_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      config = parsed as SavedViewConfigDto;
    }
  } catch {
    config = {};
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    moduleKey: row.module_key,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    viewType: row.view_type,
    config,
    version: row.version,
  };
}

function assertModuleReadableByScope(scope: Scope, moduleKey: ModuleKey): void {
  if (scope.role === "kol" && KOL_RESTRICTED_MODULES.has(moduleKey)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (scope.role === "viewer" && VIEWER_RESTRICTED_MODULES.has(moduleKey)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

/**
 * Strictly validates saved_views.config_json against static module allowlists (SEC09).
 * Rejects embedded SQL, disallowed columns/sorts, or cross-tenant pillarId with 422.
 */
export async function validateSavedViewConfig(
  scope: Scope,
  moduleKey: ModuleKey,
  rawConfig: unknown
): Promise<SavedViewConfigDto> {
  if (rawConfig === undefined || rawConfig === null) {
    return {};
  }
  if (typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "config must be an object");
  }
  const serialized = JSON.stringify(rawConfig);
  if (serialized.length > 4096) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "config exceeds max size");
  }

  assertNoForbiddenFields(rawConfig, scope.requestId, [
    "sql",
    "where",
    "orderBy",
    "order_by",
    "rawSql",
    "raw_sql",
    "query",
    "filterSql",
    "filter_sql",
  ]);
  const obj = rawConfig as Record<string, unknown>;
  assertNoUnknownKeys(obj, SAVED_VIEW_CONFIG_KEYS, scope.requestId);

  const sanitized: SavedViewConfigDto = {};

  if (obj.search !== undefined && obj.search !== null && obj.search !== "") {
    const search = assertRequiredText(obj.search, 100, scope.requestId, "config.search");
    if (SQL_INJECTION_SIGNAL.test(search)) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Disallowed search pattern");
    }
    sanitized.search = search;
  }

  if (obj.status !== undefined && obj.status !== null && obj.status !== "") {
    const allowedStatuses =
      moduleKey === "tasks" ? TASK_STATUSES : CONTENT_STATUSES;
    sanitized.status = assertEnumValue(
      obj.status,
      allowedStatuses,
      scope.requestId,
      "config.status"
    );
  }

  if (obj.platform !== undefined && obj.platform !== null && obj.platform !== "") {
    sanitized.platform = assertEnumValue(
      obj.platform,
      V1_PLATFORMS,
      scope.requestId,
      "config.platform"
    );
  }

  if (obj.pillarId !== undefined && obj.pillarId !== null && obj.pillarId !== "") {
    const pillarId = assertRequiredText(obj.pillarId, 64, scope.requestId, "config.pillarId");
    // SEC09: reject foreign-tenant or nonexistent pillarId with 422.
    try {
      await assertActiveParentInWorkspace(scope, "content_pillars", pillarId);
    } catch {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid pillarId in view config");
    }
    sanitized.pillarId = pillarId;
  }

  if (obj.format !== undefined && obj.format !== null && obj.format !== "") {
    sanitized.format = assertEnumValue(
      obj.format,
      CONTENT_FORMATS,
      scope.requestId,
      "config.format"
    );
  }

  if (obj.goal !== undefined && obj.goal !== null && obj.goal !== "") {
    sanitized.goal = assertEnumValue(
      obj.goal,
      CONTENT_GOALS,
      scope.requestId,
      "config.goal"
    );
  }

  if (obj.priority !== undefined && obj.priority !== null && obj.priority !== "") {
    sanitized.priority = assertEnumValue(
      obj.priority,
      TASK_PRIORITIES,
      scope.requestId,
      "config.priority"
    );
  }

  if (obj.taskType !== undefined && obj.taskType !== null && obj.taskType !== "") {
    sanitized.taskType = assertEnumValue(
      obj.taskType,
      TASK_TYPES,
      scope.requestId,
      "config.taskType"
    );
  }

  if (obj.archived !== undefined && obj.archived !== null && obj.archived !== "") {
    sanitized.archived = assertEnumValue(
      obj.archived,
      ["active", "archived", "all"] as const,
      scope.requestId,
      "config.archived"
    );
  }

  if (obj.sortField !== undefined && obj.sortField !== null && obj.sortField !== "") {
    const allowedSorts = MODULE_SORT_ALLOWLIST[moduleKey] ?? [];
    if (typeof obj.sortField !== "string" || !allowedSorts.includes(obj.sortField)) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Disallowed sortField in view config");
    }
    sanitized.sortField = obj.sortField;
  }

  if (
    obj.sortDirection !== undefined &&
    obj.sortDirection !== null &&
    obj.sortDirection !== ""
  ) {
    sanitized.sortDirection = assertEnumValue(
      obj.sortDirection,
      ["asc", "desc"] as const,
      scope.requestId,
      "config.sortDirection"
    );
  }

  if (obj.columns !== undefined && obj.columns !== null) {
    if (!Array.isArray(obj.columns) || obj.columns.length > 20) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid columns list");
    }
    const allowedCols = new Set(MODULE_COLUMN_ALLOWLIST[moduleKey] ?? []);
    const cleanCols: string[] = [];
    for (const col of obj.columns) {
      if (typeof col !== "string" || !allowedCols.has(col)) {
        throw new DalError(422, "INVALID_INPUT", scope.requestId, "Disallowed column in view config");
      }
      if (!cleanCols.includes(col)) {
        cleanCols.push(col);
      }
    }
    sanitized.columns = cleanCols;
  }

  return sanitized;
}

export async function listScopedSavedViews(
  scope: Scope,
  params?: { moduleKey?: ModuleKey }
): Promise<SavedViewDto[]> {
  assertValidScope(scope);
  const whereParts = [
    "sv.workspace_id = ?",
    "sv.archived_at IS NULL",
    "(sv.visibility = 'workspace' OR (sv.visibility = 'private' AND sv.owner_user_id = ?))",
    "EXISTS (SELECT 1 FROM workspace_modules wm WHERE wm.workspace_id = sv.workspace_id AND wm.module_key = sv.module_key AND wm.enabled = 1)",
  ];
  const bindings: unknown[] = [scope.workspaceId, scope.userId];

  if (params?.moduleKey) {
    assertModuleReadableByScope(scope, params.moduleKey);
    whereParts.push("sv.module_key = ?");
    bindings.push(params.moduleKey);
  }

  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT sv.id, sv.workspace_id, sv.module_key, sv.owner_user_id,
                sv.visibility, sv.name, sv.view_type, sv.config_json,
                sv.archived_at, sv.version
         FROM saved_views sv
         WHERE ${whereParts.join(" AND ")}
         ORDER BY sv.visibility ASC, sv.name ASC, sv.id ASC
         LIMIT 100`
      )
      .bind(...bindings)
      .all<RawSavedViewRow>();

    return (res.results ?? [])
      .filter((row) => {
        if (scope.role === "kol" && KOL_RESTRICTED_MODULES.has(row.module_key)) {
          return false;
        }
        if (scope.role === "viewer" && VIEWER_RESTRICTED_MODULES.has(row.module_key)) {
          return false;
        }
        return true;
      })
      .map(projectSavedView);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function getScopedSavedView(
  scope: Scope,
  viewId: string
): Promise<SavedViewDto> {
  assertValidScope(scope);
  const id = viewId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let row: RawSavedViewRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT sv.id, sv.workspace_id, sv.module_key, sv.owner_user_id,
                sv.visibility, sv.name, sv.view_type, sv.config_json,
                sv.archived_at, sv.version
         FROM saved_views sv
         WHERE sv.workspace_id = ? AND sv.id = ? AND sv.archived_at IS NULL
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawSavedViewRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  // SEC09: Private view owned by another user returns identical 404 NOT_FOUND.
  if (
    !row ||
    (row.visibility === "private" && row.owner_user_id !== scope.userId)
  ) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (scope.role === "kol" && KOL_RESTRICTED_MODULES.has(row.module_key)) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (scope.role === "viewer" && VIEWER_RESTRICTED_MODULES.has(row.module_key)) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  return projectSavedView(row);
}

export async function createScopedSavedView(
  scope: Scope,
  rawBody: unknown,
  nowMs = Date.now()
): Promise<SavedViewDto> {
  assertValidScope(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "owner_user_id",
    "ownerUserId",
    "version",
    "archived_at",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["moduleKey", "visibility", "name", "viewType", "config"]),
    scope.requestId
  );

  const moduleKey = assertEnumValue(
    body.moduleKey,
    MODULE_KEYS,
    scope.requestId,
    "moduleKey"
  );
  assertModuleReadableByScope(scope, moduleKey);

  const visibility = assertEnumValue(
    body.visibility ?? "private",
    SAVED_VIEW_VISIBILITIES,
    scope.requestId,
    "visibility"
  );
  if (visibility === "workspace" && !SHARED_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

  const name = assertRequiredText(body.name, 80, scope.requestId, "name");
  const viewType = assertEnumValue(
    body.viewType,
    SAVED_VIEW_TYPES,
    scope.requestId,
    "viewType"
  );
  const config = await validateSavedViewConfig(scope, moduleKey, body.config);

  const id = randomUUID();
  const ownerUserId = visibility === "private" ? scope.userId : null;
  const writeRoles =
    visibility === "workspace" ? SHARED_WRITE_ROLES : ALL_ACTIVE_ROLES;
  const db = scope.bindings.db;

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `INSERT INTO saved_views (
             id, workspace_id, module_key, owner_user_id, visibility,
             name, view_type, config_json, created_by, created_at, updated_at, version
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(writeRoles)}
             AND EXISTS (SELECT 1 FROM workspace_modules WHERE workspace_id = ? AND module_key = ? AND enabled = 1)`
        )
        .bind(
          id,
          scope.workspaceId,
          moduleKey,
          ownerUserId,
          visibility,
          name,
          viewType,
          JSON.stringify(config),
          scope.userId,
          nowMs,
          nowMs,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId,
          scope.workspaceId,
          moduleKey
        ),
      buildBatchGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "saved_view.create",
        entityType: "saved_view",
        entityId: id,
        diff: { moduleKey, visibility, name, viewType },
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
    moduleKey,
    ownerUserId,
    visibility,
    name,
    viewType,
    config,
    version: 1,
  };
}

export async function updateScopedSavedView(
  scope: Scope,
  viewId: string,
  rawBody: unknown,
  nowMs = Date.now()
): Promise<SavedViewDto> {
  assertValidScope(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "owner_user_id",
    "ownerUserId",
    "version",
    "archived_at",
    "visibility",
    "moduleKey",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["name", "viewType", "config", "expectedVersion"]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const current = await getScopedSavedView(scope, viewId);

  if (
    current.visibility === "workspace" &&
    !SHARED_WRITE_ROLES.includes(scope.role)
  ) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (
    current.visibility === "private" &&
    current.ownerUserId !== scope.userId
  ) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nextName =
    body.name !== undefined
      ? assertRequiredText(body.name, 80, scope.requestId, "name")
      : current.name;
  const nextViewType =
    body.viewType !== undefined
      ? assertEnumValue(body.viewType, SAVED_VIEW_TYPES, scope.requestId, "viewType")
      : current.viewType;
  const nextConfig =
    body.config !== undefined
      ? await validateSavedViewConfig(scope, current.moduleKey, body.config)
      : current.config;

  const writeRoles =
    current.visibility === "workspace" ? SHARED_WRITE_ROLES : ALL_ACTIVE_ROLES;
  const ownerGuard =
    current.visibility === "private" ? " AND owner_user_id = ?" : "";
  const bindings: unknown[] = [
    nextName,
    nextViewType,
    JSON.stringify(nextConfig),
    nowMs,
    scope.workspaceId,
    current.id,
    expectedVersion,
    scope.workspaceId,
    scope.workspaceId,
    scope.userId,
  ];
  if (current.visibility === "private") {
    bindings.push(scope.userId);
  }

  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE saved_views
           SET name = ?, view_type = ?, config_json = ?,
               updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(writeRoles)}${ownerGuard}`
        )
        .bind(...bindings),
      buildBatchGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "saved_view.update",
        entityType: "saved_view",
        entityId: current.id,
        diff: { name: nextName, viewType: nextViewType, version: expectedVersion + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return {
    ...current,
    name: nextName,
    viewType: nextViewType,
    config: nextConfig,
    version: expectedVersion + 1,
  };
}

export async function archiveScopedSavedView(
  scope: Scope,
  viewId: string,
  expectedVersion: number,
  nowMs = Date.now()
): Promise<{ id: string; archivedAt: number; version: number }> {
  assertValidScope(scope);
  const ver = assertExpectedVersion(expectedVersion, scope.requestId);
  const current = await getScopedSavedView(scope, viewId);

  if (
    current.visibility === "workspace" &&
    !SHARED_WRITE_ROLES.includes(scope.role)
  ) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const writeRoles =
    current.visibility === "workspace" ? SHARED_WRITE_ROLES : ALL_ACTIVE_ROLES;
  const ownerGuard =
    current.visibility === "private" ? " AND owner_user_id = ?" : "";
  const bindings: unknown[] = [
    nowMs,
    nowMs,
    scope.workspaceId,
    current.id,
    ver,
    scope.workspaceId,
    scope.workspaceId,
    scope.userId,
  ];
  if (current.visibility === "private") {
    bindings.push(scope.userId);
  }

  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE saved_views
           SET archived_at = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(writeRoles)}${ownerGuard}`
        )
        .bind(...bindings),
      buildBatchGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "saved_view.archive",
        entityType: "saved_view",
        entityId: current.id,
        diff: { archivedAt: nowMs, version: ver + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return { id: current.id, archivedAt: nowMs, version: ver + 1 };
}

/**
 * Adds, removes, or reorders user favourites inside the workspace after validating
 * target authorization at write time (SEC02 / SEC05 / SEC09).
 */
export async function mutateScopedFavourite(
  scope: Scope,
  rawBody: unknown,
  nowMs = Date.now()
): Promise<ReauthorizedFavouriteDto[]> {
  assertValidScope(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  assertNoForbiddenFields(rawBody, scope.requestId);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["action", "targetType", "targetId", "order"]),
    scope.requestId
  );

  const action = assertEnumValue(
    body.action,
    ["add", "remove", "reorder"] as const,
    scope.requestId,
    "action"
  );
  const db = scope.bindings.db;

  if (action === "reorder") {
    if (!Array.isArray(body.order) || body.order.length > 50) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid order array");
    }
    const statements: D1PreparedStatement[] = [
      buildInvariantGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        conditionSql: `${ACTIVE_WORKSPACE_EXISTS_SQL} AND ${buildActiveMemberWithRolesSql(ALL_ACTIVE_ROLES)}`,
        conditionBindings: [scope.workspaceId, scope.workspaceId, scope.userId],
        nowMs,
      }),
    ];
    for (let i = 0; i < body.order.length; i += 1) {
      const entry = body.order[i] as Record<string, unknown>;
      if (!entry || typeof entry !== "object") {
        throw new DalError(422, "INVALID_INPUT", scope.requestId);
      }
      const targetType = assertEnumValue(
        entry.targetType,
        ["view", "content", "job"] as const,
        scope.requestId,
        "targetType"
      );
      const targetId = assertRequiredText(entry.targetId, 64, scope.requestId, "targetId");
      statements.push(
        db
          .prepare(
            `UPDATE favourites
             SET sort_order = ?
             WHERE workspace_id = ? AND user_id = ? AND target_type = ? AND target_id = ?`
          )
          .bind(i, scope.workspaceId, scope.userId, targetType, targetId)
      );
    }
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 404,
      onGuardFailCode: "NOT_FOUND",
    });
    return listReauthorizedFavourites(scope);
  }

  const targetType = assertEnumValue(
    body.targetType,
    ["view", "content"] as const,
    scope.requestId,
    "targetType"
  );
  const targetId = assertRequiredText(body.targetId, 64, scope.requestId, "targetId");

  if (action === "remove") {
    await executeGuardedBatch(
      scope,
      [
        buildInvariantGuardStatement(db, {
          workspaceId: scope.workspaceId,
          requestId: scope.requestId,
          conditionSql: `${ACTIVE_WORKSPACE_EXISTS_SQL} AND ${buildActiveMemberWithRolesSql(ALL_ACTIVE_ROLES)}`,
          conditionBindings: [scope.workspaceId, scope.workspaceId, scope.userId],
          nowMs,
        }),
        db
          .prepare(
            `DELETE FROM favourites
             WHERE workspace_id = ? AND user_id = ? AND target_type = ? AND target_id = ?`
          )
          .bind(scope.workspaceId, scope.userId, targetType, targetId),
      ],
      { onGuardFailStatus: 404, onGuardFailCode: "NOT_FOUND" }
    );
    return listReauthorizedFavourites(scope);
  }

  // Validate target visibility before writing favourite.
  if (targetType === "view") {
    await getScopedSavedView(scope, targetId);
  } else {
    const detail = await getScopedContentDetail(scope, targetId);
    if (detail.item.archivedAt !== null) {
      throw new DalError(404, "NOT_FOUND", scope.requestId);
    }
  }

  await executeGuardedBatch(
    scope,
    [
      buildInvariantGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        conditionSql: `${ACTIVE_WORKSPACE_EXISTS_SQL} AND ${buildActiveMemberWithRolesSql(ALL_ACTIVE_ROLES)}`,
        conditionBindings: [scope.workspaceId, scope.workspaceId, scope.userId],
        nowMs,
      }),
      db
        .prepare(
          `INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order)
           VALUES (
             ?, ?, ?, ?,
             COALESCE((SELECT MAX(sort_order) + 1 FROM favourites WHERE workspace_id = ? AND user_id = ?), 0)
           )
           ON CONFLICT(workspace_id, user_id, target_type, target_id) DO NOTHING`
        )
        .bind(
          scope.workspaceId,
          scope.userId,
          targetType,
          targetId,
          scope.workspaceId,
          scope.userId
        ),
    ],
    { onGuardFailStatus: 404, onGuardFailCode: "NOT_FOUND" }
  );

  return listReauthorizedFavourites(scope);
}

// =============================================================================
// Templates (§4.5 / SEC06 / SEC09)
// =============================================================================

export interface TemplateDto {
  id: string;
  workspaceId: string;
  moduleKey: TemplateModuleKey;
  audience: TemplateAudience;
  name: string;
  defaults: Record<string, unknown>;
  version: number;
}

interface RawTemplateRow {
  id: string;
  workspace_id: string;
  module_key: TemplateModuleKey;
  audience: TemplateAudience;
  name: string;
  defaults_json: string;
  archived_at: number | null;
  version: number;
}

const CONTENT_TEMPLATE_DEFAULT_KEYS = new Set([
  "titlePrefix",
  "objective",
  "platforms",
  "format",
  "goal",
  "contentType",
  "mediaKind",
  "pillarId",
  "hook",
  "productionDetail",
  "caption",
  "cta",
  "hashtags",
  "notes",
]);

const TASK_TEMPLATE_DEFAULT_KEYS = new Set([
  "titlePrefix",
  "priority",
  "taskType",
  "description",
]);

const JOB_TEMPLATE_DEFAULT_KEYS = new Set([
  "titlePrefix",
  "mode",
  "clipCount",
  "postCount",
  "terms",
]);

const TEMPLATE_EXTRA_FORBIDDEN = [
  "id",
  "code",
  "status",
  "version",
  "archived_at",
  "archivedAt",
  "assigned_to",
  "assignedTo",
  "job_id",
  "jobId",
  "fee_satang",
  "feeSatang",
  "budget_satang",
  "budgetSatang",
  "amount_satang",
  "amountSatang",
  "commission_income_satang",
  "commissionIncomeSatang",
  "publish_at",
  "publishAt",
  "publish_date",
  "publishDate",
  "review_decision",
  "reviewDecision",
];

function projectTemplate(row: RawTemplateRow): TemplateDto {
  let defaults: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.defaults_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      defaults = parsed as Record<string, unknown>;
    }
  } catch {
    defaults = {};
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    moduleKey: row.module_key,
    audience: row.audience,
    name: row.name,
    defaults,
    version: row.version,
  };
}

export async function validateTemplateDefaults(
  scope: Scope,
  moduleKey: TemplateModuleKey,
  rawDefaults: unknown
): Promise<Record<string, unknown>> {
  if (rawDefaults === undefined || rawDefaults === null) {
    return {};
  }
  if (typeof rawDefaults !== "object" || Array.isArray(rawDefaults)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "defaults must be an object");
  }
  if (JSON.stringify(rawDefaults).length > 8192) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "defaults exceeds max size");
  }

  assertNoForbiddenFields(rawDefaults, scope.requestId, TEMPLATE_EXTRA_FORBIDDEN);
  const obj = rawDefaults as Record<string, unknown>;

  if (moduleKey === "content") {
    assertNoUnknownKeys(obj, CONTENT_TEMPLATE_DEFAULT_KEYS, scope.requestId);
    const out: Record<string, unknown> = {};
    if (obj.titlePrefix !== undefined) {
      const tp = assertOptionalText(obj.titlePrefix, 80, scope.requestId, "titlePrefix");
      if (tp) out.titlePrefix = tp;
    }
    if (obj.objective !== undefined) {
      const v = assertOptionalText(obj.objective, 500, scope.requestId, "objective");
      if (v) out.objective = v;
    }
    if (obj.platforms !== undefined) {
      out.platforms = assertPlatformsArray(obj.platforms, scope.requestId);
    }
    if (obj.format !== undefined) {
      const v = assertOptionalEnumValue(obj.format, CONTENT_FORMATS, scope.requestId, "format");
      if (v) out.format = v;
    }
    if (obj.goal !== undefined) {
      const v = assertOptionalEnumValue(obj.goal, CONTENT_GOALS, scope.requestId, "goal");
      if (v) out.goal = v;
    }
    if (obj.contentType !== undefined) {
      out.contentType = assertEnumValue(obj.contentType, CONTENT_TYPES, scope.requestId, "contentType");
    }
    if (obj.mediaKind !== undefined) {
      out.mediaKind = assertEnumValue(obj.mediaKind, MEDIA_KINDS, scope.requestId, "mediaKind");
    }
    if (obj.pillarId !== undefined && obj.pillarId !== null && obj.pillarId !== "") {
      const pillarId = assertRequiredText(obj.pillarId, 64, scope.requestId, "pillarId");
      try {
        await assertActiveParentInWorkspace(scope, "content_pillars", pillarId);
      } catch {
        throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid pillarId in template");
      }
      out.pillarId = pillarId;
    }
    if (obj.hook !== undefined) {
      const v = assertOptionalText(obj.hook, 2000, scope.requestId, "hook");
      if (v) out.hook = v;
    }
    if (obj.productionDetail !== undefined) {
      const v = assertOptionalText(obj.productionDetail, 4000, scope.requestId, "productionDetail");
      if (v) out.productionDetail = v;
    }
    if (obj.caption !== undefined) {
      const v = assertOptionalText(obj.caption, 4000, scope.requestId, "caption");
      if (v) out.caption = v;
    }
    if (obj.cta !== undefined) {
      const v = assertOptionalText(obj.cta, 500, scope.requestId, "cta");
      if (v) out.cta = v;
    }
    if (obj.hashtags !== undefined) {
      out.hashtags = assertHashtagsArray(obj.hashtags, scope.requestId);
    }
    if (obj.notes !== undefined) {
      const v = assertOptionalText(obj.notes, 4000, scope.requestId, "notes");
      if (v) out.notes = v;
    }
    return out;
  }

  if (moduleKey === "task") {
    assertNoUnknownKeys(obj, TASK_TEMPLATE_DEFAULT_KEYS, scope.requestId);
    const out: Record<string, unknown> = {};
    if (obj.titlePrefix !== undefined) {
      const v = assertOptionalText(obj.titlePrefix, 80, scope.requestId, "titlePrefix");
      if (v) out.titlePrefix = v;
    }
    if (obj.priority !== undefined) {
      const v = assertOptionalEnumValue(obj.priority, TASK_PRIORITIES, scope.requestId, "priority");
      if (v) out.priority = v;
    }
    if (obj.taskType !== undefined) {
      const v = assertOptionalEnumValue(obj.taskType, TASK_TYPES, scope.requestId, "taskType");
      if (v) out.taskType = v;
    }
    if (obj.description !== undefined) {
      const v = assertOptionalText(obj.description, 4000, scope.requestId, "description");
      if (v) out.description = v;
    }
    return out;
  }

  assertNoUnknownKeys(obj, JOB_TEMPLATE_DEFAULT_KEYS, scope.requestId);
  const out: Record<string, unknown> = {};
  if (obj.titlePrefix !== undefined) {
    const v = assertOptionalText(obj.titlePrefix, 80, scope.requestId, "titlePrefix");
    if (v) out.titlePrefix = v;
  }
  if (obj.mode !== undefined) {
    out.mode = assertEnumValue(obj.mode, ["online", "offline"] as const, scope.requestId, "mode");
  }
  if (obj.clipCount !== undefined) {
    if (typeof obj.clipCount !== "number" || !Number.isInteger(obj.clipCount) || obj.clipCount < 0) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid clipCount");
    }
    out.clipCount = obj.clipCount;
  }
  if (obj.postCount !== undefined) {
    if (typeof obj.postCount !== "number" || !Number.isInteger(obj.postCount) || obj.postCount < 0) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid postCount");
    }
    out.postCount = obj.postCount;
  }
  if (obj.terms !== undefined) {
    const v = assertOptionalText(obj.terms, 2000, scope.requestId, "terms");
    if (v) out.terms = v;
  }
  return out;
}

export async function listScopedTemplates(
  scope: Scope,
  params?: { moduleKey?: TemplateModuleKey; audience?: TemplateAudience }
): Promise<TemplateDto[]> {
  assertValidScope(scope);
  const whereParts = ["workspace_id = ?", "archived_at IS NULL"];
  const bindings: unknown[] = [scope.workspaceId];

  if (params?.moduleKey) {
    whereParts.push("module_key = ?");
    bindings.push(
      assertEnumValue(params.moduleKey, TEMPLATE_MODULES, scope.requestId, "moduleKey")
    );
  }
  if (params?.audience) {
    whereParts.push("audience = ?");
    bindings.push(
      assertEnumValue(params.audience, TEMPLATE_AUDIENCES, scope.requestId, "audience")
    );
  }

  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT id, workspace_id, module_key, audience, name, defaults_json, archived_at, version
         FROM templates
         WHERE ${whereParts.join(" AND ")}
         ORDER BY module_key ASC, name ASC, id ASC
         LIMIT 100`
      )
      .bind(...bindings)
      .all<RawTemplateRow>();
    return (res.results ?? []).map(projectTemplate);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function createScopedTemplate(
  scope: Scope,
  rawBody: unknown,
  nowMs = Date.now()
): Promise<TemplateDto> {
  assertValidScope(scope);
  if (!SHARED_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }
  assertNoForbiddenFields(rawBody, scope.requestId, ["id", "version", "archived_at"]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["moduleKey", "audience", "name", "defaults"]),
    scope.requestId
  );

  const moduleKey = assertEnumValue(
    body.moduleKey,
    TEMPLATE_MODULES,
    scope.requestId,
    "moduleKey"
  );
  const audience = assertEnumValue(
    body.audience ?? "creator",
    TEMPLATE_AUDIENCES,
    scope.requestId,
    "audience"
  );
  const name = assertRequiredText(body.name, 100, scope.requestId, "name");
  const defaults = await validateTemplateDefaults(scope, moduleKey, body.defaults);

  const id = randomUUID();
  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `INSERT INTO templates (
             id, workspace_id, module_key, audience, name, defaults_json,
             created_by, created_at, updated_at, version
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(SHARED_WRITE_ROLES)}`
        )
        .bind(
          id,
          scope.workspaceId,
          moduleKey,
          audience,
          name,
          JSON.stringify(defaults),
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
        action: "template.create",
        entityType: "template",
        entityId: id,
        diff: { moduleKey, audience, name },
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
    moduleKey,
    audience,
    name,
    defaults,
    version: 1,
  };
}

export async function archiveScopedTemplate(
  scope: Scope,
  templateId: string,
  expectedVersion: number,
  nowMs = Date.now()
): Promise<{ id: string; archivedAt: number; version: number }> {
  assertValidScope(scope);
  if (!SHARED_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = templateId.trim();
  const ver = assertExpectedVersion(expectedVersion, scope.requestId);
  const db = scope.bindings.db;

  let existing: { id: string } | null;
  try {
    existing = await db
      .prepare(
        `SELECT id FROM templates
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
          `UPDATE templates
           SET archived_at = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(SHARED_WRITE_ROLES)}`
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
        action: "template.archive",
        entityType: "template",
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

/**
 * Applies a workspace template by delegating directly to the standard Content or Task DAL,
 * guaranteeing identical permission, module, validation, and atomic counter checks (§4.5).
 */
export async function applyScopedTemplate(
  scope: Scope,
  templateId: string,
  rawOverrides: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
) {
  assertValidScope(scope);
  const id = templateId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let row: RawTemplateRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id, workspace_id, module_key, audience, name, defaults_json, archived_at, version
         FROM templates
         WHERE workspace_id = ? AND id = ? AND archived_at IS NULL
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawTemplateRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const template = projectTemplate(row);

  // SEC21: enforce target module enabled before applying template.
  const targetModule: ModuleKey =
    template.moduleKey === "content"
      ? "planner"
      : template.moduleKey === "task"
        ? "tasks"
        : "jobs";
  const modRow = await scope.bindings.db
    .prepare(
      `SELECT enabled FROM workspace_modules
       WHERE workspace_id = ? AND module_key = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, targetModule)
    .first<{ enabled: number }>();
  if (!modRow || modRow.enabled !== 1) {
    throw new DalError(404, "MODULE_DISABLED", scope.requestId);
  }

  const overrides =
    rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides)
      ? (rawOverrides as Record<string, unknown>)
      : {};

  // Re-validate stored defaults at apply time (defense in depth against tampered DB rows).
  const safeDefaults = await validateTemplateDefaults(
    scope,
    template.moduleKey,
    template.defaults
  );
  const titlePrefix =
    typeof safeDefaults.titlePrefix === "string" ? safeDefaults.titlePrefix : "";
  const restDefaults = { ...safeDefaults };
  delete restDefaults.titlePrefix;

  const rawTitle =
    typeof overrides.title === "string" && overrides.title.trim().length > 0
      ? overrides.title.trim()
      : titlePrefix
        ? `${titlePrefix} ${template.name}`.trim()
        : template.name;

  if (template.moduleKey === "content") {
    const merged = {
      ...restDefaults,
      ...overrides,
      title: rawTitle,
    };
    const created = await createScopedContentItem(scope, merged, meta);
    return { kind: "content" as const, ...created };
  }

  if (template.moduleKey === "task") {
    const merged = {
      ...restDefaults,
      ...overrides,
      title: rawTitle,
    };
    const created = await createScopedTask(scope, merged, meta);
    return { kind: "task" as const, ...created };
  }

  if (template.moduleKey === "job") {
    const merged = {
      ...restDefaults,
      ...overrides,
      title: rawTitle,
    };
    const created = await createScopedJob(scope, merged, meta);
    return { kind: "job" as const, ...created };
  }

  throw new DalError(422, "INVALID_INPUT", scope.requestId, "Unsupported template module");
}
