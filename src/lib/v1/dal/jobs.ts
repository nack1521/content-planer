import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import {
  getContentItemSelectSqlForRole,
  JOB_KOL_SELECT_SQL,
  JOB_STAFF_SELECT_SQL,
  JOB_VIEWER_SELECT_SQL,
  projectContentItemForRole,
  projectJobForRole,
  type ContentItemDto,
  type RawContentItemRow,
  type RawJobRow,
  type RoleScopedJobDto,
} from "@/lib/v1/dal/dto";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import { assertKvFlagEnabled } from "@/lib/v1/dal/flags";
import {
  buildIdempotencyStatements,
  checkIdempotencyReplay,
  resolveIdempotencyConflict,
} from "@/lib/v1/dal/idempotency";
import { buildOutboxEventStatement } from "@/lib/v1/dal/outbox";
import {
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
  assertHashtagsArray,
  assertNoUnknownKeys,
  assertOptionalEnumValue,
  assertOptionalText,
  assertPlatformsArray,
  assertRequiredText,
  assertSafeHttpUrl,
  assertValidOptionalDateOnly,
  CONTENT_FORMATS,
  CONTENT_GOALS,
  CONTENT_TYPES,
  getBangkokDateOnly,
  getBangkokYear,
  MEDIA_KINDS,
} from "@/lib/v1/dal/validation";

import {
  JOB_DELIVERY_STATUSES,
  JOB_INQUIRY_STATUSES,
  JOB_MODES,
  JOB_SHIPPING_STATUSES,
  JOB_STATUSES,
  type JobDeliveryStatus,
  type JobInquiryStatus,
  type JobMode,
  type JobShippingStatus,
  type JobStatus,
} from "@/lib/v1/dal/constants";

export {
  JOB_DELIVERY_STATUSES,
  JOB_INQUIRY_STATUSES,
  JOB_MODES,
  JOB_SHIPPING_STATUSES,
  JOB_STATUSES,
  type JobDeliveryStatus,
  type JobInquiryStatus,
  type JobMode,
  type JobShippingStatus,
  type JobStatus,
};

export const MAX_SATANG = 9_000_000_000_000;

const JOB_DECISION_ROLES: readonly WorkspaceRole[] = ["owner", "manager"];
const JOB_DRAFT_ROLES: readonly WorkspaceRole[] = ["owner", "manager", "secretary"];
const JOB_DRAFT_STATUSES: readonly JobStatus[] = ["new", "needs_info"];
const JOB_DECISION_STATUSES: readonly JobStatus[] = [
  "accepted",
  "declined",
  "completed",
  "cancelled",
];

// §3.3 #1 state machine
const ALLOWED_JOB_TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  new: ["needs_info", "accepted", "declined"],
  needs_info: ["new", "accepted", "declined"],
  accepted: ["completed", "cancelled"],
  declined: [],
  completed: [],
  cancelled: [],
};

export const JOB_LIST_SORT_ALLOWLIST: Readonly<Record<string, SortColumnSpec>> = {
  created_at: { columnSql: "j.created_at", nullable: false },
  updated_at: { columnSql: "j.updated_at", nullable: false },
  deadline_date: { columnSql: "j.deadline_date", nullable: true },
  title: { columnSql: "j.title", nullable: false },
  status: { columnSql: "j.status", nullable: false },
  code: { columnSql: "j.code", nullable: false },
};

export interface JobAssignmentDto {
  id: string;
  jobId: string;
  userId: string;
  displayName: string;
  email: string | null;
  feeSatang: number;
  state: "active" | "removed";
  version: number;
  updatedAt: number;
}

export interface JobActivityDto {
  id: string;
  action: string;
  actorUserId: string | null;
  occurredAt: number;
}

export interface JobDetailDto {
  job: RoleScopedJobDto;
  assignments: JobAssignmentDto[];
  contents: ContentItemDto[];
  activity: JobActivityDto[];
}

