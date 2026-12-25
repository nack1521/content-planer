import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_MEMBER_EXISTS_SQL,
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
  assertActiveParentInWorkspace,
  DEFAULT_PAGE_SIZE,
  normalizePageLimit,
  resolveSortSpec,
  type SortColumnSpec,
} from "@/lib/v1/dal/query";
import {
  assertValidScope,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import {
  assertEnumValue,
  assertExpectedVersion,
  assertNoUnknownKeys,
  assertOptionalEnumValue,
  assertOptionalText,
  assertRequiredText,
  assertValidOptionalDateOnly,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TASK_TYPES,
  type TaskPriority,
  type TaskStatus,
  type TaskType,
} from "@/lib/v1/dal/validation";

const TASK_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

const TASK_MUTATE_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
  "kol",
];

export const TASK_SORT_ALLOWLIST: Readonly<Record<string, SortColumnSpec>> = {
  due_date: { columnSql: "t.due_date", nullable: true },
  created_at: { columnSql: "t.created_at", nullable: false },
  updated_at: { columnSql: "t.updated_at", nullable: false },
  title: { columnSql: "t.title", nullable: false },
  status: { columnSql: "t.status", nullable: false },
  priority: { columnSql: "t.priority", nullable: true },
};

export interface ScopedTaskDto {
  id: string;
  workspaceId: string;
  contentId: string | null;
  contentCode: string | null;
  contentTitle: string | null;
  assignedTo: string | null;
  title: string;
  status: TaskStatus;
  dueDate: string | null;
  priority: TaskPriority | null;
  taskType: TaskType | null;
  description: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface TaskContentOptionDto {
  id: string;
  code: string;
  title: string;
  status: string;
}

export interface FilteredTaskListResult {
  items: ScopedTaskDto[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface TaskFilterParams {
  search?: string;
  status?: string;
  priority?: string;
  taskType?: string;
  contentId?: string;
  assignedTo?: string;
  dueFrom?: string;
  dueTo?: string;
  archived?: "active" | "archived" | "all";
  sortField?: string;
  sortDirection?: string;
  page?: number;
  limit?: number;
}

interface RawTaskJoinRow {
  id: string;
  workspace_id: string;
  content_id: string | null;
  content_code: string | null;
  content_title: string | null;
  assigned_to: string | null;
  title: string;
  status: TaskStatus;
  due_date: string | null;
  priority: TaskPriority | null;
  task_type: TaskType | null;
  description: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

const TASK_JOIN_SELECT_SQL = `
  t.id, t.workspace_id, t.content_id,
  c.code AS content_code, c.title AS content_title,
  t.assigned_to, t.title, t.status, t.due_date,
  t.priority, t.task_type, t.description,
  t.archived_at, t.created_at, t.updated_at, t.version
`;

function projectTaskRow(row: RawTaskJoinRow): ScopedTaskDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    contentId: row.content_id,
    contentCode: row.content_code,
    contentTitle: row.content_title,
    assignedTo: row.assigned_to,
    title: row.title,
    status: row.status,
    dueDate: row.due_date,
    priority: row.priority,
    taskType: row.task_type,
    description: row.description,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

const ACTIVE_CONTENT_PARENT_EXISTS_SQL =
  "EXISTS (SELECT 1 FROM content_items c WHERE c.workspace_id = ? AND c.id = ? AND c.archived_at IS NULL)";

function buildKolTaskVisibilitySql(tableAlias = "t"): string {
  return `${tableAlias}.assigned_to = ? AND (
    ${tableAlias}.content_id IS NULL
    OR EXISTS (
      SELECT 1 FROM content_items kc
      INNER JOIN job_assignments ja
        ON ja.workspace_id = kc.workspace_id
       AND ja.job_id = kc.job_id
       AND ja.user_id = ?
       AND ja.state = 'active'
      WHERE kc.workspace_id = ${tableAlias}.workspace_id
        AND kc.id = ${tableAlias}.content_id
        AND kc.archived_at IS NULL
        AND kc.assigned_to = ?
    )
  )`;
}

async function assertActiveMemberInWorkspace(
  scope: Scope,
  userId: string
): Promise<void> {
  let row: { user_id: string } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT wm.user_id
         FROM workspace_members wm
         INNER JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = ? AND wm.user_id = ? AND wm.state = 'active' AND u.state = 'active'
         LIMIT 1`
      )
      .bind(scope.workspaceId, userId)
      .first<{ user_id: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Assignee is not an active workspace member");
  }
}

export async function getScopedTaskById(
  scope: Scope,
  taskId: string
): Promise<ScopedTaskDto> {
  assertValidScope(scope);
  const id = taskId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const whereParts = ["t.workspace_id = ?", "t.id = ?"];
  const bindings: unknown[] = [scope.workspaceId, id];
  if (scope.role === "kol") {
    whereParts.push(buildKolTaskVisibilitySql());
    bindings.push(scope.userId, scope.userId, scope.userId);
  }

  let row: RawTaskJoinRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT ${TASK_JOIN_SELECT_SQL}
         FROM production_tasks t
         LEFT JOIN content_items c
           ON c.workspace_id = t.workspace_id AND c.id = t.content_id
         WHERE ${whereParts.join(" AND ")}
         LIMIT 1`
      )
      .bind(...bindings)
      .first<RawTaskJoinRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  return projectTaskRow(row);
}

export async function listScopedTasksFiltered(
  scope: Scope,
  params?: TaskFilterParams
): Promise<FilteredTaskListResult> {
  assertValidScope(scope);
  const pageSize = normalizePageLimit(
    params?.limit ?? DEFAULT_PAGE_SIZE,
    scope.requestId
  );
  const rawPage = params?.page ?? 1;
  if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > 10000) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid page");
  }

