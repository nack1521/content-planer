import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  buildInvariantGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import {
  getContentItemSelectSqlForRole,
  JOB_KOL_SELECT_SQL,
  JOB_STAFF_SELECT_SQL,
  JOB_VIEWER_SELECT_SQL,
  projectContentItemForRole,
  projectJobForRole,
  projectTaskSummary,
  TASK_SUMMARY_SELECT_SQL,
  type ContentItemDto,
  type RawContentItemRow,
  type RawJobRow,
  type RawTaskSummaryRow,
  type RoleScopedJobDto,
  type ScopedTaskSummaryDto,
} from "@/lib/v1/dal/dto";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import {
  buildIdempotencyStatements,
  checkIdempotencyReplay,
  resolveIdempotencyConflict,
} from "@/lib/v1/dal/idempotency";
import { buildOutboxEventStatement } from "@/lib/v1/dal/outbox";
import {
  assertValidScope,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

export type SortDirection = "asc" | "desc";

export type SortColumnSpec =
  | string
  | {
      columnSql: string;
      nullable?: boolean;
    };

export interface ResolvedSort {
  field: string;
  columnSql: string;
  nullable: boolean;
  direction: SortDirection;
  orderBySql: string;
}

export function normalizePageLimit(
  rawLimit: number | undefined,
  requestId: string
): number {
  if (rawLimit === undefined) {
    return DEFAULT_PAGE_SIZE;
  }
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_PAGE_SIZE) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid page limit");
  }
  return rawLimit;
}

/**
 * Validates requested sort field & direction against a strict static allowlist (SEC28).
 * Always appends deterministic `id` tiebreaker for stable pagination, and orders
 * nullable columns with NULLS LAST in both ASC and DESC so keyset cursors never skip rows.
 */
export function resolveSortSpec(
  rawField: string | undefined,
  rawDirection: string | undefined,
  allowlist: Readonly<Record<string, SortColumnSpec>>,
  defaultSpec: { field: string; direction: SortDirection },
  idColumnSql: string,
  requestId: string
): ResolvedSort {
  const field = rawField ?? defaultSpec.field;
  const directionRaw = (rawDirection ?? defaultSpec.direction).toLowerCase();

  if (!Object.prototype.hasOwnProperty.call(allowlist, field)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Disallowed sort field");
  }
  if (directionRaw !== "asc" && directionRaw !== "desc") {
    throw new DalError(422, "INVALID_INPUT", requestId, "Disallowed sort direction");
  }

  const direction = directionRaw as SortDirection;
  const rawSpec = allowlist[field];
  const columnSql = typeof rawSpec === "string" ? rawSpec : rawSpec.columnSql;
  const nullable = typeof rawSpec === "string" ? false : rawSpec.nullable === true;
  const dirSql = direction.toUpperCase();

  return {
    field,
    columnSql,
    nullable,
    direction,
    orderBySql: nullable
      ? `(${columnSql} IS NULL) ASC, ${columnSql} ${dirSql}, ${idColumnSql} ${dirSql}`
      : `${columnSql} ${dirSql}, ${idColumnSql} ${dirSql}`,
  };
}

export interface SignedCursorPayload {
  v: 1;
  ws: string;
  res?: string;
  sf: string;
  sd: SortDirection;
  sv: string | number | null;
  id: string;
}

function signCursorPayload(secret: string, encodedPayload: string): string {
  return createHmac("sha256", secret)
    .update(`v1-cursor:${encodedPayload}`)
    .digest("base64url");
}

