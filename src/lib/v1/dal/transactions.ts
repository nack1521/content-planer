import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import {
  MAX_MONEY_SATANG,
  TRANSACTION_DIRECTIONS,
  TRANSACTION_SETTLEMENT_STATUSES,
  TRANSACTION_SORTS,
  TRANSACTION_SOURCE_TYPES,
  type TransactionDirection,
  type TransactionSettlementStatus,
  type TransactionSort,
  type TransactionSourceType,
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
  TRANSACTION_DIRECTIONS,
  TRANSACTION_SETTLEMENT_STATUSES,
  TRANSACTION_SORTS,
  TRANSACTION_SOURCE_TYPES,
  type TransactionDirection,
  type TransactionSettlementStatus,
  type TransactionSort,
  type TransactionSourceType,
};

const TRANSACTION_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

const TRANSACTION_FORBIDDEN_FIELDS = [
  "id",
  "sourceType",
  "source_type",
  "sourceId",
  "source_id",
  "currency",
  "settledAt",
  "settled_at",
  "voidedAt",
  "voided_at",
  "voidReason",
  "void_reason",
  "payerNameSnapshot",
  "payer_name_snapshot",
  "version",
  "createdAt",
  "created_at",
  "updatedAt",
  "updated_at",
];

const LINKED_FORBIDDEN_SOURCE_KEYS = new Set([
  "direction",
  "amountSatang",
  "transactionDate",
  "title",
  "counterparty",
  "category",
  "contentId",
]);

