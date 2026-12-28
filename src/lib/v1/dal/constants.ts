export const V1_PLATFORMS = [
  "tiktok",
  "instagram",
  "youtube",
  "facebook",
  "x",
] as const;

export type V1Platform = (typeof V1_PLATFORMS)[number];

export const V1_THEMES = ["light", "dark", "system"] as const;
export type V1Theme = (typeof V1_THEMES)[number];

export const MODULE_KEYS = [
  "summary",
  "planner",
  "tasks",
  "calendar",
  "ideas",
  "jobs",
  "items",
  "expenses",
  "finance",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

export const TEMPLATE_MODULES = ["job", "content", "task"] as const;
export type TemplateModuleKey = (typeof TEMPLATE_MODULES)[number];

export const TEMPLATE_AUDIENCES = [
  "creator",
  "manager",
  "kol",
  "secretary",
] as const;
export type TemplateAudience = (typeof TEMPLATE_AUDIENCES)[number];

export const JOB_MODES = ["online", "offline"] as const;
export type JobMode = (typeof JOB_MODES)[number];

export const JOB_STATUSES = [
  "new",
  "needs_info",
  "accepted",
  "declined",
  "completed",
  "cancelled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_INQUIRY_STATUSES = ["none", "waiting", "resolved"] as const;
export type JobInquiryStatus = (typeof JOB_INQUIRY_STATUSES)[number];

export const JOB_SHIPPING_STATUSES = [
  "not_required",
  "pending",
  "shipped",
  "received",
] as const;
export type JobShippingStatus = (typeof JOB_SHIPPING_STATUSES)[number];

export const JOB_DELIVERY_STATUSES = [
  "not_started",
  "in_progress",
  "delivered",
] as const;
export type JobDeliveryStatus = (typeof JOB_DELIVERY_STATUSES)[number];

export const ITEM_STATUSES = [
  "available",
  "ordered",
  "received",
  "returned",
  "archived",
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const REVIEW_DECISIONS = ["approved", "changes_requested"] as const;
export type ReviewDecisionType = (typeof REVIEW_DECISIONS)[number];

export const EXPENSE_CATEGORIES = [
  "management",
  "item",
  "commission",
  "other",
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const EXPENSE_STATUSES = [
  "draft",
  "pending",
  "approved",
  "rejected",
  "paid",
  "void",
] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];

export const EXPENSE_APPROVAL_DECISIONS = ["approved", "rejected"] as const;
export type ExpenseApprovalDecision = (typeof EXPENSE_APPROVAL_DECISIONS)[number];

export const WITHHOLDING_BPS_VALUES = [0, 300] as const;
export type WithholdingBps = (typeof WITHHOLDING_BPS_VALUES)[number];

export const WITHHOLDING_BASES = ["fee", "fee_and_commission"] as const;
export type WithholdingBase = (typeof WITHHOLDING_BASES)[number];

export const DERIVED_FINANCE_STATUSES = [
  "unpaid",
  "partial",
  "received",
] as const;
export type DerivedFinanceStatus = (typeof DERIVED_FINANCE_STATUSES)[number];

export const TRANSACTION_DIRECTIONS = ["inflow", "outflow"] as const;
export type TransactionDirection = (typeof TRANSACTION_DIRECTIONS)[number];

export const TRANSACTION_SOURCE_TYPES = [
  "expense",
  "receipt",
  "manual",
] as const;
export type TransactionSourceType = (typeof TRANSACTION_SOURCE_TYPES)[number];

export const TRANSACTION_SETTLEMENT_STATUSES = [
  "unsettled",
  "settled",
] as const;
export type TransactionSettlementStatus =
  (typeof TRANSACTION_SETTLEMENT_STATUSES)[number];

export const TRANSACTION_SORTS = [
  "date_desc",
  "date_asc",
  "amount_desc",
  "amount_asc",
] as const;
export type TransactionSort = (typeof TRANSACTION_SORTS)[number];

export const CALENDAR_DATE_KINDS = [
  "accepted",
  "shoot",
  "edit",
  "publish",
] as const;
export type CalendarDateKind = (typeof CALENDAR_DATE_KINDS)[number];

export const MAX_MONEY_SATANG = 9_000_000_000_000;
