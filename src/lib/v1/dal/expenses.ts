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
  EXPENSE_APPROVAL_DECISIONS,
  EXPENSE_CATEGORIES,
  EXPENSE_STATUSES,
  MAX_MONEY_SATANG,
  TRANSACTION_SETTLEMENT_STATUSES,
  type ExpenseApprovalDecision,
  type ExpenseCategory,
  type ExpenseStatus,
  type TransactionSettlementStatus,
} from "@/lib/v1/dal/constants";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import { assertKvFlagEnabled } from "@/lib/v1/dal/flags";
import {
  buildIdempotencyStatements,
  checkIdempotencyReplay,
  resolveIdempotencyConflict,
} from "@/lib/v1/dal/idempotency";
import { buildOutboxEventStatement } from "@/lib/v1/dal/outbox";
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
  getBangkokDateOnly,
} from "@/lib/v1/dal/validation";

export {
  EXPENSE_APPROVAL_DECISIONS,
  EXPENSE_CATEGORIES,
  EXPENSE_STATUSES,
  type ExpenseApprovalDecision,
  type ExpenseCategory,
  type ExpenseStatus,
};

const EXPENSE_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

export const EXPENSE_SORT_ALLOWLIST: Readonly<Record<string, string>> = {
  created_at: "e.created_at",
  updated_at: "e.updated_at",
  amount_satang: "e.amount_satang",
  status: "e.status",
  paid_at: "e.paid_at",
};

const EXPENSE_FORBIDDEN_FIELDS = [
  "id",
  "status",
  "revision",
  "requester_id",
  "requesterId",
  "paid_at",
  "paidAt",
  "void_reason",
  "voidReason",
  "approvals",
  "approved",
  "paid",
  "version",
  "archived_at",
  "archivedAt",
  "currency",
];

export interface ApprovalSlotDto {
  slot: 1 | 2;
  primaryUserId: string;
  primaryDisplayName: string;
  primaryRole: WorkspaceRole;
  primaryActive: boolean;
  backupUserId: string | null;
  backupDisplayName: string | null;
  backupRole: WorkspaceRole | null;
  backupActive: boolean;
  version: number;
}

export interface EligibleApproverDto {
  userId: string;
  displayName: string;
  role: WorkspaceRole;
}

export interface ExpenseRevisionSlotDto {
  id: string;
  expenseId: string;
  revision: number;
  slot: 1 | 2;
  primaryUserId: string;
  primaryDisplayName: string;
  backupUserId: string | null;
  backupDisplayName: string | null;
  createdAt: number;
}

export interface ExpenseApprovalDto {
  id: string;
  expenseId: string;
  revision: number;
  slot: 1 | 2;
  approverId: string;
  approverName: string;
  decision: ExpenseApprovalDecision;
  comment: string | null;
  decidedAt: number;
}

export interface ExpenseDto {
  id: string;
  workspaceId: string;
  contentId: string | null;
  contentCode: string | null;
  contentTitle: string | null;
  category: ExpenseCategory;
  requesterId: string;
  requesterName: string;
  amountSatang: number;
  currency: "THB";
  payee: string;
  description: string | null;
  payerStakeholderId: string | null;
  payerNameSnapshot: string | null;
  expenseDate: string | null;
  status: ExpenseStatus;
  revision: number;
  slipFileId: string | null;
  paidAt: number | null;
  voidReason: string | null;
  replacementOf: string | null;
  approvalsCount: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface ExpenseDetailDto {
  expense: ExpenseDto;
  currentRevisionSlots: ExpenseRevisionSlotDto[];
  approvals: ExpenseApprovalDto[];
  eligibleSlotsForCurrentUser: Array<1 | 2>;
  eligibleRejectSlotsForCurrentUser: Array<1 | 2>;
  canCurrentUserApprove: boolean;
  canCurrentUserReject: boolean;
  needsRevisionReset: boolean;
}

interface RawExpenseRow {
  id: string;
  workspace_id: string;
  content_id: string | null;
  content_code: string | null;
  content_title: string | null;
  category: ExpenseCategory;
  requester_id: string;
  requester_name: string;
  amount_satang: number;
  currency: "THB";
  payee: string;
  description: string | null;
  payer_stakeholder_id?: string | null;
  payer_name_snapshot?: string | null;
  expense_date?: string | null;
  status: ExpenseStatus;
  revision: number;
  slip_file_id: string | null;
  paid_at: number | null;
  void_reason: string | null;
  replacement_of: string | null;
  approvals_count: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawApprovalSlotRow {
  slot: number;
  primary_user_id: string;
  primary_display_name: string;
  primary_role: WorkspaceRole;
  primary_member_state: string;
  primary_user_state: string;
  backup_user_id: string | null;
  backup_display_name: string | null;
  backup_role: WorkspaceRole | null;
  backup_member_state: string | null;
  backup_user_state: string | null;
  version: number;
}

interface RawRevisionSlotRow {
  id: string;
  expense_id: string;
  revision: number;
  slot: number;
  primary_user_id: string;
  primary_display_name: string;
  backup_user_id: string | null;
  backup_display_name: string | null;
  created_at: number;
}

interface RawApprovalRow {
  id: string;
  expense_id: string;
  revision: number;
  slot: number;
  approver_id: string;
  approver_name: string;
  decision: ExpenseApprovalDecision;
  comment: string | null;
  decided_at: number;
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

function isEligibleApproverRole(role: string | null | undefined): boolean {
  return role === "owner" || role === "manager" || role === "secretary";
}

function hasTwoDistinctSlotCandidates(
  slot1: { primaryUserId: string; backupUserId: string | null },
  slot2: { primaryUserId: string; backupUserId: string | null }
): boolean {
  const c1 = [slot1.primaryUserId, slot1.backupUserId].filter(
    (v): v is string => typeof v === "string" && v.length > 0
  );
  const c2 = [slot2.primaryUserId, slot2.backupUserId].filter(
    (v): v is string => typeof v === "string" && v.length > 0
  );
  for (const u1 of c1) {
    for (const u2 of c2) {
      if (u1 !== u2) {
        return true;
      }
    }
  }
  return false;
}

interface RevisionFeasibilityResult {
  validCandidatesBySlot: Map<1 | 2, Set<string>>;
  openSlots: Array<1 | 2>;
  decidedSlots: Set<1 | 2>;
  decidedApproverIds: Set<string>;
  needsRevisionReset: boolean;
  isSlotFeasibleForApproval: (slot: 1 | 2, userId: string) => boolean;
  getFeasibleApprovalSlots: (userId: string) => Array<1 | 2>;
  getEligibleRejectSlots: (userId: string) => Array<1 | 2>;
}

function evaluateRevisionFeasibility(params: {
  expenseStatus: ExpenseStatus;
  archivedAt: number | null;
  requesterId: string;
  currentRevisionSlots: ExpenseRevisionSlotDto[];
  currentSlots: ApprovalSlotDto[];
  currentRevApprovals: ExpenseApprovalDto[];
}): RevisionFeasibilityResult {
  const {
    expenseStatus,
    archivedAt,
    requesterId,
    currentRevisionSlots,
    currentSlots,
    currentRevApprovals,
  } = params;

  const decidedSlots = new Set<1 | 2>(currentRevApprovals.map((a) => a.slot));
  const decidedApproverIds = new Set<string>(
    currentRevApprovals.map((a) => a.approverId)
  );
  const currentSlotByNum = new Map<1 | 2, ApprovalSlotDto>(
    currentSlots.map((s) => [s.slot, s])
  );

  const validCandidatesBySlot = new Map<1 | 2, Set<string>>([
    [1, new Set<string>()],
    [2, new Set<string>()],
  ]);

  for (const rs of currentRevisionSlots) {
    const curSlot = currentSlotByNum.get(rs.slot);
    const slotCandidates = validCandidatesBySlot.get(rs.slot)!;
    const rawCandidates = [rs.primaryUserId, rs.backupUserId].filter(
      (u): u is string => typeof u === "string" && u.length > 0
    );

    for (const candidate of rawCandidates) {
      if (candidate === requesterId) {
        continue;
      }
      if (decidedApproverIds.has(candidate)) {
        continue;
      }
      const stillActiveInCurrentSlot = Boolean(
        curSlot &&
          ((curSlot.primaryUserId === candidate && curSlot.primaryActive) ||
            (curSlot.backupUserId === candidate && curSlot.backupActive))
      );
      if (stillActiveInCurrentSlot) {
        slotCandidates.add(candidate);
      }
    }
  }

  const openSlots: Array<1 | 2> = currentRevisionSlots
    .filter((rs) => !decidedSlots.has(rs.slot))
    .map((rs) => rs.slot);

  let needsRevisionReset = false;
  if (expenseStatus === "pending" && archivedAt === null) {
    if (currentRevisionSlots.length < 2) {
      needsRevisionReset = true;
    } else if (openSlots.length === 1) {
      const onlyOpen = openSlots[0];
      const candidates = validCandidatesBySlot.get(onlyOpen) ?? new Set<string>();
      needsRevisionReset = candidates.size < 1;
    } else if (openSlots.length === 2) {
      const c1 = validCandidatesBySlot.get(1) ?? new Set<string>();
      const c2 = validCandidatesBySlot.get(2) ?? new Set<string>();
      let hasDistinctPair = false;
      for (const u1 of c1) {
        for (const u2 of c2) {
          if (u1 !== u2) {
            hasDistinctPair = true;
            break;
          }
        }
        if (hasDistinctPair) break;
      }
      needsRevisionReset = !hasDistinctPair;
    }
  }

  const isSlotFeasibleForApproval = (slot: 1 | 2, userId: string): boolean => {
    if (expenseStatus !== "pending" || archivedAt !== null) {
      return false;
    }
    if (userId === requesterId || decidedApproverIds.has(userId)) {
      return false;
    }
    if (!openSlots.includes(slot)) {
      return false;
    }
    const slotCandidates = validCandidatesBySlot.get(slot);
    if (!slotCandidates || !slotCandidates.has(userId)) {
      return false;
    }
    if (openSlots.length === 1) {
      return true;
    }
    if (openSlots.length === 2) {
      const otherSlot: 1 | 2 = slot === 1 ? 2 : 1;
      const otherCandidates = validCandidatesBySlot.get(otherSlot);
      if (!otherCandidates) {
        return false;
      }
      for (const otherUser of otherCandidates) {
        if (otherUser !== userId) {
          return true;
        }
      }
      return false;
    }
    return false;
  };

  const getFeasibleApprovalSlots = (userId: string): Array<1 | 2> => {
    const result: Array<1 | 2> = [];
    for (const slot of openSlots) {
      if (isSlotFeasibleForApproval(slot, userId)) {
        result.push(slot);
      }
    }
    return result;
  };

  const getEligibleRejectSlots = (userId: string): Array<1 | 2> => {
    if (expenseStatus !== "pending" || archivedAt !== null) {
      return [];
    }
    const result: Array<1 | 2> = [];
    for (const slot of openSlots) {
      if (validCandidatesBySlot.get(slot)?.has(userId)) {
        result.push(slot);
      }
    }
    return result;
  };

  return {
    validCandidatesBySlot,
    openSlots,
    decidedSlots,
    decidedApproverIds,
    needsRevisionReset,
    isSlotFeasibleForApproval,
    getFeasibleApprovalSlots,
    getEligibleRejectSlots,
  };
}

async function assertExpensesModuleAndRole(scope: Scope): Promise<void> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "expenses");

