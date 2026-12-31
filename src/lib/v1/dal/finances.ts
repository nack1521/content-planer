import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import {
  DERIVED_FINANCE_STATUSES,
  MAX_MONEY_SATANG,
  WITHHOLDING_BASES,
  WITHHOLDING_BPS_VALUES,
  type DerivedFinanceStatus,
  type WithholdingBase,
  type WithholdingBps,
} from "@/lib/v1/dal/constants";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import { assertKvFlagEnabled } from "@/lib/v1/dal/flags";
import {
  buildIdempotencyStatements,
  checkIdempotencyReplay,
  resolveIdempotencyConflict,
} from "@/lib/v1/dal/idempotency";
import {
  assertActiveParentInWorkspace,
  DEFAULT_PAGE_SIZE,
} from "@/lib/v1/dal/query";
import {
  assertValidScope,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import { assertActiveStakeholderInWorkspace } from "@/lib/v1/dal/stakeholders";
import {
  assertEnumValue,
  assertExpectedVersion,
  assertNoUnknownKeys,
  assertOptionalText,
  assertRequiredText,
  assertValidOptionalDateOnly,
  isValidDateOnly,
} from "@/lib/v1/dal/validation";

export {
  DERIVED_FINANCE_STATUSES,
  WITHHOLDING_BASES,
  WITHHOLDING_BPS_VALUES,
  type DerivedFinanceStatus,
  type WithholdingBase,
  type WithholdingBps,
};

const FINANCE_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

export const FINANCE_SORT_ALLOWLIST: Readonly<Record<string, string>> = {
  due_date: "COALESCE(fin.due_date, '9999-12-31')",
  created_at: "fin.created_at",
  updated_at: "fin.updated_at",
  fee_satang: "fin.fee_satang",
};

const FINANCE_FORBIDDEN_FIELDS = [
  "id",
  "status",
  "derivedStatus",
  "derived_status",
  "grossSatang",
  "gross_satang",
  "withholdingSatang",
  "withholding_satang",
  "expectedNetSatang",
  "expected_net_satang",
  "receivedSatang",
  "received_satang",
  "outstandingSatang",
  "outstanding_satang",
  "paid",
  "approved",
  "version",
  "archived_at",
  "archivedAt",
];

// SQLite integer division on non-negative integers equals exact Math.floor.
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

const RECEIVED_SUM_SQL_EXPR = `COALESCE((
  SELECT SUM(fr.amount_satang)
  FROM finance_receipts fr
  WHERE fr.workspace_id = fin.workspace_id
    AND fr.finance_id = fin.id
    AND fr.voided_at IS NULL
), 0)`;

export interface ComputedFinanceNumbers {
  grossSatang: number;
  withholdingBaseSatang: number;
  withholdingSatang: number;
  expectedNetSatang: number;
  receivedSatang: number;
  outstandingSatang: number;
  derivedStatus: DerivedFinanceStatus;
}

/**
 * Exact integer satang calculation with round-half-up withholding (§4.4).
 * Never uses floating-point arithmetic.
 */
export function computeFinanceNumbers(params: {
  feeSatang: number;
  commissionIncomeSatang: number;
  withholdingBps: WithholdingBps;
  withholdingBase: WithholdingBase;
  receivedSatang: number;
}): ComputedFinanceNumbers {
  const fee = Math.trunc(params.feeSatang);
  const commission = Math.trunc(params.commissionIncomeSatang);
  const grossSatang = fee + commission;
  const withholdingBaseSatang =
    params.withholdingBase === "fee_and_commission" ? grossSatang : fee;
  const withholdingSatang = Math.floor(
    (withholdingBaseSatang * params.withholdingBps + 5000) / 10000
  );
  const expectedNetSatang = grossSatang - withholdingSatang;
  const receivedSatang = Math.trunc(params.receivedSatang);
  const outstandingSatang = expectedNetSatang - receivedSatang;

  let derivedStatus: DerivedFinanceStatus;
  if (receivedSatang <= 0) {
    derivedStatus = "unpaid";
  } else if (receivedSatang < expectedNetSatang) {
    derivedStatus = "partial";
  } else {
    derivedStatus = "received";
  }

  return {
    grossSatang,
    withholdingBaseSatang,
    withholdingSatang,
    expectedNetSatang,
    receivedSatang,
    outstandingSatang,
    derivedStatus,
  };
}

export interface FinanceReceiptDto {
  id: string;
  financeId: string;
  amountSatang: number;
  receivedDate: string;
  receiveFileId: string | null;
  payerStakeholderId: string | null;
  payerNameSnapshot: string | null;
  recordedBy: string;
  recordedByName: string;
  voidedAt: number | null;
  voidReason: string | null;
  createdAt: number;
}

export interface FinanceItemDto {
  id: string;
  workspaceId: string;
  contentId: string;
  contentCode: string;
  contentTitle: string;
  feeSatang: number;
  commissionIncomeSatang: number;
  withholdingBps: WithholdingBps;
  withholdingBase: WithholdingBase;
  dueDate: string | null;
  invoiceFileId: string | null;
  grossSatang: number;
  withholdingBaseSatang: number;
  withholdingSatang: number;
  expectedNetSatang: number;
  receivedSatang: number;
  outstandingSatang: number;
  derivedStatus: DerivedFinanceStatus;
  // Content-linked expense rollups computed via independent subqueries (SEC22).
  contentApprovedExpensesSatang: number;
  contentPaidExpensesSatang: number;
  netAfterApprovedExpensesSatang: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface WorkspaceFinanceSummaryDto {
  totalGrossSatang: number;
  totalWithholdingSatang: number;
  totalExpectedNetSatang: number;
  totalReceivedSatang: number;
  totalOutstandingSatang: number;
  contentLinkedApprovedExpensesSatang: number;
  contentLinkedPaidExpensesSatang: number;
  unlinkedApprovedExpensesSatang: number;
  unlinkedPaidExpensesSatang: number;
  workspaceApprovedExpensesSatang: number;
  workspacePaidExpensesSatang: number;
  workspaceNetAfterApprovedExpensesSatang: number;
}

export interface FinanceDetailDto {
  finance: FinanceItemDto;
  receipts: FinanceReceiptDto[];
}

interface RawFinanceJoinedRow {
  id: string;
  workspace_id: string;
  content_id: string;
  content_code: string;
  content_title: string;
  fee_satang: number;
  commission_income_satang: number;
  withholding_bps: number;
  withholding_base: WithholdingBase;
  due_date: string | null;
  invoice_file_id: string | null;
  received_satang: number;
  content_approved_expenses_satang: number;
  content_paid_expenses_satang: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawReceiptRow {
  id: string;
  finance_id: string;
  amount_satang: number;
  received_date: string;
  receive_file_id: string | null;
  payer_stakeholder_id?: string | null;
  payer_name_snapshot?: string | null;
  recorded_by: string;
  recorded_by_name: string;
  voided_at: number | null;
  void_reason: string | null;
  created_at: number;
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function assertNonNegativeSatang(
  raw: unknown,
  requestId: string,
  fieldLabel: string
): number {
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > MAX_MONEY_SATANG
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      `${fieldLabel} must be an integer between 0 and ${MAX_MONEY_SATANG}`
    );
  }
  return raw;
}

function assertPositiveSatang(
  raw: unknown,
  requestId: string,
  fieldLabel: string
): number {
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw <= 0 ||
    raw > MAX_MONEY_SATANG
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      `${fieldLabel} must be an integer between 1 and ${MAX_MONEY_SATANG}`
    );
  }
  return raw;
}

