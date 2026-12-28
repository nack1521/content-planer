import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import {
  canReadContentNotes,
  getContentItemSelectSqlForRole,
  projectContentItemForRole,
  projectTaskSummary,
  TASK_SUMMARY_SELECT_SQL,
  type ContentItemDto,
  type RawContentItemRow,
  type RawTaskSummaryRow,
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
  CALENDAR_DATE_KINDS,
  type CalendarDateKind,
} from "@/lib/v1/dal/constants";
import { V1_PLATFORMS, type V1Platform } from "@/lib/v1/dal/preferences";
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
  CONTENT_LINK_TYPES,
  CONTENT_STATUSES,
  CONTENT_TYPES,
  daysBetweenDateOnly,
  getBangkokYear,
  isValidDateOnly,
  KOL_EDITABLE_CONTENT_STATUSES,
  MEDIA_KINDS,
  validatePublishSchedule,
  type ContentFormat,
  type ContentGoal,
  type ContentLinkType,
  type ContentStatus,
  type ContentType,
  type MediaKind,
} from "@/lib/v1/dal/validation";

const CONTENT_DIRECT_PUBLISH_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
];

const CONTENT_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

const CONTENT_MUTATE_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
  "kol",
];

// Atomic review-gate predicate for Secretary marking content as 'published' (§3.2 / §3.3 #2 / SEC11).
const SECRETARY_APPROVED_LATEST_SUBMISSION_SQL = `EXISTS (
  SELECT 1
  FROM submissions s
  INNER JOIN review_decisions rd
    ON rd.workspace_id = s.workspace_id
   AND rd.submission_id = s.id
  WHERE s.workspace_id = content_items.workspace_id
    AND s.content_id = content_items.id
    AND s.content_version = content_items.version
    AND rd.decision = 'approved'
    AND s.revision = (
      SELECT MAX(s2.revision)
      FROM submissions s2
      WHERE s2.workspace_id = content_items.workspace_id
        AND s2.content_id = content_items.id
    )
)`;

// Atomic predicate ensuring at least one published link exists in D1 when Secretary publishes without replacing links (§3.3 #2).
const HAS_EXISTING_PUBLISHED_LINK_SQL = `EXISTS (
  SELECT 1
  FROM content_links cl
  WHERE cl.workspace_id = content_items.workspace_id
    AND cl.content_id = content_items.id
    AND cl.link_type = 'published'
)`;

export const CONTENT_PLANNER_SORT_ALLOWLIST: Readonly<
  Record<string, SortColumnSpec>
> = {
  created_at: { columnSql: "c.created_at", nullable: false },
  updated_at: { columnSql: "c.updated_at", nullable: false },
  publish_date: { columnSql: "c.publish_date", nullable: true },
  title: { columnSql: "c.title", nullable: false },
  status: { columnSql: "c.status", nullable: false },
  code: { columnSql: "c.code", nullable: false },
};

export interface ContentLinkDto {
  id: string;
  contentId: string;
  linkType: ContentLinkType;
  platform: V1Platform | null;
  url: string;
  label: string | null;
  sortOrder: number;
  version: number;
}

export interface ContentLinkInput {
  linkType: ContentLinkType;
  platform?: V1Platform | null;
  url: string;
  label?: string | null;
}

export interface ContentActivityDto {
  id: string;
  action: string;
  actorUserId: string | null;
  occurredAt: number;
}

export interface ContentDetailDto {
  item: ContentItemDto;
  links: ContentLinkDto[];
  tasks: ScopedTaskSummaryDto[];
  activity: ContentActivityDto[];
}

export interface FilteredContentListResult {
  items: ContentItemDto[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ContentFilterParams {
  search?: string;
  status?: string;
  platform?: string;
  pillarId?: string;
  format?: string;
  goal?: string;
  archived?: "active" | "archived" | "all";
  unscheduledOnly?: boolean;
  sortField?: string;
  sortDirection?: string;
  page?: number;
  limit?: number;
}

interface RawContentLinkRow {
  id: string;
  content_id: string;
  link_type: ContentLinkType;
  platform: V1Platform | null;
  url: string;
  label: string | null;
  sort_order: number;
  version: number;
}

interface RawActivityRow {
  id: string;
  action: string;
  actor_user_id: string | null;
  occurred_at: number;
}

function projectContentLink(row: RawContentLinkRow): ContentLinkDto {
  return {
    id: row.id,
    contentId: row.content_id,
    linkType: row.link_type,
    platform: row.platform,
    url: row.url,
    label: row.label,
    sortOrder: row.sort_order,
    version: row.version,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function nonPublishedLinksChanged(
  currentLinks: readonly ContentLinkDto[],
  nextLinks: readonly ContentLinkInput[]
): boolean {
  const prev = currentLinks.filter((l) => l.linkType !== "published");
  const next = nextLinks.filter((l) => l.linkType !== "published");
  if (prev.length !== next.length) {
    return true;
  }
  for (let i = 0; i < prev.length; i += 1) {
    const p = prev[i];
    const n = next[i];
    if (
      p.linkType !== n.linkType ||
      (p.platform ?? null) !== (n.platform ?? null) ||
      p.url !== n.url ||
      (p.label ?? null) !== (n.label ?? null)
    ) {
      return true;
    }
  }
  return false;
}

function validateLinksArray(
  raw: unknown,
  requestId: string
): ContentLinkInput[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > 25) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid links array");
  }
  const allowedLinkKeys = new Set(["linkType", "platform", "url", "label"]);
  return raw.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid link entry");
    }
    const obj = entry as Record<string, unknown>;
    assertNoForbiddenFields(obj, requestId);
    assertNoUnknownKeys(obj, allowedLinkKeys, requestId);
    return {
      linkType: assertEnumValue(
        obj.linkType,
        CONTENT_LINK_TYPES,
        requestId,
        "linkType"
      ),
      platform: assertOptionalEnumValue(
        obj.platform,
        V1_PLATFORMS,
        requestId,
        "link.platform"
      ),
      url: assertSafeHttpUrl(obj.url, requestId),
      label: assertOptionalText(obj.label, 120, requestId, "link.label"),
    };
  });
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
         WHERE wm.workspace_id = ?
           AND wm.user_id = ?
           AND wm.state = 'active'
           AND u.state = 'active'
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