  let modRow: { enabled: number } | null;
  try {
    modRow = await scope.bindings.db
      .prepare(
        `SELECT enabled FROM workspace_modules
         WHERE workspace_id = ? AND module_key = 'expenses'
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

  if (!EXPENSE_STAFF_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

async function assertReadyExpenseSlipFile(
  scope: Scope,
  fileId: string
): Promise<{ id: string; sourceSha256: string }> {
  let row: { id: string; source_sha256: string; purpose: string; state: string } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id, source_sha256, purpose, state
         FROM files
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, fileId)
      .first<{ id: string; source_sha256: string; purpose: string; state: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Slip file not found in workspace");
  }
  if (row.purpose !== "expense_slip" || row.state !== "ready") {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Slip file must be a ready expense_slip in this workspace"
    );
  }
  return { id: row.id, sourceSha256: row.source_sha256 };
}

function projectExpenseRow(row: RawExpenseRow): ExpenseDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    contentId: row.content_id,
    contentCode: row.content_code,
    contentTitle: row.content_title,
    category: row.category,
    requesterId: row.requester_id,
    requesterName: row.requester_name,
    amountSatang: Number(row.amount_satang),
    currency: row.currency,
    payee: row.payee,
    description: row.description,
    payerStakeholderId: row.payer_stakeholder_id ?? null,
    payerNameSnapshot: row.payer_name_snapshot ?? null,
    expenseDate: row.expense_date ?? null,
    status: row.status,
    revision: Number(row.revision),
    slipFileId: row.slip_file_id,
    paidAt: row.paid_at === null ? null : Number(row.paid_at),
    voidReason: row.void_reason,
    replacementOf: row.replacement_of,
    approvalsCount: Number(row.approvals_count ?? 0),
    archivedAt: row.archived_at === null ? null : Number(row.archived_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

const EXPENSE_SELECT_SQL = `
  SELECT
    e.id, e.workspace_id, e.content_id,
    c.code AS content_code, c.title AS content_title,
    e.category, e.requester_id, u.display_name AS requester_name,
    e.amount_satang, e.currency, e.payee, e.description,
    e.payer_stakeholder_id, e.payer_name_snapshot, e.expense_date,
    e.status, e.revision, e.slip_file_id, e.paid_at,
    e.void_reason, e.replacement_of,
    (
      SELECT COUNT(DISTINCT ea.slot)
      FROM expense_approvals ea
      WHERE ea.workspace_id = e.workspace_id
        AND ea.expense_id = e.id
        AND ea.revision = e.revision
        AND ea.decision = 'approved'
    ) AS approvals_count,
    e.archived_at, e.created_at, e.updated_at, e.version
  FROM expenses e
  INNER JOIN users u ON u.id = e.requester_id
  LEFT JOIN content_items c
    ON c.workspace_id = e.workspace_id
   AND c.id = e.content_id
`;

// =============================================================================
// Approval Slots (Owner-only team configuration)
// =============================================================================

export async function getScopedApprovalSlots(scope: Scope): Promise<{
  slots: ApprovalSlotDto[];
  eligibleMembers: EligibleApproverDto[];
  configured: boolean;
}> {
  await assertExpensesModuleAndRole(scope);
  const db = scope.bindings.db;

  try {
    const [slotRes, memberRes] = await Promise.all([
      db
        .prepare(
          `SELECT
             s.slot,
             s.primary_user_id,
             pu.display_name AS primary_display_name,
             pm.role AS primary_role,
             pm.state AS primary_member_state,
             pu.state AS primary_user_state,
             s.backup_user_id,
             bu.display_name AS backup_display_name,
             bm.role AS backup_role,
             bm.state AS backup_member_state,
             bu.state AS backup_user_state,
             s.version
           FROM approval_slots s
           INNER JOIN workspace_members pm
             ON pm.workspace_id = s.workspace_id AND pm.user_id = s.primary_user_id
           INNER JOIN users pu ON pu.id = s.primary_user_id
           LEFT JOIN workspace_members bm
             ON bm.workspace_id = s.workspace_id AND bm.user_id = s.backup_user_id
           LEFT JOIN users bu ON bu.id = s.backup_user_id
           WHERE s.workspace_id = ?
           ORDER BY s.slot ASC`
        )
        .bind(scope.workspaceId)
        .all<RawApprovalSlotRow>(),
      db
        .prepare(
          `SELECT wm.user_id, u.display_name, wm.role
           FROM workspace_members wm
           INNER JOIN users u ON u.id = wm.user_id
           WHERE wm.workspace_id = ?
             AND wm.state = 'active'
             AND u.state = 'active'
             AND wm.role IN ('owner', 'manager', 'secretary')
           ORDER BY wm.joined_at ASC, wm.user_id ASC`
        )
        .bind(scope.workspaceId)
        .all<{ user_id: string; display_name: string; role: WorkspaceRole }>(),
    ]);

    const slots: ApprovalSlotDto[] = (slotRes.results ?? []).map((r) => ({
      slot: r.slot === 1 ? 1 : 2,
      primaryUserId: r.primary_user_id,
      primaryDisplayName: r.primary_display_name,
      primaryRole: r.primary_role,
      primaryActive:
        r.primary_member_state === "active" &&
        r.primary_user_state === "active" &&
        isEligibleApproverRole(r.primary_role),
      backupUserId: r.backup_user_id,
      backupDisplayName: r.backup_display_name,
      backupRole: r.backup_role,
      backupActive:
        r.backup_user_id !== null &&
        r.backup_member_state === "active" &&
        r.backup_user_state === "active" &&
        isEligibleApproverRole(r.backup_role),
      version: Number(r.version),
    }));

    const eligibleMembers: EligibleApproverDto[] = (memberRes.results ?? []).map(
      (m) => ({
        userId: m.user_id,
        displayName: m.display_name,
        role: m.role,
      })
    );

    return {
      slots,
      eligibleMembers,
      configured: slots.length === 2,
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function upsertScopedApprovalSlots(
  scope: Scope,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{
  slots: ApprovalSlotDto[];
  eligibleMembers: EligibleApproverDto[];
  configured: boolean;
}> {
  await assertExpensesModuleAndRole(scope);
  if (scope.role !== "owner") {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (scope.workspaceKind !== "team") {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Approval slots require a team workspace"
    );
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, ["id", "version"]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, new Set(["slots"]), scope.requestId);

  if (!Array.isArray(body.slots) || body.slots.length !== 2) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Exactly 2 approval slots (slot 1 and slot 2) are required"
    );
  }

  const parsedSlots = new Map<
    1 | 2,
    { slot: 1 | 2; primaryUserId: string; backupUserId: string | null }
  >();

  for (const entry of body.slots) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId);
    }
    assertNoForbiddenFields(entry, scope.requestId, ["id", "version"]);
    const obj = entry as Record<string, unknown>;
    assertNoUnknownKeys(
      obj,
      new Set(["slot", "primaryUserId", "backupUserId"]),
      scope.requestId
    );

    if (obj.slot !== 1 && obj.slot !== 2) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "slot must be 1 or 2");
    }
    const slotNum: 1 | 2 = obj.slot;
    if (parsedSlots.has(slotNum)) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Duplicate slot number");
    }

    const primaryUserId = assertRequiredText(
      obj.primaryUserId,
      64,
      scope.requestId,
      "primaryUserId"
    );
    const backupUserId = assertOptionalText(
      obj.backupUserId,
      64,
      scope.requestId,
      "backupUserId"
    );
    if (backupUserId !== null && backupUserId === primaryUserId) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "Primary and backup approver must be different users"
      );
    }

    parsedSlots.set(slotNum, { slot: slotNum, primaryUserId, backupUserId });
  }

  const slot1 = parsedSlots.get(1);
  const slot2 = parsedSlots.get(2);
  if (!slot1 || !slot2) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Both slot 1 and slot 2 are required");
  }

  if (!hasTwoDistinctSlotCandidates(slot1, slot2)) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Approval slots must allow at least two distinct approvers"
    );
  }

  const userIdsToCheck = Array.from(
    new Set(
      [
        slot1.primaryUserId,
        slot1.backupUserId,
        slot2.primaryUserId,
        slot2.backupUserId,
      ].filter((v): v is string => v !== null)
    )
  );

  const db = scope.bindings.db;
  const nowMs = meta?.nowMs ?? Date.now();

  // Pre-verify all referenced members are active eligible staff in this workspace.
  const placeholders = userIdsToCheck.map(() => "?").join(", ");
  const eligibleRes = await db
    .prepare(
      `SELECT wm.user_id
       FROM workspace_members wm
       INNER JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = ?
         AND wm.user_id IN (${placeholders})
         AND wm.state = 'active'
         AND u.state = 'active'
         AND wm.role IN ('owner', 'manager', 'secretary')`
    )
    .bind(scope.workspaceId, ...userIdsToCheck)
    .all<{ user_id: string }>();

  const validSet = new Set((eligibleRes.results ?? []).map((r) => r.user_id));
  for (const uid of userIdsToCheck) {
    if (!validSet.has(uid)) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "All approvers must be active owner, manager, or secretary members"
      );
    }
  }

  const eligibleCheckConditions = userIdsToCheck.map(
    () => buildActiveMemberWithRolesSql(EXPENSE_STAFF_ROLES)
  );
  const eligibleCheckBindings: unknown[] = [];
  for (const uid of userIdsToCheck) {
    eligibleCheckBindings.push(scope.workspaceId, uid);
  }

  await executeGuardedBatch(
    scope,
    [
      buildInvariantGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        conditionSql: `${ACTIVE_WORKSPACE_EXISTS_SQL} AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND kind = 'team' AND state = 'active') AND ${buildActiveMemberWithRolesSql(["owner"])} AND ${eligibleCheckConditions.join(" AND ")}`,
        conditionBindings: [
          scope.workspaceId,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId,
          ...eligibleCheckBindings,
        ],
        nowMs,
      }),
      db
        .prepare(
          `INSERT INTO approval_slots (
             workspace_id, slot, primary_user_id, backup_user_id, created_at, updated_at, version
           ) VALUES (?, 1, ?, ?, ?, ?, 1)
           ON CONFLICT(workspace_id, slot) DO UPDATE SET
             primary_user_id = excluded.primary_user_id,
             backup_user_id = excluded.backup_user_id,
             updated_at = excluded.updated_at,
             version = approval_slots.version + 1`
        )
        .bind(scope.workspaceId, slot1.primaryUserId, slot1.backupUserId, nowMs, nowMs),
      db
        .prepare(
          `INSERT INTO approval_slots (
             workspace_id, slot, primary_user_id, backup_user_id, created_at, updated_at, version
           ) VALUES (?, 2, ?, ?, ?, ?, 1)
           ON CONFLICT(workspace_id, slot) DO UPDATE SET
             primary_user_id = excluded.primary_user_id,
             backup_user_id = excluded.backup_user_id,
             updated_at = excluded.updated_at,
             version = approval_slots.version + 1`
        )
        .bind(scope.workspaceId, slot2.primaryUserId, slot2.backupUserId, nowMs, nowMs),
      buildAuditEventStatement(scope, {
        action: "approval_slots.update",
        entityType: "workspace",
        entityId: scope.workspaceId,
        diff: {
          slot1: {
            primaryUserId: slot1.primaryUserId,
            backupUserId: slot1.backupUserId,
          },
          slot2: {
            primaryUserId: slot2.primaryUserId,
            backupUserId: slot2.backupUserId,
          },
        },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 403,
      onGuardFailCode: "FORBIDDEN",
    }
  );

  return getScopedApprovalSlots(scope);
}

// =============================================================================
// Expenses List & Detail
// =============================================================================

export async function listScopedExpenses(
  scope: Scope,
  params?: {
    search?: string;
    status?: string;
    category?: string;
    contentId?: string;
    requesterId?: string;
    payerStakeholderId?: string;
    pendingMyApproval?: boolean;
    archived?: "active" | "archived" | "all";
    sortField?: string;
    sortDirection?: string;
    page?: number;
    limit?: number;
  }
): Promise<{
  items: ExpenseDto[];
  total: number;
  page: number;
  limit: number;
}> {
  await assertExpensesModuleAndRole(scope);

  const page = params?.page ?? 1;
  const limit = params?.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid pagination");
  }

  const sortField = params?.sortField ?? "created_at";
  const sortExpr = EXPENSE_SORT_ALLOWLIST[sortField];
  if (!sortExpr) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid sortField");
  }
  const sortDir = params?.sortDirection === "asc" ? "ASC" : "DESC";

  const whereParts: string[] = ["e.workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  const archived = params?.archived ?? "active";
  if (archived === "active") {
    whereParts.push("e.archived_at IS NULL");
  } else if (archived === "archived") {
    whereParts.push("e.archived_at IS NOT NULL");
  }

  if (params?.status) {
    const status = assertEnumValue(params.status, EXPENSE_STATUSES, scope.requestId, "status");
    whereParts.push("e.status = ?");
    bindings.push(status);
  }

  if (params?.category) {
    const cat = assertEnumValue(params.category, EXPENSE_CATEGORIES, scope.requestId, "category");
    whereParts.push("e.category = ?");
    bindings.push(cat);
  }

  if (params?.contentId) {
    const cid = params.contentId.trim();
    if (cid.length > 0) {
      whereParts.push("e.content_id = ?");
      bindings.push(cid);
    }
  }

  if (params?.requesterId) {
    const rid = params.requesterId.trim();
    if (rid.length > 0) {
      whereParts.push("e.requester_id = ?");
      bindings.push(rid);
    }
  }

  if (params?.payerStakeholderId) {
    const pid = params.payerStakeholderId.trim();
    if (pid === "none") {
      whereParts.push("e.payer_stakeholder_id IS NULL");
    } else if (pid.length > 0) {
      whereParts.push("e.payer_stakeholder_id = ?");
      bindings.push(pid);
    }
  }

  if (params?.search && params.search.trim().length > 0) {
    const like = `%${escapeLikePattern(params.search.trim())}%`;
    whereParts.push("(e.payee LIKE ? ESCAPE '\\' OR COALESCE(e.description, '') LIKE ? ESCAPE '\\')");
    bindings.push(like, like);
  }

  if (params?.pendingMyApproval) {
    whereParts.push(
      `e.status = 'pending'
       AND e.requester_id != ?
       AND EXISTS (
         SELECT 1
         FROM expense_revision_slots ers
         INNER JOIN approval_slots cur
           ON cur.workspace_id = ers.workspace_id
          AND cur.slot = ers.slot
         WHERE ers.workspace_id = e.workspace_id
           AND ers.expense_id = e.id
           AND ers.revision = e.revision
           AND (ers.primary_user_id = ? OR ers.backup_user_id = ?)
           AND (cur.primary_user_id = ? OR cur.backup_user_id = ?)
           AND NOT EXISTS (
             SELECT 1 FROM expense_approvals ea
             WHERE ea.workspace_id = ers.workspace_id
               AND ea.expense_id = ers.expense_id
               AND ea.revision = ers.revision
               AND ea.slot = ers.slot
           )
       )
       AND NOT EXISTS (
         SELECT 1 FROM expense_approvals ea2
         WHERE ea2.workspace_id = e.workspace_id
           AND ea2.expense_id = e.id
           AND ea2.revision = e.revision
           AND ea2.approver_id = ?
       )`
    );
    bindings.push(
      scope.userId,
      scope.userId,
      scope.userId,
      scope.userId,
      scope.userId,
      scope.userId
    );
  }

  const whereSql = whereParts.join(" AND ");
  const offset = (page - 1) * limit;
  const db = scope.bindings.db;

  try {
    const [countRes, rowsRes] = await Promise.all([
      db
        .prepare(`SELECT COUNT(*) AS total FROM expenses e WHERE ${whereSql}`)
        .bind(...bindings)
        .first<{ total: number }>(),
      db
        .prepare(
          `${EXPENSE_SELECT_SQL}
           WHERE ${whereSql}
           ORDER BY ${sortExpr} ${sortDir}, e.id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, limit, offset)
        .all<RawExpenseRow>(),
    ]);

    return {
      items: (rowsRes.results ?? []).map(projectExpenseRow),
      total: Number(countRes?.total ?? 0),
      page,
      limit,
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function getScopedExpenseDetail(
  scope: Scope,
  expenseId: string
): Promise<ExpenseDetailDto> {
  await assertExpensesModuleAndRole(scope);
  const id = expenseId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  let row: RawExpenseRow | null;
  try {
    row = await db
      .prepare(
        `${EXPENSE_SELECT_SQL}
         WHERE e.workspace_id = ? AND e.id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawExpenseRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const expense = projectExpenseRow(row);

  let revSlots: RawRevisionSlotRow[];
  let approvalsRaw: RawApprovalRow[];
  let currentSlots: ApprovalSlotDto[];
  try {
    const [rsRes, appRes, slotsState] = await Promise.all([
      db
        .prepare(
          `SELECT
             ers.id, ers.expense_id, ers.revision, ers.slot,
             ers.primary_user_id, pu.display_name AS primary_display_name,
             ers.backup_user_id, bu.display_name AS backup_display_name,
             ers.created_at
           FROM expense_revision_slots ers
           INNER JOIN users pu ON pu.id = ers.primary_user_id
           LEFT JOIN users bu ON bu.id = ers.backup_user_id
           WHERE ers.workspace_id = ? AND ers.expense_id = ? AND ers.revision = ?
           ORDER BY ers.slot ASC`
        )
        .bind(scope.workspaceId, id, expense.revision)
        .all<RawRevisionSlotRow>(),
      db
        .prepare(
          `SELECT
             ea.id, ea.expense_id, ea.revision, ea.slot,
             ea.approver_id, u.display_name AS approver_name,
             ea.decision, ea.comment, ea.decided_at
           FROM expense_approvals ea
           INNER JOIN users u ON u.id = ea.approver_id
           WHERE ea.workspace_id = ? AND ea.expense_id = ?
           ORDER BY ea.revision DESC, ea.decided_at ASC, ea.id ASC`
        )
        .bind(scope.workspaceId, id)
        .all<RawApprovalRow>(),
      getScopedApprovalSlots(scope),
    ]);
    revSlots = rsRes.results ?? [];
    approvalsRaw = appRes.results ?? [];
    currentSlots = slotsState.slots;
  } catch (err) {
    if (err instanceof DalError) {
      throw err;
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const currentRevisionSlots: ExpenseRevisionSlotDto[] = revSlots.map((r) => ({
    id: r.id,
    expenseId: r.expense_id,
    revision: Number(r.revision),
    slot: r.slot === 1 ? 1 : 2,
    primaryUserId: r.primary_user_id,
    primaryDisplayName: r.primary_display_name,
    backupUserId: r.backup_user_id,
    backupDisplayName: r.backup_display_name,
    createdAt: Number(r.created_at),
  }));

  const approvals: ExpenseApprovalDto[] = approvalsRaw.map((r) => ({
    id: r.id,
    expenseId: r.expense_id,
    revision: Number(r.revision),
    slot: r.slot === 1 ? 1 : 2,
    approverId: r.approver_id,
    approverName: r.approver_name,
    decision: r.decision,
    comment: r.comment,
    decidedAt: Number(r.decided_at),
  }));

  const currentRevApprovals = approvals.filter((a) => a.revision === expense.revision);
  const feasibility = evaluateRevisionFeasibility({
    expenseStatus: expense.status,
    archivedAt: expense.archivedAt,
    requesterId: expense.requesterId,
    currentRevisionSlots,
    currentSlots,
    currentRevApprovals,
  });

  const eligibleSlotsForCurrentUser = feasibility.getFeasibleApprovalSlots(
    scope.userId
  );
  const eligibleRejectSlotsForCurrentUser = feasibility.getEligibleRejectSlots(
    scope.userId
  );

  return {
    expense,
    currentRevisionSlots,
    approvals,
    eligibleSlotsForCurrentUser,
    eligibleRejectSlotsForCurrentUser,
    canCurrentUserApprove: eligibleSlotsForCurrentUser.length > 0,
    canCurrentUserReject: eligibleRejectSlotsForCurrentUser.length > 0,
    needsRevisionReset: feasibility.needsRevisionReset,
  };
}

// =============================================================================
// Create & Update Expense
// =============================================================================

export async function createScopedExpense(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ expense: ExpenseDto; replayed: boolean }> {
  await assertExpensesModuleAndRole(scope);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, EXPENSE_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "contentId",
      "category",
      "amountSatang",
      "payee",
      "description",
      "slipFileId",
      "replacementOf",
      "payerStakeholderId",
      "expenseDate",
      "settlementStatus",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const category = assertEnumValue(
    body.category,
    EXPENSE_CATEGORIES,
    scope.requestId,
    "category"
  );
  const amountSatang = assertPositiveSatang(body.amountSatang, scope.requestId);
  const payee = assertRequiredText(body.payee, 200, scope.requestId, "payee");
  const description = assertOptionalText(
    body.description,
    2000,
    scope.requestId,
    "description"
  );
  const contentId = assertOptionalText(body.contentId, 64, scope.requestId, "contentId");
  const slipFileId = assertOptionalText(body.slipFileId, 64, scope.requestId, "slipFileId");
  const replacementOf = assertOptionalText(
    body.replacementOf,
    64,
    scope.requestId,
    "replacementOf"
  );
  const payerStakeholderId = assertOptionalText(
    body.payerStakeholderId,
    64,
    scope.requestId,
    "payerStakeholderId"
  );
  const nowMs = meta?.nowMs ?? Date.now();
  const expenseDate =
    assertValidOptionalDateOnly(body.expenseDate, scope.requestId, "expenseDate") ??
    getBangkokDateOnly(nowMs);
  const settlementStatus: TransactionSettlementStatus =
    body.settlementStatus !== undefined
      ? assertEnumValue(
          body.settlementStatus,
          TRANSACTION_SETTLEMENT_STATUSES,
          scope.requestId,
          "settlementStatus"
        )
      : payerStakeholderId !== null
        ? "unsettled"
        : "settled";
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const opName = "expense.create.v1";
  const canonicalPayload = {
    contentId,
    category,
    amountSatang,
    payee,
    description,
    slipFileId,
    replacementOf,
    payerStakeholderId,
    expenseDate,
    settlementStatus,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ expense: ExpenseDto }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedExpenseDetail(scope, resId);
      },
    });
    if (replay.replayed) {
      return { expense: replay.result.expense, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  if (contentId !== null) {
    await assertActiveParentInWorkspace(scope, "content_items", contentId);
  }
  if (slipFileId !== null) {
    await assertReadyExpenseSlipFile(scope, slipFileId);
  }
  if (replacementOf !== null) {
    const rep = await scope.bindings.db
      .prepare(
        `SELECT id FROM expenses WHERE workspace_id = ? AND id = ? AND archived_at IS NULL LIMIT 1`
      )
      .bind(scope.workspaceId, replacementOf)
      .first<{ id: string }>();
    if (!rep) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "replacementOf expense not found in workspace"
      );
    }
  }

  let resolvedPayerName: string | null = null;
  if (payerStakeholderId !== null) {
    const payer = await assertActiveStakeholderInWorkspace(
      scope,
      payerStakeholderId
    );
    resolvedPayerName = payer.name;
  }

  const expenseId = randomUUID();
  const db = scope.bindings.db;

  const extraWhereParts: string[] = [];
  const extraWhereBindings: unknown[] = [];

  if (contentId !== null) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM content_items c WHERE c.workspace_id = ? AND c.id = ? AND c.archived_at IS NULL)`
    );
    extraWhereBindings.push(scope.workspaceId, contentId);
  }
  if (slipFileId !== null) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM files f WHERE f.workspace_id = ? AND f.id = ? AND f.purpose = 'expense_slip' AND f.state = 'ready')`
    );
    extraWhereBindings.push(scope.workspaceId, slipFileId);
  }
  if (replacementOf !== null) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM expenses r WHERE r.workspace_id = ? AND r.id = ? AND r.archived_at IS NULL)`
    );
    extraWhereBindings.push(scope.workspaceId, replacementOf);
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
        `INSERT INTO expenses (
           id, workspace_id, content_id, category, requester_id,
           amount_satang, currency, payee, description,
           payer_stakeholder_id, payer_name_snapshot, expense_date,
           status, revision, slip_file_id, paid_at, void_reason, replacement_of,
           created_by, archived_at, created_at, updated_at, version
         )
         SELECT ?, ?, ?, ?, ?, ?, 'THB', ?, ?, ?, ${payerSnapshotExpr}, ?, 'draft', 1, ?, NULL, NULL, ?, ?, NULL, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(EXPENSE_STAFF_ROLES)}${extraSql}`
      )
      .bind(
        expenseId,
        scope.workspaceId,
        contentId,
        category,
        scope.userId,
        amountSatang,
        payee,
        description,
        payerStakeholderId,
        ...payerSnapshotBinds,
        expenseDate,
        slipFileId,
        replacementOf,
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
  ];

  if (scope.workspaceKind === "personal") {
    const txSettledAt = settlementStatus === "settled" ? nowMs : null;
    statements.push(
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
             ?, ?, 'outflow', 'expense', ?, ?,
             ?, 'THB', ?, ?, ?, ?,
             ?, ${payerSnapshotExpr},
             ?, ?, ?,
             NULL, NULL, ?, ?, ?, 1
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(EXPENSE_STAFF_ROLES)}${extraSql}`
        )
        .bind(
          `tx-exp-${expenseId}`,
          scope.workspaceId,
          expenseId,
          contentId,
          amountSatang,
          expenseDate,
          payee.slice(0, 160),
          payee.slice(0, 120),
          category,
          payerStakeholderId,
          ...payerSnapshotBinds,
          settlementStatus,
          txSettledAt,
          description ? description.slice(0, 500) : null,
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
      })
    );
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "expense.create",
      entityType: "expense",
      entityId: expenseId,
      diff: {
        category,
        amountSatang,
        payee,
        contentId,
        replacementOf,
        payerStakeholderId,
        expenseDate,
      },
      occurredAt: nowMs,
    })
  );

  // Note: result_json for idempotency is populated after reading back or via deterministic DTO.
  // Because requesterName/contentCode come from joined tables, fetch them beforehand if idempotencyKey is set.
  let prebuiltExpenseForIdem: ExpenseDto | null = null;
  if (validatedKey && payloadHash) {
    const [reqUser, linkedContent] = await Promise.all([
      db
        .prepare(`SELECT display_name FROM users WHERE id = ? LIMIT 1`)
        .bind(scope.userId)
        .first<{ display_name: string }>(),
      contentId
        ? db
            .prepare(`SELECT code, title FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
            .bind(scope.workspaceId, contentId)
            .first<{ code: string; title: string }>()
        : Promise.resolve(null),
    ]);
    prebuiltExpenseForIdem = {
      id: expenseId,
      workspaceId: scope.workspaceId,
      contentId,
      contentCode: linkedContent?.code ?? null,
      contentTitle: linkedContent?.title ?? null,
      category,
      requesterId: scope.userId,
      requesterName: reqUser?.display_name ?? "",
      amountSatang,
      currency: "THB",
      payee,
      description,
      payerStakeholderId,
      payerNameSnapshot: resolvedPayerName,
      expenseDate,
      status: "draft",
      revision: 1,
      slipFileId,
      paidAt: null,
      voidReason: null,
      replacementOf,
      approvalsCount: 0,
      archivedAt: null,
      createdAt: nowMs,
      updatedAt: nowMs,
      version: 1,
    };
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: expenseId,
        result: { expense: prebuiltExpenseForIdem },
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
      const recovered = await resolveIdempotencyConflict<{ expense: ExpenseDto }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resId) => {
            await getScopedExpenseDetail(scope, resId);
          },
        }
      );
      return { expense: recovered.result.expense, replayed: true };
    }
    throw error;
  }

  const detail = await getScopedExpenseDetail(scope, expenseId);
  return { expense: detail.expense, replayed: false };
}