export interface TransactionDto {
  id: string;
  workspaceId: string;
  direction: TransactionDirection;
  sourceType: TransactionSourceType;
  sourceId: string | null;
  contentId: string | null;
  contentCode: string | null;
  contentTitle: string | null;
  amountSatang: number;
  currency: "THB";
  transactionDate: string;
  title: string;
  counterparty: string | null;
  category: string | null;
  payerStakeholderId: string | null;
  payerNameSnapshot: string | null;
  settlementStatus: TransactionSettlementStatus;
  settledAt: number | null;
  note: string | null;
  voidedAt: number | null;
  voidReason: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface TransactionStakeholderSummaryDto {
  stakeholderId: string | null;
  name: string | null;
  roleLabel: string | null;
  archived: boolean;
  inflowSatang: number;
  outflowSatang: number;
  unsettledOutflowSatang: number;
  settledOutflowSatang: number;
  transactionCount: number;
}

export interface TransactionSummaryDto {
  totalInflowSatang: number;
  totalOutflowSatang: number;
  netCashflowSatang: number;
  byStakeholder: TransactionStakeholderSummaryDto[];
}

export interface TransactionListResult {
  items: TransactionDto[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  summary: TransactionSummaryDto;
}

interface RawTransactionRow {
  id: string;
  workspace_id: string;
  direction: TransactionDirection;
  source_type: TransactionSourceType;
  source_id: string | null;
  content_id: string | null;
  content_code: string | null;
  content_title: string | null;
  amount_satang: number;
  currency: "THB";
  transaction_date: string;
  title: string;
  counterparty: string | null;
  category: string | null;
  payer_stakeholder_id: string | null;
  payer_name_snapshot: string | null;
  settlement_status: TransactionSettlementStatus;
  settled_at: number | null;
  note: string | null;
  voided_at: number | null;
  void_reason: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawStakeholderAggRow {
  stakeholder_id: string | null;
  stakeholder_name: string | null;
  role_label: string | null;
  archived_flag: number;
  inflow_satang: number;
  outflow_satang: number;
  unsettled_outflow_satang: number;
  settled_outflow_satang: number;
  tx_count: number;
}

const TRANSACTION_SELECT_SQL = `
  SELECT
    t.id, t.workspace_id, t.direction, t.source_type, t.source_id,
    t.content_id, c.code AS content_code, c.title AS content_title,
    t.amount_satang, t.currency, t.transaction_date, t.title,
    t.counterparty, t.category, t.payer_stakeholder_id, t.payer_name_snapshot,
    t.settlement_status, t.settled_at, t.note,
    t.voided_at, t.void_reason, t.created_by,
    t.created_at, t.updated_at, t.version
  FROM workspace_transactions t
  LEFT JOIN content_items c
    ON c.workspace_id = t.workspace_id
   AND c.id = t.content_id
`;

function projectTransactionRow(row: RawTransactionRow): TransactionDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    direction: row.direction,
    sourceType: row.source_type,
    sourceId: row.source_id,
    contentId: row.content_id,
    contentCode: row.content_code,
    contentTitle: row.content_title,
    amountSatang: Number(row.amount_satang),
    currency: row.currency,
    transactionDate: row.transaction_date,
    title: row.title,
    counterparty: row.counterparty,
    category: row.category,
    payerStakeholderId: row.payer_stakeholder_id,
    payerNameSnapshot: row.payer_name_snapshot,
    settlementStatus: row.settlement_status,
    settledAt: row.settled_at === null ? null : Number(row.settled_at),
    note: row.note,
    voidedAt: row.voided_at === null ? null : Number(row.voided_at),
    voidReason: row.void_reason,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function assertPositiveSatang(
  raw: unknown,
  requestId: string,
  fieldLabel = "amountSatang"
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

function assertRequiredDateOnly(
  raw: unknown,
  requestId: string,
  fieldLabel = "transactionDate"
): string {
  if (typeof raw !== "string" || !isValidDateOnly(raw.trim())) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      `${fieldLabel} must be a valid YYYY-MM-DD date`
    );
  }
  return raw.trim();
}

async function assertTransactionsModuleAndRole(scope: Scope): Promise<void> {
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

  if (!TRANSACTION_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

export async function getScopedTransactionById(
  scope: Scope,
  transactionId: string
): Promise<TransactionDto> {
  await assertTransactionsModuleAndRole(scope);
  const id = transactionId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let row: RawTransactionRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `${TRANSACTION_SELECT_SQL}
         WHERE t.workspace_id = ? AND t.id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawTransactionRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  return projectTransactionRow(row);
}

export async function listScopedTransactions(
  scope: Scope,
  params?: {
    page?: number;
    limit?: number;
    direction?: string;
    sourceType?: string;
    payerStakeholderId?: string;
    settlementStatus?: string;
    from?: string;
    to?: string;
    q?: string;
    includeVoided?: boolean;
    sort?: string;
  }
): Promise<TransactionListResult> {
  await assertTransactionsModuleAndRole(scope);

  const page = params?.page ?? 1;
  const limit = params?.limit ?? DEFAULT_PAGE_SIZE;
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > 10000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid pagination");
  }

  const sort: TransactionSort = params?.sort
    ? assertEnumValue(params.sort, TRANSACTION_SORTS, scope.requestId, "sort")
    : "date_desc";

  const orderBySql =
    sort === "date_asc"
      ? "t.transaction_date ASC, t.created_at ASC, t.id ASC"
      : sort === "amount_desc"
        ? "t.amount_satang DESC, t.transaction_date DESC, t.id DESC"
        : sort === "amount_asc"
          ? "t.amount_satang ASC, t.transaction_date ASC, t.id ASC"
          : "t.transaction_date DESC, t.created_at DESC, t.id DESC";

  // Base filters shared by both list and summary (date range, search, direction, sourceType).
  const sharedWhere: string[] = ["t.workspace_id = ?"];
  const sharedBindings: unknown[] = [scope.workspaceId];

  if (params?.direction) {
    const dir = assertEnumValue(
      params.direction,
      TRANSACTION_DIRECTIONS,
      scope.requestId,
      "direction"
    );
    sharedWhere.push("t.direction = ?");
    sharedBindings.push(dir);
  }

  if (params?.sourceType) {
    const src = assertEnumValue(
      params.sourceType,
      TRANSACTION_SOURCE_TYPES,
      scope.requestId,
      "sourceType"
    );
    sharedWhere.push("t.source_type = ?");
    sharedBindings.push(src);
  }

  if (params?.from) {
    const from = assertValidOptionalDateOnly(params.from, scope.requestId, "from");
    if (from) {
      sharedWhere.push("t.transaction_date >= ?");
      sharedBindings.push(from);
    }
  }

  if (params?.to) {
    const to = assertValidOptionalDateOnly(params.to, scope.requestId, "to");
    if (to) {
      sharedWhere.push("t.transaction_date <= ?");
      sharedBindings.push(to);
    }
  }

  if (params?.q && params.q.trim().length > 0) {
    const trimmed = params.q.trim();
    if (trimmed.length > 100) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Search too long");
    }
    const like = `%${escapeLikePattern(trimmed)}%`;
    sharedWhere.push(
      `(t.title LIKE ? ESCAPE '\\' OR COALESCE(t.counterparty, '') LIKE ? ESCAPE '\\' OR COALESCE(t.payer_name_snapshot, '') LIKE ? ESCAPE '\\' OR COALESCE(t.note, '') LIKE ? ESCAPE '\\')`
    );
    sharedBindings.push(like, like, like, like);
  }

  // Summary is always computed on non-voided rows across shared filters (independent of pagination).
  const summaryWhereSql = [...sharedWhere, "t.voided_at IS NULL"].join(" AND ");
  const summaryBindings = [...sharedBindings];

  // List filters add includeVoided, payerStakeholderId, and settlementStatus.
  const listWhere = [...sharedWhere];
  const listBindings = [...sharedBindings];

  if (!params?.includeVoided) {
    listWhere.push("t.voided_at IS NULL");
  }

  if (params?.payerStakeholderId && params.payerStakeholderId.trim().length > 0) {
    const payerFilter = params.payerStakeholderId.trim();
    if (payerFilter === "none") {
      listWhere.push("t.payer_stakeholder_id IS NULL");
    } else {
      listWhere.push("t.payer_stakeholder_id = ?");
      listBindings.push(payerFilter);
    }
  }

  if (params?.settlementStatus) {
    const st = assertEnumValue(
      params.settlementStatus,
      TRANSACTION_SETTLEMENT_STATUSES,
      scope.requestId,
      "settlementStatus"
    );
    listWhere.push("t.settlement_status = ?");
    listBindings.push(st);
  }

  const listWhereSql = listWhere.join(" AND ");
  const db = scope.bindings.db;

  try {
    const [countRes, totalsRes, byStakeholderRes] = await Promise.all([
      db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM workspace_transactions t
           WHERE ${listWhereSql}`
        )
        .bind(...listBindings)
        .first<{ total: number }>(),
      db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN t.direction = 'inflow' THEN t.amount_satang ELSE 0 END), 0) AS total_inflow,
             COALESCE(SUM(CASE WHEN t.direction = 'outflow' THEN t.amount_satang ELSE 0 END), 0) AS total_outflow
           FROM workspace_transactions t
           WHERE ${summaryWhereSql}`
        )
        .bind(...summaryBindings)
        .first<{ total_inflow: number; total_outflow: number }>(),
      db
        .prepare(
          `SELECT
             t.payer_stakeholder_id AS stakeholder_id,
             COALESCE(ws.name, MAX(t.payer_name_snapshot)) AS stakeholder_name,
             ws.role_label AS role_label,
             CASE WHEN ws.archived_at IS NOT NULL THEN 1 ELSE 0 END AS archived_flag,
             COALESCE(SUM(CASE WHEN t.direction = 'inflow' THEN t.amount_satang ELSE 0 END), 0) AS inflow_satang,
             COALESCE(SUM(CASE WHEN t.direction = 'outflow' THEN t.amount_satang ELSE 0 END), 0) AS outflow_satang,
             COALESCE(SUM(CASE WHEN t.direction = 'outflow' AND t.settlement_status = 'unsettled' THEN t.amount_satang ELSE 0 END), 0) AS unsettled_outflow_satang,
             COALESCE(SUM(CASE WHEN t.direction = 'outflow' AND t.settlement_status = 'settled' THEN t.amount_satang ELSE 0 END), 0) AS settled_outflow_satang,
             COUNT(*) AS tx_count
           FROM workspace_transactions t
           LEFT JOIN workspace_stakeholders ws
             ON ws.workspace_id = t.workspace_id
            AND ws.id = t.payer_stakeholder_id
           WHERE ${summaryWhereSql}
           GROUP BY t.payer_stakeholder_id, ws.name, ws.role_label, ws.archived_at
           ORDER BY (t.payer_stakeholder_id IS NULL) ASC, unsettled_outflow_satang DESC, outflow_satang DESC, lower(COALESCE(ws.name, MAX(t.payer_name_snapshot), '')) ASC`
        )
        .bind(...summaryBindings)
        .all<RawStakeholderAggRow>(),
    ]);

    const total = Number(countRes?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const clampedPage = Math.min(page, totalPages);
    const offset = (clampedPage - 1) * limit;

    const rowsRes = await db
      .prepare(
        `${TRANSACTION_SELECT_SQL}
         WHERE ${listWhereSql}
         ORDER BY ${orderBySql}
         LIMIT ? OFFSET ?`
      )
      .bind(...listBindings, limit, offset)
      .all<RawTransactionRow>();

    const totalInflowSatang = Number(totalsRes?.total_inflow ?? 0);
    const totalOutflowSatang = Number(totalsRes?.total_outflow ?? 0);

    const byStakeholder: TransactionStakeholderSummaryDto[] = (
      byStakeholderRes.results ?? []
    ).map((r) => ({
      stakeholderId: r.stakeholder_id,
      name: r.stakeholder_id ? r.stakeholder_name : null,
      roleLabel: r.stakeholder_id ? r.role_label : null,
      archived: r.archived_flag === 1,
      inflowSatang: Number(r.inflow_satang ?? 0),
      outflowSatang: Number(r.outflow_satang ?? 0),
      unsettledOutflowSatang: Number(r.unsettled_outflow_satang ?? 0),
      settledOutflowSatang: Number(r.settled_outflow_satang ?? 0),
      transactionCount: Number(r.tx_count ?? 0),
    }));

    return {
      items: (rowsRes.results ?? []).map(projectTransactionRow),
      total,
      page: clampedPage,
      pageSize: limit,
      totalPages,
      summary: {
        totalInflowSatang,
        totalOutflowSatang,
        netCashflowSatang: totalInflowSatang - totalOutflowSatang,
        byStakeholder,
      },
    };
  } catch (err) {
    if (err instanceof DalError) {
      throw err;
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function createScopedManualTransaction(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ transaction: TransactionDto; replayed: boolean }> {
  await assertTransactionsModuleAndRole(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, TRANSACTION_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "direction",
      "amountSatang",
      "transactionDate",
      "title",
      "counterparty",
      "category",
      "contentId",
      "payerStakeholderId",
      "settlementStatus",
      "note",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const direction = assertEnumValue(
    body.direction,
    TRANSACTION_DIRECTIONS,
    scope.requestId,
    "direction"
  );
  const amountSatang = assertPositiveSatang(body.amountSatang, scope.requestId);
  const transactionDate = assertRequiredDateOnly(
    body.transactionDate,
    scope.requestId
  );
  const title = assertRequiredText(body.title, 160, scope.requestId, "title");
  const counterparty = assertOptionalText(
    body.counterparty,
    120,
    scope.requestId,
    "counterparty"
  );
  const category = assertOptionalText(
    body.category,
    60,
    scope.requestId,
    "category"
  );
  const contentId = assertOptionalText(
    body.contentId,
    64,
    scope.requestId,
    "contentId"
  );
  const payerStakeholderId = assertOptionalText(
    body.payerStakeholderId,
    64,
    scope.requestId,
    "payerStakeholderId"
  );
  const settlementStatus: TransactionSettlementStatus =
    body.settlementStatus !== undefined
      ? assertEnumValue(
          body.settlementStatus,
          TRANSACTION_SETTLEMENT_STATUSES,
          scope.requestId,
          "settlementStatus"
        )
      : direction === "outflow" && payerStakeholderId !== null
        ? "unsettled"
        : "settled";
  const note = assertOptionalText(body.note, 500, scope.requestId, "note");
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const nowMs = meta?.nowMs ?? Date.now();
  const opName = "transaction.create.v1";
  const canonicalPayload = {
    direction,
    amountSatang,
    transactionDate,
    title,
    counterparty,
    category,
    contentId,
    payerStakeholderId,
    settlementStatus,
    note,
  };

  let validatedKey: string | null = null;
  let payloadHash: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ transactionId: string }>(
      scope,
      {
        operation: opName,
        requestKey: idempotencyKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async (resId) => {
          await getScopedTransactionById(scope, resId);
        },
      }
    );
    if (replay.replayed) {
      const tx = await getScopedTransactionById(
        scope,
        replay.result.transactionId
      );
      return { transaction: tx, replayed: true };
    }
    validatedKey = replay.requestKey;
    payloadHash = replay.payloadHash;
  }

  if (contentId !== null) {
    await assertActiveParentInWorkspace(scope, "content_items", contentId);
  }
  if (payerStakeholderId !== null) {
    await assertActiveStakeholderInWorkspace(scope, payerStakeholderId);
  }

  const transactionId = randomUUID();
  const db = scope.bindings.db;
  const settledAt = settlementStatus === "settled" ? nowMs : null;

  const extraWhereParts: string[] = [];
  const extraWhereBindings: unknown[] = [];
  if (contentId !== null) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM content_items c WHERE c.workspace_id = ? AND c.id = ? AND c.archived_at IS NULL)`
    );
    extraWhereBindings.push(scope.workspaceId, contentId);
  }
  if (payerStakeholderId !== null) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)`
    );
    extraWhereBindings.push(scope.workspaceId, payerStakeholderId);
  }
  const extraSql =
    extraWhereParts.length > 0 ? ` AND ${extraWhereParts.join(" AND ")}` : "";

  const payerSnapshotExpr =
    payerStakeholderId !== null
      ? `(SELECT ws.name FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)`
      : `NULL`;
  const payerSnapshotBinds =
    payerStakeholderId !== null ? [scope.workspaceId, payerStakeholderId] : [];

  const statements: D1PreparedStatement[] = [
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
           ?, ?, ?, 'manual', NULL, ?,
           ?, 'THB', ?, ?, ?, ?,
           ?, ${payerSnapshotExpr},
           ?, ?, ?,
           NULL, NULL, ?, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(TRANSACTION_STAFF_ROLES)}${extraSql}`
      )
      .bind(
        transactionId,
        scope.workspaceId,
        direction,
        contentId,
        amountSatang,
        transactionDate,
        title,
        counterparty,
        category,
        payerStakeholderId,
        ...payerSnapshotBinds,
        settlementStatus,
        settledAt,
        note,
        scope.userId,
        nowMs,
        nowMs,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        ...extraWhereBindings
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "transaction.create",
      entityType: "transaction",
      entityId: transactionId,
      diff: {
        direction,
        amountSatang,
        transactionDate,
        title,
        payerStakeholderId,
        settlementStatus,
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
        resourceId: transactionId,
        result: { transactionId },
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
      const recovered = await resolveIdempotencyConflict<{
        transactionId: string;
      }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async (resId) => {
          await getScopedTransactionById(scope, resId);
        },
      });
      const tx = await getScopedTransactionById(
        scope,
        recovered.result.transactionId
      );
      return { transaction: tx, replayed: true };
    }
    throw error;
  }

  const created = await getScopedTransactionById(scope, transactionId);
  return { transaction: created, replayed: false };
}