function assertWithholdingBps(raw: unknown, requestId: string): WithholdingBps {
  if (raw !== 0 && raw !== 300) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "withholdingBps must be 0 or 300"
    );
  }
  return raw;
}

async function assertFinanceModuleAndRole(scope: Scope): Promise<void> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "finance");

  let modRow: { enabled: number } | null;
  try {
    modRow = await scope.bindings.db
      .prepare(
        `SELECT enabled FROM workspace_modules
         WHERE workspace_id = ? AND module_key = 'finance'
         LIMIT 1`
      )
      .bind(scope.workspaceId)
      .first<{ enabled: number }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!modRow || modRow.enabled !== 1) {
    throw new DalError(404, "MODULE_DISABLED", scope.requestId);
  }

  if (!FINANCE_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

async function assertReadyFinanceFile(
  scope: Scope,
  fileId: string,
  expectedPurpose: "invoice" | "receive"
): Promise<void> {
  let row: { id: string; purpose: string; state: string } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id, purpose, state
         FROM files
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, fileId)
      .first<{ id: string; purpose: string; state: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row || row.purpose !== expectedPurpose || row.state !== "ready") {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      `File must be a ready ${expectedPurpose} in this workspace`
    );
  }
}

// Independent scalar subqueries guarantee zero SUM multiplication across
// multi-item / multi-receipt joins (SEC22).
const FINANCE_SELECT_SQL = `
  SELECT
    fin.id, fin.workspace_id, fin.content_id,
    c.code AS content_code, c.title AS content_title,
    fin.fee_satang, fin.commission_income_satang,
    fin.withholding_bps, fin.withholding_base,
    fin.due_date, fin.invoice_file_id,
    ${RECEIVED_SUM_SQL_EXPR} AS received_satang,
    COALESCE((
      SELECT SUM(e.amount_satang)
      FROM expenses e
      WHERE e.workspace_id = fin.workspace_id
        AND e.content_id = fin.content_id
        AND e.status IN ('approved', 'paid')
        AND e.archived_at IS NULL
    ), 0) AS content_approved_expenses_satang,
    COALESCE((
      SELECT SUM(e.amount_satang)
      FROM expenses e
      WHERE e.workspace_id = fin.workspace_id
        AND e.content_id = fin.content_id
        AND e.status = 'paid'
        AND e.archived_at IS NULL
    ), 0) AS content_paid_expenses_satang,
    fin.archived_at, fin.created_at, fin.updated_at, fin.version
  FROM finances fin
  INNER JOIN content_items c
    ON c.workspace_id = fin.workspace_id
   AND c.id = fin.content_id
`;