  const sort = resolveSortSpec(
    params?.sortField,
    params?.sortDirection,
    TASK_SORT_ALLOWLIST,
    { field: "due_date", direction: "asc" },
    "t.id",
    scope.requestId
  );

  const whereParts: string[] = ["t.workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  const archivedMode = params?.archived ?? "active";
  if (archivedMode === "active") {
    whereParts.push("t.archived_at IS NULL");
  } else if (archivedMode === "archived") {
    whereParts.push("t.archived_at IS NOT NULL");
  } else if (archivedMode !== "all") {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid archived filter");
  }

  if (params?.status) {
    whereParts.push("t.status = ?");
    bindings.push(
      assertEnumValue(params.status, TASK_STATUSES, scope.requestId, "status")
    );
  }
  if (params?.priority) {
    whereParts.push("t.priority = ?");
    bindings.push(
      assertEnumValue(params.priority, TASK_PRIORITIES, scope.requestId, "priority")
    );
  }
  if (params?.taskType) {
    whereParts.push("t.task_type = ?");
    bindings.push(
      assertEnumValue(params.taskType, TASK_TYPES, scope.requestId, "taskType")
    );
  }
  if (params?.contentId) {
    whereParts.push("t.content_id = ?");
    bindings.push(params.contentId.trim());
  }
  if (params?.assignedTo) {
    whereParts.push("t.assigned_to = ?");
    bindings.push(params.assignedTo.trim());
  }
  if (params?.dueFrom) {
    const dueFrom = assertValidOptionalDateOnly(params.dueFrom, scope.requestId, "dueFrom");
    if (dueFrom) {
      whereParts.push("t.due_date IS NOT NULL AND t.due_date >= ?");
      bindings.push(dueFrom);
    }
  }
  if (params?.dueTo) {
    const dueTo = assertValidOptionalDateOnly(params.dueTo, scope.requestId, "dueTo");
    if (dueTo) {
      whereParts.push("t.due_date IS NOT NULL AND t.due_date <= ?");
      bindings.push(dueTo);
    }
  }

  const searchTrimmed = params?.search?.trim() ?? "";
  if (searchTrimmed.length > 0) {
    if (searchTrimmed.length > 100) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Search too long");
    }
    const pattern = `%${escapeLike(searchTrimmed)}%`;
    whereParts.push(
      "(t.title LIKE ? ESCAPE '\\' OR COALESCE(t.description, '') LIKE ? ESCAPE '\\')"
    );
    bindings.push(pattern, pattern);
  }

  if (scope.role === "kol") {
    whereParts.push(buildKolTaskVisibilitySql());
    bindings.push(scope.userId, scope.userId, scope.userId);
  }

  const whereSql = whereParts.join(" AND ");