export async function updateScopedTransaction(
  scope: Scope,
  transactionId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{ transaction: TransactionDto }> {
  await assertTransactionsModuleAndRole(scope);
  const id = transactionId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, TRANSACTION_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "expectedVersion",
      "direction",
      "amountSatang",
      "transactionDate",
      "title",
      "counterparty",
      "category",
      "contentId",
      "payerStakeholderId",
      "settlementStatus",
      "note",
    ]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(
    body.expectedVersion,
    scope.requestId
  );
  const current = await getScopedTransactionById(scope, id);
  if (current.voidedAt !== null) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Voided transactions cannot be modified"
    );
  }
  if (current.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  if (current.sourceType !== "manual") {
    for (const key of Object.keys(body)) {
      if (LINKED_FORBIDDEN_SOURCE_KEYS.has(key)) {
        throw new DalError(
          409,
          "CONFLICT",
          scope.requestId,
          "Linked transaction source fields must be edited on the original expense or receipt"
        );
      }
    }
  }

  const nextDirection =
    body.direction !== undefined
      ? assertEnumValue(
          body.direction,
          TRANSACTION_DIRECTIONS,
          scope.requestId,
          "direction"
        )
      : current.direction;
  const nextAmountSatang =
    body.amountSatang !== undefined
      ? assertPositiveSatang(body.amountSatang, scope.requestId)
      : current.amountSatang;
  const nextTransactionDate =
    body.transactionDate !== undefined
      ? assertRequiredDateOnly(body.transactionDate, scope.requestId)
      : current.transactionDate;
  const nextTitle =
    body.title !== undefined
      ? assertRequiredText(body.title, 160, scope.requestId, "title")
      : current.title;
  const nextCounterparty =
    body.counterparty !== undefined
      ? assertOptionalText(
          body.counterparty,
          120,
          scope.requestId,
          "counterparty"
        )
      : current.counterparty;
  const nextCategory =
    body.category !== undefined
      ? assertOptionalText(body.category, 60, scope.requestId, "category")
      : current.category;
  const nextContentId =
    body.contentId !== undefined
      ? assertOptionalText(body.contentId, 64, scope.requestId, "contentId")
      : current.contentId;

  const payerProvided = body.payerStakeholderId !== undefined;
  const nextPayerId = payerProvided
    ? assertOptionalText(
        body.payerStakeholderId,
        64,
        scope.requestId,
        "payerStakeholderId"
      )
    : current.payerStakeholderId;

  const nextSettlementStatus =
    body.settlementStatus !== undefined
      ? assertEnumValue(
          body.settlementStatus,
          TRANSACTION_SETTLEMENT_STATUSES,
          scope.requestId,
          "settlementStatus"
        )
      : current.settlementStatus;

  const nextNote =
    body.note !== undefined
      ? assertOptionalText(body.note, 500, scope.requestId, "note")
      : current.note;

  if (nextContentId !== null && nextContentId !== current.contentId) {
    await assertActiveParentInWorkspace(scope, "content_items", nextContentId);
  }
  const payerChangedToNonNull =
    payerProvided &&
    nextPayerId !== null &&
    nextPayerId !== current.payerStakeholderId;
  if (payerChangedToNonNull) {
    await assertActiveStakeholderInWorkspace(scope, nextPayerId);
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const nextSettledAt =
    nextSettlementStatus === "settled"
      ? (current.settledAt ?? nowMs)
      : null;

  const db = scope.bindings.db;
  const extraWhereParts: string[] = [];
  const extraWhereBindings: unknown[] = [];

  if (nextContentId !== null && nextContentId !== current.contentId) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM content_items c WHERE c.workspace_id = ? AND c.id = ? AND c.archived_at IS NULL)`
    );
    extraWhereBindings.push(scope.workspaceId, nextContentId);
  }
  if (payerChangedToNonNull) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)`
    );
    extraWhereBindings.push(scope.workspaceId, nextPayerId);
  }
  const extraSql =
    extraWhereParts.length > 0 ? ` AND ${extraWhereParts.join(" AND ")}` : "";

  let payerSnapshotSetSql = "payer_name_snapshot = payer_name_snapshot";
  let payerSnapshotBinds: unknown[] = [];
  if (payerProvided) {
    if (nextPayerId === null) {
      payerSnapshotSetSql = "payer_name_snapshot = NULL";
    } else if (nextPayerId !== current.payerStakeholderId) {
      payerSnapshotSetSql =
        "payer_name_snapshot = (SELECT ws.name FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)";
      payerSnapshotBinds = [scope.workspaceId, nextPayerId];
    }
  }

  const batchStatements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE workspace_transactions
         SET direction = ?,
             amount_satang = ?,
             transaction_date = ?,
             title = ?,
             counterparty = ?,
             category = ?,
             content_id = ?,
             payer_stakeholder_id = ?,
             ${payerSnapshotSetSql},
             settlement_status = ?,
             settled_at = ?,
             note = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND version = ?
           AND voided_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(TRANSACTION_STAFF_ROLES)}${extraSql}`
      )
      .bind(
        nextDirection,
        nextAmountSatang,
        nextTransactionDate,
        nextTitle,
        nextCounterparty,
        nextCategory,
        nextContentId,
        nextPayerId,
        ...payerSnapshotBinds,
        nextSettlementStatus,
        nextSettledAt,
        nextNote,
        nowMs,
        scope.workspaceId,
        id,
        expectedVersion,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        ...extraWhereBindings
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
  ];

  if (
    current.sourceType === "expense" &&
    current.sourceId !== null &&
    payerProvided &&
    nextPayerId !== current.payerStakeholderId
  ) {
    batchStatements.push(
      db
        .prepare(
          `UPDATE expenses
           SET payer_stakeholder_id = ?,
               ${payerSnapshotSetSql},
               updated_at = ?
           WHERE workspace_id = ?
             AND id = ?
             AND archived_at IS NULL
             AND status != 'void'`
        )
        .bind(
          nextPayerId,
          ...payerSnapshotBinds,
          nowMs,
          scope.workspaceId,
          current.sourceId
        )
    );
  }

  batchStatements.push(
    buildAuditEventStatement(scope, {
      action: "transaction.update",
      entityType: "transaction",
      entityId: id,
      diff: {
        sourceType: current.sourceType,
        settlementStatus: nextSettlementStatus,
        payerStakeholderId: nextPayerId,
        amountSatang: nextAmountSatang,
      },
      occurredAt: nowMs,
    })
  );

  await executeGuardedBatch(scope, batchStatements, {
    onGuardFailStatus: 409,
    onGuardFailCode: "VERSION_CONFLICT",
  });

  const updated = await getScopedTransactionById(scope, id);
  return { transaction: updated };
}

export async function voidScopedManualTransaction(
  scope: Scope,
  transactionId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ transaction: TransactionDto; replayed: boolean }> {
  await assertTransactionsModuleAndRole(scope);
  const id = transactionId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "voidedAt",
    "voided_at",
    "version",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["expectedVersion", "voidReason", "idempotencyKey"]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(
    body.expectedVersion,
    scope.requestId
  );
  const voidReason = assertRequiredText(
    body.voidReason,
    300,
    scope.requestId,
    "voidReason"
  );
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `transaction.void.v1:${id}`;
  const canonicalPayload = { expectedVersion, voidReason };

  let validatedKey: string | null = null;
  let payloadHash: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ transactionId: string }>(
      scope,
      {
        operation: opName,
        requestKey: idempotencyKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async (resId) => {
          await getScopedTransactionById(scope, resId);
        },
      }
    );
    if (replay.replayed) {
      const tx = await getScopedTransactionById(
        scope,
        replay.result.transactionId
      );
      return { transaction: tx, replayed: true };
    }
    validatedKey = replay.requestKey;
    payloadHash = replay.payloadHash;
  }

  const current = await getScopedTransactionById(scope, id);
  if (current.sourceType !== "manual") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Linked transactions must be voided from their original expense or finance receipt"
    );
  }
  if (current.voidedAt !== null) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Transaction is already voided"
    );
  }
  if (current.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const db = scope.bindings.db;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE workspace_transactions
         SET voided_at = ?,
             void_reason = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND source_type = 'manual'
           AND version = ?
           AND voided_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(TRANSACTION_STAFF_ROLES)}`
      )
      .bind(
        nowMs,
        voidReason,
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
      action: "transaction.void",
      entityType: "transaction",
      entityId: id,
      diff: { voidReason },
      occurredAt: nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: id,
        result: { transactionId: id },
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
    if (validatedKey) {
      await resolveIdempotencyConflict<{ transactionId: string }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async (resId) => {
          await getScopedTransactionById(scope, resId);
        },
      });
      const tx = await getScopedTransactionById(scope, id);
      return { transaction: tx, replayed: true };
    }
    throw error;
  }

  const updated = await getScopedTransactionById(scope, id);
  return { transaction: updated, replayed: false };
}