export function encodeSignedCursor(
  scope: Scope,
  params: {
    resource?: string;
    sortField: string;
    sortDirection: SortDirection;
    sortValue: string | number | null;
    id: string;
  }
): string {
  assertValidScope(scope);
  const payload: SignedCursorPayload = {
    v: 1,
    ws: scope.workspaceId,
    ...(params.resource ? { res: params.resource } : {}),
    sf: params.sortField,
    sd: params.sortDirection,
    sv: params.sortValue,
    id: params.id,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signCursorPayload(scope.bindings.betterAuthSecret, encoded);
  return `${encoded}.${sig}`;
}

/**
 * Verifies HMAC signature, workspace binding, and sort-spec binding of an opaque cursor.
 * Rejects forged, tampered, wrong-sort, wrong-resource, or cross-tenant cursors with 422 INVALID_INPUT (SEC28).
 */
export function decodeSignedCursor(
  scope: Scope,
  rawCursor: string,
  expectedSortField: string,
  expectedSortDirection: SortDirection,
  expectedResource?: string
): SignedCursorPayload {
  assertValidScope(scope);
  if (typeof rawCursor !== "string" || rawCursor.length === 0 || rawCursor.length > 2048) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Malformed cursor");
  }

  const parts = rawCursor.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Malformed cursor");
  }

  const [encoded, providedSig] = parts;
  const expectedSig = signCursorPayload(scope.bindings.betterAuthSecret, encoded);
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");

  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid cursor signature");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Corrupt cursor");
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as SignedCursorPayload).v !== 1 ||
    (parsed as SignedCursorPayload).ws !== scope.workspaceId ||
    (expectedResource !== undefined &&
      (parsed as SignedCursorPayload).res !== expectedResource) ||
    (parsed as SignedCursorPayload).sf !== expectedSortField ||
    (parsed as SignedCursorPayload).sd !== expectedSortDirection ||
    typeof (parsed as SignedCursorPayload).id !== "string" ||
    (parsed as SignedCursorPayload).id.length === 0
  ) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Cursor scope mismatch");
  }

  return parsed as SignedCursorPayload;
}

function buildKeysetCursorPredicate(
  scope: Scope,
  rawCursor: string,
  sort: ResolvedSort,
  idColumnSql: string,
  expectedResource: string
): { sql: string; bindings: unknown[] } {
  const decoded = decodeSignedCursor(
    scope,
    rawCursor,
    sort.field,
    sort.direction,
    expectedResource
  );
  const op = sort.direction === "asc" ? ">" : "<";
  if (sort.nullable) {
    if (decoded.sv === null) {
      return {
        sql: `(${sort.columnSql} IS NULL AND ${idColumnSql} ${op} ?)`,
        bindings: [decoded.id],
      };
    }
    return {
      sql: `((${sort.columnSql} IS NOT NULL AND (${sort.columnSql} ${op} ? OR (${sort.columnSql} = ? AND ${idColumnSql} ${op} ?))) OR ${sort.columnSql} IS NULL)`,
      bindings: [decoded.sv, decoded.sv, decoded.id],
    };
  }
  if (decoded.sv === null) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Malformed cursor value");
  }
  return {
    sql: `(${sort.columnSql} ${op} ? OR (${sort.columnSql} = ? AND ${idColumnSql} ${op} ?))`,
    bindings: [decoded.sv, decoded.sv, decoded.id],
  };
}

const ARCHIVABLE_PARENT_TABLES = {
  jobs: "jobs",
  content_items: "content_items",
  content_pillars: "content_pillars",
  items: "items",
  expenses: "expenses",
  finances: "finances",
} as const;

export type ArchivableParentTable = keyof typeof ARCHIVABLE_PARENT_TABLES;

/**
 * Verifies a parent record exists in the caller's workspace and is NOT archived (SEC28).
 * Missing/cross-tenant parent -> 404 NOT_FOUND; archived parent -> 422 INVALID_INPUT.
 */
export async function assertActiveParentInWorkspace(
  scope: Scope,
  parentTable: ArchivableParentTable,
  parentId: string
): Promise<void> {
  assertValidScope(scope);
  const safeTable = ARCHIVABLE_PARENT_TABLES[parentTable];
  if (!safeTable) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  let row: { id: string; archived_at: number | null } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id, archived_at
         FROM "${safeTable}"
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, parentId)
      .first<{ id: string; archived_at: number | null }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (row.archived_at !== null) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Parent record is archived");
  }
}

// =============================================================================
// Reference Scoped DAL Operations (reused by U02a harness and U02b–U05 routes)
// =============================================================================

const CONTENT_SORT_ALLOWLIST: Readonly<Record<string, SortColumnSpec>> = {
  created_at: { columnSql: "c.created_at", nullable: false },
  publish_date: { columnSql: "c.publish_date", nullable: true },
  title: { columnSql: "c.title", nullable: false },
  status: { columnSql: "c.status", nullable: false },
};

export interface PaginatedResult<T> {
  items: T[];
  nextCursor: string | null;
}