async function assertKolActiveAssignmentOnJob(
  scope: Scope,
  jobId: string,
  assigneeUserId: string
): Promise<void> {
  let row: { id: string } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id FROM job_assignments
         WHERE workspace_id = ? AND job_id = ? AND user_id = ? AND state = 'active'
         LIMIT 1`
      )
      .bind(scope.workspaceId, jobId, assigneeUserId)
      .first<{ id: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Assignee lacks active job assignment");
  }
}

function buildKolContentVisibilitySql(): string {
  return `c.assigned_to = ? AND c.job_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM job_assignments ja
    WHERE ja.workspace_id = c.workspace_id
      AND ja.job_id = c.job_id
      AND ja.user_id = ?
      AND ja.state = 'active'
  )`;
}

/**
 * Filtered, whitelisted-sorted, server-paginated list of content_items (25/page, max 100).
 * Filters and sorts strictly BEFORE pagination and clamps out-of-range page numbers.
 */
export async function listContentItemsFiltered(
  scope: Scope,
  params?: ContentFilterParams
): Promise<FilteredContentListResult> {
  assertValidScope(scope);

  // KOL cannot access the general team idea bank (unscheduled ideas).
  if (params?.unscheduledOnly && scope.role === "kol") {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }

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
    CONTENT_PLANNER_SORT_ALLOWLIST,
    { field: "created_at", direction: "desc" },
    "c.id",
    scope.requestId
  );

  const whereParts: string[] = ["c.workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  const archivedMode = params?.archived ?? "active";
  if (archivedMode === "active") {
    whereParts.push("c.archived_at IS NULL");
  } else if (archivedMode === "archived") {
    whereParts.push("c.archived_at IS NOT NULL");
  } else if (archivedMode !== "all") {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid archived filter");
  }

  if (params?.unscheduledOnly) {
    whereParts.push("c.status = 'idea'");
    whereParts.push("c.publish_date IS NULL");
    whereParts.push("c.archived_at IS NULL");
  } else if (params?.status) {
    const status = assertEnumValue(
      params.status,
      CONTENT_STATUSES,
      scope.requestId,
      "status"
    );
    whereParts.push("c.status = ?");
    bindings.push(status);
  }

  if (params?.platform) {
    const platform = assertEnumValue(
      params.platform,
      V1_PLATFORMS,
      scope.requestId,
      "platform"
    );
    whereParts.push("instr(c.platforms_json, ?) > 0");
    bindings.push(`"${platform}"`);
  }

  if (params?.pillarId) {
    whereParts.push("c.pillar_id = ?");
    bindings.push(params.pillarId.trim());
  }

  if (params?.format) {
    const fmt = assertEnumValue(
      params.format,
      CONTENT_FORMATS,
      scope.requestId,
      "format"
    );
    whereParts.push("c.format = ?");
    bindings.push(fmt);
  }

  if (params?.goal) {
    const goal = assertEnumValue(
      params.goal,
      CONTENT_GOALS,
      scope.requestId,
      "goal"
    );
    whereParts.push("c.goal = ?");
    bindings.push(goal);
  }

  const searchTrimmed = params?.search?.trim() ?? "";
  if (searchTrimmed.length > 0) {
    if (searchTrimmed.length > 100) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Search too long");
    }
    const pattern = `%${escapeLike(searchTrimmed)}%`;
    if (canReadContentNotes(scope.role)) {
      whereParts.push(
        "(c.title LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\' OR COALESCE(c.hook, '') LIKE ? ESCAPE '\\' OR COALESCE(c.notes, '') LIKE ? ESCAPE '\\')"
      );
      bindings.push(pattern, pattern, pattern, pattern);
    } else {
      whereParts.push(
        "(c.title LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\' OR COALESCE(c.hook, '') LIKE ? ESCAPE '\\')"
      );
      bindings.push(pattern, pattern, pattern);
    }
  }

  if (scope.role === "kol") {
    whereParts.push(buildKolContentVisibilitySql());
    bindings.push(scope.userId, scope.userId);
  }

  const whereSql = whereParts.join(" AND ");

  let totalCount: number;
  try {
    const countRow = await scope.bindings.db
      .prepare(`SELECT COUNT(*) AS cnt FROM content_items c WHERE ${whereSql}`)
      .bind(...bindings)
      .first<{ cnt: number }>();
    totalCount = Number(countRow?.cnt ?? 0);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const clampedPage = Math.min(rawPage, totalPages);
  const offset = (clampedPage - 1) * pageSize;

  let rows: RawContentItemRow[];
  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT ${getContentItemSelectSqlForRole(scope.role)}
         FROM content_items c
         WHERE ${whereSql}
         ORDER BY ${sort.orderBySql}
         LIMIT ? OFFSET ?`
      )
      .bind(...bindings, pageSize, offset)
      .all<RawContentItemRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    items: rows.map((row) => projectContentItemForRole(row, scope.role)),
    totalCount,
    page: clampedPage,
    pageSize,
    totalPages,
  };
}

export { CALENDAR_DATE_KINDS, type CalendarDateKind };

/**
 * Queries ONLY content_items within the requested Asia/Bangkok date-only range
 * (max 62 days; never scans all tenants or full year per §5.9).
 * When dateKinds is omitted, preserves default publish_date-only behavior.
 */
