import { DalError } from "@/lib/v1/dal/errors";
import { getEffectiveKvFlags } from "@/lib/v1/dal/flags";
import {
  assertValidScope,
  type ModuleKey,
  type Scope,
  type WorkspaceKind,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import {
  assertValidOptionalDateOnly,
  daysBetweenDateOnly,
  getBangkokDateOnly,
  getBangkokMonthBounds,
  parseBangkokDateTimeToUtcMs,
} from "@/lib/v1/dal/validation";

const FINANCIAL_ROLES = new Set<WorkspaceRole>([
  "owner",
  "manager",
  "secretary",
]);

const EXPECTED_NET_SQL_EXPR = `(
  (fin.fee_satang + fin.commission_income_satang)
  - (
    (
      (
        CASE
          WHEN fin.withholding_base = 'fee_and_commission'
            THEN (fin.fee_satang + fin.commission_income_satang)
          ELSE fin.fee_satang
        END
      ) * fin.withholding_bps + 5000
    ) / 10000
  )
)`;

export interface DashboardPeriodDto {
  today: string;
  from: string;
  to: string;
  priorFrom: string;
  priorTo: string;
  timezone: "Asia/Bangkok";
}

export interface DashboardWeeklyOutputBucketDto {
  weekStart: string;
  weekEnd: string;
  publishedCount: number;
  isCurrentWeek: boolean;
}

export interface DashboardNextDueItemDto {
  entityType: "content" | "task";
  id: string;
  code: string | null;
  title: string;
  status: string;
  dueDate: string;
  isOverdue: boolean;
}

export interface DashboardChangesRequestedItemDto {
  contentId: string;
  contentCode: string;
  contentTitle: string;
  revision: number;
  comment: string | null;
  decidedAt: number;
}

export interface DashboardPendingApprovalItemDto {
  expenseId: string;
  payee: string;
  category: string;
  amountSatang: number;
  revision: number;
  slot: 1 | 2;
  createdAt: number;
}

export interface DashboardUnscheduledIdeaDto {
  id: string;
  code: string;
  title: string;
  updatedAt: number;
}

export interface DashboardFinancialsDto {
  receivedSatang: number;
  priorReceivedSatang: number;
  receivedDeltaPct: number | null;
  receivedBasis: "received_date";
  outstandingSatang: number;
  priorOutstandingSatang: number;
  outstandingDeltaPct: number | null;
  outstandingBasis: "due_date";
}

export interface DashboardMyAgreedFeeDto {
  totalSatang: number;
  assignmentCount: number;
  disclaimerCode: "AGREED_FEE_NOT_ACTUAL_RECEIPT";
}

export interface DashboardActionListDto {
  nextDue: DashboardNextDueItemDto[];
  changesRequested?: DashboardChangesRequestedItemDto[];
  pendingExpenseApprovals?: DashboardPendingApprovalItemDto[];
  unscheduledIdeas?: DashboardUnscheduledIdeaDto[];
}

export interface ScopedDashboardDto {
  workspaceId: string;
  workspaceKind: WorkspaceKind;
  role: WorkspaceRole;
  period: DashboardPeriodDto;
  dueToday: {
    contentCount: number;
    taskCount: number;
  };
  overdue: {
    contentCount: number;
    taskCount: number;
  };
  waitingReview?: {
    count: number;
  };
  acceptedJobs: {
    count: number;
    priorCount: number;
    deltaPct: number | null;
  } | null;
  financials?: DashboardFinancialsDto;
  myAgreedFee?: DashboardMyAgreedFeeDto;
  weeklyOutput: {
    buckets: DashboardWeeklyOutputBucketDto[];
    totalPublished: number;
    priorTotalPublished: number;
    deltaPct: number | null;
  };
  actionList: DashboardActionListDto;
}

function addDaysDateOnly(dateOnly: string, deltaDays: number): string {
  const [y, m, d] = dateOnly.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/**
 * Returns the Monday (YYYY-MM-DD) of the ISO week containing `dateOnly`.
 */
function getIsoWeekMonday(dateOnly: string): string {
  const [y, m, d] = dateOnly.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = dow === 0 ? -6 : 1 - dow;
  return addDaysDateOnly(dateOnly, diffToMonday);
}

/**
 * Computes prior period comparison percentage.
 * Returns null whenever the prior denominator is 0 (§7.3 / §8.6: never fabricate %).
 */
export function computePeriodDeltaPct(
  current: number,
  previous: number
): number | null {
  if (previous === 0) {
    return null;
  }
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

/**
 * Resolves Bangkok (UTC+7) period bounds and matching prior period.
 * Handles 23:59 -> 00:00 midnight, month, and year rollovers accurately.
 */
export function resolveBangkokDashboardPeriod(params?: {
  from?: string | null;
  to?: string | null;
  nowMs?: number;
  requestId?: string;
}): DashboardPeriodDto {
  const requestId = params?.requestId ?? crypto.randomUUID();
  const nowMs = params?.nowMs ?? Date.now();
  const today = getBangkokDateOnly(nowMs);
  const [todayYear, todayMonth] = today.split("-").map(Number);
  const defaultMonth = getBangkokMonthBounds(todayYear, todayMonth);

  const from =
    assertValidOptionalDateOnly(params?.from, requestId, "from") ??
    defaultMonth.startDate;
  const to =
    assertValidOptionalDateOnly(params?.to, requestId, "to") ??
    defaultMonth.endDate;

  if (from > to) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "from date must be on or before to date"
    );
  }

  const spanDays = daysBetweenDateOnly(from, to) + 1;
  if (spanDays > 366) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "Dashboard date range cannot exceed 366 days"
    );
  }

  // If the selected range is an exact calendar month, use the previous calendar month.
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  const fullMonthBounds = getBangkokMonthBounds(fy, fm);
  let priorFrom: string;
  let priorTo: string;
  if (fy === ty && fm === tm && fd === 1 && to === fullMonthBounds.endDate) {
    const prevYear = fm === 1 ? fy - 1 : fy;
    const prevMonth = fm === 1 ? 12 : fm - 1;
    const prevBounds = getBangkokMonthBounds(prevYear, prevMonth);
    priorFrom = prevBounds.startDate;
    priorTo = prevBounds.endDate;
  } else {
    priorTo = addDaysDateOnly(from, -1);
    priorFrom = addDaysDateOnly(priorTo, -(spanDays - 1));
  }

  return {
    today,
    from,
    to,
    priorFrom,
    priorTo,
    timezone: "Asia/Bangkok",
  };
}