export async function listScopedContentItems(
  scope: Scope,
  params?: {
    status?: string;
    includeArchived?: boolean;
    sortField?: string;
    sortDirection?: string;
    limit?: number;
    cursor?: string;
  }
): Promise<PaginatedResult<ContentItemDto>> {
  assertValidScope(scope);
  const limit = normalizePageLimit(params?.limit, scope.requestId);
  const sort = resolveSortSpec(
    params?.sortField,
    params?.sortDirection,
    CONTENT_SORT_ALLOWLIST,
    { field: "created_at", direction: "desc" },
    "c.id",
    scope.requestId
  );

  const whereParts: string[] = ["c.workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  if (!params?.includeArchived) {
    whereParts.push("c.archived_at IS NULL");
  }

  if (params?.status) {
    whereParts.push("c.status = ?");
    bindings.push(params.status);
  }

  // KOL visibility invariant (§3.1 / SEC05): assigned_to = self AND active job_assignment on that job.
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

  if (params?.cursor) {
    const predicate = buildKeysetCursorPredicate(
      scope,
      params.cursor,
      sort,
      "c.id",
      "content_items"
    );
    whereParts.push(predicate.sql);
    bindings.push(...predicate.bindings);
  }

  const sql = `
    SELECT ${getContentItemSelectSqlForRole(scope.role)}
    FROM content_items c
    WHERE ${whereParts.join(" AND ")}
    ORDER BY ${sort.orderBySql}
    LIMIT ?
  `;
  bindings.push(limit + 1);

  let rows: RawContentItemRow[];
  try {
    const res = await scope.bindings.db
      .prepare(sql)
      .bind(...bindings)
      .all<RawContentItemRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map((row) => projectContentItemForRole(row, scope.role));

  let nextCursor: string | null = null;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1];
    const sortVal =
      sort.field === "created_at"
        ? last.created_at
        : sort.field === "publish_date"
          ? last.publish_date
          : sort.field === "title"
            ? last.title
            : last.status;
    nextCursor = encodeSignedCursor(scope, {
      resource: "content_items",
      sortField: sort.field,
      sortDirection: sort.direction,
      sortValue: sortVal,
      id: last.id,
    });
  }

  return { items, nextCursor };
}

const JOB_SORT_ALLOWLIST: Readonly<Record<string, SortColumnSpec>> = {
  created_at: { columnSql: "j.created_at", nullable: false },
  deadline_date: { columnSql: "j.deadline_date", nullable: true },
  status: { columnSql: "j.status", nullable: false },
  title: { columnSql: "j.title", nullable: false },
};

export async function listScopedJobs(
  scope: Scope,
  params?: {
    status?: string;
    includeArchived?: boolean;
    sortField?: string;
    sortDirection?: string;
    limit?: number;
    cursor?: string;
  }
): Promise<PaginatedResult<RoleScopedJobDto>> {
  assertValidScope(scope);
  const limit = normalizePageLimit(params?.limit, scope.requestId);
  const sort = resolveSortSpec(
    params?.sortField,
    params?.sortDirection,
    JOB_SORT_ALLOWLIST,
    { field: "created_at", direction: "desc" },
    "j.id",
    scope.requestId
  );

  const whereParts: string[] = ["j.workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  if (!params?.includeArchived) {
    whereParts.push("j.archived_at IS NULL");
  }

  if (params?.status) {
    whereParts.push("j.status = ?");
    bindings.push(params.status);
  }

  if (params?.cursor) {
    const predicate = buildKeysetCursorPredicate(
      scope,
      params.cursor,
      sort,
      "j.id",
      "jobs"
    );
    whereParts.push(predicate.sql);
    bindings.push(...predicate.bindings);
  }

  let sql: string;
  if (scope.role === "kol") {
    sql = `
      SELECT ${JOB_KOL_SELECT_SQL}
      FROM jobs j
      INNER JOIN job_assignments ja
        ON ja.workspace_id = j.workspace_id
       AND ja.job_id = j.id
       AND ja.user_id = ?
       AND ja.state = 'active'
      WHERE ${whereParts.join(" AND ")}
      ORDER BY ${sort.orderBySql}
      LIMIT ?
    `;
    bindings.unshift(scope.userId);
    bindings.push(limit + 1);
  } else {
    const selectCols =
      scope.role === "viewer" ? JOB_VIEWER_SELECT_SQL : JOB_STAFF_SELECT_SQL;
    sql = `
      SELECT ${selectCols}
      FROM jobs j
      WHERE ${whereParts.join(" AND ")}
      ORDER BY ${sort.orderBySql}
      LIMIT ?
    `;
    bindings.push(limit + 1);
  }

  let rows: RawJobRow[];
  try {
    const res = await scope.bindings.db
      .prepare(sql)
      .bind(...bindings)
      .all<RawJobRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map((row) => projectJobForRole(scope.role, row));

  let nextCursor: string | null = null;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1];
    const sortVal =
      sort.field === "created_at"
        ? last.created_at
        : sort.field === "deadline_date"
          ? last.deadline_date
          : sort.field === "title"
            ? last.title
            : last.status;
    nextCursor = encodeSignedCursor(scope, {
      resource: "jobs",
      sortField: sort.field,
      sortDirection: sort.direction,
      sortValue: sortVal,
      id: last.id,
    });
  }

  return { items, nextCursor };
}