export async function listCalendarContentRange(
  scope: Scope,
  params: {
    startDate: string;
    endDate: string;
    dateKinds?: readonly CalendarDateKind[];
  }
): Promise<ContentItemDto[]> {
  assertValidScope(scope);
  const startDate = params.startDate?.trim() ?? "";
  const endDate = params.endDate?.trim() ?? "";
  if (!isValidDateOnly(startDate) || !isValidDateOnly(endDate)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Valid startDate and endDate required");
  }
  const span = daysBetweenDateOnly(startDate, endDate);
  if (span < 0 || span > 62) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Calendar range must be 0..62 days");
  }

  const rawKinds =
    params.dateKinds && params.dateKinds.length > 0
      ? params.dateKinds
      : (["publish"] as const);
  const dedupedKinds: CalendarDateKind[] = [];
  for (const kind of rawKinds) {
    const validated = assertEnumValue(
      kind,
      CALENDAR_DATE_KINDS,
      scope.requestId,
      "dateKinds"
    );
    if (!dedupedKinds.includes(validated)) {
      dedupedKinds.push(validated);
    }
  }

  const columnForKind: Record<CalendarDateKind, string> = {
    accepted: "c.accepted_date",
    shoot: "c.shoot_date",
    edit: "c.edit_date",
    publish: "c.publish_date",
  };

  const datePredicates: string[] = [];
  const bindings: unknown[] = [scope.workspaceId];
  for (const kind of dedupedKinds) {
    const col = columnForKind[kind];
    datePredicates.push(`(${col} IS NOT NULL AND ${col} >= ? AND ${col} <= ?)`);
    bindings.push(startDate, endDate);
  }

  const whereParts = [
    "c.workspace_id = ?",
    "c.archived_at IS NULL",
    `(${datePredicates.join(" OR ")})`,
  ];

  if (scope.role === "kol") {
    whereParts.push(buildKolContentVisibilitySql());
    bindings.push(scope.userId, scope.userId);
  }

  const orderSql =
    dedupedKinds.length === 1 && dedupedKinds[0] === "publish"
      ? "c.publish_date ASC, (c.publish_at IS NULL) ASC, c.publish_at ASC, c.id ASC"
      : "COALESCE(c.publish_date, c.edit_date, c.shoot_date, c.accepted_date) ASC, (c.publish_at IS NULL) ASC, c.publish_at ASC, c.id ASC";

  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT ${getContentItemSelectSqlForRole(scope.role)}
         FROM content_items c
         WHERE ${whereParts.join(" AND ")}
         ORDER BY ${orderSql}
         LIMIT 500`
      )
      .bind(...bindings)
      .all<RawContentItemRow>();
    return (res.results ?? []).map((row) =>
      projectContentItemForRole(row, scope.role)
    );
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function getScopedContentDetail(
  scope: Scope,
  contentId: string
): Promise<ContentDetailDto> {
  assertValidScope(scope);
  const id = contentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const whereParts = ["c.workspace_id = ?", "c.id = ?"];
  const itemBindings: unknown[] = [scope.workspaceId, id];
  if (scope.role === "kol") {
    whereParts.push(buildKolContentVisibilitySql());
    itemBindings.push(scope.userId, scope.userId);
  }

  let row: RawContentItemRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT ${getContentItemSelectSqlForRole(scope.role)}
         FROM content_items c
         WHERE ${whereParts.join(" AND ")}
         LIMIT 1`
      )
      .bind(...itemBindings)
      .first<RawContentItemRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const taskWhere =
    scope.role === "kol"
      ? "t.workspace_id = ? AND t.content_id = ? AND t.archived_at IS NULL AND t.assigned_to = ?"
      : "t.workspace_id = ? AND t.content_id = ? AND t.archived_at IS NULL";
  const taskBindings =
    scope.role === "kol"
      ? [scope.workspaceId, id, scope.userId]
      : [scope.workspaceId, id];

  try {
    const [linksRes, tasksRes, activityRes] = await Promise.all([
      scope.bindings.db
        .prepare(
          `SELECT id, content_id, link_type, platform, url, label, sort_order, version
           FROM content_links
           WHERE workspace_id = ? AND content_id = ?
           ORDER BY sort_order ASC, id ASC
           LIMIT 50`
        )
        .bind(scope.workspaceId, id)
        .all<RawContentLinkRow>(),
      scope.bindings.db
        .prepare(
          `SELECT ${TASK_SUMMARY_SELECT_SQL}
           FROM production_tasks t
           WHERE ${taskWhere}
           ORDER BY (t.due_date IS NULL) ASC, t.due_date ASC, t.id ASC
           LIMIT 50`
        )
        .bind(...taskBindings)
        .all<RawTaskSummaryRow>(),
      scope.bindings.db
        .prepare(
          `SELECT id, action, actor_user_id, occurred_at
           FROM audit_events
           WHERE workspace_id = ? AND entity_type = 'content_item' AND entity_id = ?
           ORDER BY occurred_at DESC, id DESC
           LIMIT 20`
        )
        .bind(scope.workspaceId, id)
        .all<RawActivityRow>(),
    ]);

    return {
      item: projectContentItemForRole(row, scope.role),
      links: (linksRes.results ?? []).map(projectContentLink),
      tasks: (tasksRes.results ?? []).map(projectTaskSummary),
      activity: (activityRes.results ?? []).map((a) => ({
        id: a.id,
        action: a.action,
        actorUserId: a.actor_user_id,
        occurredAt: a.occurred_at,
      })),
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

const CREATE_CONTENT_ALLOWED_KEYS = new Set([
  "title",
  "objective",
  "platforms",
  "format",
  "goal",
  "contentType",
  "mediaKind",
  "status",
  "progress",
  "pillarId",
  "jobId",
  "assignedTo",
  "publishDate",
  "publishAt",
  "publishTimeKnown",
  "productReceivedDate",
  "acceptedDate",
  "shootDate",
  "editDate",
  "hook",
  "productionDetail",
  "caption",
  "cta",
  "hashtags",
  "notes",
  "links",
  "idempotencyKey",
]);

async function verifyContentReplayAccess(
  scope: Scope,
  contentId: string,
  allowedRoles: readonly WorkspaceRole[]
): Promise<void> {
  if (!allowedRoles.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  await getScopedContentDetail(scope, contentId);
}

/**
 * Atomically allocates a workspace-scoped CT26xxx code via number_counters
 * and inserts content_items + content_links + audit + outbox + idempotency
 * in a single guarded D1 batch (§4.3 / §5 #4-5).
 */
export async function createScopedContentItem(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ item: ContentItemDto; links: ContentLinkDto[]; replayed: boolean }> {
  assertValidScope(scope);
  if (!CONTENT_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "code",
    "version",
    "archived_at",
    "archivedAt",
    "created_at",
    "updated_at",
    "createdAt",
    "updatedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, CREATE_CONTENT_ALLOWED_KEYS, scope.requestId);

  const title = assertRequiredText(body.title, 200, scope.requestId, "title");
  const objective = assertOptionalText(body.objective, 500, scope.requestId, "objective");
  const platforms = assertPlatformsArray(body.platforms, scope.requestId);
  const format: ContentFormat | null = assertOptionalEnumValue(
    body.format,
    CONTENT_FORMATS,
    scope.requestId,
    "format"
  );
  const goal: ContentGoal | null = assertOptionalEnumValue(
    body.goal,
    CONTENT_GOALS,
    scope.requestId,
    "goal"
  );
  const contentType: ContentType =
    body.contentType === undefined
      ? "other"
      : assertEnumValue(body.contentType, CONTENT_TYPES, scope.requestId, "contentType");
  const mediaKind: MediaKind =
    body.mediaKind === undefined
      ? "video"
      : assertEnumValue(body.mediaKind, MEDIA_KINDS, scope.requestId, "mediaKind");
  const status: ContentStatus =
    body.status === undefined
      ? "idea"
      : assertEnumValue(body.status, CONTENT_STATUSES, scope.requestId, "status");

  // §3.2 / §3.3 #2 / SEC11: Secretary can only mark published after an approved review.
  if (scope.role === "secretary" && status === "published") {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Secretary cannot publish content without an approved review"
    );
  }

  let progress = 0;
  if (body.progress !== undefined && body.progress !== null) {
    if (
      typeof body.progress !== "number" ||
      !Number.isInteger(body.progress) ||
      body.progress < 0 ||
      body.progress > 100
    ) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "progress must be 0..100");
    }
    progress = body.progress;
  }

  const rawPublishDate = assertValidOptionalDateOnly(
    body.publishDate,
    scope.requestId,
    "publishDate"
  );
  const publishTimeKnown = body.publishTimeKnown === true;
  const rawPublishAt =
    body.publishAt === undefined || body.publishAt === null
      ? null
      : typeof body.publishAt === "number"
        ? body.publishAt
        : NaN;
  const schedule = validatePublishSchedule(
    {
      status,
      publishDate: rawPublishDate,
      publishAt: rawPublishAt,
      publishTimeKnown,
    },
    scope.requestId
  );

  const productReceivedDate = assertValidOptionalDateOnly(
    body.productReceivedDate,
    scope.requestId,
    "productReceivedDate"
  );
  const acceptedDate = assertValidOptionalDateOnly(
    body.acceptedDate,
    scope.requestId,
    "acceptedDate"
  );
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

  const hook = assertOptionalText(body.hook, 2000, scope.requestId, "hook");
  const productionDetail = assertOptionalText(
    body.productionDetail,
    4000,
    scope.requestId,
    "productionDetail"
  );
  const caption = assertOptionalText(body.caption, 4000, scope.requestId, "caption");
  const cta = assertOptionalText(body.cta, 500, scope.requestId, "cta");
  const hashtags = assertHashtagsArray(body.hashtags, scope.requestId);
  const notes = assertOptionalText(body.notes, 4000, scope.requestId, "notes");
  const links = validateLinksArray(body.links, scope.requestId);

  const pillarId = assertOptionalText(body.pillarId, 64, scope.requestId, "pillarId");
  const jobId = assertOptionalText(body.jobId, 64, scope.requestId, "jobId");
  const assignedTo = assertOptionalText(
    body.assignedTo,
    64,
    scope.requestId,
    "assignedTo"
  );

  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const canonicalPayload = {
    title,
    objective,
    platforms,
    format,
    goal,
    contentType,
    mediaKind,
    status,
    progress,
    pillarId,
    jobId,
    assignedTo,
    ...schedule,
    productReceivedDate,
    acceptedDate,
    shootDate,
    editDate,
    hook,
    productionDetail,
    caption,
    cta,
    hashtags,
    notes,
    links,
  };

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: "content.create.v2",
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: (resourceId) =>
        verifyContentReplayAccess(scope, resourceId, CONTENT_STAFF_ROLES),
    });
    if (replay.replayed && replay.resourceId) {
      const detail = await getScopedContentDetail(scope, replay.resourceId);
      return { item: detail.item, links: detail.links, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = {
        requestKey: replay.requestKey,
        payloadHash: replay.payloadHash,
      };
    }
  }

  if (pillarId) {
    await assertActiveParentInWorkspace(scope, "content_pillars", pillarId);
  }
  if (jobId) {
    await assertActiveParentInWorkspace(scope, "jobs", jobId);
  }
  if (assignedTo) {
    await assertActiveMemberInWorkspace(scope, assignedTo);
    if (jobId && scope.workspaceKind === "team") {
      await assertKolActiveAssignmentOnJob(scope, jobId, assignedTo);
    }
  }

  const contentId = randomUUID();
  const bangkokYear = getBangkokYear(nowMs);
  const yearShort = String(bangkokYear % 100).padStart(2, "0");
  const db = scope.bindings.db;
  const createAllowedRoles =
    status === "published" ? CONTENT_DIRECT_PUBLISH_ROLES : CONTENT_STAFF_ROLES;

  const statements: D1PreparedStatement[] = [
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
           ?, ?, 'CT' || ? || printf('%03d', nc.next_value - 1), ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, 1
         FROM number_counters nc
         WHERE nc.workspace_id = ?
           AND nc.kind = 'content'
           AND nc.year = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(createAllowedRoles)}`
      )
      .bind(
        contentId,
        scope.workspaceId,
        yearShort,
        jobId,
        assignedTo,
        pillarId,
        title,
        objective,
        JSON.stringify(platforms),
        format,
        goal,
        contentType,
        mediaKind,
        status,
        progress,
        schedule.publishDate,
        schedule.publishAt,
        schedule.publishTimeKnown ? 1 : 0,
        productReceivedDate,
        acceptedDate,
        shootDate,
        editDate,
        hook,
        productionDetail,
        caption,
        cta,
        JSON.stringify(hashtags),
        notes,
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
  ];

  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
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
          contentId,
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
      entityId: contentId,
      diff: { title, status, publishDate: schedule.publishDate, linkCount: links.length },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `content.created:${contentId}:v1`,
      eventType: "content.created",
      entityId: contentId,
      payload: { title, status },
      nowMs,
    })
  );

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: "content.create.v2",
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: contentId,
        result: { id: contentId },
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
          operation: "content.create.v2",
          requestKey: idemMeta.requestKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: (resourceId) =>
            verifyContentReplayAccess(scope, resourceId, CONTENT_STAFF_ROLES),
        }
      );
      if (resolved.resourceId) {
        const detail = await getScopedContentDetail(scope, resolved.resourceId);
        return { item: detail.item, links: detail.links, replayed: true };
      }
    }
    throw error;
  }

  const detail = await getScopedContentDetail(scope, contentId);
  return { item: detail.item, links: detail.links, replayed: false };
}

const UPDATE_CONTENT_ALLOWED_KEYS = new Set([
  ...CREATE_CONTENT_ALLOWED_KEYS,
  "expectedVersion",
  "clearPublishDate",
]);

const KOL_UPDATE_ALLOWED_KEYS = new Set([
  "expectedVersion",
  "idempotencyKey",
  "status",
  "progress",
  "hook",
  "productionDetail",
  "caption",
  "cta",
  "hashtags",
  "links",
]);

export async function updateScopedContentItem(
  scope: Scope,
  contentId: string,
  rawBody: unknown,
  meta?: { expectedVersion?: number; idempotencyKey?: string | null; nowMs?: number }
): Promise<{ item: ContentItemDto; links: ContentLinkDto[]; replayed: boolean }> {
  assertValidScope(scope);
  if (!CONTENT_MUTATE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = contentId.trim();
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
    "archived_at",
    "archivedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, UPDATE_CONTENT_ALLOWED_KEYS, scope.requestId);

  if (scope.role === "kol") {
    for (const key of Object.keys(body)) {
      if (!KOL_UPDATE_ALLOWED_KEYS.has(key)) {
        throw new DalError(403, "FORBIDDEN", scope.requestId, "KOL cannot modify this field");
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

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  const opName = `content.update.v2:${id}`;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: { ...body, expectedVersion },
      nowMs,
      verifyReplayAccess: (resourceId) =>
        verifyContentReplayAccess(scope, resourceId, CONTENT_MUTATE_ROLES),
    });
    if (replay.replayed && replay.resourceId) {
      const detail = await getScopedContentDetail(scope, replay.resourceId);
      return { item: detail.item, links: detail.links, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = {
        requestKey: replay.requestKey,
        payloadHash: replay.payloadHash,
      };
    }
  }

  // Load current visible record (404 if foreign or unauthorized KOL).
  const currentDetail = await getScopedContentDetail(scope, id);
  const current = currentDetail.item;
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nextTitle =
    body.title !== undefined
      ? assertRequiredText(body.title, 200, scope.requestId, "title")
      : current.title;
  const nextObjective =
    body.objective !== undefined
      ? assertOptionalText(body.objective, 500, scope.requestId, "objective")
      : current.objective;
  const nextPlatforms =
    body.platforms !== undefined
      ? assertPlatformsArray(body.platforms, scope.requestId)
      : current.platforms;
  const nextFormat =
    body.format !== undefined
      ? assertOptionalEnumValue(body.format, CONTENT_FORMATS, scope.requestId, "format")
      : (current.format as ContentFormat | null);
  const nextGoal =
    body.goal !== undefined
      ? assertOptionalEnumValue(body.goal, CONTENT_GOALS, scope.requestId, "goal")
      : (current.goal as ContentGoal | null);
  const nextContentType =
    body.contentType !== undefined
      ? assertEnumValue(body.contentType, CONTENT_TYPES, scope.requestId, "contentType")
      : (current.contentType as ContentType);
  const nextMediaKind =
    body.mediaKind !== undefined
      ? assertEnumValue(body.mediaKind, MEDIA_KINDS, scope.requestId, "mediaKind")
      : (current.mediaKind as MediaKind);

  let nextStatus = current.status as ContentStatus;
  if (body.status !== undefined) {
    nextStatus = assertEnumValue(
      body.status,
      CONTENT_STATUSES,
      scope.requestId,
      "status"
    );
    if (
      scope.role === "kol" &&
      !(KOL_EDITABLE_CONTENT_STATUSES as readonly string[]).includes(nextStatus)
    ) {
      throw new DalError(403, "FORBIDDEN", scope.requestId, "KOL cannot set this status");
    }
  }

  let nextProgress = current.progress;
  if (body.progress !== undefined) {
    if (
      typeof body.progress !== "number" ||
      !Number.isInteger(body.progress) ||
      body.progress < 0 ||
      body.progress > 100
    ) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "progress must be 0..100");
    }
    nextProgress = body.progress;
  }

  let rawPublishDate = current.publishDate;
  let rawPublishAt = current.publishAt;
  let rawPublishTimeKnown = current.publishTimeKnown;

  if (body.clearPublishDate === true || body.publishDate === null || body.publishDate === "") {
    rawPublishDate = null;
    rawPublishAt = null;
    rawPublishTimeKnown = false;
    // Clearing publishDate on a scheduled item moves it back to editing unless status explicitly set.
    if (nextStatus === "scheduled" && body.status === undefined) {
      nextStatus = "editing";
    }
  } else {
    if (body.publishDate !== undefined) {
      rawPublishDate = assertValidOptionalDateOnly(
        body.publishDate,
        scope.requestId,
        "publishDate"
      );
      if (rawPublishDate !== current.publishDate && body.publishTimeKnown === undefined) {
        rawPublishTimeKnown = false;
        rawPublishAt = null;
      }
    }
    if (body.publishTimeKnown !== undefined) {
      if (typeof body.publishTimeKnown !== "boolean") {
        throw new DalError(422, "INVALID_INPUT", scope.requestId, "publishTimeKnown must be boolean");
      }
      rawPublishTimeKnown = body.publishTimeKnown;
      if (!rawPublishTimeKnown) {
        rawPublishAt = null;
      }
    }
    if (body.publishAt !== undefined) {
      rawPublishAt =
        body.publishAt === null
          ? null
          : typeof body.publishAt === "number"
            ? body.publishAt
            : NaN;
    }
  }

  const schedule = validatePublishSchedule(
    {
      status: nextStatus,
      publishDate: rawPublishDate,
      publishAt: rawPublishAt,
      publishTimeKnown: rawPublishTimeKnown,
    },
    scope.requestId
  );

  const nextProductReceivedDate =
    body.productReceivedDate !== undefined
      ? assertValidOptionalDateOnly(body.productReceivedDate, scope.requestId, "productReceivedDate")
      : current.productReceivedDate;
  const nextAcceptedDate =
    body.acceptedDate !== undefined
      ? assertValidOptionalDateOnly(body.acceptedDate, scope.requestId, "acceptedDate")
      : current.acceptedDate;
  const nextShootDate =
    body.shootDate !== undefined
      ? assertValidOptionalDateOnly(body.shootDate, scope.requestId, "shootDate")
      : current.shootDate;
  const nextEditDate =
    body.editDate !== undefined
      ? assertValidOptionalDateOnly(body.editDate, scope.requestId, "editDate")
      : current.editDate;

  const nextHook =
    body.hook !== undefined
      ? assertOptionalText(body.hook, 2000, scope.requestId, "hook")
      : current.hook;
  const nextProductionDetail =
    body.productionDetail !== undefined
      ? assertOptionalText(body.productionDetail, 4000, scope.requestId, "productionDetail")
      : current.productionDetail;
  const nextCaption =
    body.caption !== undefined
      ? assertOptionalText(body.caption, 4000, scope.requestId, "caption")
      : current.caption;
  const nextCta =
    body.cta !== undefined
      ? assertOptionalText(body.cta, 500, scope.requestId, "cta")
      : current.cta;
  const nextHashtags =
    body.hashtags !== undefined
      ? assertHashtagsArray(body.hashtags, scope.requestId)
      : current.hashtags;
  const nextNotes = canReadContentNotes(scope.role)
    ? body.notes !== undefined
      ? assertOptionalText(body.notes, 4000, scope.requestId, "notes")
      : (current.notes ?? null)
    : null;

  const nextPillarId =
    body.pillarId !== undefined
      ? assertOptionalText(body.pillarId, 64, scope.requestId, "pillarId")
      : current.pillarId;
  const nextJobId =
    body.jobId !== undefined
      ? assertOptionalText(body.jobId, 64, scope.requestId, "jobId")
      : current.jobId;
  const nextAssignedTo =
    body.assignedTo !== undefined
      ? assertOptionalText(body.assignedTo, 64, scope.requestId, "assignedTo")
      : current.assignedTo;

  const replaceLinks = body.links !== undefined;
  const nextLinks = replaceLinks ? validateLinksArray(body.links, scope.requestId) : [];
  const hasPublishedLinkAfterWrite = replaceLinks
    ? nextLinks.some((l) => l.linkType === "published")
    : currentDetail.links.some((l) => l.linkType === "published");

  const modifiesReviewedContent =
    nextTitle !== current.title ||
    nextObjective !== current.objective ||
    !stringArraysEqual(nextPlatforms, current.platforms) ||
    nextFormat !== current.format ||
    nextGoal !== current.goal ||
    nextContentType !== current.contentType ||
    nextMediaKind !== current.mediaKind ||
    nextHook !== current.hook ||
    nextProductionDetail !== current.productionDetail ||
    nextCaption !== current.caption ||
    nextCta !== current.cta ||
    !stringArraysEqual(nextHashtags, current.hashtags) ||
    nextProductReceivedDate !== current.productReceivedDate ||
    nextAcceptedDate !== current.acceptedDate ||
    nextShootDate !== current.shootDate ||
    nextEditDate !== current.editDate ||
    nextPillarId !== current.pillarId ||
    nextJobId !== current.jobId ||
    nextAssignedTo !== current.assignedTo ||
    (replaceLinks && nonPublishedLinksChanged(currentDetail.links, nextLinks));

  if (scope.role === "secretary" && nextStatus === "published" && modifiesReviewedContent) {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Secretary must submit content edits for review separately before marking published"
    );
  }

  const requiresSecretaryReviewGate =
    scope.role === "secretary" &&
    nextStatus === "published" &&
    current.status !== "published";

  if (requiresSecretaryReviewGate) {
    let approvedRow: { ok: number } | null;
    try {
      approvedRow = await scope.bindings.db
        .prepare(
          `SELECT 1 AS ok
           FROM content_items
           WHERE workspace_id = ?
             AND id = ?
             AND archived_at IS NULL
             AND ${SECRETARY_APPROVED_LATEST_SUBMISSION_SQL}
           LIMIT 1`
        )
        .bind(scope.workspaceId, id)
        .first<{ ok: number }>();
    } catch {
      throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
    }
    if (!approvedRow) {
      throw new DalError(
        403,
        "FORBIDDEN",
        scope.requestId,
        "Secretary cannot publish content without an approved latest review"
      );
    }
  }

  if (scope.role === "secretary" && nextStatus === "published" && !hasPublishedLinkAfterWrite) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Publishing requires at least one published link"
    );
  }

  if (nextPillarId && nextPillarId !== current.pillarId) {
    await assertActiveParentInWorkspace(scope, "content_pillars", nextPillarId);
  }
  if (nextJobId && nextJobId !== current.jobId) {
    await assertActiveParentInWorkspace(scope, "jobs", nextJobId);
  }
  if (nextAssignedTo && (nextAssignedTo !== current.assignedTo || nextJobId !== current.jobId)) {
    await assertActiveMemberInWorkspace(scope, nextAssignedTo);
    if (nextJobId && scope.workspaceKind === "team") {
      await assertKolActiveAssignmentOnJob(scope, nextJobId, nextAssignedTo);
    }
  }

  const db = scope.bindings.db;
  const kolPredicate =
    scope.role === "kol"
      ? ` AND assigned_to = ? AND job_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM job_assignments ja
            WHERE ja.workspace_id = content_items.workspace_id
              AND ja.job_id = content_items.job_id
              AND ja.user_id = ?
              AND ja.state = 'active'
          )`
      : "";

  let roleAndReviewGuardSql: string;
  let roleGuardBindings: unknown[];
  if (scope.role === "kol") {
    roleAndReviewGuardSql = `${buildActiveMemberWithRolesSql(["kol"])}${kolPredicate}`;
    roleGuardBindings = [scope.workspaceId, scope.userId, scope.userId, scope.userId];
  } else if (nextStatus === "published") {
    if (modifiesReviewedContent || (replaceLinks && !hasPublishedLinkAfterWrite)) {
      roleAndReviewGuardSql = buildActiveMemberWithRolesSql(CONTENT_DIRECT_PUBLISH_ROLES);
      roleGuardBindings = [scope.workspaceId, scope.userId];
    } else {
      const secretaryPublishCondition =
        current.status === "published"
          ? `content_items.status = 'published' OR ${SECRETARY_APPROVED_LATEST_SUBMISSION_SQL}`
          : SECRETARY_APPROVED_LATEST_SUBMISSION_SQL;
      const secretaryLinkGuard = replaceLinks
        ? ""
        : ` AND ${HAS_EXISTING_PUBLISHED_LINK_SQL}`;
      roleAndReviewGuardSql = `(${buildActiveMemberWithRolesSql(CONTENT_DIRECT_PUBLISH_ROLES)} OR (${buildActiveMemberWithRolesSql(["secretary"])} AND (${secretaryPublishCondition})${secretaryLinkGuard}))`;
      roleGuardBindings = [
        scope.workspaceId,
        scope.userId,
        scope.workspaceId,
        scope.userId,
      ];
    }
  } else {
    roleAndReviewGuardSql = buildActiveMemberWithRolesSql(CONTENT_STAFF_ROLES);
    roleGuardBindings = [scope.workspaceId, scope.userId];
  }

  const includeNotesUpdate = canReadContentNotes(scope.role);

  const updateBindings: unknown[] = [
    nextJobId,
    nextAssignedTo,
    nextPillarId,
    nextTitle,
    nextObjective,
    JSON.stringify(nextPlatforms),
    nextFormat,
    nextGoal,
    nextContentType,
    nextMediaKind,
    nextStatus,
    nextProgress,
    schedule.publishDate,
    schedule.publishAt,
    schedule.publishTimeKnown ? 1 : 0,
    nextProductReceivedDate,
    nextAcceptedDate,
    nextShootDate,
    nextEditDate,
    nextHook,
    nextProductionDetail,
    nextCaption,
    nextCta,
    JSON.stringify(nextHashtags),
    ...(includeNotesUpdate ? [nextNotes] : []),
    nowMs,
    scope.workspaceId,
    id,
    expectedVersion,
    scope.workspaceId,
    ...roleGuardBindings,
  ];

  const notesSetClause = includeNotesUpdate ? ", notes = ?" : "";

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE content_items
         SET job_id = ?, assigned_to = ?, pillar_id = ?,
             title = ?, objective = ?, platforms_json = ?, format = ?, goal = ?,
             content_type = ?, media_kind = ?, status = ?, progress = ?,
             publish_date = ?, publish_at = ?, publish_time_known = ?,
             product_received_date = ?, accepted_date = ?, shoot_date = ?, edit_date = ?,
             hook = ?, production_detail = ?, caption = ?, cta = ?,
             hashtags_json = ?${notesSetClause},
             updated_at = ?, version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND version = ?
           AND archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${roleAndReviewGuardSql}`
      )
      .bind(...updateBindings),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
  ];

  if (replaceLinks) {
    if (nextStatus === "published" && !modifiesReviewedContent) {
      const existingNonPublished = currentDetail.links.filter(
        (l) => l.linkType !== "published"
      );
      const baseSortOrder =
        existingNonPublished.reduce(
          (maxOrder, link) => Math.max(maxOrder, link.sortOrder),
          -1
        ) + 1;
      const nextPublishedLinks = nextLinks.filter(
        (l) => l.linkType === "published"
      );
      statements.push(
        db
          .prepare(
            `DELETE FROM content_links WHERE workspace_id = ? AND content_id = ? AND link_type = 'published'`
          )
          .bind(scope.workspaceId, id)
      );
      for (let i = 0; i < nextPublishedLinks.length; i += 1) {
        const link = nextPublishedLinks[i];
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
              baseSortOrder + i,
              scope.userId,
              nowMs,
              nowMs
            )
        );
      }
    } else {
      statements.push(
        db
          .prepare(
            `DELETE FROM content_links WHERE workspace_id = ? AND content_id = ?`
          )
          .bind(scope.workspaceId, id)
      );
      for (let i = 0; i < nextLinks.length; i += 1) {
        const link = nextLinks[i];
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
    }
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "content.update",
      entityType: "content_item",
      entityId: id,
      diff: {
        title: nextTitle,
        status: nextStatus,
        publishDate: schedule.publishDate,
        version: expectedVersion + 1,
      },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `content.updated:${id}:v${expectedVersion + 1}`,
      eventType: "content.updated",
      entityId: id,
      payload: { title: nextTitle, status: nextStatus, version: expectedVersion + 1 },
      nowMs,
    })
  );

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
            verifyContentReplayAccess(scope, resourceId, CONTENT_MUTATE_ROLES),
        }
      );
      if (resolved.resourceId) {
        const detail = await getScopedContentDetail(scope, resolved.resourceId);
        return { item: detail.item, links: detail.links, replayed: true };
      }
    }
    throw error;
  }

  const updated = await getScopedContentDetail(scope, id);
  return { item: updated.item, links: updated.links, replayed: false };
}