function buildWeeklyBuckets(
  from: string,
  to: string,
  today: string,
  countsByWeekStart: Map<string, number>
): DashboardWeeklyOutputBucketDto[] {
  const buckets: DashboardWeeklyOutputBucketDto[] = [];
  const currentWeekMonday = getIsoWeekMonday(today);
  let cursor = getIsoWeekMonday(from);
  const endMonday = getIsoWeekMonday(to);

  while (cursor <= endMonday) {
    const weekEnd = addDaysDateOnly(cursor, 6);
    buckets.push({
      weekStart: cursor,
      weekEnd,
      publishedCount: countsByWeekStart.get(cursor) ?? 0,
      isCurrentWeek: cursor === currentWeekMonday,
    });
    cursor = addDaysDateOnly(cursor, 7);
  }
  return buckets;
}

/**
 * Role-based Dashboard A1 (§7.3 / §8.6 / SEC05 / SEC21 / SEC22):
 * - Enforces summary module enabled (404 MODULE_DISABLED)
 * - Strictly separates production counts (content vs tasks) without double counting
 * - Strictly omits `financials` from KOL & Viewer payloads (zero hidden fields)
 * - Strictly includes `myAgreedFee` for KOL only (with agreed-fee-not-receipt disclaimer code)
 * - Strictly omits `pendingExpenseApprovals` for Personal workspaces, KOL, and Viewer
 */