export interface CreateContentItemInput {
  code: string;
  title: string;
  jobId?: string | null;
  pillarId?: string | null;
  assignedTo?: string | null;
  links?: Array<{
    linkType: "idea_source" | "asset" | "published" | "note";
    platform?: "tiktok" | "instagram" | "youtube" | "facebook" | "x" | null;
    url: string;
    label?: string | null;
  }>;
}

export interface CreateContentItemResult {
  id: string;
  code: string;
  title: string;
  version: number;
  replayed: boolean;
}

const CONTENT_CREATE_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

const CONTENT_UPDATE_ALL_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
  "kol",
];

interface ContentReplayAccessRow {
  user_state: string;
  workspace_state: string;
  member_state: string;
  member_role: WorkspaceRole;
  content_id: string | null;
  content_archived_at: number | null;
  assigned_to: string | null;
  kol_job_active: number;
}

async function verifyContentReplayAccess(
  scope: Scope,
  contentId: string,
  allowedRoles: readonly WorkspaceRole[]
): Promise<void> {
  let row: ContentReplayAccessRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT
           u.state AS user_state,
           w.state AS workspace_state,
           m.state AS member_state,
           m.role AS member_role,
           c.id AS content_id,
           c.archived_at AS content_archived_at,
           c.assigned_to AS assigned_to,
           CASE WHEN c.job_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM job_assignments ja
             WHERE ja.workspace_id = c.workspace_id
               AND ja.job_id = c.job_id
               AND ja.user_id = m.user_id
               AND ja.state = 'active'
           ) THEN 1 ELSE 0 END AS kol_job_active
         FROM users u
         INNER JOIN workspaces w ON w.id = ?
         INNER JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = u.id
         LEFT JOIN content_items c ON c.workspace_id = w.id AND c.id = ?
         WHERE u.id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, contentId, scope.userId)
      .first<ContentReplayAccessRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row || row.user_state !== "active") {
    throw new DalError(403, "USER_SUSPENDED", scope.requestId);
  }
  if (row.workspace_state !== "active" || row.member_state !== "active") {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!allowedRoles.includes(row.member_role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (!row.content_id || row.content_archived_at !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (
    row.member_role === "kol" &&
    (row.assigned_to !== scope.userId || row.kol_job_active !== 1)
  ) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
}

export async function createContentItemGuarded(
  scope: Scope,
  rawInput: unknown,
  meta: { idempotencyKey: string; nowMs?: number; extraBatchStatements?: D1PreparedStatement[] }
): Promise<CreateContentItemResult> {
  assertValidScope(scope);
  assertNoForbiddenFields(rawInput, scope.requestId);

  if (!CONTENT_CREATE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

  const input = rawInput as CreateContentItemInput;
  if (
    !input ||
    typeof input.title !== "string" ||
    input.title.trim().length === 0 ||
    typeof input.code !== "string" ||
    input.code.trim().length === 0
  ) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  const nowMs = meta.nowMs ?? Date.now();
  const verifyCreateReplay = (resourceId: string) =>
    verifyContentReplayAccess(scope, resourceId, CONTENT_CREATE_ROLES);

  const replay = await checkIdempotencyReplay<Omit<CreateContentItemResult, "replayed">>(
    scope,
    {
      operation: "content.create",
      requestKey: meta.idempotencyKey,
      payload: input,
      nowMs,
      verifyReplayAccess: verifyCreateReplay,
    }
  );
  if (replay.replayed) {
    return {
      ...replay.result,
      replayed: true,
    };
  }

  if (input.jobId) {
    await assertActiveParentInWorkspace(scope, "jobs", input.jobId);
  }
  if (input.pillarId) {
    await assertActiveParentInWorkspace(scope, "content_pillars", input.pillarId);
  }

  const id = randomUUID();
  const title = input.title.trim();
  const code = input.code.trim();
  const resultPayload = { id, code, title, version: 1 };
  const db = scope.bindings.db;

  const statements: D1PreparedStatement[] = [
    buildInvariantGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      conditionSql: `${ACTIVE_WORKSPACE_EXISTS_SQL} AND ${buildActiveMemberWithRolesSql(CONTENT_CREATE_ROLES)}`,
      conditionBindings: [scope.workspaceId, scope.workspaceId, scope.userId],
      nowMs,
    }),
    ...buildIdempotencyStatements(scope, {
      operation: "content.create",
      requestKey: replay.requestKey,
      payloadHash: replay.payloadHash,
      resourceId: id,
      result: resultPayload,
      nowMs,
    }),
    db
      .prepare(
        `INSERT INTO content_items (
           id, workspace_id, code, job_id, assigned_to, pillar_id,
           title, created_by, created_at, updated_at, version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
      )
      .bind(
        id,
        scope.workspaceId,
        code,
        input.jobId ?? null,
        input.assignedTo ?? null,
        input.pillarId ?? null,
        title,
        scope.userId,
        nowMs,
        nowMs
      ),
  ];

  for (let i = 0; i < (input.links?.length ?? 0); i++) {
    const link = input.links![i];
    statements.push(
      db
        .prepare(
          `INSERT INTO content_links (
             id, workspace_id, content_id, link_type, platform,
             url, label, sort_order, created_by, created_at, updated_at, version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .bind(
          randomUUID(),
          scope.workspaceId,
          id,
          link.linkType,
          link.platform ?? null,
          link.url,
          link.label ?? null,
          i,
          scope.userId,
          nowMs,
          nowMs
        )
    );
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "content.create",
      entityType: "content_item",
      entityId: id,
      diff: { code, title },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `content.created:${id}:v1`,
      eventType: "content.created",
      entityId: id,
      payload: { code, title },
      nowMs,
    })
  );

  if (meta.extraBatchStatements?.length) {
    statements.push(...meta.extraBatchStatements);
  }

  try {
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 403,
      onGuardFailCode: "FORBIDDEN",
    });
  } catch (error) {
    const resolved = await resolveIdempotencyConflict<
      Omit<CreateContentItemResult, "replayed">
    >(scope, error, {
      operation: "content.create",
      requestKey: replay.requestKey,
      payload: input,
      nowMs,
      verifyReplayAccess: verifyCreateReplay,
    });
    return {
      ...resolved.result,
      replayed: true,
    };
  }

  return {
    ...resultPayload,
    replayed: false,
  };
}