export async function updateScopedExpense(
  scope: Scope,
  expenseId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<ExpenseDetailDto & { revisionReset: boolean }> {
  await assertExpensesModuleAndRole(scope);
  const id = expenseId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, EXPENSE_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "contentId",
      "category",
      "amountSatang",
      "payee",
      "description",
      "slipFileId",
      "payerStakeholderId",
      "expenseDate",
      "settlementStatus",
      "expectedVersion",
    ]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const db = scope.bindings.db;
  const nowMs = meta?.nowMs ?? Date.now();

  const currentRow = await db
    .prepare(`${EXPENSE_SELECT_SQL} WHERE e.workspace_id = ? AND e.id = ? LIMIT 1`)
    .bind(scope.workspaceId, id)
    .first<RawExpenseRow>();

  if (!currentRow || currentRow.archived_at !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (currentRow.status === "paid" || currentRow.status === "void") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Paid or void expenses cannot be edited"
    );
  }
  if (Number(currentRow.version) !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const nextCategory =
    body.category !== undefined
      ? assertEnumValue(body.category, EXPENSE_CATEGORIES, scope.requestId, "category")
      : currentRow.category;
  const nextAmountSatang =
    body.amountSatang !== undefined
      ? assertPositiveSatang(body.amountSatang, scope.requestId)
      : Number(currentRow.amount_satang);
  const nextPayee =
    body.payee !== undefined
      ? assertRequiredText(body.payee, 200, scope.requestId, "payee")
      : currentRow.payee;
  const nextDescription =
    body.description !== undefined
      ? assertOptionalText(body.description, 2000, scope.requestId, "description")
      : currentRow.description;
  const nextContentId =
    body.contentId !== undefined
      ? assertOptionalText(body.contentId, 64, scope.requestId, "contentId")
      : currentRow.content_id;
  const nextSlipFileId =
    body.slipFileId !== undefined
      ? assertOptionalText(body.slipFileId, 64, scope.requestId, "slipFileId")
      : currentRow.slip_file_id;
  const payerProvided = body.payerStakeholderId !== undefined;
  const nextPayerStakeholderId = payerProvided
    ? assertOptionalText(
        body.payerStakeholderId,
        64,
        scope.requestId,
        "payerStakeholderId"
      )
    : (currentRow.payer_stakeholder_id ?? null);
  const nextExpenseDate =
    body.expenseDate !== undefined
      ? assertValidOptionalDateOnly(body.expenseDate, scope.requestId, "expenseDate") ??
        currentRow.expense_date ??
        getBangkokDateOnly(nowMs)
      : (currentRow.expense_date ?? getBangkokDateOnly(Number(currentRow.created_at)));
  const requestedSettlementStatus: TransactionSettlementStatus | null =
    body.settlementStatus !== undefined
      ? assertEnumValue(
          body.settlementStatus,
          TRANSACTION_SETTLEMENT_STATUSES,
          scope.requestId,
          "settlementStatus"
        )
      : null;

  if (nextContentId !== null && nextContentId !== currentRow.content_id) {
    await assertActiveParentInWorkspace(scope, "content_items", nextContentId);
  }
  if (nextSlipFileId !== null && nextSlipFileId !== currentRow.slip_file_id) {
    await assertReadyExpenseSlipFile(scope, nextSlipFileId);
  }
  const payerChangedToNonNull =
    payerProvided &&
    nextPayerStakeholderId !== null &&
    nextPayerStakeholderId !== (currentRow.payer_stakeholder_id ?? null);
  if (payerChangedToNonNull) {
    await assertActiveStakeholderInWorkspace(scope, nextPayerStakeholderId);
  }

  // SEC13 / SEC14: Editing amount_satang, slip_file_id, payee, content_id, or category
  // while pending or approved MUST increment revision (invalidating both approvals) and revert to draft.
  // Editing a rejected expense also increments revision and returns it to draft for resubmission.
  const sensitiveChanged =
    nextAmountSatang !== Number(currentRow.amount_satang) ||
    nextSlipFileId !== currentRow.slip_file_id ||
    nextPayee !== currentRow.payee ||
    nextContentId !== currentRow.content_id ||
    nextCategory !== currentRow.category;

  const shouldResetRevision =
    currentRow.status === "rejected" ||
    ((currentRow.status === "pending" || currentRow.status === "approved") &&
      sensitiveChanged);

  const nextStatus: ExpenseStatus = shouldResetRevision ? "draft" : currentRow.status;
  const nextRevision = shouldResetRevision
    ? Number(currentRow.revision) + 1
    : Number(currentRow.revision);

  const extraWhereParts: string[] = [];
  const extraWhereBindings: unknown[] = [];
  if (nextContentId !== null) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM content_items c WHERE c.workspace_id = ? AND c.id = ? AND c.archived_at IS NULL)`
    );
    extraWhereBindings.push(scope.workspaceId, nextContentId);
  }
  if (nextSlipFileId !== null) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM files f WHERE f.workspace_id = ? AND f.id = ? AND f.purpose = 'expense_slip' AND f.state = 'ready')`
    );
    extraWhereBindings.push(scope.workspaceId, nextSlipFileId);
  }
  if (payerChangedToNonNull) {
    extraWhereParts.push(
      `EXISTS (SELECT 1 FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)`
    );
    extraWhereBindings.push(scope.workspaceId, nextPayerStakeholderId);
  }
  const extraSql =
    extraWhereParts.length > 0 ? ` AND ${extraWhereParts.join(" AND ")}` : "";

  let payerIdSetSql = "payer_stakeholder_id = payer_stakeholder_id";
  let payerIdUpdateBinds: unknown[] = [];
  let payerSnapshotSetSql = "payer_name_snapshot = payer_name_snapshot";
  let payerSnapshotUpdateBinds: unknown[] = [];
  let payerSnapshotExpr = "?";
  let payerSnapshotInsertBinds: unknown[] = [currentRow.payer_name_snapshot ?? null];

  if (payerProvided) {
    payerIdSetSql = "payer_stakeholder_id = ?";
    payerIdUpdateBinds = [nextPayerStakeholderId];
    if (nextPayerStakeholderId === null) {
      payerSnapshotSetSql = "payer_name_snapshot = NULL";
      payerSnapshotExpr = "NULL";
      payerSnapshotInsertBinds = [];
    } else if (nextPayerStakeholderId !== (currentRow.payer_stakeholder_id ?? null)) {
      payerSnapshotExpr =
        "(SELECT ws.name FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)";
      payerSnapshotSetSql = `payer_name_snapshot = ${payerSnapshotExpr}`;
      payerSnapshotUpdateBinds = [scope.workspaceId, nextPayerStakeholderId];
      payerSnapshotInsertBinds = [scope.workspaceId, nextPayerStakeholderId];
    } else {
      payerSnapshotSetSql = "payer_name_snapshot = payer_name_snapshot";
      payerSnapshotExpr = "?";
      payerSnapshotInsertBinds = [currentRow.payer_name_snapshot ?? null];
    }
  }

  const updateBatch: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE expenses
         SET content_id = ?,
             category = ?,
             amount_satang = ?,
             payee = ?,
             description = ?,
             slip_file_id = ?,
             ${payerIdSetSql},
             ${payerSnapshotSetSql},
             expense_date = ?,
             status = ?,
             revision = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND version = ?
           AND status = ?
           AND revision = ?
           AND status NOT IN ('paid', 'void')
           AND archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(EXPENSE_STAFF_ROLES)}${extraSql}`
      )
      .bind(
        nextContentId,
        nextCategory,
        nextAmountSatang,
        nextPayee,
        nextDescription,
        nextSlipFileId,
        ...payerIdUpdateBinds,
        ...payerSnapshotUpdateBinds,
        nextExpenseDate,
        nextStatus,
        nextRevision,
        nowMs,
        scope.workspaceId,
        id,
        expectedVersion,
        currentRow.status,
        Number(currentRow.revision),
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

  if (scope.workspaceKind === "personal") {
    const fallbackStatus: TransactionSettlementStatus =
      requestedSettlementStatus ??
      (nextPayerStakeholderId !== null ? "unsettled" : "settled");
    const fallbackSettledAt = fallbackStatus === "settled" ? nowMs : null;
    const payerProvidedFlag = payerProvided ? 1 : 0;
    updateBatch.push(
      db
        .prepare(
          `INSERT INTO workspace_transactions (
             id, workspace_id, direction, source_type, source_id, content_id,
             amount_satang, currency, transaction_date, title, counterparty, category,
             payer_stakeholder_id, payer_name_snapshot,
             settlement_status, settled_at, note,
             voided_at, void_reason, created_by, created_at, updated_at, version
           )
           VALUES (
             ?, ?, 'outflow', 'expense', ?, ?,
             ?, 'THB', ?, ?, ?, ?,
             ?, ${payerSnapshotExpr},
             ?, ?, ?,
             NULL, NULL, ?, ?, ?, 1
           )
           ON CONFLICT(workspace_id, source_type, source_id) WHERE source_id IS NOT NULL DO UPDATE SET
             content_id = excluded.content_id,
             amount_satang = excluded.amount_satang,
             transaction_date = excluded.transaction_date,
             title = excluded.title,
             counterparty = excluded.counterparty,
             category = excluded.category,
             payer_stakeholder_id = CASE WHEN ? = 1 THEN excluded.payer_stakeholder_id ELSE workspace_transactions.payer_stakeholder_id END,
             payer_name_snapshot = CASE WHEN ? = 1 THEN excluded.payer_name_snapshot ELSE workspace_transactions.payer_name_snapshot END,
             settlement_status = CASE WHEN ? IS NOT NULL THEN ? ELSE workspace_transactions.settlement_status END,
             settled_at = CASE
               WHEN ? = 'settled' THEN COALESCE(workspace_transactions.settled_at, ?)
               WHEN ? = 'unsettled' THEN NULL
               ELSE workspace_transactions.settled_at
             END,
             updated_at = excluded.updated_at,
             version = workspace_transactions.version + 1`
        )
        .bind(
          `tx-exp-${id}`,
          scope.workspaceId,
          id,
          nextContentId,
          nextAmountSatang,
          nextExpenseDate,
          nextPayee.slice(0, 160),
          nextPayee.slice(0, 120),
          nextCategory,
          nextPayerStakeholderId,
          ...payerSnapshotInsertBinds,
          fallbackStatus,
          fallbackSettledAt,
          nextDescription ? nextDescription.slice(0, 500) : null,
          scope.userId,
          nowMs,
          nowMs,
          payerProvidedFlag,
          payerProvidedFlag,
          requestedSettlementStatus,
          requestedSettlementStatus,
          requestedSettlementStatus,
          nowMs,
          requestedSettlementStatus
        )
    );
  }

  updateBatch.push(
    buildAuditEventStatement(scope, {
      action: shouldResetRevision ? "expense.update_revision_reset" : "expense.update",
      entityType: "expense",
      entityId: id,
      diff: {
        previousStatus: currentRow.status,
        nextStatus,
        previousRevision: Number(currentRow.revision),
        nextRevision,
        amountSatang: nextAmountSatang,
        category: nextCategory,
        payerStakeholderId: nextPayerStakeholderId,
        expenseDate: nextExpenseDate,
        sensitiveChanged,
      },
      occurredAt: nowMs,
    })
  );

  await executeGuardedBatch(scope, updateBatch, {
    onGuardFailStatus: 409,
    onGuardFailCode: "VERSION_CONFLICT",
  });

  const updated = await getScopedExpenseDetail(scope, id);
  return {
    ...updated,
    revisionReset: shouldResetRevision,
  };
}

// =============================================================================
// Submit Expense (draft -> pending + atomic revision slots snapshot)
// =============================================================================

export async function submitScopedExpense(
  scope: Scope,
  expenseId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ detail: ExpenseDetailDto; replayed: boolean }> {
  await assertExpensesModuleAndRole(scope);
  if (scope.workspaceKind !== "team") {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Personal workspace cannot submit dual-approval expenses"
    );
  }
  const id = expenseId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, EXPENSE_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["expectedVersion", "idempotencyKey"]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `expense.submit.v1:${id}`;
  const canonicalPayload = { expectedVersion };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ expenseId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        await getScopedExpenseDetail(scope, id);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedExpenseDetail(scope, id);
      return { detail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const db = scope.bindings.db;
  const currentRow = await db
    .prepare(`${EXPENSE_SELECT_SQL} WHERE e.workspace_id = ? AND e.id = ? LIMIT 1`)
    .bind(scope.workspaceId, id)
    .first<RawExpenseRow>();

  if (!currentRow || currentRow.archived_at !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (currentRow.status !== "draft") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Only draft expenses can be submitted for approval"
    );
  }
  if (Number(currentRow.version) !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const slotsInfo = await getScopedApprovalSlots(scope);
  const slot1 = slotsInfo.slots.find((s) => s.slot === 1);
  const slot2 = slotsInfo.slots.find((s) => s.slot === 2);

  if (!slot1 || !slot2) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Both approval slots 1 and 2 must be configured before submitting"
    );
  }

  const requesterId = currentRow.requester_id;
  for (const s of [slot1, slot2]) {
    if (!s.primaryActive) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "Slot primary approver is not active or eligible"
      );
    }
    if (s.backupUserId !== null && !s.backupActive) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "Slot backup approver is not active or eligible"
      );
    }
    if (s.primaryUserId === requesterId || s.backupUserId === requesterId) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "Requester cannot be designated as primary or backup approver in approval slots"
      );
    }
  }

  if (!hasTwoDistinctSlotCandidates(slot1, slot2)) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "At least two distinct eligible approvers are required across slots 1 and 2"
    );
  }

  const revision = Number(currentRow.revision);
  const snap1Id = randomUUID();
  const snap2Id = randomUUID();

  const activeEligibleSubquery = (colExpr: string) =>
    `EXISTS (SELECT 1 FROM workspace_members wm INNER JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id = s.workspace_id AND wm.user_id = ${colExpr} AND wm.state = 'active' AND u.state = 'active' AND wm.role IN ('owner', 'manager', 'secretary'))`;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE expenses
         SET status = 'pending',
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND status = 'draft'
           AND revision = ?
           AND version = ?
           AND archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND kind = 'team' AND state = 'active')
           AND ${buildActiveMemberWithRolesSql(EXPENSE_STAFF_ROLES)}`
      )
      .bind(
        nowMs,
        scope.workspaceId,
        id,
        revision,
        expectedVersion,
        scope.workspaceId,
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
        `INSERT INTO expense_revision_slots (
           id, workspace_id, expense_id, revision, slot,
           primary_user_id, backup_user_id, created_at
         )
         SELECT ?, s.workspace_id, ?, ?, 1, s.primary_user_id, s.backup_user_id, ?
         FROM approval_slots s
         WHERE s.workspace_id = ?
           AND s.slot = 1
           AND s.primary_user_id != ?
           AND (s.backup_user_id IS NULL OR s.backup_user_id != ?)
           AND ${activeEligibleSubquery("s.primary_user_id")}
           AND (s.backup_user_id IS NULL OR ${activeEligibleSubquery("s.backup_user_id")})`
      )
      .bind(snap1Id, id, revision, nowMs, scope.workspaceId, requesterId, requesterId),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    db
      .prepare(
        `INSERT INTO expense_revision_slots (
           id, workspace_id, expense_id, revision, slot,
           primary_user_id, backup_user_id, created_at
         )
         SELECT ?, s.workspace_id, ?, ?, 2, s.primary_user_id, s.backup_user_id, ?
         FROM approval_slots s
         WHERE s.workspace_id = ?
           AND s.slot = 2
           AND s.primary_user_id != ?
           AND (s.backup_user_id IS NULL OR s.backup_user_id != ?)
           AND ${activeEligibleSubquery("s.primary_user_id")}
           AND (s.backup_user_id IS NULL OR ${activeEligibleSubquery("s.backup_user_id")})`
      )
      .bind(snap2Id, id, revision, nowMs, scope.workspaceId, requesterId, requesterId),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildInvariantGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      conditionSql: `EXISTS (
        SELECT 1
        FROM expense_revision_slots s1
        INNER JOIN expense_revision_slots s2
          ON s2.workspace_id = s1.workspace_id
         AND s2.expense_id = s1.expense_id
         AND s2.revision = s1.revision
         AND s2.slot = 2
        WHERE s1.workspace_id = ?
          AND s1.expense_id = ?
          AND s1.revision = ?
          AND s1.slot = 1
          AND (
            s1.primary_user_id != s2.primary_user_id
            OR (s1.backup_user_id IS NOT NULL AND s1.backup_user_id != s2.primary_user_id)
            OR (s2.backup_user_id IS NOT NULL AND s1.primary_user_id != s2.backup_user_id)
            OR (s1.backup_user_id IS NOT NULL AND s2.backup_user_id IS NOT NULL AND s1.backup_user_id != s2.backup_user_id)
          )
      )`,
      conditionBindings: [scope.workspaceId, id, revision],
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "expense.submit",
      entityType: "expense",
      entityId: id,
      diff: { revision, amountSatang: Number(currentRow.amount_satang) },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `expense.submitted:${id}:r${revision}:s1`,
      eventType: "expense.submitted",
      entityId: id,
      recipientUserId: slot1.primaryUserId,
      payload: { expenseId: id, revision, slot: 1 },
      nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `expense.submitted:${id}:r${revision}:s2`,
      eventType: "expense.submitted",
      entityId: id,
      recipientUserId: slot2.primaryUserId,
      payload: { expenseId: id, revision, slot: 2 },
      nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: id,
        result: { expenseId: id },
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
      await resolveIdempotencyConflict<{ expenseId: string }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async () => {
          await getScopedExpenseDetail(scope, id);
        },
      });
      const detail = await getScopedExpenseDetail(scope, id);
      return { detail, replayed: true };
    }
    throw error;
  }

  const detail = await getScopedExpenseDetail(scope, id);
  return { detail, replayed: false };
}