function projectFinanceRow(row: RawFinanceJoinedRow): FinanceItemDto {
  const feeSatang = Number(row.fee_satang);
  const commissionIncomeSatang = Number(row.commission_income_satang);
  const withholdingBps: WithholdingBps = row.withholding_bps === 0 ? 0 : 300;
  const withholdingBase: WithholdingBase =
    row.withholding_base === "fee_and_commission" ? "fee_and_commission" : "fee";
  const receivedSatang = Number(row.received_satang ?? 0);

  const computed = computeFinanceNumbers({
    feeSatang,
    commissionIncomeSatang,
    withholdingBps,
    withholdingBase,
    receivedSatang,
  });

  const contentApprovedExpensesSatang = Number(
    row.content_approved_expenses_satang ?? 0
  );
  const contentPaidExpensesSatang = Number(row.content_paid_expenses_satang ?? 0);

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    contentId: row.content_id,
    contentCode: row.content_code,
    contentTitle: row.content_title,
    feeSatang,
    commissionIncomeSatang,
    withholdingBps,
    withholdingBase,
    dueDate: row.due_date,
    invoiceFileId: row.invoice_file_id,
    ...computed,
    contentApprovedExpensesSatang,
    contentPaidExpensesSatang,
    netAfterApprovedExpensesSatang:
      computed.expectedNetSatang - contentApprovedExpensesSatang,
    archivedAt: row.archived_at === null ? null : Number(row.archived_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

function projectReceiptRow(row: RawReceiptRow): FinanceReceiptDto {
  return {
    id: row.id,
    financeId: row.finance_id,
    amountSatang: Number(row.amount_satang),
    receivedDate: row.received_date,
    receiveFileId: row.receive_file_id,
    payerStakeholderId: row.payer_stakeholder_id ?? null,
    payerNameSnapshot: row.payer_name_snapshot ?? null,
    recordedBy: row.recorded_by,
    recordedByName: row.recorded_by_name,
    voidedAt: row.voided_at === null ? null : Number(row.voided_at),
    voidReason: row.void_reason,
    createdAt: Number(row.created_at),
  };
}

// =============================================================================
// Workspace Rollup Summary (Independent anti-multiplication queries — SEC22)
// =============================================================================

export async function getScopedWorkspaceFinanceSummary(
  scope: Scope
): Promise<WorkspaceFinanceSummaryDto> {
  await assertFinanceModuleAndRole(scope);
  const db = scope.bindings.db;

  try {
    const [finRowsRes, expRollupRow] = await Promise.all([
      db
        .prepare(
          `SELECT
             fin.fee_satang,
             fin.commission_income_satang,
             fin.withholding_bps,
             fin.withholding_base,
             ${RECEIVED_SUM_SQL_EXPR} AS received_satang
           FROM finances fin
           WHERE fin.workspace_id = ? AND fin.archived_at IS NULL`
        )
        .bind(scope.workspaceId)
        .all<{
          fee_satang: number;
          commission_income_satang: number;
          withholding_bps: number;
          withholding_base: WithholdingBase;
          received_satang: number;
        }>(),
      db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN content_id IS NOT NULL AND status IN ('approved', 'paid') THEN amount_satang ELSE 0 END), 0) AS linked_approved,
             COALESCE(SUM(CASE WHEN content_id IS NOT NULL AND status = 'paid' THEN amount_satang ELSE 0 END), 0) AS linked_paid,
             COALESCE(SUM(CASE WHEN content_id IS NULL AND status IN ('approved', 'paid') THEN amount_satang ELSE 0 END), 0) AS unlinked_approved,
             COALESCE(SUM(CASE WHEN content_id IS NULL AND status = 'paid' THEN amount_satang ELSE 0 END), 0) AS unlinked_paid
           FROM expenses
           WHERE workspace_id = ? AND archived_at IS NULL`
        )
        .bind(scope.workspaceId)
        .first<{
          linked_approved: number;
          linked_paid: number;
          unlinked_approved: number;
          unlinked_paid: number;
        }>(),
    ]);

    let totalGrossSatang = 0;
    let totalWithholdingSatang = 0;
    let totalExpectedNetSatang = 0;
    let totalReceivedSatang = 0;
    let totalOutstandingSatang = 0;

    for (const r of finRowsRes.results ?? []) {
      const c = computeFinanceNumbers({
        feeSatang: Number(r.fee_satang),
        commissionIncomeSatang: Number(r.commission_income_satang),
        withholdingBps: r.withholding_bps === 0 ? 0 : 300,
        withholdingBase:
          r.withholding_base === "fee_and_commission"
            ? "fee_and_commission"
            : "fee",
        receivedSatang: Number(r.received_satang ?? 0),
      });
      totalGrossSatang += c.grossSatang;
      totalWithholdingSatang += c.withholdingSatang;
      totalExpectedNetSatang += c.expectedNetSatang;
      totalReceivedSatang += c.receivedSatang;
      totalOutstandingSatang += c.outstandingSatang;
    }

    const contentLinkedApprovedExpensesSatang = Number(
      expRollupRow?.linked_approved ?? 0
    );
    const contentLinkedPaidExpensesSatang = Number(
      expRollupRow?.linked_paid ?? 0
    );
    const unlinkedApprovedExpensesSatang = Number(
      expRollupRow?.unlinked_approved ?? 0
    );
    const unlinkedPaidExpensesSatang = Number(expRollupRow?.unlinked_paid ?? 0);
    const workspaceApprovedExpensesSatang =
      contentLinkedApprovedExpensesSatang + unlinkedApprovedExpensesSatang;
    const workspacePaidExpensesSatang =
      contentLinkedPaidExpensesSatang + unlinkedPaidExpensesSatang;

    return {
      totalGrossSatang,
      totalWithholdingSatang,
      totalExpectedNetSatang,
      totalReceivedSatang,
      totalOutstandingSatang,
      contentLinkedApprovedExpensesSatang,
      contentLinkedPaidExpensesSatang,
      unlinkedApprovedExpensesSatang,
      unlinkedPaidExpensesSatang,
      workspaceApprovedExpensesSatang,
      workspacePaidExpensesSatang,
      workspaceNetAfterApprovedExpensesSatang:
        totalExpectedNetSatang - workspaceApprovedExpensesSatang,
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

// =============================================================================
// List & Detail Finances
// =============================================================================

export async function listScopedFinances(
  scope: Scope,
  params?: {
    search?: string;
    status?: string;
    contentId?: string;
    dueFrom?: string;
    dueTo?: string;
    receivedFrom?: string;
    receivedTo?: string;
    archived?: "active" | "archived" | "all";
    sortField?: string;
    sortDirection?: string;
    page?: number;
    limit?: number;
  }
): Promise<{
  items: FinanceItemDto[];
  total: number;
  page: number;
  limit: number;
  summary: WorkspaceFinanceSummaryDto;
}> {
  await assertFinanceModuleAndRole(scope);

  const page = params?.page ?? 1;
  const limit = params?.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid pagination");
  }

  const sortField = params?.sortField ?? "due_date";
  const sortExpr = FINANCE_SORT_ALLOWLIST[sortField];
  if (!sortExpr) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid sortField");
  }
  const sortDir = params?.sortDirection === "asc" ? "ASC" : "DESC";

  const whereParts: string[] = ["fin.workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  const archived = params?.archived ?? "active";
  if (archived === "active") {
    whereParts.push("fin.archived_at IS NULL");
  } else if (archived === "archived") {
    whereParts.push("fin.archived_at IS NOT NULL");
  }

  if (params?.contentId && params.contentId.trim().length > 0) {
    whereParts.push("fin.content_id = ?");
    bindings.push(params.contentId.trim());
  }

  if (params?.dueFrom) {
    const dueFrom = assertValidOptionalDateOnly(params.dueFrom, scope.requestId, "dueFrom");
    if (dueFrom) {
      whereParts.push("fin.due_date >= ?");
      bindings.push(dueFrom);
    }
  }
  if (params?.dueTo) {
    const dueTo = assertValidOptionalDateOnly(params.dueTo, scope.requestId, "dueTo");
    if (dueTo) {
      whereParts.push("fin.due_date <= ?");
      bindings.push(dueTo);
    }
  }

  const receivedFrom = params?.receivedFrom
    ? assertValidOptionalDateOnly(
        params.receivedFrom,
        scope.requestId,
        "receivedFrom"
      )
    : null;
  const receivedTo = params?.receivedTo
    ? assertValidOptionalDateOnly(
        params.receivedTo,
        scope.requestId,
        "receivedTo"
      )
    : null;
  if (receivedFrom || receivedTo) {
    const receiptConditions: string[] = [
      "fr.workspace_id = fin.workspace_id",
      "fr.finance_id = fin.id",
      "fr.voided_at IS NULL",
    ];
    if (receivedFrom) {
      receiptConditions.push("fr.received_date >= ?");
      bindings.push(receivedFrom);
    }
    if (receivedTo) {
      receiptConditions.push("fr.received_date <= ?");
      bindings.push(receivedTo);
    }
    whereParts.push(
      `EXISTS (SELECT 1 FROM finance_receipts fr WHERE ${receiptConditions.join(" AND ")})`
    );
  }

  if (params?.status) {
    const derivedStatus = assertEnumValue(
      params.status,
      DERIVED_FINANCE_STATUSES,
      scope.requestId,
      "status"
    );
    if (derivedStatus === "unpaid") {
      whereParts.push(`${RECEIVED_SUM_SQL_EXPR} <= 0`);
    } else if (derivedStatus === "partial") {
      whereParts.push(
        `${RECEIVED_SUM_SQL_EXPR} > 0 AND ${RECEIVED_SUM_SQL_EXPR} < ${EXPECTED_NET_SQL_EXPR}`
      );
    } else {
      whereParts.push(
        `${RECEIVED_SUM_SQL_EXPR} > 0 AND ${RECEIVED_SUM_SQL_EXPR} >= ${EXPECTED_NET_SQL_EXPR}`
      );
    }
  }

  if (params?.search && params.search.trim().length > 0) {
    const like = `%${escapeLikePattern(params.search.trim())}%`;
    whereParts.push("(c.title LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\')");
    bindings.push(like, like);
  }

  const whereSql = whereParts.join(" AND ");
  const offset = (page - 1) * limit;
  const db = scope.bindings.db;

  try {
    const [countRes, rowsRes, summary] = await Promise.all([
      db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM finances fin
           INNER JOIN content_items c
             ON c.workspace_id = fin.workspace_id
            AND c.id = fin.content_id
           WHERE ${whereSql}`
        )
        .bind(...bindings)
        .first<{ total: number }>(),
      db
        .prepare(
          `${FINANCE_SELECT_SQL}
           WHERE ${whereSql}
           ORDER BY ${sortExpr} ${sortDir}, fin.id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, limit, offset)
        .all<RawFinanceJoinedRow>(),
      getScopedWorkspaceFinanceSummary(scope),
    ]);

    return {
      items: (rowsRes.results ?? []).map(projectFinanceRow),
      total: Number(countRes?.total ?? 0),
      page,
      limit,
      summary,
    };
  } catch (err) {
    if (err instanceof DalError) {
      throw err;
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function getScopedFinanceDetail(
  scope: Scope,
  financeId: string
): Promise<FinanceDetailDto> {
  await assertFinanceModuleAndRole(scope);
  const id = financeId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  let row: RawFinanceJoinedRow | null;
  try {
    row = await db
      .prepare(
        `${FINANCE_SELECT_SQL}
         WHERE fin.workspace_id = ? AND fin.id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawFinanceJoinedRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let receiptRows: RawReceiptRow[];
  try {
    const res = await db
      .prepare(
        `SELECT
           fr.id, fr.finance_id, fr.amount_satang, fr.received_date,
           fr.receive_file_id,
           wt.payer_stakeholder_id, wt.payer_name_snapshot,
           fr.recorded_by,
           u.display_name AS recorded_by_name,
           fr.voided_at, fr.void_reason, fr.created_at
         FROM finance_receipts fr
         INNER JOIN users u ON u.id = fr.recorded_by
         LEFT JOIN workspace_transactions wt
           ON wt.workspace_id = fr.workspace_id
          AND wt.source_type = 'receipt'
          AND wt.source_id = fr.id
         WHERE fr.workspace_id = ? AND fr.finance_id = ?
         ORDER BY fr.received_date DESC, fr.created_at DESC, fr.id DESC`
      )
      .bind(scope.workspaceId, id)
      .all<RawReceiptRow>();
    receiptRows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    finance: projectFinanceRow(row),
    receipts: receiptRows.map(projectReceiptRow),
  };
}

// =============================================================================
// Create & Update Finance
// =============================================================================

export async function createScopedFinance(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ finance: FinanceItemDto; replayed: boolean }> {
  await assertFinanceModuleAndRole(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, FINANCE_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "contentId",
      "feeSatang",
      "commissionIncomeSatang",
      "withholdingBps",
      "withholdingBase",
      "dueDate",
      "invoiceFileId",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const contentId = assertRequiredText(body.contentId, 64, scope.requestId, "contentId");
  const feeSatang =
    body.feeSatang !== undefined
      ? assertNonNegativeSatang(body.feeSatang, scope.requestId, "feeSatang")
      : 0;
  const commissionIncomeSatang =
    body.commissionIncomeSatang !== undefined
      ? assertNonNegativeSatang(
          body.commissionIncomeSatang,
          scope.requestId,
          "commissionIncomeSatang"
        )
      : 0;
  if (feeSatang + commissionIncomeSatang > MAX_MONEY_SATANG) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Gross satang exceeds safe limit");
  }
  const withholdingBps =
    body.withholdingBps !== undefined
      ? assertWithholdingBps(body.withholdingBps, scope.requestId)
      : 300;
  const withholdingBase =
    body.withholdingBase !== undefined
      ? assertEnumValue(
          body.withholdingBase,
          WITHHOLDING_BASES,
          scope.requestId,
          "withholdingBase"
        )
      : "fee";
  const dueDate = assertValidOptionalDateOnly(body.dueDate, scope.requestId, "dueDate");
  const invoiceFileId = assertOptionalText(
    body.invoiceFileId,
    64,
    scope.requestId,
    "invoiceFileId"
  );
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const nowMs = meta?.nowMs ?? Date.now();
  const opName = "finance.create.v1";
  const canonicalPayload = {
    contentId,
    feeSatang,
    commissionIncomeSatang,
    withholdingBps,
    withholdingBase,
    dueDate,
    invoiceFileId,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ financeId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedFinanceDetail(scope, resId);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedFinanceDetail(scope, replay.result.financeId);
      return { finance: detail.finance, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  await assertActiveParentInWorkspace(scope, "content_items", contentId);
  if (invoiceFileId !== null) {
    await assertReadyFinanceFile(scope, invoiceFileId, "invoice");
  }

  const financeId = randomUUID();
  const db = scope.bindings.db;
  const invoiceCheckSql =
    invoiceFileId !== null
      ? ` AND EXISTS (SELECT 1 FROM files f WHERE f.workspace_id = ? AND f.id = ? AND f.purpose = 'invoice' AND f.state = 'ready')`
      : "";
  const invoiceCheckBindings =
    invoiceFileId !== null ? [scope.workspaceId, invoiceFileId] : [];

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO finances (
           id, workspace_id, content_id, fee_satang, commission_income_satang,
           withholding_bps, withholding_base, due_date, invoice_file_id,
           created_by, archived_at, created_at, updated_at, version
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(FINANCE_STAFF_ROLES)}
           AND EXISTS (
             SELECT 1 FROM content_items c
             WHERE c.workspace_id = ? AND c.id = ? AND c.archived_at IS NULL
           )${invoiceCheckSql}`
      )
      .bind(
        financeId,
        scope.workspaceId,
        contentId,
        feeSatang,
        commissionIncomeSatang,
        withholdingBps,
        withholdingBase,
        dueDate,
        invoiceFileId,
        scope.userId,
        nowMs,
        nowMs,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        scope.workspaceId,
        contentId,
        ...invoiceCheckBindings
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "finance.create",
      entityType: "finance",
      entityId: financeId,
      diff: {
        contentId,
        feeSatang,
        commissionIncomeSatang,
        withholdingBps,
        withholdingBase,
        dueDate,
      },
      occurredAt: nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: financeId,
        result: { financeId },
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
    if (validatedKey) {
      const recovered = await resolveIdempotencyConflict<{ financeId: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resId) => {
            await getScopedFinanceDetail(scope, resId);
          },
        }
      );
      const detail = await getScopedFinanceDetail(scope, recovered.result.financeId);
      return { finance: detail.finance, replayed: true };
    }
    throw error;
  }

  const detail = await getScopedFinanceDetail(scope, financeId);
  return { finance: detail.finance, replayed: false };
}

export async function updateScopedFinance(
  scope: Scope,
  financeId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{ finance: FinanceItemDto }> {
  await assertFinanceModuleAndRole(scope);
  const id = financeId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    ...FINANCE_FORBIDDEN_FIELDS,
    "contentId",
    "content_id",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "feeSatang",
      "commissionIncomeSatang",
      "withholdingBps",
      "withholdingBase",
      "dueDate",
      "invoiceFileId",
      "expectedVersion",
    ]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;

  const current = await getScopedFinanceDetail(scope, id);
  const fin = current.finance;
  if (fin.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (fin.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const nextFee =
    body.feeSatang !== undefined
      ? assertNonNegativeSatang(body.feeSatang, scope.requestId, "feeSatang")
      : fin.feeSatang;
  const nextCommission =
    body.commissionIncomeSatang !== undefined
      ? assertNonNegativeSatang(
          body.commissionIncomeSatang,
          scope.requestId,
          "commissionIncomeSatang"
        )
      : fin.commissionIncomeSatang;
  if (nextFee + nextCommission > MAX_MONEY_SATANG) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Gross satang exceeds safe limit");
  }
  const nextBps =
    body.withholdingBps !== undefined
      ? assertWithholdingBps(body.withholdingBps, scope.requestId)
      : fin.withholdingBps;
  const nextBase =
    body.withholdingBase !== undefined
      ? assertEnumValue(
          body.withholdingBase,
          WITHHOLDING_BASES,
          scope.requestId,
          "withholdingBase"
        )
      : fin.withholdingBase;
  const nextDueDate =
    body.dueDate !== undefined
      ? assertValidOptionalDateOnly(body.dueDate, scope.requestId, "dueDate")
      : fin.dueDate;
  const nextInvoiceFileId =
    body.invoiceFileId !== undefined
      ? assertOptionalText(body.invoiceFileId, 64, scope.requestId, "invoiceFileId")
      : fin.invoiceFileId;

  if (nextInvoiceFileId !== null && nextInvoiceFileId !== fin.invoiceFileId) {
    await assertReadyFinanceFile(scope, nextInvoiceFileId, "invoice");
  }

  const recomputed = computeFinanceNumbers({
    feeSatang: nextFee,
    commissionIncomeSatang: nextCommission,
    withholdingBps: nextBps,
    withholdingBase: nextBase,
    receivedSatang: fin.receivedSatang,
  });

  if (recomputed.expectedNetSatang < fin.receivedSatang) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Expected net cannot be less than already-received non-void receipts"
    );
  }

  const invoiceCheckSql =
    nextInvoiceFileId !== null
      ? ` AND EXISTS (SELECT 1 FROM files f WHERE f.workspace_id = ? AND f.id = ? AND f.purpose = 'invoice' AND f.state = 'ready')`
      : "";
  const invoiceCheckBindings =
    nextInvoiceFileId !== null ? [scope.workspaceId, nextInvoiceFileId] : [];

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE finances
           SET fee_satang = ?,
               commission_income_satang = ?,
               withholding_bps = ?,
               withholding_base = ?,
               due_date = ?,
               invoice_file_id = ?,
               updated_at = ?,
               version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(FINANCE_STAFF_ROLES)}
             AND COALESCE((
               SELECT SUM(fr.amount_satang)
               FROM finance_receipts fr
               WHERE fr.workspace_id = finances.workspace_id
                 AND fr.finance_id = finances.id
                 AND fr.voided_at IS NULL
             ), 0) <= ?${invoiceCheckSql}`
        )
        .bind(
          nextFee,
          nextCommission,
          nextBps,
          nextBase,
          nextDueDate,
          nextInvoiceFileId,
          nowMs,
          scope.workspaceId,
          id,
          expectedVersion,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId,
          recomputed.expectedNetSatang,
          ...invoiceCheckBindings
        ),
      buildBatchGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "finance.update",
        entityType: "finance",
        entityId: id,
        diff: {
          feeSatang: nextFee,
          commissionIncomeSatang: nextCommission,
          withholdingBps: nextBps,
          withholdingBase: nextBase,
          dueDate: nextDueDate,
          invoiceFileId: nextInvoiceFileId,
        },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  const updated = await getScopedFinanceDetail(scope, id);
  return { finance: updated.finance };
}

// =============================================================================
// Append-Only Finance Receipts (create + void; never DELETE)
// =============================================================================

export async function createScopedFinanceReceipt(
  scope: Scope,
  financeId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{
  detail: FinanceDetailDto;
  receipt: FinanceReceiptDto;
  replayed: boolean;
}> {
  await assertFinanceModuleAndRole(scope);
  const fid = financeId.trim();
  if (!fid) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "financeId",
    "finance_id",
    "recordedBy",
    "recorded_by",
    "voidedAt",
    "voided_at",
    "voidReason",
    "void_reason",
    "status",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "amountSatang",
      "receivedDate",
      "receiveFileId",
      "payerStakeholderId",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const amountSatang = assertPositiveSatang(
    body.amountSatang,
    scope.requestId,
    "amountSatang"
  );
  if (typeof body.receivedDate !== "string" || !isValidDateOnly(body.receivedDate.trim())) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "receivedDate must be a valid YYYY-MM-DD date"
    );
  }
  const receivedDate = body.receivedDate.trim();
  const receiveFileId = assertOptionalText(
    body.receiveFileId,
    64,
    scope.requestId,
    "receiveFileId"
  );
  const payerStakeholderId = assertOptionalText(
    body.payerStakeholderId,
    64,
    scope.requestId,
    "payerStakeholderId"
  );
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `finance.receipt.create.v1:${fid}`;
  const canonicalPayload = {
    amountSatang,
    receivedDate,
    receiveFileId,
    payerStakeholderId,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ receiptId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        await getScopedFinanceDetail(scope, fid);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedFinanceDetail(scope, fid);
      const found = detail.receipts.find((r) => r.id === replay.result.receiptId);
      if (!found) {
        throw new DalError(404, "NOT_FOUND", scope.requestId);
      }
      return { detail, receipt: found, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const current = await getScopedFinanceDetail(scope, fid);
  if (current.finance.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (current.finance.receivedSatang + amountSatang > current.finance.expectedNetSatang) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Receipt amount exceeds remaining expected net"
    );
  }
  if (receiveFileId !== null) {
    await assertReadyFinanceFile(scope, receiveFileId, "receive");
  }
  if (payerStakeholderId !== null) {
    await assertActiveStakeholderInWorkspace(scope, payerStakeholderId);
  }

  const receiptId = randomUUID();
  const db = scope.bindings.db;
  const fileCheckSql =
    receiveFileId !== null
      ? ` AND EXISTS (SELECT 1 FROM files f WHERE f.workspace_id = ? AND f.id = ? AND f.purpose = 'receive' AND f.state = 'ready')`
      : "";
  const fileCheckBindings =
    receiveFileId !== null ? [scope.workspaceId, receiveFileId] : [];
  const payerCheckSql =
    payerStakeholderId !== null
      ? ` AND EXISTS (SELECT 1 FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)`
      : "";
  const payerCheckBindings =
    payerStakeholderId !== null ? [scope.workspaceId, payerStakeholderId] : [];
  const payerSnapshotExpr =
    payerStakeholderId !== null
      ? `(SELECT ws.name FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)`
      : `NULL`;
  const receiptTitle = `${current.finance.contentCode} ${current.finance.contentTitle}`
    .trim()
    .slice(0, 160);

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO finance_receipts (
           id, workspace_id, finance_id, amount_satang, received_date,
           receive_file_id, recorded_by, voided_at, void_reason, created_at
         )
         SELECT ?, fin.workspace_id, fin.id, ?, ?, ?, ?, NULL, NULL, ?
         FROM finances fin
         WHERE fin.workspace_id = ?
           AND fin.id = ?
           AND fin.archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(FINANCE_STAFF_ROLES)}
           AND (${RECEIVED_SUM_SQL_EXPR} + ?) <= ${EXPECTED_NET_SQL_EXPR}${fileCheckSql}${payerCheckSql}`
      )
      .bind(
        receiptId,
        amountSatang,
        receivedDate,
        receiveFileId,
        scope.userId,
        nowMs,
        scope.workspaceId,
        fid,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        amountSatang,
        ...fileCheckBindings,
        ...payerCheckBindings
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    db
      .prepare(
        `INSERT INTO workspace_transactions (
           id, workspace_id, direction, source_type, source_id, content_id,
           amount_satang, currency, transaction_date, title, counterparty, category,
           payer_stakeholder_id, payer_name_snapshot,
           settlement_status, settled_at, note,
           voided_at, void_reason, created_by, created_at, updated_at, version
         )
         SELECT
           ?, ?, 'inflow', 'receipt', ?, ?,
           ?, 'THB', ?, ?, NULL, 'income',
           ?, ${payerSnapshotExpr},
           'settled', ?, NULL,
           NULL, NULL, ?, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(FINANCE_STAFF_ROLES)}${payerCheckSql}`
      )
      .bind(
        `tx-rcpt-${receiptId}`,
        scope.workspaceId,
        receiptId,
        current.finance.contentId,
        amountSatang,
        receivedDate,
        receiptTitle,
        payerStakeholderId,
        ...payerCheckBindings,
        nowMs,
        scope.userId,
        nowMs,
        nowMs,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        ...payerCheckBindings
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "finance.receipt_create",
      entityType: "finance",
      entityId: fid,
      diff: {
        receiptId,
        amountSatang,
        receivedDate,
        receiveFileId,
        payerStakeholderId,
      },
      occurredAt: nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: receiptId,
        result: { receiptId },
        nowMs,
      })
    );
  }

  try {
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 422,
      onGuardFailCode: "INVALID_INPUT",
    });
  } catch (error) {
    if (validatedKey) {
      const recovered = await resolveIdempotencyConflict<{ receiptId: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async () => {
            await getScopedFinanceDetail(scope, fid);
          },
        }
      );
      const detail = await getScopedFinanceDetail(scope, fid);
      const found = detail.receipts.find((r) => r.id === recovered.result.receiptId);
      if (found) {
        return { detail, receipt: found, replayed: true };
      }
    }
    throw error;
  }

  const updated = await getScopedFinanceDetail(scope, fid);
  const receipt = updated.receipts.find((r) => r.id === receiptId);
  if (!receipt) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  return { detail: updated, receipt, replayed: false };
}

export async function voidScopedFinanceReceipt(
  scope: Scope,
  financeId: string,
  receiptId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ detail: FinanceDetailDto; replayed: boolean }> {
  await assertFinanceModuleAndRole(scope);
  const fid = financeId.trim();
  const rid = receiptId.trim();
  if (!fid || !rid) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, ["id", "voidedAt", "voided_at"]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, new Set(["voidReason", "idempotencyKey"]), scope.requestId);

  const voidReason = assertRequiredText(
    body.voidReason,
    1000,
    scope.requestId,
    "voidReason"
  );
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `finance.receipt.void.v1:${fid}:${rid}`;
  const canonicalPayload = { voidReason };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ receiptId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        await getScopedFinanceDetail(scope, fid);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedFinanceDetail(scope, fid);
      return { detail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const db = scope.bindings.db;
  const existing = await db
    .prepare(
      `SELECT id, voided_at
       FROM finance_receipts
       WHERE workspace_id = ? AND finance_id = ? AND id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, fid, rid)
    .first<{ id: string; voided_at: number | null }>();

  if (!existing) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (existing.voided_at !== null) {
    throw new DalError(409, "CONFLICT", scope.requestId, "Receipt is already voided");
  }

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE finance_receipts
         SET voided_at = ?, void_reason = ?
         WHERE workspace_id = ?
           AND finance_id = ?
           AND id = ?
           AND voided_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(FINANCE_STAFF_ROLES)}`
      )
      .bind(
        nowMs,
        voidReason,
        scope.workspaceId,
        fid,
        rid,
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
    db
      .prepare(
        `UPDATE workspace_transactions
         SET voided_at = ?,
             void_reason = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND source_type = 'receipt'
           AND source_id = ?
           AND voided_at IS NULL`
      )
      .bind(
        nowMs,
        voidReason.slice(0, 300),
        nowMs,
        scope.workspaceId,
        rid
      ),
    buildAuditEventStatement(scope, {
      action: "finance.receipt_void",
      entityType: "finance",
      entityId: fid,
      diff: { receiptId: rid, voidReason },
      occurredAt: nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: rid,
        result: { receiptId: rid },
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
    if (validatedKey) {
      await resolveIdempotencyConflict<{ receiptId: string }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async () => {
          await getScopedFinanceDetail(scope, fid);
        },
      });
      const detail = await getScopedFinanceDetail(scope, fid);
      return { detail, replayed: true };
    }
    throw error;
  }

  const updated = await getScopedFinanceDetail(scope, fid);
  return { detail: updated, replayed: false };
}