export interface UpdateContentItemInput {
  title: string;
}

export interface UpdateContentItemResult {
  id: string;
  title: string;
  version: number;
  replayed: boolean;
}

const CONTENT_UPDATE_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

export async function updateContentItemGuarded(
  scope: Scope,
  contentId: string,
  rawInput: unknown,
  meta: { expectedVersion: number; idempotencyKey: string; nowMs?: number }
): Promise<UpdateContentItemResult> {
  assertValidScope(scope);
  assertNoForbiddenFields(rawInput, scope.requestId);

  if (scope.role === "viewer") {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

  const input = rawInput as UpdateContentItemInput;
  if (
    !input ||
    typeof input.title !== "string" ||
    input.title.trim().length === 0 ||
    !Number.isInteger(meta.expectedVersion) ||
    meta.expectedVersion < 1
  ) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  const nowMs = meta.nowMs ?? Date.now();
  const updatePayload = { ...input, expectedVersion: meta.expectedVersion };
  const verifyUpdateReplay = (resourceId: string) =>
    verifyContentReplayAccess(scope, resourceId, CONTENT_UPDATE_ALL_ROLES);

  const replay = await checkIdempotencyReplay<Omit<UpdateContentItemResult, "replayed">>(
    scope,
    {
      operation: `content.update:${contentId}`,
      requestKey: meta.idempotencyKey,
      payload: updatePayload,
      nowMs,
      verifyReplayAccess: verifyUpdateReplay,
    }
  );
  if (replay.replayed) {
    return {
      ...replay.result,
      replayed: true,
    };
  }

  const title = input.title.trim();
  const nextVersion = meta.expectedVersion + 1;
  const db = scope.bindings.db;

  const updateStmt =
    scope.role === "kol"
      ? db
          .prepare(
            `UPDATE content_items
             SET title = ?, updated_at = ?, version = version + 1
             WHERE workspace_id = ?
               AND id = ?
               AND version = ?
               AND archived_at IS NULL
               AND assigned_to = ?
               AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(["kol"])}
               AND EXISTS (
                 SELECT 1 FROM job_assignments ja
                 WHERE ja.workspace_id = content_items.workspace_id
                   AND ja.job_id = content_items.job_id
                   AND ja.user_id = ?
                   AND ja.state = 'active'
               )`
          )
          .bind(
            title,
            nowMs,
            scope.workspaceId,
            contentId,
            meta.expectedVersion,
            scope.userId,
            scope.workspaceId,
            scope.workspaceId,
            scope.userId,
            scope.userId
          )
      : db
          .prepare(
            `UPDATE content_items
             SET title = ?, updated_at = ?, version = version + 1
             WHERE workspace_id = ?
               AND id = ?
               AND version = ?
               AND archived_at IS NULL
               AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(CONTENT_UPDATE_STAFF_ROLES)}`
          )
          .bind(
            title,
            nowMs,
            scope.workspaceId,
            contentId,
            meta.expectedVersion,
            scope.workspaceId,
            scope.workspaceId,
            scope.userId
          );

  const resultPayload = {
    id: contentId,
    title,
    version: nextVersion,
  };

  try {
    await executeGuardedBatch(
      scope,
      [
        updateStmt,
        buildBatchGuardStatement(db, {
          workspaceId: scope.workspaceId,
          requestId: scope.requestId,
          expectedChanges: 1,
          nowMs,
        }),
        buildAuditEventStatement(scope, {
          action: "content.update",
          entityType: "content_item",
          entityId: contentId,
          diff: { title, version: nextVersion },
          occurredAt: nowMs,
        }),
        buildOutboxEventStatement(scope, {
          eventKey: `content.updated:${contentId}:v${nextVersion}`,
          eventType: "content.updated",
          entityId: contentId,
          payload: { title, version: nextVersion },
          nowMs,
        }),
        ...buildIdempotencyStatements(scope, {
          operation: `content.update:${contentId}`,
          requestKey: replay.requestKey,
          payloadHash: replay.payloadHash,
          resourceId: contentId,
          result: resultPayload,
          nowMs,
        }),
      ],
      {
        onGuardFailStatus: 409,
        onGuardFailCode: "VERSION_CONFLICT",
      }
    );
  } catch (error) {
    const resolved = await resolveIdempotencyConflict<
      Omit<UpdateContentItemResult, "replayed">
    >(scope, error, {
      operation: `content.update:${contentId}`,
      requestKey: replay.requestKey,
      payload: updatePayload,
      nowMs,
      verifyReplayAccess: verifyUpdateReplay,
    });
    return {
      ...resolved.result,
      replayed: true,
    };
  }

  return {
    ...resultPayload,
    replayed: false,
  };
}

export async function listScopedTasks(
  scope: Scope,
  params?: {
    limit?: number;
  }
): Promise<ScopedTaskSummaryDto[]> {
  assertValidScope(scope);
  const limit = normalizePageLimit(params?.limit, scope.requestId);

  const sql =
    scope.role === "kol"
      ? `SELECT ${TASK_SUMMARY_SELECT_SQL}
         FROM production_tasks t
         WHERE t.workspace_id = ?
           AND t.archived_at IS NULL
           AND t.assigned_to = ?
           AND (
             t.content_id IS NULL
             OR EXISTS (
               SELECT 1 FROM content_items c
               INNER JOIN job_assignments ja
                 ON ja.workspace_id = c.workspace_id
                AND ja.job_id = c.job_id
                AND ja.user_id = ?
                AND ja.state = 'active'
               WHERE c.workspace_id = t.workspace_id
                 AND c.id = t.content_id
                 AND c.archived_at IS NULL
                 AND c.assigned_to = ?
             )
           )
         ORDER BY (t.due_date IS NULL) ASC, t.due_date ASC, t.id ASC
         LIMIT ?`
      : `SELECT ${TASK_SUMMARY_SELECT_SQL}
         FROM production_tasks t
         WHERE t.workspace_id = ?
           AND t.archived_at IS NULL
         ORDER BY (t.due_date IS NULL) ASC, t.due_date ASC, t.id ASC
         LIMIT ?`;

  const bindings =
    scope.role === "kol"
      ? [scope.workspaceId, scope.userId, scope.userId, scope.userId, limit]
      : [scope.workspaceId, limit];

  let rows: RawTaskSummaryRow[];
  try {
    const res = await scope.bindings.db
      .prepare(sql)
      .bind(...bindings)
      .all<RawTaskSummaryRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return rows.map(projectTaskSummary);
}