export async function archiveScopedContentItem(
  scope: Scope,
  contentId: string,
  meta: { expectedVersion: number; idempotencyKey?: string | null; nowMs?: number }
): Promise<{ id: string; archivedAt: number; version: number; replayed: boolean }> {
  assertValidScope(scope);
  if (!CONTENT_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = contentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const expectedVersion = assertExpectedVersion(meta.expectedVersion, scope.requestId);
  const nowMs = meta.nowMs ?? Date.now();
  const opName = `content.archive:${id}`;
  const idempotencyKey = meta.idempotencyKey?.trim() || null;

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{
      id: string;
      archivedAt: number;
      version: number;
    }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: { id, expectedVersion },
      nowMs,
    });
    if (replay.replayed) {
      return { ...replay.result, replayed: true };
    }
    idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
  }

  // Verify existence in workspace first (SEC03 -> 404).
  const current = await getScopedContentDetail(scope, id);
  if (current.item.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  const resultPayload = {
    id,
    archivedAt: nowMs,
    version: expectedVersion + 1,
  };

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE content_items
         SET archived_at = ?, updated_at = ?, version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND version = ?
           AND archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(CONTENT_STAFF_ROLES)}`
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
      action: "content.archive",
      entityType: "content_item",
      entityId: id,
      diff: { archivedAt: nowMs, version: expectedVersion + 1 },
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
        result: resultPayload,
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
      const resolved = await resolveIdempotencyConflict<{
        id: string;
        archivedAt: number;
        version: number;
      }>(scope, error, {
        operation: opName,
        requestKey: idemMeta.requestKey,
        payload: { id, expectedVersion },
        nowMs,
      });
      return { ...resolved.result, replayed: true };
    }
    throw error;
  }

  return { ...resultPayload, replayed: false };
}

/**
 * Duplicates a content item safely (§8.4):
 * - Resets status='idea', progress=0, clears publish_date/publish_at/publish_time_known/
 *   shoot_date/edit_date/product_received_date/job_id/assigned_to
 * - Allocates a brand new CT26xxx code atomically via number_counters
 * - Copies safe creative fields + content_links (fresh UUIDs)
 * - NEVER copies finances, expenses, submissions, review_decisions, or job_assignments.
 */
export async function duplicateScopedContentItem(
  scope: Scope,
  sourceContentId: string,
  meta?: { titleOverride?: string; idempotencyKey?: string | null; nowMs?: number }
): Promise<{ item: ContentItemDto; links: ContentLinkDto[]; replayed: boolean }> {
  assertValidScope(scope);
  if (!CONTENT_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const sourceId = sourceContentId.trim();
  if (!sourceId) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey = meta?.idempotencyKey?.trim() || null;
  const opName = `content.duplicate:${sourceId}`;

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: { sourceId, titleOverride: meta?.titleOverride ?? null },
      nowMs,
      verifyReplayAccess: (resourceId) =>
        verifyContentReplayAccess(scope, resourceId, CONTENT_STAFF_ROLES),
    });
    if (replay.replayed && replay.resourceId) {
      const detail = await getScopedContentDetail(scope, replay.resourceId);
      return { item: detail.item, links: detail.links, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  const source = await getScopedContentDetail(scope, sourceId);
  if (source.item.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let safePillarId = source.item.pillarId;
  if (safePillarId) {
    try {
      await assertActiveParentInWorkspace(scope, "content_pillars", safePillarId);
    } catch {
      safePillarId = null;
    }
  }

  const nextTitle = meta?.titleOverride
    ? assertRequiredText(meta.titleOverride, 200, scope.requestId, "title")
    : `${source.item.title} (Copy)`.slice(0, 200);

  const newId = randomUUID();
  const bangkokYear = getBangkokYear(nowMs);
  const yearShort = String(bangkokYear % 100).padStart(2, "0");
  const db = scope.bindings.db;

  const statements: D1PreparedStatement[] = [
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
           ?, ?, 'CT' || ? || printf('%03d', nc.next_value - 1), NULL, NULL, ?,
           ?, ?, ?, ?, ?, ?, ?,
           'idea', 0, NULL, NULL, 0,
           NULL, NULL, NULL, NULL,
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, 1
         FROM number_counters nc
         WHERE nc.workspace_id = ?
           AND nc.kind = 'content'
           AND nc.year = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(CONTENT_STAFF_ROLES)}`
      )
      .bind(
        newId,
        scope.workspaceId,
        yearShort,
        safePillarId,
        nextTitle,
        source.item.objective,
        JSON.stringify(source.item.platforms),
        source.item.format,
        source.item.goal,
        source.item.contentType,
        source.item.mediaKind,
        source.item.hook,
        source.item.productionDetail,
        source.item.caption,
        source.item.cta,
        JSON.stringify(source.item.hashtags),
        source.item.notes ?? null,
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
  ];

  // Copy non-published links with fresh IDs; published URLs belong to the original run.
  const copyableLinks = source.links.filter((l) => l.linkType !== "published");
  for (let i = 0; i < copyableLinks.length; i += 1) {
    const link = copyableLinks[i];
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
          newId,
          link.linkType,
          link.platform,
          link.url,
          link.label,
          i,
          scope.userId,
          nowMs,
          nowMs
        )
    );
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "content.duplicate",
      entityType: "content_item",
      entityId: newId,
      diff: { sourceContentId: sourceId, title: nextTitle },
      occurredAt: nowMs,
    })
  );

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
            verifyContentReplayAccess(scope, resourceId, CONTENT_STAFF_ROLES),
        }
      );
      if (resolved.resourceId) {
        const detail = await getScopedContentDetail(scope, resolved.resourceId);
        return { item: detail.item, links: detail.links, replayed: true };
      }
    }
    throw error;
  }

  const created = await getScopedContentDetail(scope, newId);
  return { item: created.item, links: created.links, replayed: false };
}