// =============================================================================
// Approve / Reject Expense (SEC12, SEC13, SEC27)
// =============================================================================

export async function decideScopedExpenseApproval(
  scope: Scope,
  expenseId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{
  detail: ExpenseDetailDto;
  approval: ExpenseApprovalDto;
  replayed: boolean;
}> {
  await assertExpensesModuleAndRole(scope);
  if (scope.workspaceKind !== "team") {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Personal workspace does not support team expense approvals"
    );
  }
  const id = expenseId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "approver_id",
    "approverId",
    "status",
    "decided_at",
    "decidedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "decision",
      "comment",
      "expectedRevision",
      "expectedVersion",
      "slot",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const decision = assertEnumValue(
    body.decision,
    EXPENSE_APPROVAL_DECISIONS,
    scope.requestId,
    "decision"
  );
  const comment = assertOptionalText(body.comment, 2000, scope.requestId, "comment");
  if (decision === "rejected" && !comment) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Rejection requires a non-empty comment"
    );
  }

  if (
    typeof body.expectedRevision !== "number" ||
    !Number.isInteger(body.expectedRevision) ||
    body.expectedRevision < 1
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "expectedRevision must be a positive integer"
    );
  }
  const expectedRevision = body.expectedRevision;

  const expectedVersion =
    body.expectedVersion !== undefined
      ? assertExpectedVersion(body.expectedVersion, scope.requestId)
      : null;

  let requestedSlot: 1 | 2 | null = null;
  if (body.slot !== undefined && body.slot !== null) {
    if (body.slot !== 1 && body.slot !== 2) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "slot must be 1 or 2");
    }
    requestedSlot = body.slot;
  }

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `expense.approve.v1:${id}:r${expectedRevision}`;
  const canonicalPayload = {
    decision,
    comment,
    expectedRevision,
    slot: requestedSlot,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ approvalId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        await getScopedExpenseDetail(scope, id);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedExpenseDetail(scope, id);
      const found = detail.approvals.find((a) => a.id === replay.result.approvalId);
      if (!found) {
        throw new DalError(404, "NOT_FOUND", scope.requestId);
      }
      return { detail, approval: found, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const db = scope.bindings.db;
  const current = await getScopedExpenseDetail(scope, id);
  const exp = current.expense;

  if (exp.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (exp.revision !== expectedRevision) {
    throw new DalError(
      409,
      "VERSION_CONFLICT",
      scope.requestId,
      "Expense revision changed; stale approval rejected"
    );
  }
  if (expectedVersion !== null && exp.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }
  if (exp.status !== "pending") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Expense is not pending approval"
    );
  }

  // SEC12: requester can never approve or decide own expense.
  if (exp.requesterId === scope.userId) {
    throw new DalError(403, "FORBIDDEN", scope.requestId, "Requester cannot approve own expense");
  }

  const currentRevApprovals = current.approvals.filter(
    (a) => a.revision === expectedRevision
  );
  if (currentRevApprovals.some((a) => a.approverId === scope.userId)) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Same user cannot approve multiple slots on the same revision"
    );
  }

  const actorSnapshotSlots = current.currentRevisionSlots.filter(
    (s) => s.primaryUserId === scope.userId || s.backupUserId === scope.userId
  );
  if (actorSnapshotSlots.length === 0) {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "User is not in the immutable revision approval slots"
    );
  }

  const decidedSlotSet = new Set<number>(currentRevApprovals.map((a) => a.slot));
  const slotsState = await getScopedApprovalSlots(scope);
  const currentSlotByNum = new Map<1 | 2, ApprovalSlotDto>(
    slotsState.slots.map((s) => [s.slot, s])
  );
  const feasibility = evaluateRevisionFeasibility({
    expenseStatus: exp.status,
    archivedAt: exp.archivedAt,
    requesterId: exp.requesterId,
    currentRevisionSlots: current.currentRevisionSlots,
    currentSlots: slotsState.slots,
    currentRevApprovals,
  });

  const isActorActiveInCurrentSlot = (slotNum: 1 | 2): boolean => {
    const curSlot = currentSlotByNum.get(slotNum);
    return Boolean(
      curSlot &&
        ((curSlot.primaryUserId === scope.userId && curSlot.primaryActive) ||
          (curSlot.backupUserId === scope.userId && curSlot.backupActive))
    );
  };

  let targetSlot: 1 | 2;
  if (requestedSlot !== null) {
    const matched = actorSnapshotSlots.find((s) => s.slot === requestedSlot);
    if (!matched) {
      throw new DalError(
        403,
        "FORBIDDEN",
        scope.requestId,
        "User is not designated for the requested approval slot"
      );
    }
    if (decidedSlotSet.has(requestedSlot)) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "Requested approval slot already has a decision"
      );
    }
    if (!isActorActiveInCurrentSlot(requestedSlot)) {
      throw new DalError(
        403,
        "FORBIDDEN",
        scope.requestId,
        "Approver removed from current approval slots; owner must reset revision"
      );
    }
    if (
      decision === "approved" &&
      !feasibility.isSlotFeasibleForApproval(requestedSlot, scope.userId)
    ) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "Approving this slot would leave no distinct eligible approver for the other slot"
      );
    }
    targetSlot = requestedSlot;
  } else {
    const openActorSlots = actorSnapshotSlots.filter(
      (s) => !decidedSlotSet.has(s.slot)
    );
    if (openActorSlots.length === 0) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "Assigned approval slot already has a decision"
      );
    }
    const activeOpenActorSlots = openActorSlots.filter((s) =>
      isActorActiveInCurrentSlot(s.slot)
    );
    if (activeOpenActorSlots.length === 0) {
      throw new DalError(
        403,
        "FORBIDDEN",
        scope.requestId,
        "Approver removed from current approval slots; owner must reset revision"
      );
    }
    if (decision === "approved") {
      const feasibleSlot = activeOpenActorSlots.find((s) =>
        feasibility.isSlotFeasibleForApproval(s.slot, scope.userId)
      );
      if (!feasibleSlot) {
        throw new DalError(
          409,
          "CONFLICT",
          scope.requestId,
          "Approving cannot complete two distinct approvers; owner must reset revision"
        );
      }
      targetSlot = feasibleSlot.slot;
    } else {
      targetSlot = activeOpenActorSlots[0].slot;
    }
  }

  const approvalId = randomUUID();
  const versionClause = expectedVersion !== null ? " AND e.version = ?" : "";
  const versionBindings = expectedVersion !== null ? [expectedVersion] : [];

  const updateExpenseStmt =
    decision === "rejected"
      ? db
          .prepare(
            `UPDATE expenses
             SET status = 'rejected',
                 updated_at = ?,
                 version = version + 1
             WHERE workspace_id = ?
               AND id = ?
               AND status = 'pending'
               AND revision = ?
               AND archived_at IS NULL`
          )
          .bind(nowMs, scope.workspaceId, id, expectedRevision)
      : db
          .prepare(
            `UPDATE expenses
             SET status = CASE
                   WHEN (
                     SELECT COUNT(DISTINCT ea.slot)
                     FROM expense_approvals ea
                     WHERE ea.workspace_id = expenses.workspace_id
                       AND ea.expense_id = expenses.id
                       AND ea.revision = expenses.revision
                       AND ea.decision = 'approved'
                   ) = 2
                   AND (
                     SELECT COUNT(DISTINCT ea.approver_id)
                     FROM expense_approvals ea
                     WHERE ea.workspace_id = expenses.workspace_id
                       AND ea.expense_id = expenses.id
                       AND ea.revision = expenses.revision
                       AND ea.decision = 'approved'
                       AND ea.approver_id != expenses.requester_id
                   ) = 2
                   THEN 'approved'
                   ELSE 'pending'
                 END,
                 updated_at = ?,
                 version = version + 1
             WHERE workspace_id = ?
               AND id = ?
               AND status = 'pending'
               AND revision = ?
               AND archived_at IS NULL`
          )
          .bind(nowMs, scope.workspaceId, id, expectedRevision);

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO expense_approvals (
           id, workspace_id, expense_id, revision, slot,
           approver_id, decision, comment, decided_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND kind = 'team' AND state = 'active')
           AND ${buildActiveMemberWithRolesSql(EXPENSE_STAFF_ROLES)}
           AND EXISTS (
             SELECT 1 FROM expenses e
             WHERE e.workspace_id = ?
               AND e.id = ?
               AND e.status = 'pending'
               AND e.revision = ?
               AND e.archived_at IS NULL
               AND e.requester_id != ?${versionClause}
           )
           AND EXISTS (
             SELECT 1 FROM expense_revision_slots ers
             WHERE ers.workspace_id = ?
               AND ers.expense_id = ?
               AND ers.revision = ?
               AND ers.slot = ?
               AND (ers.primary_user_id = ? OR ers.backup_user_id = ?)
           )
           AND EXISTS (
             SELECT 1 FROM approval_slots cur
             WHERE cur.workspace_id = ?
               AND cur.slot = ?
               AND (cur.primary_user_id = ? OR cur.backup_user_id = ?)
           )
           AND NOT EXISTS (
             SELECT 1 FROM expense_approvals ea
             WHERE ea.workspace_id = ?
               AND ea.expense_id = ?
               AND ea.revision = ?
               AND ea.slot = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM expense_approvals ea
             WHERE ea.workspace_id = ?
               AND ea.expense_id = ?
               AND ea.revision = ?
               AND ea.approver_id = ?
           )`
      )
      .bind(
        approvalId,
        scope.workspaceId,
        id,
        expectedRevision,
        targetSlot,
        scope.userId,
        decision,
        comment,
        nowMs,
        scope.workspaceId,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        scope.workspaceId,
        id,
        expectedRevision,
        scope.userId,
        ...versionBindings,
        scope.workspaceId,
        id,
        expectedRevision,
        targetSlot,
        scope.userId,
        scope.userId,
        scope.workspaceId,
        targetSlot,
        scope.userId,
        scope.userId,
        scope.workspaceId,
        id,
        expectedRevision,
        targetSlot,
        scope.workspaceId,
        id,
        expectedRevision,
        scope.userId
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    updateExpenseStmt,
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: decision === "approved" ? "expense.approve" : "expense.reject",
      entityType: "expense",
      entityId: id,
      diff: { revision: expectedRevision, slot: targetSlot, decision },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `expense.decision:${id}:r${expectedRevision}:s${targetSlot}:${approvalId}`,
      eventType: decision === "approved" ? "expense.approved_slot" : "expense.rejected",
      entityId: id,
      recipientUserId: exp.requesterId,
      payload: { expenseId: id, revision: expectedRevision, slot: targetSlot, decision },
      nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: approvalId,
        result: { approvalId },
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
      const recovered = await resolveIdempotencyConflict<{ approvalId: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async () => {
            await getScopedExpenseDetail(scope, id);
          },
        }
      );
      const detail = await getScopedExpenseDetail(scope, id);
      const found = detail.approvals.find((a) => a.id === recovered.result.approvalId);
      if (found) {
        return { detail, approval: found, replayed: true };
      }
    }

    // Distinguish concurrent role/slot removal (403) from version/slot race (409).
    const activeEligible = await db
      .prepare(
        `SELECT 1 AS ok
         FROM workspace_members wm
         INNER JOIN users u ON u.id = wm.user_id
         INNER JOIN approval_slots cur
           ON cur.workspace_id = wm.workspace_id
          AND cur.slot = ?
          AND (cur.primary_user_id = wm.user_id OR cur.backup_user_id = wm.user_id)
         WHERE wm.workspace_id = ?
           AND wm.user_id = ?
           AND wm.state = 'active'
           AND u.state = 'active'
           AND wm.role IN ('owner', 'manager', 'secretary')
         LIMIT 1`
      )
      .bind(targetSlot, scope.workspaceId, scope.userId)
      .first<{ ok: number }>();
    if (!activeEligible) {
      throw new DalError(403, "FORBIDDEN", scope.requestId);
    }
    throw error;
  }

  const updated = await getScopedExpenseDetail(scope, id);
  const createdApproval = updated.approvals.find((a) => a.id === approvalId);
  if (!createdApproval) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  return { detail: updated, approval: createdApproval, replayed: false };
}

// =============================================================================
// Reset Expense Revision (SEC27 owner reset / rejected -> draft)
// =============================================================================

export async function resetScopedExpenseRevision(
  scope: Scope,
  expenseId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{ detail: ExpenseDetailDto }> {
  await assertExpensesModuleAndRole(scope);
  const id = expenseId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, EXPENSE_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, new Set(["expectedVersion", "reason"]), scope.requestId);

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const reason = assertOptionalText(body.reason, 500, scope.requestId, "reason");
  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;

  const currentRow = await db
    .prepare(`${EXPENSE_SELECT_SQL} WHERE e.workspace_id = ? AND e.id = ? LIMIT 1`)
    .bind(scope.workspaceId, id)
    .first<RawExpenseRow>();

  if (!currentRow || currentRow.archived_at !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (
    currentRow.status !== "pending" &&
    currentRow.status !== "approved" &&
    currentRow.status !== "rejected"
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Only pending, approved, or rejected expenses can reset revision"
    );
  }

  // SEC27: Resetting a pending/approved expense requires Owner authority.
  const allowedRoles: readonly WorkspaceRole[] =
    currentRow.status === "rejected" ? EXPENSE_STAFF_ROLES : ["owner"];
  if (!allowedRoles.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (Number(currentRow.version) !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE expenses
           SET status = 'draft',
               revision = revision + 1,
               updated_at = ?,
               version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND status = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(allowedRoles)}`
        )
        .bind(
          nowMs,
          scope.workspaceId,
          id,
          currentRow.status,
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
        action: "expense.revision_reset",
        entityType: "expense",
        entityId: id,
        diff: {
          previousStatus: currentRow.status,
          previousRevision: Number(currentRow.revision),
          nextRevision: Number(currentRow.revision) + 1,
          reason,
        },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  const detail = await getScopedExpenseDetail(scope, id);
  return { detail };
}