export interface FilteredJobsListResult {
  items: RoleScopedJobDto[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface JobFilterParams {
  search?: string;
  status?: string;
  mode?: string;
  archived?: "active" | "archived" | "all";
  sortField?: string;
  sortDirection?: string;
  page?: number;
  limit?: number;
}

interface RawAssignmentRow {
  id: string;
  job_id: string;
  user_id: string;
  display_name: string;
  email_normalized: string;
  fee_satang: number;
  state: "active" | "removed";
  version: number;
  updated_at: number;
}

interface RawActivityRow {
  id: string;
  action: string;
  actor_user_id: string | null;
  occurred_at: number;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function assertNonNegativeInt(
  raw: unknown,
  max: number,
  requestId: string,
  field: string
): number {
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > max
  ) {
    throw new DalError(422, "INVALID_INPUT", requestId, `Invalid ${field}`);
  }
  return raw;
}

function assertOptionalSafeUrl(raw: unknown, requestId: string): string | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  return assertSafeHttpUrl(raw, requestId);
}

function canSearchJobPrivateFields(role: WorkspaceRole): boolean {
  return role === "owner" || role === "manager" || role === "secretary";
}

async function verifyJobReplayAccess(
  scope: Scope,
  jobId: string,
  allowedRoles: readonly WorkspaceRole[]
): Promise<void> {
  if (!allowedRoles.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  await getScopedJobDetail(scope, jobId);
}

/**
 * Filtered, whitelisted-sorted, server-paginated list of jobs (25/page, max 100).
 * - Enforces KV flag `jobs` + D1 module guard.
 * - KOL sees ONLY active assigned jobs with own agreedFeeSatang (SEC05).
 * - Viewer & KOL never see or search `budget_satang` or `private_notes`.
 */
export async function listScopedJobsFiltered(
  scope: Scope,
  params?: JobFilterParams
): Promise<FilteredJobsListResult> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  const pageSize = normalizePageLimit(
    params?.limit ?? DEFAULT_PAGE_SIZE,
    scope.requestId
  );
  const rawPage = params?.page ?? 1;
  if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > 10000) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid page number");
  }

  const sort = resolveSortSpec(
    params?.sortField,
    params?.sortDirection,
    JOB_LIST_SORT_ALLOWLIST,
    { field: "created_at", direction: "desc" },
    "j.id",
    scope.requestId
  );

  const isKol = scope.role === "kol";
  const fromClause = isKol
    ? `FROM jobs j
       INNER JOIN job_assignments ja
         ON ja.workspace_id = j.workspace_id
        AND ja.job_id = j.id
        AND ja.user_id = ?
        AND ja.state = 'active'`
    : `FROM jobs j`;

  const bindings: unknown[] = isKol ? [scope.userId] : [];
  const whereParts: string[] = ["j.workspace_id = ?"];
  bindings.push(scope.workspaceId);

  const archivedMode = params?.archived ?? "active";
  if (archivedMode === "active") {
    whereParts.push("j.archived_at IS NULL");
  } else if (archivedMode === "archived") {
    whereParts.push("j.archived_at IS NOT NULL");
  } else if (archivedMode !== "all") {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid archived filter");
  }

  if (params?.status) {
    const status = assertEnumValue(params.status, JOB_STATUSES, scope.requestId, "status");
    whereParts.push("j.status = ?");
    bindings.push(status);
  }

  if (params?.mode) {
    const mode = assertEnumValue(params.mode, JOB_MODES, scope.requestId, "mode");
    whereParts.push("j.mode = ?");
    bindings.push(mode);
  }

  const searchTrimmed = params?.search?.trim() ?? "";
  if (searchTrimmed.length > 0) {
    if (searchTrimmed.length > 100) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Search too long");
    }
    const pattern = `%${escapeLike(searchTrimmed)}%`;
    if (canSearchJobPrivateFields(scope.role)) {
      whereParts.push(
        "(j.title LIKE ? ESCAPE '\\' OR j.code LIKE ? ESCAPE '\\' OR COALESCE(j.brand, '') LIKE ? ESCAPE '\\' OR COALESCE(j.location, '') LIKE ? ESCAPE '\\' OR COALESCE(j.private_notes, '') LIKE ? ESCAPE '\\')"
      );
      bindings.push(pattern, pattern, pattern, pattern, pattern);
    } else {
      whereParts.push(
        "(j.title LIKE ? ESCAPE '\\' OR j.code LIKE ? ESCAPE '\\' OR COALESCE(j.brand, '') LIKE ? ESCAPE '\\' OR COALESCE(j.location, '') LIKE ? ESCAPE '\\')"
      );
      bindings.push(pattern, pattern, pattern, pattern);
    }
  }

  const whereSql = whereParts.join(" AND ");
  const selectSql = isKol
    ? JOB_KOL_SELECT_SQL
    : scope.role === "viewer"
      ? JOB_VIEWER_SELECT_SQL
      : JOB_STAFF_SELECT_SQL;

  let totalCount: number;
  try {
    const countRow = await scope.bindings.db
      .prepare(`SELECT COUNT(*) AS cnt ${fromClause} WHERE ${whereSql}`)
      .bind(...bindings)
      .first<{ cnt: number }>();
    totalCount = Number(countRow?.cnt ?? 0);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const clampedPage = Math.min(rawPage, totalPages);
  const offset = (clampedPage - 1) * pageSize;

  let rows: RawJobRow[];
  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT ${selectSql}
         ${fromClause}
         WHERE ${whereSql}
         ORDER BY ${sort.orderBySql}
         LIMIT ? OFFSET ?`
      )
      .bind(...bindings, pageSize, offset)
      .all<RawJobRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    items: rows.map((row) => projectJobForRole(scope.role, row)),
    totalCount,
    page: clampedPage,
    pageSize,
    totalPages,
  };
}

/**
 * Reads a single workspace-scoped job detail with strict role filtering (SEC05):
 * - KOL sees ONLY own active assignment + own assigned content items (never other KOLs or team counts).
 * - Viewer sees no financial fees/assignments and no privateNotes/budgetSatang.
 */
export async function getScopedJobDetail(
  scope: Scope,
  jobId: string
): Promise<JobDetailDto> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  const id = jobId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const isKol = scope.role === "kol";
  const selectSql = isKol
    ? JOB_KOL_SELECT_SQL
    : scope.role === "viewer"
      ? JOB_VIEWER_SELECT_SQL
      : JOB_STAFF_SELECT_SQL;

  const jobSql = isKol
    ? `SELECT ${selectSql}
       FROM jobs j
       INNER JOIN job_assignments ja
         ON ja.workspace_id = j.workspace_id
        AND ja.job_id = j.id
        AND ja.user_id = ?
        AND ja.state = 'active'
       WHERE j.workspace_id = ? AND j.id = ?
       LIMIT 1`
    : `SELECT ${selectSql}
       FROM jobs j
       WHERE j.workspace_id = ? AND j.id = ?
       LIMIT 1`;

  const jobBindings = isKol
    ? [scope.userId, scope.workspaceId, id]
    : [scope.workspaceId, id];

  let row: RawJobRow | null;
  try {
    row = await scope.bindings.db
      .prepare(jobSql)
      .bind(...jobBindings)
      .first<RawJobRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;

  // Assignments: Staff sees all; KOL sees ONLY own active row; Viewer sees none (no fees).
  const loadAssignments = async (): Promise<JobAssignmentDto[]> => {
    if (scope.role === "viewer") {
      return [];
    }
    const sql = isKol
      ? `SELECT ja.id, ja.job_id, ja.user_id, u.display_name, u.email_normalized,
                ja.fee_satang, ja.state, ja.version, ja.updated_at
         FROM job_assignments ja
         INNER JOIN users u ON u.id = ja.user_id
         WHERE ja.workspace_id = ? AND ja.job_id = ? AND ja.user_id = ? AND ja.state = 'active'
         LIMIT 1`
      : `SELECT ja.id, ja.job_id, ja.user_id, u.display_name, u.email_normalized,
                ja.fee_satang, ja.state, ja.version, ja.updated_at
         FROM job_assignments ja
         INNER JOIN users u ON u.id = ja.user_id
         WHERE ja.workspace_id = ? AND ja.job_id = ?
         ORDER BY (ja.state = 'active') DESC, ja.created_at ASC, ja.id ASC
         LIMIT 100`;
    const binds = isKol
      ? [scope.workspaceId, id, scope.userId]
      : [scope.workspaceId, id];
    const res = await db.prepare(sql).bind(...binds).all<RawAssignmentRow>();
    return (res.results ?? []).map((a) => ({
      id: a.id,
      jobId: a.job_id,
      userId: a.user_id,
      displayName: a.display_name,
      email: isKol ? null : a.email_normalized,
      feeSatang: Number(a.fee_satang),
      state: a.state,
      version: a.version,
      updatedAt: a.updated_at,
    }));
  };

  // Linked content items: KOL sees ONLY content assigned to self on this job (SEC05).
  const loadContents = async (): Promise<ContentItemDto[]> => {
    const sql = isKol
      ? `SELECT ${getContentItemSelectSqlForRole("kol")}
         FROM content_items c
         WHERE c.workspace_id = ?
           AND c.job_id = ?
           AND c.archived_at IS NULL
           AND c.assigned_to = ?
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT 100`
      : `SELECT ${getContentItemSelectSqlForRole(scope.role)}
         FROM content_items c
         WHERE c.workspace_id = ?
           AND c.job_id = ?
           AND c.archived_at IS NULL
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT 100`;
    const binds = isKol
      ? [scope.workspaceId, id, scope.userId]
      : [scope.workspaceId, id];
    const res = await db.prepare(sql).bind(...binds).all<RawContentItemRow>();
    return (res.results ?? []).map((c) => projectContentItemForRole(c, scope.role));
  };

  const loadActivity = async (): Promise<JobActivityDto[]> => {
    if (isKol) {
      // Do not leak team assignment events or fee changes to KOL.
      return [];
    }
    const res = await db
      .prepare(
        `SELECT id, action, actor_user_id, occurred_at
         FROM audit_events
         WHERE workspace_id = ? AND entity_type = 'job' AND entity_id = ?
         ORDER BY occurred_at DESC, id DESC
         LIMIT 20`
      )
      .bind(scope.workspaceId, id)
      .all<RawActivityRow>();
    return (res.results ?? []).map((a) => ({
      id: a.id,
      action: a.action,
      actorUserId: a.actor_user_id,
      occurredAt: a.occurred_at,
    }));
  };

  try {
    const [assignments, contents, activity] = await Promise.all([
      loadAssignments(),
      loadContents(),
      loadActivity(),
    ]);
    return {
      job: projectJobForRole(scope.role, row),
      assignments,
      contents,
      activity,
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

const CREATE_JOB_ALLOWED_KEYS = new Set([
  "title",
  "brand",
  "mode",
  "clipCount",
  "postCount",
  "description",
  "briefUrl",
  "location",
  "budgetSatang",
  "terms",
  "privateNotes",
  "status",
  "deadlineDate",
  "acceptedDate",
  "shootDate",
  "editDate",
  "publishDate",
  "inquiryStatus",
  "shippingStatus",
  "deliveryStatus",
  "idempotencyKey",
]);

/**
 * Atomically allocates J26xxx via number_counters (kind='job', Bangkok Gregorian year)
 * and inserts a new job inside a single guarded D1 batch (§4.3 / §5 #5).
 */
export async function createScopedJob(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ job: RoleScopedJobDto; replayed: boolean }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  if (!JOB_DRAFT_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "code",
    "version",
    "received_at",
    "receivedAt",
    "archived_at",
    "archivedAt",
    "created_at",
    "updated_at",
    "createdAt",
    "updatedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, CREATE_JOB_ALLOWED_KEYS, scope.requestId);

  const title = assertRequiredText(body.title, 200, scope.requestId, "title");
  const brand = assertOptionalText(body.brand, 120, scope.requestId, "brand");
  const mode: JobMode =
    body.mode === undefined
      ? "online"
      : assertEnumValue(body.mode, JOB_MODES, scope.requestId, "mode");
  const clipCount =
    body.clipCount === undefined
      ? 0
      : assertNonNegativeInt(body.clipCount, 1000, scope.requestId, "clipCount");
  const postCount =
    body.postCount === undefined
      ? 0
      : assertNonNegativeInt(body.postCount, 1000, scope.requestId, "postCount");
  const description = assertOptionalText(body.description, 4000, scope.requestId, "description");
  const briefUrl = assertOptionalSafeUrl(body.briefUrl, scope.requestId);
  const location = assertOptionalText(body.location, 300, scope.requestId, "location");
  const budgetSatang =
    body.budgetSatang === undefined
      ? 0
      : assertNonNegativeInt(body.budgetSatang, MAX_SATANG, scope.requestId, "budgetSatang");
  const terms = assertOptionalText(body.terms, 4000, scope.requestId, "terms");
  const privateNotes = assertOptionalText(
    body.privateNotes,
    4000,
    scope.requestId,
    "privateNotes"
  );
  const status: JobStatus =
    body.status === undefined
      ? "new"
      : assertEnumValue(body.status, JOB_STATUSES, scope.requestId, "status");

  // Only Owner/Manager can create a job directly in a decided state (§3.2).
  const isDecisionState = (JOB_DECISION_STATUSES as readonly string[]).includes(status);
  if (isDecisionState && !JOB_DECISION_ROLES.includes(scope.role)) {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Secretary cannot accept, decline, complete, or cancel jobs"
    );
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const deadlineDate = assertValidOptionalDateOnly(
    body.deadlineDate,
    scope.requestId,
    "deadlineDate"
  );
  const rawAcceptedDate = assertValidOptionalDateOnly(
    body.acceptedDate,
    scope.requestId,
    "acceptedDate"
  );
  const acceptedDate =
    rawAcceptedDate ?? (status === "accepted" ? getBangkokDateOnly(nowMs) : null);
  const shootDate = assertValidOptionalDateOnly(
    body.shootDate,
    scope.requestId,
    "shootDate"
  );
  const editDate = assertValidOptionalDateOnly(
    body.editDate,
    scope.requestId,
    "editDate"
  );
  const publishDate = assertValidOptionalDateOnly(
    body.publishDate,
    scope.requestId,
    "publishDate"
  );
  const inquiryStatus: JobInquiryStatus =
    body.inquiryStatus === undefined
      ? "none"
      : assertEnumValue(body.inquiryStatus, JOB_INQUIRY_STATUSES, scope.requestId, "inquiryStatus");
  const shippingStatus: JobShippingStatus =
    body.shippingStatus === undefined
      ? "not_required"
      : assertEnumValue(body.shippingStatus, JOB_SHIPPING_STATUSES, scope.requestId, "shippingStatus");
  const deliveryStatus: JobDeliveryStatus =
    body.deliveryStatus === undefined
      ? "not_started"
      : assertEnumValue(body.deliveryStatus, JOB_DELIVERY_STATUSES, scope.requestId, "deliveryStatus");

  const receivedAt = status === "accepted" ? nowMs : null;
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const canonicalPayload = {
    title,
    brand,
    mode,
    clipCount,
    postCount,
    description,
    briefUrl,
    location,
    budgetSatang,
    terms,
    privateNotes,
    status,
    deadlineDate,
    acceptedDate,
    shootDate,
    editDate,
    publishDate,
    inquiryStatus,
    shippingStatus,
    deliveryStatus,
  };

  const allowedCreateRoles = isDecisionState ? JOB_DECISION_ROLES : JOB_DRAFT_ROLES;

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: "job.create.v1",
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: (resourceId) =>
        verifyJobReplayAccess(scope, resourceId, allowedCreateRoles),
    });
    if (replay.replayed && replay.resourceId) {
      const detail = await getScopedJobDetail(scope, replay.resourceId);
      return { job: detail.job, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  const jobId = randomUUID();
  const bangkokYear = getBangkokYear(nowMs);
  const yearShort = String(bangkokYear % 100).padStart(2, "0");
  const db = scope.bindings.db;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO number_counters (workspace_id, kind, year, next_value)
         VALUES (?, 'job', ?, 2)
         ON CONFLICT(workspace_id, kind, year) DO UPDATE SET
           next_value = number_counters.next_value + 1`
      )
      .bind(scope.workspaceId, bangkokYear),
    db
      .prepare(
        `INSERT INTO jobs (
           id, workspace_id, code, title, brand, mode,
           clip_count, post_count, description, brief_url, location,
           budget_satang, terms, private_notes, status, received_at,
           deadline_date, accepted_date, shoot_date, edit_date, publish_date,
           inquiry_status, shipping_status, delivery_status,
           cancel_reason, created_by, created_at, updated_at, version
         )
         SELECT
           ?, ?, 'J' || ? || printf('%03d', nc.next_value - 1), ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?,
           NULL, ?, ?, ?, 1
         FROM number_counters nc
         WHERE nc.workspace_id = ?
           AND nc.kind = 'job'
           AND nc.year = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(allowedCreateRoles)}`
      )
      .bind(
        jobId,
        scope.workspaceId,
        yearShort,
        title,
        brand,
        mode,
        clipCount,
        postCount,
        description,
        briefUrl,
        location,
        budgetSatang,
        terms,
        privateNotes,
        status,
        receivedAt,
        deadlineDate,
        acceptedDate,
        shootDate,
        editDate,
        publishDate,
        inquiryStatus,
        shippingStatus,
        deliveryStatus,
        scope.userId,
        nowMs,
        nowMs,
        scope.workspaceId,
        bangkokYear,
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
      action: status === "accepted" ? "job.accept" : "job.create",
      entityType: "job",
      entityId: jobId,
      diff: { title, status, mode },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `job.created:${jobId}:v1`,
      eventType: "job.created",
      entityId: jobId,
      payload: { title, status },
      nowMs,
    }),
  ];

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: "job.create.v1",
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: jobId,
        result: { id: jobId },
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
          operation: "job.create.v1",
          requestKey: idemMeta.requestKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: (resourceId) =>
            verifyJobReplayAccess(scope, resourceId, allowedCreateRoles),
        }
      );
      if (resolved.resourceId) {
        const detail = await getScopedJobDetail(scope, resolved.resourceId);
        return { job: detail.job, replayed: true };
      }
    }
    throw error;
  }

  const detail = await getScopedJobDetail(scope, jobId);
  return { job: detail.job, replayed: false };
}