  let totalCount: number;
  try {
    const countRow = await scope.bindings.db
      .prepare(`SELECT COUNT(*) AS cnt FROM production_tasks t WHERE ${whereSql}`)
      .bind(...bindings)
      .first<{ cnt: number }>();
    totalCount = Number(countRow?.cnt ?? 0);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const clampedPage = Math.min(rawPage, totalPages);
  const offset = (clampedPage - 1) * pageSize;

  let rows: RawTaskJoinRow[];
  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT ${TASK_JOIN_SELECT_SQL}
         FROM production_tasks t
         LEFT JOIN content_items c
           ON c.workspace_id = t.workspace_id AND c.id = t.content_id
         WHERE ${whereSql}
         ORDER BY ${sort.orderBySql}
         LIMIT ? OFFSET ?`
      )
      .bind(...bindings, pageSize, offset)
      .all<RawTaskJoinRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    items: rows.map(projectTaskRow),
    totalCount,
    page: clampedPage,
    pageSize,
    totalPages,
  };
}

export async function searchScopedTaskContentOptions(
  scope: Scope,
  query = ""
): Promise<TaskContentOptionDto[]> {
  assertValidScope(scope);
  const trimmed = query.trim();
  const whereParts = ["c.workspace_id = ?", "c.archived_at IS NULL"];
  const bindings: unknown[] = [scope.workspaceId];

  if (trimmed.length > 0) {
    const pattern = `%${escapeLike(trimmed.slice(0, 80))}%`;
    whereParts.push("(c.title LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\')");
    bindings.push(pattern, pattern);
  }

  if (scope.role === "kol") {
    whereParts.push(
      `c.assigned_to = ? AND c.job_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM job_assignments ja
         WHERE ja.workspace_id = c.workspace_id
           AND ja.job_id = c.job_id
           AND ja.user_id = ?
           AND ja.state = 'active'
       )`
    );
    bindings.push(scope.userId, scope.userId);
  }

  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT c.id, c.code, c.title, c.status
         FROM content_items c
         WHERE ${whereParts.join(" AND ")}
         ORDER BY c.updated_at DESC, c.id ASC
         LIMIT 20`
      )
      .bind(...bindings)
      .all<TaskContentOptionDto>();
    return res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

const CREATE_TASK_ALLOWED_KEYS = new Set([
  "title",
  "contentId",
  "assignedTo",
  "status",
  "dueDate",
  "priority",
  "taskType",
  "description",
  "idempotencyKey",
]);

export async function createScopedTask(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ task: ScopedTaskDto; replayed: boolean }> {
  assertValidScope(scope);
  if (!TASK_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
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
  assertNoUnknownKeys(body, CREATE_TASK_ALLOWED_KEYS, scope.requestId);

  const title = assertRequiredText(body.title, 200, scope.requestId, "title");
  const contentId = assertOptionalText(body.contentId, 64, scope.requestId, "contentId");
  const assignedTo = assertOptionalText(body.assignedTo, 64, scope.requestId, "assignedTo");
  const status: TaskStatus =
    body.status === undefined
      ? "not_started"
      : assertEnumValue(body.status, TASK_STATUSES, scope.requestId, "status");
  const dueDate = assertValidOptionalDateOnly(body.dueDate, scope.requestId, "dueDate");
  const priority = assertOptionalEnumValue(
    body.priority,
    TASK_PRIORITIES,
    scope.requestId,
    "priority"
  );
  const taskType = assertOptionalEnumValue(
    body.taskType,
    TASK_TYPES,
    scope.requestId,
    "taskType"
  );
  const description = assertOptionalText(
    body.description,
    4000,
    scope.requestId,
    "description"
  );

  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const canonicalPayload = {
    title,
    contentId,
    assignedTo,
    status,
    dueDate,
    priority,
    taskType,
    description,
  };

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: "task.create",
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resourceId) => {
        await getScopedTaskById(scope, resourceId);
      },
    });
    if (replay.replayed && replay.resourceId) {
      const task = await getScopedTaskById(scope, replay.resourceId);
      return { task, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  // SEC04 / SEC28: parent content_id must belong to this workspace and not be archived.
  if (contentId) {
    await assertActiveParentInWorkspace(scope, "content_items", contentId);
  }
  if (assignedTo) {
    await assertActiveMemberInWorkspace(scope, assignedTo);
  }

  const taskId = randomUUID();
  const db = scope.bindings.db;
  const insertWhereParts: string[] = [
    ACTIVE_WORKSPACE_EXISTS_SQL,
    buildActiveMemberWithRolesSql(TASK_STAFF_ROLES),
  ];
  const insertBindings: unknown[] = [
    taskId,
    scope.workspaceId,
    contentId,
    assignedTo,
    title,
    status,
    dueDate,
    priority,
    taskType,
    description,
    scope.userId,
    nowMs,
    nowMs,
    scope.workspaceId,
    scope.workspaceId,
    scope.userId,
  ];
  if (contentId !== null) {
    insertWhereParts.push(ACTIVE_CONTENT_PARENT_EXISTS_SQL);
    insertBindings.push(scope.workspaceId, contentId);
  }
  if (assignedTo !== null) {
    insertWhereParts.push(ACTIVE_MEMBER_EXISTS_SQL);
    insertBindings.push(scope.workspaceId, assignedTo);
  }

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO production_tasks (
           id, workspace_id, content_id, assigned_to, title, status,
           due_date, priority, task_type, description,
           created_by, created_at, updated_at, version
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
         WHERE ${insertWhereParts.join("\n           AND ")}`
      )
      .bind(...insertBindings),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "task.create",
      entityType: "production_task",
      entityId: taskId,
      diff: { title, status, contentId, dueDate },
      occurredAt: nowMs,
    }),
  ];

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: "task.create",
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: taskId,
        result: { id: taskId },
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
          operation: "task.create",
          requestKey: idemMeta.requestKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resourceId) => {
            await getScopedTaskById(scope, resourceId);
          },
        }
      );
      if (resolved.resourceId) {
        const task = await getScopedTaskById(scope, resolved.resourceId);
        return { task, replayed: true };
      }
    }
    throw error;
  }

  const task = await getScopedTaskById(scope, taskId);
  return { task, replayed: false };
}

const UPDATE_TASK_ALLOWED_KEYS = new Set([
  ...CREATE_TASK_ALLOWED_KEYS,
  "expectedVersion",
]);

const KOL_UPDATE_TASK_KEYS = new Set([
  "expectedVersion",
  "status",
  "idempotencyKey",
]);

/**
 * Updates a task with optimistic locking (409 on stale expectedVersion).
 * Per §3.3, marking a task 'done' NEVER mutates content_items.status.
 */
export async function updateScopedTask(
  scope: Scope,
  taskId: string,
  rawBody: unknown,
  meta?: { expectedVersion?: number; idempotencyKey?: string | null; nowMs?: number }
): Promise<{ task: ScopedTaskDto; replayed: boolean }> {
  assertValidScope(scope);
  if (!TASK_MUTATE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = taskId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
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
  assertNoUnknownKeys(body, UPDATE_TASK_ALLOWED_KEYS, scope.requestId);

  if (scope.role === "kol") {
    for (const key of Object.keys(body)) {
      if (!KOL_UPDATE_TASK_KEYS.has(key)) {
        throw new DalError(403, "FORBIDDEN", scope.requestId, "KOL may only update own task status");
      }
    }
  }

  const expectedVersion = assertExpectedVersion(
    meta?.expectedVersion ?? body.expectedVersion,
    scope.requestId
  );
  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const opName = `task.update:${id}`;

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: { ...body, expectedVersion },
      nowMs,
      verifyReplayAccess: async (resourceId) => {
        await getScopedTaskById(scope, resourceId);
      },
    });
    if (replay.replayed && replay.resourceId) {
      const task = await getScopedTaskById(scope, replay.resourceId);
      return { task, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  const current = await getScopedTaskById(scope, id);
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nextTitle =
    body.title !== undefined
      ? assertRequiredText(body.title, 200, scope.requestId, "title")
      : current.title;
  const nextContentId =
    body.contentId !== undefined
      ? assertOptionalText(body.contentId, 64, scope.requestId, "contentId")
      : current.contentId;
  const nextAssignedTo =
    body.assignedTo !== undefined
      ? assertOptionalText(body.assignedTo, 64, scope.requestId, "assignedTo")
      : current.assignedTo;
  const nextStatus =
    body.status !== undefined
      ? assertEnumValue(body.status, TASK_STATUSES, scope.requestId, "status")
      : current.status;
  const nextDueDate =
    body.dueDate !== undefined
      ? assertValidOptionalDateOnly(body.dueDate, scope.requestId, "dueDate")
      : current.dueDate;
  const nextPriority =
    body.priority !== undefined
      ? assertOptionalEnumValue(body.priority, TASK_PRIORITIES, scope.requestId, "priority")
      : current.priority;
  const nextTaskType =
    body.taskType !== undefined
      ? assertOptionalEnumValue(body.taskType, TASK_TYPES, scope.requestId, "taskType")
      : current.taskType;
  const nextDescription =
    body.description !== undefined
      ? assertOptionalText(body.description, 4000, scope.requestId, "description")
      : current.description;

  if (nextContentId && nextContentId !== current.contentId) {
    await assertActiveParentInWorkspace(scope, "content_items", nextContentId);
  }
  if (nextAssignedTo && nextAssignedTo !== current.assignedTo) {
    await assertActiveMemberInWorkspace(scope, nextAssignedTo);
  }

  const db = scope.bindings.db;
  const allowedRoles =
    scope.role === "kol" ? (["kol"] as const) : TASK_STAFF_ROLES;
  const extraWhereParts: string[] = [];

  const updateBindings: unknown[] = [
    nextContentId,
    nextAssignedTo,
    nextTitle,
    nextStatus,
    nextDueDate,
    nextPriority,
    nextTaskType,
    nextDescription,
    nowMs,
    scope.workspaceId,
    id,
    expectedVersion,
    scope.workspaceId,
    scope.workspaceId,
    scope.userId,
  ];
  if (nextContentId !== null) {
    extraWhereParts.push(ACTIVE_CONTENT_PARENT_EXISTS_SQL);
    updateBindings.push(scope.workspaceId, nextContentId);
  }
  if (nextAssignedTo !== null) {
    extraWhereParts.push(ACTIVE_MEMBER_EXISTS_SQL);
    updateBindings.push(scope.workspaceId, nextAssignedTo);
  }
  if (scope.role === "kol") {
    extraWhereParts.push(buildKolTaskVisibilitySql("production_tasks"));
    updateBindings.push(scope.userId, scope.userId, scope.userId);
  }

  const extraWhereSql =
    extraWhereParts.length > 0
      ? `\n           AND ${extraWhereParts.join("\n           AND ")}`
      : "";

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE production_tasks
         SET content_id = ?, assigned_to = ?, title = ?, status = ?,
             due_date = ?, priority = ?, task_type = ?, description = ?,
             updated_at = ?, version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND version = ?
           AND archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(allowedRoles)}${extraWhereSql}`
      )
      .bind(...updateBindings),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "task.update",
      entityType: "production_task",
      entityId: id,
      diff: { title: nextTitle, status: nextStatus, version: expectedVersion + 1 },
      occurredAt: nowMs,
    }),
  ];

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: id,
        result: { id },
        nowMs,
      })
    );
  }

  try {
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    });
  } catch (error) {
    if (idemMeta) {
      const resolved = await resolveIdempotencyConflict<{ id: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: idemMeta.requestKey,
          payload: { ...body, expectedVersion },
          nowMs,
          verifyReplayAccess: async (resourceId) => {
            await getScopedTaskById(scope, resourceId);
          },
        }
      );
      if (resolved.resourceId) {
        const task = await getScopedTaskById(scope, resolved.resourceId);
        return { task, replayed: true };
      }
    }
    throw error;
  }

  const updated = await getScopedTaskById(scope, id);
  return { task: updated, replayed: false };
}

export async function archiveScopedTask(
  scope: Scope,
  taskId: string,
  meta: { expectedVersion: number; nowMs?: number }
): Promise<{ id: string; archivedAt: number; version: number }> {
  assertValidScope(scope);
  if (!TASK_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = taskId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const expectedVersion = assertExpectedVersion(meta.expectedVersion, scope.requestId);
  const nowMs = meta.nowMs ?? Date.now();

  const current = await getScopedTaskById(scope, id);
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE production_tasks
           SET archived_at = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(TASK_STAFF_ROLES)}`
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
        action: "task.archive",
        entityType: "production_task",
        entityId: id,
        diff: { archivedAt: nowMs, version: expectedVersion + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return { id, archivedAt: nowMs, version: expectedVersion + 1 };
}