// =============================================================================
// Mark Paid (SEC14, SEC19) — Atomic 2-distinct-approver + ready slip + slip_claims
// =============================================================================

export async function markScopedExpensePaid(
  scope: Scope,
  expenseId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ detail: ExpenseDetailDto; replayed: boolean }> {
  await assertExpensesModuleAndRole(scope);
  if (scope.workspaceKind !== "team") {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Personal workspace cannot mark dual-approval expenses paid"
    );
  }
  const id = expenseId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "status",
    "revision",
    "approvals",
    "approved",
    "paid",
    "version",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["expectedVersion", "slipFileId", "paidAt", "idempotencyKey"]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const bodySlipFileId = assertOptionalText(
    body.slipFileId,
    64,
    scope.requestId,
    "slipFileId"
  );
  const nowMs = meta?.nowMs ?? Date.now();

  let paidAt = nowMs;
  if (body.paidAt !== undefined && body.paidAt !== null) {
    if (
      typeof body.paidAt !== "number" ||
      !Number.isInteger(body.paidAt) ||
      body.paidAt <= 0
    ) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "paidAt must be a positive integer UTC timestamp in ms"
      );
    }
    paidAt = body.paidAt;
  }

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const opName = `expense.mark_paid.v1:${id}`;
  const canonicalPayload = { expectedVersion, slipFileId: bodySlipFileId, paidAt };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ expenseId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        await getScopedExpenseDetail(scope, id);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedExpenseDetail(scope, id);
      return { detail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const db = scope.bindings.db;
  const currentRow = await db
    .prepare(`${EXPENSE_SELECT_SQL} WHERE e.workspace_id = ? AND e.id = ? LIMIT 1`)
    .bind(scope.workspaceId, id)
    .first<RawExpenseRow>();

  if (!currentRow || currentRow.archived_at !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (currentRow.status !== "approved") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Expense must be approved with two distinct approvals before marking paid"
    );
  }
  if (Number(currentRow.version) !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  // SEC14: Cannot swap an already-attached approved slip during markPaid.
  if (
    currentRow.slip_file_id !== null &&
    bodySlipFileId !== null &&
    bodySlipFileId !== currentRow.slip_file_id
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Cannot replace an already-attached slip without editing and re-approving"
    );
  }

  const effectiveSlipFileId = currentRow.slip_file_id ?? bodySlipFileId;
  if (!effectiveSlipFileId) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "A ready expense slip file is required to mark paid"
    );
  }

  const slipFile = await assertReadyExpenseSlipFile(scope, effectiveSlipFileId);

  // SEC19 pre-check (also enforced atomically inside D1 batch below).
  const existingClaim = await db
    .prepare(
      `SELECT expense_id
       FROM slip_claims
       WHERE workspace_id = ? AND source_sha256 = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, slipFile.sourceSha256)
    .first<{ expense_id: string }>();

  if (existingClaim && existingClaim.expense_id !== id) {
    throw new DalError(
      409,
      "DUPLICATE_SLIP",
      scope.requestId,
      "Duplicate slip detected in this workspace"
    );
  }

  const statements: D1PreparedStatement[] = [
    // Atomic tenant-scoped slip_claims insert (same expense allowed; other expense fails guard below).
    db
      .prepare(
        `INSERT OR IGNORE INTO slip_claims (
           workspace_id, source_sha256, expense_id, file_id, created_at
         )
         SELECT ?, f.source_sha256, ?, f.id, ?
         FROM files f
         WHERE f.workspace_id = ?
           AND f.id = ?
           AND f.purpose = 'expense_slip'
           AND f.state = 'ready'`
      )
      .bind(scope.workspaceId, id, nowMs, scope.workspaceId, effectiveSlipFileId),
    buildInvariantGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      conditionSql: `EXISTS (
        SELECT 1
        FROM slip_claims sc
        INNER JOIN files f
          ON f.workspace_id = sc.workspace_id
         AND f.source_sha256 = sc.source_sha256
        WHERE sc.workspace_id = ?
          AND f.id = ?
          AND f.purpose = 'expense_slip'
          AND f.state = 'ready'
          AND sc.expense_id = ?
      )`,
      conditionBindings: [scope.workspaceId, effectiveSlipFileId, id],
      nowMs,
    }),
    db
      .prepare(
        `UPDATE expenses
         SET status = 'paid',
             slip_file_id = ?,
             paid_at = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND status = 'approved'
           AND version = ?
           AND archived_at IS NULL
           AND (slip_file_id IS NULL OR slip_file_id = ?)
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND kind = 'team' AND state = 'active')
           AND ${buildActiveMemberWithRolesSql(EXPENSE_STAFF_ROLES)}
           AND EXISTS (
             SELECT 1 FROM files f
             WHERE f.workspace_id = expenses.workspace_id
               AND f.id = ?
               AND f.purpose = 'expense_slip'
               AND f.state = 'ready'
           )
           AND (
             SELECT COUNT(DISTINCT ea.slot)
             FROM expense_approvals ea
             WHERE ea.workspace_id = expenses.workspace_id
               AND ea.expense_id = expenses.id
               AND ea.revision = expenses.revision
               AND ea.decision = 'approved'
           ) = 2
           AND (
             SELECT COUNT(DISTINCT ea.approver_id)
             FROM expense_approvals ea
             WHERE ea.workspace_id = expenses.workspace_id
               AND ea.expense_id = expenses.id
               AND ea.revision = expenses.revision
               AND ea.decision = 'approved'
               AND ea.approver_id != expenses.requester_id
           ) = 2`
      )
      .bind(
        effectiveSlipFileId,
        paidAt,
        nowMs,
        scope.workspaceId,
        id,
        expectedVersion,
        effectiveSlipFileId,
        scope.workspaceId,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        effectiveSlipFileId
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
         VALUES (
           ?, ?, 'outflow', 'expense', ?, ?,
           ?, 'THB', ?, ?, ?, ?,
           ?, ?,
           ?, ?, ?,
           NULL, NULL, ?, ?, ?, 1
         )
         ON CONFLICT(workspace_id, source_type, source_id) WHERE source_id IS NOT NULL DO UPDATE SET
           content_id = excluded.content_id,
           amount_satang = excluded.amount_satang,
           transaction_date = excluded.transaction_date,
           title = excluded.title,
           counterparty = excluded.counterparty,
           category = excluded.category,
           payer_stakeholder_id = excluded.payer_stakeholder_id,
           payer_name_snapshot = excluded.payer_name_snapshot,
           note = excluded.note,
           voided_at = NULL,
           void_reason = NULL,
           updated_at = excluded.updated_at,
           version = workspace_transactions.version + 1`
      )
      .bind(
        `tx-exp-${id}`,
        scope.workspaceId,
        id,
        currentRow.content_id,
        Number(currentRow.amount_satang),
        currentRow.expense_date ?? getBangkokDateOnly(paidAt),
        currentRow.payee.slice(0, 160),
        currentRow.payee.slice(0, 120),
        currentRow.category,
        currentRow.payer_stakeholder_id ?? null,
        currentRow.payer_name_snapshot
          ? currentRow.payer_name_snapshot.slice(0, 80)
          : null,
        currentRow.payer_stakeholder_id ? "unsettled" : "settled",
        currentRow.payer_stakeholder_id ? null : paidAt,
        currentRow.description ? currentRow.description.slice(0, 500) : null,
        scope.userId,
        nowMs,
        nowMs
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "expense.mark_paid",
      entityType: "expense",
      entityId: id,
      diff: {
        revision: Number(currentRow.revision),
        amountSatang: Number(currentRow.amount_satang),
        slipFileId: effectiveSlipFileId,
        paidAt,
      },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `expense.paid:${id}:r${Number(currentRow.revision)}`,
      eventType: "expense.paid",
      entityId: id,
      recipientUserId: currentRow.requester_id,
      payload: { expenseId: id, paidAt },
      nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: id,
        result: { expenseId: id },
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
      await resolveIdempotencyConflict<{ expenseId: string }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async () => {
          await getScopedExpenseDetail(scope, id);
        },
      });
      const detail = await getScopedExpenseDetail(scope, id);
      return { detail, replayed: true };
    }

    const collided = await db
      .prepare(
        `SELECT expense_id FROM slip_claims WHERE workspace_id = ? AND source_sha256 = ? LIMIT 1`
      )
      .bind(scope.workspaceId, slipFile.sourceSha256)
      .first<{ expense_id: string }>();
    if (collided && collided.expense_id !== id) {
      throw new DalError(
        409,
        "DUPLICATE_SLIP",
        scope.requestId,
        "Duplicate slip detected in this workspace"
      );
    }
    throw error;
  }

  const detail = await getScopedExpenseDetail(scope, id);
  return { detail, replayed: false };
}