const UPDATE_JOB_ALLOWED_KEYS = new Set([
  ...CREATE_JOB_ALLOWED_KEYS,
  "cancelReason",
  "expectedVersion",
]);

/**
 * Updates a job and enforces §3.3 #1 state machine, role guards in SQL WHERE,
 * optimistic version conflict (409), and idempotent acceptance (received_at once).
 */
export async function updateScopedJob(
  scope: Scope,
  jobId: string,
  rawBody: unknown,
  meta?: { expectedVersion?: number; idempotencyKey?: string | null; nowMs?: number }
): Promise<{ job: RoleScopedJobDto; replayed: boolean }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  if (!JOB_DRAFT_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = jobId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "code",
    "version",
    "received_at",
    "receivedAt",
    "archived_at",
    "archivedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, UPDATE_JOB_ALLOWED_KEYS, scope.requestId);

  const expectedVersion = assertExpectedVersion(
    meta?.expectedVersion ?? body.expectedVersion,
    scope.requestId
  );

  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const opName = `job.update.v1:${id}`;
  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: { ...body, expectedVersion },
      nowMs,
      verifyReplayAccess: (resourceId) =>
        verifyJobReplayAccess(scope, resourceId, JOB_DRAFT_ROLES),
    });
    if (replay.replayed && replay.resourceId) {
      const detail = await getScopedJobDetail(scope, replay.resourceId);
      return { job: detail.job, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  const currentDetail = await getScopedJobDetail(scope, id);
  const current = currentDetail.job;
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const staffCurrent = current as Extract<RoleScopedJobDto, { budgetSatang: number }>;
  const currentStatus = current.status as JobStatus;

  const nextStatus: JobStatus =
    body.status !== undefined
      ? assertEnumValue(body.status, JOB_STATUSES, scope.requestId, "status")
      : currentStatus;

  const isStatusChange = nextStatus !== currentStatus;
  if (isStatusChange) {
    const allowedNext = ALLOWED_JOB_TRANSITIONS[currentStatus] ?? [];
    if (!allowedNext.includes(nextStatus)) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        `Invalid job status transition from ${currentStatus} to ${nextStatus}`
      );
    }
  }

  // §3.2: Secretary may draft/request info only (new <-> needs_info), never decide accepted/declined/completed/cancelled.
  const requiresDecisionRole =
    isStatusChange && !(JOB_DRAFT_STATUSES as readonly string[]).includes(nextStatus);
  if (requiresDecisionRole && !JOB_DECISION_ROLES.includes(scope.role)) {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Secretary cannot accept, decline, complete, or cancel jobs"
    );
  }

  const nextTitle =
    body.title !== undefined
      ? assertRequiredText(body.title, 200, scope.requestId, "title")
      : current.title;
  const nextBrand =
    body.brand !== undefined
      ? assertOptionalText(body.brand, 120, scope.requestId, "brand")
      : current.brand;
  const nextMode: JobMode =
    body.mode !== undefined
      ? assertEnumValue(body.mode, JOB_MODES, scope.requestId, "mode")
      : (current.mode as JobMode);
  const nextClipCount =
    body.clipCount !== undefined
      ? assertNonNegativeInt(body.clipCount, 1000, scope.requestId, "clipCount")
      : current.clipCount;
  const nextPostCount =
    body.postCount !== undefined
      ? assertNonNegativeInt(body.postCount, 1000, scope.requestId, "postCount")
      : current.postCount;
  const nextDescription =
    body.description !== undefined
      ? assertOptionalText(body.description, 4000, scope.requestId, "description")
      : current.description;
  const nextBriefUrl =
    body.briefUrl !== undefined
      ? assertOptionalSafeUrl(body.briefUrl, scope.requestId)
      : current.briefUrl;
  const nextLocation =
    body.location !== undefined
      ? assertOptionalText(body.location, 300, scope.requestId, "location")
      : current.location;
  const nextBudgetSatang =
    body.budgetSatang !== undefined
      ? assertNonNegativeInt(body.budgetSatang, MAX_SATANG, scope.requestId, "budgetSatang")
      : staffCurrent.budgetSatang;
  const nextTerms =
    body.terms !== undefined
      ? assertOptionalText(body.terms, 4000, scope.requestId, "terms")
      : current.terms;
  const nextPrivateNotes =
    body.privateNotes !== undefined
      ? assertOptionalText(body.privateNotes, 4000, scope.requestId, "privateNotes")
      : staffCurrent.privateNotes;
  const nextDeadlineDate =
    body.deadlineDate !== undefined
      ? assertValidOptionalDateOnly(body.deadlineDate, scope.requestId, "deadlineDate")
      : current.deadlineDate;
  const becomingAccepted = isStatusChange && nextStatus === "accepted";
  const nextAcceptedDate =
    body.acceptedDate !== undefined
      ? assertValidOptionalDateOnly(body.acceptedDate, scope.requestId, "acceptedDate")
      : becomingAccepted && current.acceptedDate === null
        ? getBangkokDateOnly(nowMs)
        : current.acceptedDate;
  const nextShootDate =
    body.shootDate !== undefined
      ? assertValidOptionalDateOnly(body.shootDate, scope.requestId, "shootDate")
      : current.shootDate;
  const nextEditDate =
    body.editDate !== undefined
      ? assertValidOptionalDateOnly(body.editDate, scope.requestId, "editDate")
      : current.editDate;
  const nextPublishDate =
    body.publishDate !== undefined
      ? assertValidOptionalDateOnly(body.publishDate, scope.requestId, "publishDate")
      : current.publishDate;
  const nextInquiryStatus: JobInquiryStatus =
    body.inquiryStatus !== undefined
      ? assertEnumValue(body.inquiryStatus, JOB_INQUIRY_STATUSES, scope.requestId, "inquiryStatus")
      : (staffCurrent.inquiryStatus as JobInquiryStatus);
  const nextShippingStatus: JobShippingStatus =
    body.shippingStatus !== undefined
      ? assertEnumValue(body.shippingStatus, JOB_SHIPPING_STATUSES, scope.requestId, "shippingStatus")
      : (current.shippingStatus as JobShippingStatus);
  const nextDeliveryStatus: JobDeliveryStatus =
    body.deliveryStatus !== undefined
      ? assertEnumValue(body.deliveryStatus, JOB_DELIVERY_STATUSES, scope.requestId, "deliveryStatus")
      : (current.deliveryStatus as JobDeliveryStatus);
  const nextCancelReason =
    body.cancelReason !== undefined
      ? assertOptionalText(body.cancelReason, 500, scope.requestId, "cancelReason")
      : staffCurrent.cancelReason;

  if (nextStatus === "cancelled" && !nextCancelReason) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "cancelReason is required when cancelling");
  }

  const allowedWriteRoles = requiresDecisionRole ? JOB_DECISION_ROLES : JOB_DRAFT_ROLES;
  const db = scope.bindings.db;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE jobs
         SET title = ?, brand = ?, mode = ?, clip_count = ?, post_count = ?,
             description = ?, brief_url = ?, location = ?, budget_satang = ?,
             terms = ?, private_notes = ?, status = ?,
             received_at = CASE WHEN ? = 1 THEN COALESCE(received_at, ?) ELSE received_at END,
             deadline_date = ?, accepted_date = ?, shoot_date = ?, edit_date = ?, publish_date = ?,
             inquiry_status = ?, shipping_status = ?,
             delivery_status = ?, cancel_reason = ?,
             updated_at = ?, version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND version = ?
           AND archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(allowedWriteRoles)}`
      )
      .bind(
        nextTitle,
        nextBrand,
        nextMode,
        nextClipCount,
        nextPostCount,
        nextDescription,
        nextBriefUrl,
        nextLocation,
        nextBudgetSatang,
        nextTerms,
        nextPrivateNotes,
        nextStatus,
        becomingAccepted ? 1 : 0,
        nowMs,
        nextDeadlineDate,
        nextAcceptedDate,
        nextShootDate,
        nextEditDate,
        nextPublishDate,
        nextInquiryStatus,
        nextShippingStatus,
        nextDeliveryStatus,
        nextCancelReason,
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
      action: becomingAccepted ? "job.accept" : isStatusChange ? `job.${nextStatus}` : "job.update",
      entityType: "job",
      entityId: id,
      diff: {
        title: nextTitle,
        status: nextStatus,
        previousStatus: currentStatus,
        version: expectedVersion + 1,
      },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `job.updated:${id}:v${expectedVersion + 1}`,
      eventType: becomingAccepted ? "job.accepted" : "job.updated",
      entityId: id,
      payload: { status: nextStatus, version: expectedVersion + 1 },
      nowMs,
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
          verifyReplayAccess: (resourceId) =>
            verifyJobReplayAccess(scope, resourceId, allowedWriteRoles),
        }
      );
      if (resolved.resourceId) {
        const detail = await getScopedJobDetail(scope, resolved.resourceId);
        return { job: detail.job, replayed: true };
      }
    }
    throw error;
  }

  const updated = await getScopedJobDetail(scope, id);
  return { job: updated.job, replayed: false };
}

/**
 * Duplicates a job safely (§3.3 #1):
 * - Resets status='new', received_at=NULL, cancel_reason=NULL, inquiry/shipping/delivery defaults
 * - Allocates new J26xxx code atomically
 * - NEVER copies job_assignments, received_at, content_items, or finances.
 */
export async function duplicateScopedJob(
  scope: Scope,
  sourceJobId: string,
  meta?: { titleOverride?: string; idempotencyKey?: string | null; nowMs?: number }
): Promise<{ job: RoleScopedJobDto; replayed: boolean }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  if (!JOB_DRAFT_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const sourceId = sourceJobId.trim();
  if (!sourceId) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey = meta?.idempotencyKey?.trim() || null;
  const opName = `job.duplicate.v1:${sourceId}`;

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: { sourceId, titleOverride: meta?.titleOverride ?? null },
      nowMs,
      verifyReplayAccess: (resourceId) =>
        verifyJobReplayAccess(scope, resourceId, JOB_DRAFT_ROLES),
    });
    if (replay.replayed && replay.resourceId) {
      const detail = await getScopedJobDetail(scope, replay.resourceId);
      return { job: detail.job, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  const sourceDetail = await getScopedJobDetail(scope, sourceId);
  const src = sourceDetail.job as Extract<RoleScopedJobDto, { budgetSatang: number }>;
  if (src.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nextTitle = meta?.titleOverride
    ? assertRequiredText(meta.titleOverride, 200, scope.requestId, "title")
    : `${src.title} (Copy)`.slice(0, 200);

  const newId = randomUUID();
  const bangkokYear = getBangkokYear(nowMs);
  const yearShort = String(bangkokYear % 100).padStart(2, "0");
  const db = scope.bindings.db;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO number_counters (workspace_id, kind, year, next_value)
         VALUES (?, 'job', ?, 2)
         ON CONFLICT(workspace_id, kind, year) DO UPDATE SET
           next_value = number_counters.next_value + 1`
      )
      .bind(scope.workspaceId, bangkokYear),
    db
      .prepare(
        `INSERT INTO jobs (
           id, workspace_id, code, title, brand, mode,
           clip_count, post_count, description, brief_url, location,
           budget_satang, terms, private_notes, status, received_at,
           deadline_date, accepted_date, shoot_date, edit_date, publish_date,
           inquiry_status, shipping_status, delivery_status,
           cancel_reason, created_by, created_at, updated_at, version
         )
         SELECT
           ?, ?, 'J' || ? || printf('%03d', nc.next_value - 1), ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, 'new', NULL,
           NULL, NULL, NULL, NULL, NULL,
           'none', 'not_required', 'not_started',
           NULL, ?, ?, ?, 1
         FROM number_counters nc
         WHERE nc.workspace_id = ?
           AND nc.kind = 'job'
           AND nc.year = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(JOB_DRAFT_ROLES)}`
      )
      .bind(
        newId,
        scope.workspaceId,
        yearShort,
        nextTitle,
        src.brand,
        src.mode,
        src.clipCount,
        src.postCount,
        src.description,
        src.briefUrl,
        src.location,
        src.budgetSatang,
        src.terms,
        src.privateNotes,
        scope.userId,
        nowMs,
        nowMs,
        scope.workspaceId,
        bangkokYear,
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
      action: "job.duplicate",
      entityType: "job",
      entityId: newId,
      diff: { sourceJobId: sourceId, title: nextTitle },
      occurredAt: nowMs,
    }),
  ];

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: newId,
        result: { id: newId },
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
          operation: opName,
          requestKey: idemMeta.requestKey,
          payload: { sourceId, titleOverride: meta?.titleOverride ?? null },
          nowMs,
          verifyReplayAccess: (resourceId) =>
            verifyJobReplayAccess(scope, resourceId, JOB_DRAFT_ROLES),
        }
      );
      if (resolved.resourceId) {
        const detail = await getScopedJobDetail(scope, resolved.resourceId);
        return { job: detail.job, replayed: true };
      }
    }
    throw error;
  }

  const created = await getScopedJobDetail(scope, newId);
  return { job: created.job, replayed: false };
}