export async function getScopedDashboard(
  scope: Scope,
  params?: {
    from?: string | null;
    to?: string | null;
    nowMs?: number;
  }
): Promise<ScopedDashboardDto> {
  assertValidScope(scope);
  const db = scope.bindings.db;

  let enabledModules: Set<ModuleKey>;
  try {
    const modRes = await db
      .prepare(
        `SELECT module_key
         FROM workspace_modules
         WHERE workspace_id = ? AND enabled = 1`
      )
      .bind(scope.workspaceId)
      .all<{ module_key: ModuleKey }>();
    enabledModules = new Set((modRes.results ?? []).map((r) => r.module_key));
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!enabledModules.has("summary")) {
    throw new DalError(404, "MODULE_DISABLED", scope.requestId);
  }

  const { flags: kvFlags } = await getEffectiveKvFlags(scope);
  const period = resolveBangkokDashboardPeriod({
    from: params?.from,
    to: params?.to,
    nowMs: params?.nowMs,
    requestId: scope.requestId,
  });

  const fromUtcMs = parseBangkokDateTimeToUtcMs(period.from, "00:00")!;
  const toExclusiveUtcMs = parseBangkokDateTimeToUtcMs(
    addDaysDateOnly(period.to, 1),
    "00:00"
  )!;
  const priorFromUtcMs = parseBangkokDateTimeToUtcMs(period.priorFrom, "00:00")!;
  const priorToExclusiveUtcMs = parseBangkokDateTimeToUtcMs(
    addDaysDateOnly(period.priorTo, 1),
    "00:00"
  )!;

  const isKol = scope.role === "kol";
  const isViewer = scope.role === "viewer";
  const canSeeFinancials =
    FINANCIAL_ROLES.has(scope.role) &&
    enabledModules.has("finance") &&
    kvFlags.finance;
  const canSeeJobs = enabledModules.has("jobs") && kvFlags.jobs;
  const canSeeExpenses =
    scope.workspaceKind === "team" &&
    FINANCIAL_ROLES.has(scope.role) &&
    enabledModules.has("expenses") &&
    kvFlags.expenses;
  const canSeePlanner = enabledModules.has("planner");
  const canSeeTasks = enabledModules.has("tasks");
  const canSeeIdeas = enabledModules.has("ideas") && !isKol;

  const kolContentPredicate = isKol
    ? `AND c.assigned_to = ?
       AND c.job_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM job_assignments ja
         WHERE ja.workspace_id = c.workspace_id
           AND ja.job_id = c.job_id
           AND ja.user_id = ?
           AND ja.state = 'active'
       )`
    : "";
  const kolContentBindings = isKol ? [scope.userId, scope.userId] : [];

  const kolTaskPredicate = isKol
    ? `AND t.assigned_to = ?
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
       )`
    : "";
  const kolTaskBindings = isKol
    ? [scope.userId, scope.userId, scope.userId]
    : [];

  try {
    // 1) Due today & Overdue (separate counts for content vs tasks)
    let dueTodayContent = 0;
    let overdueContent = 0;
    if (canSeePlanner) {
      const cCounts = await db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN c.publish_date = ? THEN 1 ELSE 0 END), 0) AS due_today,
             COALESCE(SUM(CASE WHEN c.publish_date < ? THEN 1 ELSE 0 END), 0) AS overdue
           FROM content_items c
           WHERE c.workspace_id = ?
             AND c.archived_at IS NULL
             AND c.status != 'published'
             AND c.publish_date IS NOT NULL
             ${kolContentPredicate}`
        )
        .bind(period.today, period.today, scope.workspaceId, ...kolContentBindings)
        .first<{ due_today: number; overdue: number }>();
      dueTodayContent = Number(cCounts?.due_today ?? 0);
      overdueContent = Number(cCounts?.overdue ?? 0);
    }

    let dueTodayTasks = 0;
    let overdueTasks = 0;
    if (canSeeTasks) {
      const tCounts = await db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN t.due_date = ? THEN 1 ELSE 0 END), 0) AS due_today,
             COALESCE(SUM(CASE WHEN t.due_date < ? THEN 1 ELSE 0 END), 0) AS overdue
           FROM production_tasks t
           WHERE t.workspace_id = ?
             AND t.archived_at IS NULL
             AND t.status != 'done'
             AND t.due_date IS NOT NULL
             ${kolTaskPredicate}`
        )
        .bind(period.today, period.today, scope.workspaceId, ...kolTaskBindings)
        .first<{ due_today: number; overdue: number }>();
      dueTodayTasks = Number(tCounts?.due_today ?? 0);
      overdueTasks = Number(tCounts?.overdue ?? 0);
    }

    // 2) Waiting review (newest submission without decision matching current content_version)
    let waitingReview: { count: number } | undefined;
    if (!isViewer) {
      if (canSeePlanner) {
        const wr = await db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM submissions s
             INNER JOIN content_items c
               ON c.workspace_id = s.workspace_id
              AND c.id = s.content_id
             WHERE s.workspace_id = ?
               AND c.archived_at IS NULL
               AND s.content_version = c.version
               AND s.revision = (
                 SELECT MAX(s2.revision)
                 FROM submissions s2
                 WHERE s2.workspace_id = s.workspace_id
                   AND s2.content_id = s.content_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM review_decisions rd
                 WHERE rd.workspace_id = s.workspace_id
                   AND rd.submission_id = s.id
               )
               ${kolContentPredicate}`
          )
          .bind(scope.workspaceId, ...kolContentBindings)
          .first<{ cnt: number }>();
        waitingReview = { count: Number(wr?.cnt ?? 0) };
      } else {
        waitingReview = { count: 0 };
      }
    }

    // 3) Accepted jobs within received_at period (+ prior period comparison)
    let acceptedJobs: ScopedDashboardDto["acceptedJobs"] = null;
    if (canSeeJobs) {
      const kolJobJoin = isKol
        ? `INNER JOIN job_assignments ja
             ON ja.workspace_id = j.workspace_id
            AND ja.job_id = j.id
            AND ja.user_id = ?
            AND ja.state = 'active'`
        : "";
      const kolJobBindings = isKol ? [scope.userId] : [];

      const [curJobsRow, priorJobsRow] = await Promise.all([
        db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM jobs j
             ${kolJobJoin}
             WHERE j.workspace_id = ?
               AND j.archived_at IS NULL
               AND j.status = 'accepted'
               AND j.received_at IS NOT NULL
               AND j.received_at >= ?
               AND j.received_at < ?`
          )
          .bind(...kolJobBindings, scope.workspaceId, fromUtcMs, toExclusiveUtcMs)
          .first<{ cnt: number }>(),
        db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM jobs j
             ${kolJobJoin}
             WHERE j.workspace_id = ?
               AND j.archived_at IS NULL
               AND j.status = 'accepted'
               AND j.received_at IS NOT NULL
               AND j.received_at >= ?
               AND j.received_at < ?`
          )
          .bind(
            ...kolJobBindings,
            scope.workspaceId,
            priorFromUtcMs,
            priorToExclusiveUtcMs
          )
          .first<{ cnt: number }>(),
      ]);
      const count = Number(curJobsRow?.cnt ?? 0);
      const priorCount = Number(priorJobsRow?.cnt ?? 0);
      acceptedJobs = {
        count,
        priorCount,
        deltaPct: computePeriodDeltaPct(count, priorCount),
      };
    }

    // 4) Financials (Owner/Manager/Secretary ONLY; NEVER present for KOL or Viewer)
    let financials: DashboardFinancialsDto | undefined;
    if (canSeeFinancials) {
      const [recCur, recPrior, outCur, outPrior] = await Promise.all([
        db
          .prepare(
            `SELECT COALESCE(SUM(fr.amount_satang), 0) AS total
             FROM finance_receipts fr
             INNER JOIN finances fin
               ON fin.workspace_id = fr.workspace_id
              AND fin.id = fr.finance_id
             WHERE fr.workspace_id = ?
               AND fin.archived_at IS NULL
               AND fr.voided_at IS NULL
               AND fr.received_date >= ?
               AND fr.received_date <= ?`
          )
          .bind(scope.workspaceId, period.from, period.to)
          .first<{ total: number }>(),
        db
          .prepare(
            `SELECT COALESCE(SUM(fr.amount_satang), 0) AS total
             FROM finance_receipts fr
             INNER JOIN finances fin
               ON fin.workspace_id = fr.workspace_id
              AND fin.id = fr.finance_id
             WHERE fr.workspace_id = ?
               AND fin.archived_at IS NULL
               AND fr.voided_at IS NULL
               AND fr.received_date >= ?
               AND fr.received_date <= ?`
          )
          .bind(scope.workspaceId, period.priorFrom, period.priorTo)
          .first<{ total: number }>(),
        db
          .prepare(
            `SELECT COALESCE(SUM(
               ${EXPECTED_NET_SQL_EXPR} - COALESCE((
                 SELECT SUM(fr.amount_satang)
                 FROM finance_receipts fr
                 WHERE fr.workspace_id = fin.workspace_id
                   AND fr.finance_id = fin.id
                   AND fr.voided_at IS NULL
               ), 0)
             ), 0) AS total
             FROM finances fin
             WHERE fin.workspace_id = ?
               AND fin.archived_at IS NULL
               AND fin.due_date IS NOT NULL
               AND fin.due_date >= ?
               AND fin.due_date <= ?`
          )
          .bind(scope.workspaceId, period.from, period.to)
          .first<{ total: number }>(),
        db
          .prepare(
            `SELECT COALESCE(SUM(
               ${EXPECTED_NET_SQL_EXPR} - COALESCE((
                 SELECT SUM(fr.amount_satang)
                 FROM finance_receipts fr
                 WHERE fr.workspace_id = fin.workspace_id
                   AND fr.finance_id = fin.id
                   AND fr.voided_at IS NULL
               ), 0)
             ), 0) AS total
             FROM finances fin
             WHERE fin.workspace_id = ?
               AND fin.archived_at IS NULL
               AND fin.due_date IS NOT NULL
               AND fin.due_date >= ?
               AND fin.due_date <= ?`
          )
          .bind(scope.workspaceId, period.priorFrom, period.priorTo)
          .first<{ total: number }>(),
      ]);

      const receivedSatang = Number(recCur?.total ?? 0);
      const priorReceivedSatang = Number(recPrior?.total ?? 0);
      const outstandingSatang = Number(outCur?.total ?? 0);
      const priorOutstandingSatang = Number(outPrior?.total ?? 0);

      financials = {
        receivedSatang,
        priorReceivedSatang,
        receivedDeltaPct: computePeriodDeltaPct(
          receivedSatang,
          priorReceivedSatang
        ),
        receivedBasis: "received_date",
        outstandingSatang,
        priorOutstandingSatang,
        outstandingDeltaPct: computePeriodDeltaPct(
          outstandingSatang,
          priorOutstandingSatang
        ),
        outstandingBasis: "due_date",
      };
    }

    // 5) My agreed fee (KOL ONLY; NEVER present for non-KOL)
    let myAgreedFee: DashboardMyAgreedFeeDto | undefined;
    if (isKol && canSeeJobs) {
      const feeRow = await db
        .prepare(
          `SELECT
             COALESCE(SUM(ja.fee_satang), 0) AS total_satang,
             COUNT(*) AS assignment_count
           FROM job_assignments ja
           INNER JOIN jobs j
             ON j.workspace_id = ja.workspace_id
            AND j.id = ja.job_id
           WHERE ja.workspace_id = ?
             AND ja.user_id = ?
             AND ja.state = 'active'
             AND j.archived_at IS NULL
             AND j.status NOT IN ('declined', 'cancelled')`
        )
        .bind(scope.workspaceId, scope.userId)
        .first<{ total_satang: number; assignment_count: number }>();

      myAgreedFee = {
        totalSatang: Number(feeRow?.total_satang ?? 0),
        assignmentCount: Number(feeRow?.assignment_count ?? 0),
        disclaimerCode: "AGREED_FEE_NOT_ACTUAL_RECEIPT",
      };
    }

    // 6) Weekly output (published content grouped by Bangkok publish_date ISO week)
    const countsByWeekStart = new Map<string, number>();
    let totalPublished = 0;
    let priorTotalPublished = 0;

    if (canSeePlanner) {
      const [pubRowsRes, priorPubRow] = await Promise.all([
        db
          .prepare(
            `SELECT c.publish_date
             FROM content_items c
             WHERE c.workspace_id = ?
               AND c.archived_at IS NULL
               AND c.status = 'published'
               AND c.publish_date IS NOT NULL
               AND c.publish_date >= ?
               AND c.publish_date <= ?
               ${kolContentPredicate}`
          )
          .bind(
            scope.workspaceId,
            period.from,
            period.to,
            ...kolContentBindings
          )
          .all<{ publish_date: string }>(),
        db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM content_items c
             WHERE c.workspace_id = ?
               AND c.archived_at IS NULL
               AND c.status = 'published'
               AND c.publish_date IS NOT NULL
               AND c.publish_date >= ?
               AND c.publish_date <= ?
               ${kolContentPredicate}`
          )
          .bind(
            scope.workspaceId,
            period.priorFrom,
            period.priorTo,
            ...kolContentBindings
          )
          .first<{ cnt: number }>(),
      ]);

      for (const r of pubRowsRes.results ?? []) {
        const wk = getIsoWeekMonday(r.publish_date);
        countsByWeekStart.set(wk, (countsByWeekStart.get(wk) ?? 0) + 1);
        totalPublished += 1;
      }
      priorTotalPublished = Number(priorPubRow?.cnt ?? 0);
    }

    const weeklyOutput = {
      buckets: buildWeeklyBuckets(
        period.from,
        period.to,
        period.today,
        countsByWeekStart
      ),
      totalPublished,
      priorTotalPublished,
      deltaPct: computePeriodDeltaPct(totalPublished, priorTotalPublished),
    };

    // 7) Action list (next due, latest changes requested, pending approvals for team actors, ideas)
    const nextDue: DashboardNextDueItemDto[] = [];
    if (canSeePlanner) {
      const cDueRes = await db
        .prepare(
          `SELECT c.id, c.code, c.title, c.status, c.publish_date
           FROM content_items c
           WHERE c.workspace_id = ?
             AND c.archived_at IS NULL
             AND c.status != 'published'
             AND c.publish_date IS NOT NULL
             ${kolContentPredicate}
           ORDER BY c.publish_date ASC, c.id ASC
           LIMIT 5`
        )
        .bind(scope.workspaceId, ...kolContentBindings)
        .all<{
          id: string;
          code: string;
          title: string;
          status: string;
          publish_date: string;
        }>();
      for (const r of cDueRes.results ?? []) {
        nextDue.push({
          entityType: "content",
          id: r.id,
          code: r.code,
          title: r.title,
          status: r.status,
          dueDate: r.publish_date,
          isOverdue: r.publish_date < period.today,
        });
      }
    }

    if (canSeeTasks) {
      const tDueRes = await db
        .prepare(
          `SELECT t.id, t.title, t.status, t.due_date
           FROM production_tasks t
           WHERE t.workspace_id = ?
             AND t.archived_at IS NULL
             AND t.status != 'done'
             AND t.due_date IS NOT NULL
             ${kolTaskPredicate}
           ORDER BY t.due_date ASC, t.id ASC
           LIMIT 5`
        )
        .bind(scope.workspaceId, ...kolTaskBindings)
        .all<{
          id: string;
          title: string;
          status: string;
          due_date: string;
        }>();
      for (const r of tDueRes.results ?? []) {
        nextDue.push({
          entityType: "task",
          id: r.id,
          code: null,
          title: r.title,
          status: r.status,
          dueDate: r.due_date,
          isOverdue: r.due_date < period.today,
        });
      }
    }

    nextDue.sort((a, b) => {
      if (a.dueDate !== b.dueDate) {
        return a.dueDate.localeCompare(b.dueDate);
      }
      return a.id.localeCompare(b.id);
    });

    const actionList: DashboardActionListDto = {
      nextDue: nextDue.slice(0, 8),
    };

    if (!isViewer && canSeePlanner) {
      const crRes = await db
        .prepare(
          `SELECT
             c.id AS content_id,
             c.code AS content_code,
             c.title AS content_title,
             s.revision,
             rd.comment,
             rd.decided_at
           FROM submissions s
           INNER JOIN content_items c
             ON c.workspace_id = s.workspace_id
            AND c.id = s.content_id
           INNER JOIN review_decisions rd
             ON rd.workspace_id = s.workspace_id
            AND rd.submission_id = s.id
           WHERE s.workspace_id = ?
             AND c.archived_at IS NULL
             AND s.content_version = c.version
             AND rd.decision = 'changes_requested'
             AND s.revision = (
               SELECT MAX(s2.revision)
               FROM submissions s2
               WHERE s2.workspace_id = s.workspace_id
                 AND s2.content_id = s.content_id
             )
             ${kolContentPredicate}
           ORDER BY rd.decided_at DESC, c.id ASC
           LIMIT 5`
        )
        .bind(scope.workspaceId, ...kolContentBindings)
        .all<{
          content_id: string;
          content_code: string;
          content_title: string;
          revision: number;
          comment: string | null;
          decided_at: number;
        }>();

      actionList.changesRequested = (crRes.results ?? []).map((r) => ({
        contentId: r.content_id,
        contentCode: r.content_code,
        contentTitle: r.content_title,
        revision: Number(r.revision),
        comment: r.comment,
        decidedAt: Number(r.decided_at),
      }));
    }

    // Pending expense approvals ONLY for team workspaces + staff + expenses enabled.
    // Personal/Creator workspaces NEVER receive a team approval placeholder.
    if (canSeeExpenses) {
      const pendingRes = await db
        .prepare(
          `SELECT
             e.id AS expense_id,
             e.payee,
             e.category,
             e.amount_satang,
             e.revision,
             ers.slot,
             e.created_at
           FROM expenses e
           INNER JOIN expense_revision_slots ers
             ON ers.workspace_id = e.workspace_id
            AND ers.expense_id = e.id
            AND ers.revision = e.revision
           INNER JOIN approval_slots cur
             ON cur.workspace_id = ers.workspace_id
            AND cur.slot = ers.slot
           WHERE e.workspace_id = ?
             AND e.archived_at IS NULL
             AND e.status = 'pending'
             AND e.requester_id != ?
             AND (ers.primary_user_id = ? OR ers.backup_user_id = ?)
             AND (cur.primary_user_id = ? OR cur.backup_user_id = ?)
             AND NOT EXISTS (
               SELECT 1 FROM expense_approvals ea
               WHERE ea.workspace_id = ers.workspace_id
                 AND ea.expense_id = ers.expense_id
                 AND ea.revision = ers.revision
                 AND ea.slot = ers.slot
             )
             AND NOT EXISTS (
               SELECT 1 FROM expense_approvals ea2
               WHERE ea2.workspace_id = e.workspace_id
                 AND ea2.expense_id = e.id
                 AND ea2.revision = e.revision
                 AND ea2.approver_id = ?
             )
           ORDER BY e.created_at ASC, e.id ASC
           LIMIT 10`
        )
        .bind(
          scope.workspaceId,
          scope.userId,
          scope.userId,
          scope.userId,
          scope.userId,
          scope.userId,
          scope.userId
        )
        .all<{
          expense_id: string;
          payee: string;
          category: string;
          amount_satang: number;
          revision: number;
          slot: number;
          created_at: number;
        }>();

      const seenExpenseIds = new Set<string>();
      const dedupedPending: DashboardPendingApprovalItemDto[] = [];
      for (const r of pendingRes.results ?? []) {
        if (seenExpenseIds.has(r.expense_id)) {
          continue;
        }
        seenExpenseIds.add(r.expense_id);
        dedupedPending.push({
          expenseId: r.expense_id,
          payee: r.payee,
          category: r.category,
          amountSatang: Number(r.amount_satang),
          revision: Number(r.revision),
          slot: r.slot === 1 ? 1 : 2,
          createdAt: Number(r.created_at),
        });
      }
      actionList.pendingExpenseApprovals = dedupedPending;
    }

    if (canSeeIdeas) {
      const ideasRes = await db
        .prepare(
          `SELECT id, code, title, updated_at
           FROM content_items
           WHERE workspace_id = ?
             AND archived_at IS NULL
             AND status = 'idea'
             AND publish_date IS NULL
           ORDER BY updated_at DESC, id DESC
           LIMIT 5`
        )
        .bind(scope.workspaceId)
        .all<{ id: string; code: string; title: string; updated_at: number }>();

      actionList.unscheduledIdeas = (ideasRes.results ?? []).map((r) => ({
        id: r.id,
        code: r.code,
        title: r.title,
        updatedAt: Number(r.updated_at),
      }));
    }

    const dto: ScopedDashboardDto = {
      workspaceId: scope.workspaceId,
      workspaceKind: scope.workspaceKind,
      role: scope.role,
      period,
      dueToday: {
        contentCount: dueTodayContent,
        taskCount: dueTodayTasks,
      },
      overdue: {
        contentCount: overdueContent,
        taskCount: overdueTasks,
      },
      acceptedJobs,
      weeklyOutput,
      actionList,
    };

    if (waitingReview !== undefined) {
      dto.waitingReview = waitingReview;
    }
    if (financials !== undefined) {
      dto.financials = financials;
    }
    if (myAgreedFee !== undefined) {
      dto.myAgreedFee = myAgreedFee;
    }

    return dto;
  } catch (err) {
    if (err instanceof DalError) {
      throw err;
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}