// =============================================================================
// Void Expense (terminal, mandatory void_reason, preserves slip_claims SEC19)
// =============================================================================

export async function voidScopedExpense(
  scope: Scope,
  expenseId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ detail: ExpenseDetailDto; replayed: boolean }> {
  await assertExpensesModuleAndRole(scope);
  const id = expenseId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "status",
    "revision",
    "version",
    "paid",
    "approved",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["expectedVersion", "voidReason", "replacementOf", "idempotencyKey"]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const voidReason = assertRequiredText(
    body.voidReason,
    1000,
    scope.requestId,
    "voidReason"
  );
  const replacementOf = assertOptionalText(
    body.replacementOf,
    64,
    scope.requestId,
    "replacementOf"
  );
  if (replacementOf !== null && replacementOf === id) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Expense cannot reference itself as replacementOf"
    );
  }

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `expense.void.v1:${id}`;
  const canonicalPayload = { expectedVersion, voidReason, replacementOf };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ expenseId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        await getScopedExpenseDetail(scope, id);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedExpenseDetail(scope, id);
      return { detail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const db = scope.bindings.db;
  const currentRow = await db
    .prepare(`${EXPENSE_SELECT_SQL} WHERE e.workspace_id = ? AND e.id = ? LIMIT 1`)
    .bind(scope.workspaceId, id)
    .first<RawExpenseRow>();

  if (!currentRow || currentRow.archived_at !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (currentRow.status === "void") {
    throw new DalError(409, "CONFLICT", scope.requestId, "Expense is already void");
  }
  if (Number(currentRow.version) !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  if (replacementOf !== null) {
    const rep = await db
      .prepare(
        `SELECT id FROM expenses WHERE workspace_id = ? AND id = ? AND archived_at IS NULL LIMIT 1`
      )
      .bind(scope.workspaceId, replacementOf)
      .first<{ id: string }>();
    if (!rep) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid replacementOf");
    }
  }

  const repCheckSql =
    replacementOf !== null
      ? ` AND EXISTS (SELECT 1 FROM expenses r WHERE r.workspace_id = ? AND r.id = ? AND r.archived_at IS NULL)`
      : "";
  const repCheckBindings =
    replacementOf !== null ? [scope.workspaceId, replacementOf] : [];

  // Note: slip_claims row is intentionally preserved on void (SEC19).
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE expenses
         SET status = 'void',
             void_reason = ?,
             replacement_of = COALESCE(?, replacement_of),
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND status != 'void'
           AND version = ?
           AND archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(EXPENSE_STAFF_ROLES)}${repCheckSql}`
      )
      .bind(
        voidReason,
        replacementOf,
        nowMs,
        scope.workspaceId,
        id,
        expectedVersion,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        ...repCheckBindings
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
           AND source_type = 'expense'
           AND source_id = ?
           AND voided_at IS NULL`
      )
      .bind(
        nowMs,
        voidReason.slice(0, 300),
        nowMs,
        scope.workspaceId,
        id
      ),
    buildAuditEventStatement(scope, {
      action: "expense.void",
      entityType: "expense",
      entityId: id,
      diff: {
        previousStatus: currentRow.status,
        voidReason,
        replacementOf,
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
        resourceId: id,
        result: { expenseId: id },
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
      await resolveIdempotencyConflict<{ expenseId: string }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async () => {
          await getScopedExpenseDetail(scope, id);
        },
      });
      const detail = await getScopedExpenseDetail(scope, id);
      return { detail, replayed: true };
    }
    throw error;
  }

  const detail = await getScopedExpenseDetail(scope, id);
  return { detail, replayed: false };
}