export async function archiveScopedJob(
  scope: Scope,
  jobId: string,
  meta: { expectedVersion: number; nowMs?: number }
): Promise<{ id: string; archivedAt: number; version: number }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  if (!JOB_DECISION_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = jobId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const expectedVersion = assertExpectedVersion(meta.expectedVersion, scope.requestId);
  const nowMs = meta.nowMs ?? Date.now();

  const current = await getScopedJobDetail(scope, id);
  if (current.job.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE jobs
           SET archived_at = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(JOB_DECISION_ROLES)}`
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
        action: "job.archive",
        entityType: "job",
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

/**
 * Assigns a KOL (or workspace member) to a job with an explicit per-KOL `fee_satang`
 * (never derived from `jobs.budget_satang`). Owner/Manager only (SEC11).
 * Re-validates active job, active target member, and active caller role in SQL WHERE.
 */
export async function upsertScopedJobAssignment(
  scope: Scope,
  jobId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{ assignment: JobAssignmentDto }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  if (!JOB_DECISION_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (scope.workspaceKind === "personal") {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Personal workspace does not support KOL assignments");
  }
  const id = jobId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "job_id",
    "jobId",
    "assigned_by",
    "assignedBy",
    "state",
    "version",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["assigneeUserId", "feeSatang", "expectedVersion"]),
    scope.requestId
  );

  const targetUserId = assertRequiredText(
    body.assigneeUserId,
    64,
    scope.requestId,
    "assigneeUserId"
  );
  const feeSatang = assertNonNegativeInt(
    body.feeSatang ?? 0,
    MAX_SATANG,
    scope.requestId,
    "feeSatang"
  );
  const expectedVersion =
    body.expectedVersion !== undefined
      ? assertExpectedVersion(body.expectedVersion, scope.requestId)
      : null;

  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;

  // Verify job exists & is active in workspace (404 cross-tenant / archived).
  const jobRow = await db
    .prepare(
      `SELECT id FROM jobs WHERE workspace_id = ? AND id = ? AND archived_at IS NULL LIMIT 1`
    )
    .bind(scope.workspaceId, id)
    .first<{ id: string }>();
  if (!jobRow) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  // Verify target user is an active member in this workspace.
  const memberRow = await db
    .prepare(
      `SELECT wm.user_id, wm.role
       FROM workspace_members wm
       INNER JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = ? AND wm.user_id = ? AND wm.state = 'active' AND u.state = 'active'
       LIMIT 1`
    )
    .bind(scope.workspaceId, targetUserId)
    .first<{ user_id: string; role: WorkspaceRole }>();
  if (!memberRow) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Target user is not an active workspace member");
  }

  const existing = await db
    .prepare(
      `SELECT id, state, version
       FROM job_assignments
       WHERE workspace_id = ? AND job_id = ? AND user_id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, id, targetUserId)
    .first<{ id: string; state: "active" | "removed"; version: number }>();

  const targetMemberActiveSql = `EXISTS (
    SELECT 1 FROM workspace_members tm
    INNER JOIN users tu ON tu.id = tm.user_id
    WHERE tm.workspace_id = ? AND tm.user_id = ? AND tm.state = 'active' AND tu.state = 'active'
  )`;
  const activeJobSql = `EXISTS (
    SELECT 1 FROM jobs aj
    WHERE aj.workspace_id = ? AND aj.id = ? AND aj.archived_at IS NULL
  )`;

  if (existing) {
    const versionToMatch = expectedVersion ?? existing.version;
    await executeGuardedBatch(
      scope,
      [
        db
          .prepare(
            `UPDATE job_assignments
             SET fee_satang = ?, state = 'active', assigned_by = ?,
                 updated_at = ?, version = version + 1
             WHERE workspace_id = ?
               AND id = ?
               AND version = ?
               AND ${activeJobSql}
               AND ${targetMemberActiveSql}
               AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(JOB_DECISION_ROLES)}`
          )
          .bind(
            feeSatang,
            scope.userId,
            nowMs,
            scope.workspaceId,
            existing.id,
            versionToMatch,
            scope.workspaceId,
            id,
            scope.workspaceId,
            targetUserId,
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
          action: "job_assignment.upsert",
          entityType: "job",
          entityId: id,
          diff: { targetUserId, state: "active", version: versionToMatch + 1 },
          occurredAt: nowMs,
        }),
      ],
      {
        onGuardFailStatus: 409,
        onGuardFailCode: "VERSION_CONFLICT",
      }
    );
  } else {
    const assignmentId = randomUUID();
    await executeGuardedBatch(
      scope,
      [
        db
          .prepare(
            `INSERT INTO job_assignments (
               id, workspace_id, job_id, user_id, fee_satang, state,
               assigned_by, created_at, updated_at, version
             )
             SELECT ?, ?, ?, ?, ?, 'active', ?, ?, ?, 1
             WHERE ${activeJobSql}
               AND ${targetMemberActiveSql}
               AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(JOB_DECISION_ROLES)}`
          )
          .bind(
            assignmentId,
            scope.workspaceId,
            id,
            targetUserId,
            feeSatang,
            scope.userId,
            nowMs,
            nowMs,
            scope.workspaceId,
            id,
            scope.workspaceId,
            targetUserId,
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
          action: "job_assignment.create",
          entityType: "job",
          entityId: id,
          diff: { targetUserId, state: "active" },
          occurredAt: nowMs,
        }),
      ],
      {
        onGuardFailStatus: 403,
        onGuardFailCode: "FORBIDDEN",
      }
    );
  }

  const row = await db
    .prepare(
      `SELECT ja.id, ja.job_id, ja.user_id, u.display_name, u.email_normalized,
              ja.fee_satang, ja.state, ja.version, ja.updated_at
       FROM job_assignments ja
       INNER JOIN users u ON u.id = ja.user_id
       WHERE ja.workspace_id = ? AND ja.job_id = ? AND ja.user_id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, id, targetUserId)
    .first<RawAssignmentRow>();
  if (!row) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    assignment: {
      id: row.id,
      jobId: row.job_id,
      userId: row.user_id,
      displayName: row.display_name,
      email: row.email_normalized,
      feeSatang: Number(row.fee_satang),
      state: row.state,
      version: row.version,
      updatedAt: row.updated_at,
    },
  };
}

/**
 * Revokes a KOL assignment immediately (`state = 'removed'`) so next-request
 * reads, writes, and file-sign checks fail closed (SEC08). Owner/Manager only.
 */
export async function removeScopedJobAssignment(
  scope: Scope,
  jobId: string,
  targetUserId: string,
  meta: { expectedVersion: number; nowMs?: number }
): Promise<{ jobId: string; userId: string; state: "removed"; version: number }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  if (!JOB_DECISION_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = jobId.trim();
  const uid = targetUserId.trim();
  if (!id || !uid) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const expectedVersion = assertExpectedVersion(meta.expectedVersion, scope.requestId);
  const nowMs = meta.nowMs ?? Date.now();
  const db = scope.bindings.db;

  const existing = await db
    .prepare(
      `SELECT id, state, version FROM job_assignments
       WHERE workspace_id = ? AND job_id = ? AND user_id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, id, uid)
    .first<{ id: string; state: string; version: number }>();
  if (!existing) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE job_assignments
           SET state = 'removed', updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND state = 'active'
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(JOB_DECISION_ROLES)}`
        )
        .bind(
          nowMs,
          scope.workspaceId,
          existing.id,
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
        action: "job_assignment.remove",
        entityType: "job",
        entityId: id,
        diff: { targetUserId: uid, state: "removed", version: expectedVersion + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return {
    jobId: id,
    userId: uid,
    state: "removed",
    version: expectedVersion + 1,
  };
}

/**
 * Generates deliverable content_items from an accepted job on explicit Manager/Owner action (§3.3 #1).
 * Never auto-runs on job acceptance; supports optional templateId, count (1..20), and assignedTo.
 */
export async function createJobDeliverables(
  scope: Scope,
  jobId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ items: ContentItemDto[]; replayed: boolean }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "jobs");

  if (!JOB_DECISION_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = jobId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "code",
    "version",
    "status",
    "approved",
    "paid",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "count",
      "templateId",
      "assignedTo",
      "titlePrefix",
      "platforms",
      "format",
      "goal",
      "contentType",
      "mediaKind",
      "acceptedDate",
      "shootDate",
      "editDate",
      "publishDate",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const count = assertNonNegativeInt(body.count ?? 1, 20, scope.requestId, "count");
  if (count < 1) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "count must be 1..20");
  }

  const templateId = assertOptionalText(body.templateId, 64, scope.requestId, "templateId");
  const assignedTo = assertOptionalText(body.assignedTo, 64, scope.requestId, "assignedTo");
  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const db = scope.bindings.db;

  // Ensure planner module is enabled as well before creating content_items (SEC21).
  const plannerMod = await db
    .prepare(
      `SELECT enabled FROM workspace_modules WHERE workspace_id = ? AND module_key = 'planner' LIMIT 1`
    )
    .bind(scope.workspaceId)
    .first<{ enabled: number }>();
  if (!plannerMod || plannerMod.enabled !== 1) {
    throw new DalError(404, "MODULE_DISABLED", scope.requestId);
  }

  const jobDetail = await getScopedJobDetail(scope, id);
  if (jobDetail.job.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (jobDetail.job.status !== "accepted") {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Deliverables can only be generated for accepted jobs"
    );
  }

  // Merge safe template defaults if templateId specified.
  let tplTitlePrefix = "";
  let tplPlatforms: string[] = [];
  let tplFormat: string | null = null;
  let tplGoal: string | null = null;
  let tplContentType = "other";
  let tplMediaKind = "video";
  let tplHashtags: string[] = [];

  if (templateId) {
    const tplRow = await db
      .prepare(
        `SELECT module_key, defaults_json FROM templates
         WHERE workspace_id = ? AND id = ? AND archived_at IS NULL LIMIT 1`
      )
      .bind(scope.workspaceId, templateId)
      .first<{ module_key: string; defaults_json: string }>();
    if (!tplRow || tplRow.module_key !== "content") {
      throw new DalError(404, "NOT_FOUND", scope.requestId);
    }
    try {
      const parsed = JSON.parse(tplRow.defaults_json) as Record<string, unknown>;
      if (typeof parsed.titlePrefix === "string") tplTitlePrefix = parsed.titlePrefix.trim();
      if (Array.isArray(parsed.platforms)) tplPlatforms = assertPlatformsArray(parsed.platforms, scope.requestId);
      if (parsed.format !== undefined) tplFormat = assertOptionalEnumValue(parsed.format, CONTENT_FORMATS, scope.requestId, "format");
      if (parsed.goal !== undefined) tplGoal = assertOptionalEnumValue(parsed.goal, CONTENT_GOALS, scope.requestId, "goal");
      if (parsed.contentType !== undefined) tplContentType = assertEnumValue(parsed.contentType, CONTENT_TYPES, scope.requestId, "contentType");
      if (parsed.mediaKind !== undefined) tplMediaKind = assertEnumValue(parsed.mediaKind, MEDIA_KINDS, scope.requestId, "mediaKind");
      if (Array.isArray(parsed.hashtags)) tplHashtags = assertHashtagsArray(parsed.hashtags, scope.requestId);
    } catch {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid template defaults");
    }
  }

  const titlePrefix =
    assertOptionalText(body.titlePrefix, 120, scope.requestId, "titlePrefix") ??
    tplTitlePrefix;
  const platforms =
    body.platforms !== undefined
      ? assertPlatformsArray(body.platforms, scope.requestId)
      : tplPlatforms;
  const format =
    body.format !== undefined
      ? assertOptionalEnumValue(body.format, CONTENT_FORMATS, scope.requestId, "format")
      : tplFormat;
  const goal =
    body.goal !== undefined
      ? assertOptionalEnumValue(body.goal, CONTENT_GOALS, scope.requestId, "goal")
      : tplGoal;
  const contentType =
    body.contentType !== undefined
      ? assertEnumValue(body.contentType, CONTENT_TYPES, scope.requestId, "contentType")
      : tplContentType;
  const mediaKind =
    body.mediaKind !== undefined
      ? assertEnumValue(body.mediaKind, MEDIA_KINDS, scope.requestId, "mediaKind")
      : tplMediaKind;

  const inheritedAcceptedDate =
    body.acceptedDate !== undefined
      ? assertValidOptionalDateOnly(body.acceptedDate, scope.requestId, "acceptedDate")
      : jobDetail.job.acceptedDate;
  const inheritedShootDate =
    body.shootDate !== undefined
      ? assertValidOptionalDateOnly(body.shootDate, scope.requestId, "shootDate")
      : jobDetail.job.shootDate;
  const inheritedEditDate =
    body.editDate !== undefined
      ? assertValidOptionalDateOnly(body.editDate, scope.requestId, "editDate")
      : jobDetail.job.editDate;
  const inheritedPublishDate =
    body.publishDate !== undefined
      ? assertValidOptionalDateOnly(body.publishDate, scope.requestId, "publishDate")
      : jobDetail.job.publishDate;

  if (assignedTo && scope.workspaceKind === "team") {
    const activeAssign = await db
      .prepare(
        `SELECT ja.id FROM job_assignments ja
         INNER JOIN workspace_members wm
           ON wm.workspace_id = ja.workspace_id AND wm.user_id = ja.user_id AND wm.state = 'active'
         INNER JOIN users u ON u.id = wm.user_id AND u.state = 'active'
         WHERE ja.workspace_id = ? AND ja.job_id = ? AND ja.user_id = ? AND ja.state = 'active'
         LIMIT 1`
      )
      .bind(scope.workspaceId, id, assignedTo)
      .first<{ id: string }>();
    if (!activeAssign) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "Assignee must have an active assignment on this job"
      );
    }
  }

  const opName = `job.deliverables.v1:${id}`;
  const canonicalPayload = {
    count,
    templateId,
    assignedTo,
    titlePrefix,
    platforms,
    format,
    goal,
    contentType,
    mediaKind,
    acceptedDate: inheritedAcceptedDate,
    shootDate: inheritedShootDate,
    editDate: inheritedEditDate,
    publishDate: inheritedPublishDate,
  };

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ ids: string[] }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
    });
    if (replay.replayed) {
      const items = await fetchContentItemsByIds(scope, replay.result.ids);
      return { items, replayed: true };
    }
    idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
  }

  const bangkokYear = getBangkokYear(nowMs);
  const yearShort = String(bangkokYear % 100).padStart(2, "0");
  const createdIds: string[] = [];
  const statements: D1PreparedStatement[] = [];

  const assigneeGuardSql =
    assignedTo && scope.workspaceKind === "team"
      ? ` AND EXISTS (
            SELECT 1 FROM job_assignments ja
            INNER JOIN workspace_members wm
              ON wm.workspace_id = ja.workspace_id AND wm.user_id = ja.user_id AND wm.state = 'active'
            INNER JOIN users u ON u.id = wm.user_id AND u.state = 'active'
            WHERE ja.workspace_id = ? AND ja.job_id = ? AND ja.user_id = ? AND ja.state = 'active'
          )`
      : "";

  for (let i = 0; i < count; i += 1) {
    const cid = randomUUID();
    createdIds.push(cid);
    const labelBase = titlePrefix || jobDetail.job.title;
    const itemTitle = `${labelBase} #${i + 1}`.slice(0, 200);

    const binds: unknown[] = [
      cid,
      scope.workspaceId,
      yearShort,
      id,
      assignedTo,
      itemTitle,
      JSON.stringify(platforms),
      format,
      goal,
      contentType,
      mediaKind,
      inheritedPublishDate,
      inheritedAcceptedDate,
      inheritedShootDate,
      inheritedEditDate,
      JSON.stringify(tplHashtags),
      scope.userId,
      nowMs + i,
      nowMs + i,
      scope.workspaceId,
      bangkokYear,
      scope.workspaceId,
      id,
      scope.workspaceId,
      scope.workspaceId,
      scope.userId,
    ];
    if (assignedTo && scope.workspaceKind === "team") {
      binds.push(scope.workspaceId, id, assignedTo);
    }

    statements.push(
      db
        .prepare(
          `INSERT INTO number_counters (workspace_id, kind, year, next_value)
           VALUES (?, 'content', ?, 2)
           ON CONFLICT(workspace_id, kind, year) DO UPDATE SET
             next_value = number_counters.next_value + 1`
        )
        .bind(scope.workspaceId, bangkokYear),
      db
        .prepare(
          `INSERT INTO content_items (
             id, workspace_id, code, job_id, assigned_to, pillar_id,
             title, objective, platforms_json, format, goal, content_type, media_kind,
             status, progress, publish_date, publish_at, publish_time_known,
             product_received_date, accepted_date, shoot_date, edit_date,
             hook, production_detail, caption, cta, hashtags_json, notes,
             created_by, created_at, updated_at, version
           )
           SELECT
             ?, ?, 'CT' || ? || printf('%03d', nc.next_value - 1), ?, ?, NULL,
             ?, NULL, ?, ?, ?, ?, ?,
             'idea', 0, ?, NULL, 0,
             NULL, ?, ?, ?,
             NULL, NULL, NULL, NULL, ?, NULL,
             ?, ?, ?, 1
           FROM number_counters nc
           WHERE nc.workspace_id = ?
             AND nc.kind = 'content'
             AND nc.year = ?
             AND EXISTS (
               SELECT 1 FROM jobs j
               WHERE j.workspace_id = ? AND j.id = ? AND j.archived_at IS NULL AND j.status = 'accepted'
             )
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(JOB_DECISION_ROLES)}${assigneeGuardSql}`
        )
        .bind(...binds),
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
      action: "job.create_deliverables",
      entityType: "job",
      entityId: id,
      diff: { count, assignedTo, contentIds: createdIds },
      occurredAt: nowMs,
    })
  );

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: id,
        result: { ids: createdIds },
        nowMs,
      })
    );
  }

  try {
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 409,
      onGuardFailCode: "CONFLICT",
    });
  } catch (error) {
    if (idemMeta) {
      const resolved = await resolveIdempotencyConflict<{ ids: string[] }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: idemMeta.requestKey,
          payload: canonicalPayload,
          nowMs,
        }
      );
      const items = await fetchContentItemsByIds(scope, resolved.result.ids);
      return { items, replayed: true };
    }
    throw error;
  }

  const items = await fetchContentItemsByIds(scope, createdIds);
  return { items, replayed: false };
}

async function fetchContentItemsByIds(
  scope: Scope,
  ids: readonly string[]
): Promise<ContentItemDto[]> {
  if (ids.length === 0) {
    return [];
  }
  const placeholders = ids.map(() => "?").join(", ");
  const res = await scope.bindings.db
    .prepare(
      `SELECT ${getContentItemSelectSqlForRole(scope.role)}
       FROM content_items c
       WHERE c.workspace_id = ? AND c.id IN (${placeholders})
       ORDER BY c.created_at ASC, c.id ASC`
    )
    .bind(scope.workspaceId, ...ids)
    .all<RawContentItemRow>();
  return (res.results ?? []).map((row) => projectContentItemForRole(row, scope.role));
}
