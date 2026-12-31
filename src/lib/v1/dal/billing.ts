import { randomUUID } from "node:crypto";
import {
  BILLING_PRICING_MODES,
  BILLING_VAT_MODES,
  computeDocumentTotals,
  DEFAULT_THAI_VAT_BPS,
  formatSatangDecimal,
  MAX_BILLING_VAT_BPS,
  MAX_BILLING_WHT_BPS,
  MAX_QTY_X1000,
  splitTotalsByShareBps,
  type BillingLineInput,
  type BillingPricingMode,
  type BillingVatMode,
  type ComputedInstallmentSplit,
} from "@/lib/v1/billing/money-tax";
import {
  generatePromptPayQr,
  normalizePromptPayProxy,
  PROMPTPAY_PROXY_TYPES,
  type PromptPayProxyType,
} from "@/lib/v1/billing/promptpay-qr";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import { MAX_MONEY_SATANG } from "@/lib/v1/dal/constants";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import { computeFinanceNumbers } from "@/lib/v1/dal/finances";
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
  assertOptionalEnumValue,
  assertOptionalText,
  assertRequiredText,
  assertValidOptionalDateOnly,
  getTodayBangkokDateOnly,
  isValidDateOnly,
} from "@/lib/v1/dal/validation";

export const BILLING_ENTITY_TYPES = ["individual", "juristic"] as const;
export type BillingEntityType = (typeof BILLING_ENTITY_TYPES)[number];

export const BILLING_VAT_STATUSES = [
  "not_registered",
  "registered",
  "exempt",
] as const;
export type BillingVatStatus = (typeof BILLING_VAT_STATUSES)[number];

export const BILLING_DOC_TYPES = ["QT", "RC"] as const;
export type BillingDocType = (typeof BILLING_DOC_TYPES)[number];

export const BILLING_QT_STATUSES = [
  "draft",
  "issued",
  "accepted",
  "partially_paid",
  "paid",
  "void",
  "expired",
] as const;
export type BillingQtStatus = (typeof BILLING_QT_STATUSES)[number];

export const BILLING_RC_STATUSES = ["draft", "issued", "void"] as const;
export type BillingRcStatus = (typeof BILLING_RC_STATUSES)[number];
export type BillingDocumentStatus = BillingQtStatus | BillingRcStatus;

export const BILLING_ITEM_SOURCE_TYPES = ["manual", "job", "content"] as const;
export type BillingItemSourceType = (typeof BILLING_ITEM_SOURCE_TYPES)[number];

export const BILLING_INSTALLMENT_STATUSES = [
  "planned",
  "receivable_created",
  "paid",
  "void",
] as const;
export type BillingInstallmentStatus =
  (typeof BILLING_INSTALLMENT_STATUSES)[number];

export const BILLING_WHT_CERT_STATUSES = [
  "not_required",
  "pending",
  "received",
] as const;
export type BillingWhtCertStatus = (typeof BILLING_WHT_CERT_STATUSES)[number];

export const BILLING_ARCHIVE_RENDER_STATES = [
  "none",
  "pending",
  "ready",
  "failed",
] as const;
export type BillingArchiveRenderState =
  (typeof BILLING_ARCHIVE_RENDER_STATES)[number];

export const BILLING_FILE_PURPOSES = [
  "billing_logo",
  "billing_signature",
  "billing_pdf_qt",
  "billing_pdf_rc",
  "wht_cert_50tawi",
] as const;
export type BillingFilePurpose = (typeof BILLING_FILE_PURPOSES)[number];

const BILLING_STAFF_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

const BILLING_PROFILE_WRITE_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
];

const PROMPTPAY_DISCLAIMER_TH =
  "QR นี้ใช้สำหรับโอนเงินเท่านั้น ไม่ใช่หลักฐานยืนยันการชำระเงิน";
const PROMPTPAY_DISCLAIMER_EN =
  "This QR code is for payment transfer only and is not proof of payment.";
const RC_NON_TAX_INVOICE_NOTICE_TH =
  "ใบเสร็จรับเงินฉบับนี้ไม่ใช่ใบกำกับภาษีตามมาตรา 86/4 แห่งประมวลรัษฎากร";

const DOC_TOP_LEVEL_FORBIDDEN_FIELDS = [
  "id",
  "docNo",
  "doc_no",
  "status",
  "subtotalSatang",
  "subtotal_satang",
  "taxableBaseSatang",
  "taxable_base_satang",
  "grossTotalSatang",
  "gross_total_satang",
  "netPayableSatang",
  "net_payable_satang",
  "issuerSnapshot",
  "issuer_snapshot_json",
  "clientSnapshot",
  "client_snapshot_json",
  "paymentSnapshot",
  "payment_snapshot_json",
  "issuedAt",
  "issued_at",
  "issuedBy",
  "issued_by",
  "acceptedAt",
  "accepted_at",
  "acceptedBy",
  "accepted_by",
  "voidedAt",
  "voided_at",
  "voidBy",
  "void_by",
  "version",
];

// =============================================================================
// Public DTOs
// =============================================================================

export interface BillingProfileDto {
  workspaceId: string;
  entityType: BillingEntityType;
  legalName: string;
  taxId13: string | null;
  branchCode: string;
  addressText: string;
  phone: string | null;
  email: string | null;
  vatStatus: BillingVatStatus;
  defaultVatBps: number;
  vatRateEffectiveUntil: string | null;
  promptpayProxyType: PromptPayProxyType | null;
  promptpayProxyValue: string | null;
  promptpayDisplayName: string | null;
  promptpayVerifiedAt: number | null;
  bankName: string | null;
  bankAccountNo: string | null;
  bankAccountName: string | null;
  logoFileId: string | null;
  signatureFileId: string | null;
  updatedBy: string;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface BillingClientDto {
  id: string;
  workspaceId: string;
  entityType: BillingEntityType;
  legalName: string;
  taxId13: string | null;
  branchCode: string;
  addressText: string | null;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  defaultWhtBps: number | null;
  archivedAt: number | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface BillingDocumentItemDto {
  id: string;
  documentId: string;
  sortOrder: number;
  sourceType: BillingItemSourceType;
  sourceId: string | null;
  description: string;
  qtyX1000: number;
  unitLabel: string;
  unitPriceSatang: number;
  discountSatang: number;
  lineTotalSatang: number;
  whtApplicable: boolean;
}

export interface BillingInstallmentDto {
  id: string;
  workspaceId: string;
  qtDocumentId: string;
  installmentNo: number;
  label: string;
  dueDate: string | null;
  baseAmountSatang: number;
  vatSatang: number;
  grossAmountSatang: number;
  whtSatang: number;
  netTransferSatang: number;
  financeId: string | null;
  financeReceiptId: string | null;
  rcDocumentId: string | null;
  rcDocumentStatus: BillingDocumentStatus | null;
  rcDocNo: string | null;
  status: BillingInstallmentStatus;
  actualReceivedSatang: number | null;
  actualWhtSatang: number | null;
  receivedDate: string | null;
  whtCertStatus: BillingWhtCertStatus;
  whtCertFileId: string | null;
  whtCertReceivedDate: string | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface BillingDocumentDto {
  id: string;
  workspaceId: string;
  docType: BillingDocType;
  issuerKey: string;
  seriesCode: string;
  fiscalYear: number;
  docNo: string | null;
  status: BillingDocumentStatus;
  clientId: string;
  clientLegalName: string;
  jobId: string | null;
  contentId: string | null;
  financeId: string | null;
  parentQtId: string | null;
  parentInstallmentId: string | null;
  voidOfId: string | null;
  issueDate: string;
  validUntilDate: string | null;
  currency: "THB";
  vatMode: BillingVatMode;
  vatBps: number;
  pricingMode: BillingPricingMode;
  whtBps: number;
  whtIncomeLabel: string | null;
  subtotalSatang: number;
  discountSatang: number;
  taxableBaseSatang: number;
  vatSatang: number;
  grossTotalSatang: number;
  whtSatang: number;
  netPayableSatang: number;
  issuerSnapshot: Record<string, unknown>;
  clientSnapshot: Record<string, unknown>;
  paymentSnapshot: Record<string, unknown>;
  termsSnapshot: string | null;
  mediaRightsSnapshot: string | null;
  revisionLimitSnapshot: string | null;
  templateVersion: string;
  archiveFileId: string | null;
  archiveRenderState: BillingArchiveRenderState;
  issuedAt: number | null;
  issuedBy: string | null;
  acceptedAt: number | null;
  acceptedBy: string | null;
  voidedAt: number | null;
  voidBy: string | null;
  voidReason: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface BillingDocumentDetailDto {
  document: BillingDocumentDto;
  items: BillingDocumentItemDto[];
  installments: BillingInstallmentDto[];
}

export interface InstallmentPromptPayQrDto {
  installmentId: string;
  qtDocumentId: string;
  qtDocNo: string;
  installmentNo: number;
  label: string;
  amountSatang: number;
  amountBaht: string;
  currency: "THB";
  proxyType: PromptPayProxyType;
  maskedProxy: string;
  verifiedRecipientName: string;
  promptpayVerifiedAt: number;
  qrVersion: number;
  qrSize: number;
  eccLevel: "M";
  payload: string;
  svg: string;
  disclaimerTh: string;
  disclaimerEn: string;
}

// =============================================================================
// Internal Row Shapes & Projection Helpers
// =============================================================================

interface RawBillingProfileRow {
  workspace_id: string;
  entity_type: BillingEntityType;
  legal_name: string;
  tax_id_13: string | null;
  branch_code: string;
  address_text: string;
  phone: string | null;
  email: string | null;
  vat_status: BillingVatStatus;
  default_vat_bps: number;
  vat_rate_effective_until: string | null;
  promptpay_proxy_type: PromptPayProxyType | null;
  promptpay_proxy_value: string | null;
  promptpay_display_name: string | null;
  promptpay_verified_at: number | null;
  bank_name: string | null;
  bank_account_no: string | null;
  bank_account_name: string | null;
  logo_file_id: string | null;
  signature_file_id: string | null;
  updated_by: string;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawBillingClientRow {
  id: string;
  workspace_id: string;
  entity_type: BillingEntityType;
  legal_name: string;
  tax_id_13: string | null;
  branch_code: string;
  address_text: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  default_wht_bps: number | null;
  archived_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawBillingDocumentRow {
  id: string;
  workspace_id: string;
  doc_type: BillingDocType;
  issuer_key: string;
  series_code: string;
  fiscal_year: number;
  doc_no: string | null;
  status: BillingDocumentStatus;
  client_id: string;
  client_legal_name: string;
  job_id: string | null;
  content_id: string | null;
  finance_id: string | null;
  parent_qt_id: string | null;
  parent_installment_id: string | null;
  void_of_id: string | null;
  issue_date: string;
  valid_until_date: string | null;
  currency: "THB";
  vat_mode: BillingVatMode;
  vat_bps: number;
  pricing_mode: BillingPricingMode;
  wht_bps: number;
  wht_income_label: string | null;
  subtotal_satang: number;
  discount_satang: number;
  taxable_base_satang: number;
  vat_satang: number;
  gross_total_satang: number;
  wht_satang: number;
  net_payable_satang: number;
  issuer_snapshot_json: string;
  client_snapshot_json: string;
  payment_snapshot_json: string;
  terms_snapshot: string | null;
  media_rights_snapshot: string | null;
  revision_limit_snapshot: string | null;
  template_version: string;
  archive_file_id: string | null;
  archive_render_state: BillingArchiveRenderState;
  issued_at: number | null;
  issued_by: string | null;
  accepted_at: number | null;
  accepted_by: string | null;
  voided_at: number | null;
  void_by: string | null;
  void_reason: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawBillingItemRow {
  id: string;
  document_id: string;
  sort_order: number;
  source_type: BillingItemSourceType;
  source_id: string | null;
  description: string;
  qty_x1000: number;
  unit_label: string;
  unit_price_satang: number;
  discount_satang: number;
  line_total_satang: number;
  wht_applicable: number;
}

interface RawBillingInstallmentRow {
  id: string;
  workspace_id: string;
  qt_document_id: string;
  installment_no: number;
  label: string;
  due_date: string | null;
  base_amount_satang: number;
  vat_satang: number;
  gross_amount_satang: number;
  wht_satang: number;
  net_transfer_satang: number;
  finance_id: string | null;
  finance_receipt_id: string | null;
  rc_document_id: string | null;
  rc_document_status: BillingDocumentStatus | null;
  rc_doc_no: string | null;
  status: BillingInstallmentStatus;
  actual_received_satang: number | null;
  actual_wht_satang: number | null;
  received_date: string | null;
  wht_cert_status: BillingWhtCertStatus;
  wht_cert_file_id: string | null;
  wht_cert_received_date: string | null;
  created_at: number;
  updated_at: number;
  version: number;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to empty object
  }
  return {};
}

function projectProfile(row: RawBillingProfileRow): BillingProfileDto {
  return {
    workspaceId: row.workspace_id,
    entityType: row.entity_type,
    legalName: row.legal_name,
    taxId13: row.tax_id_13,
    branchCode: row.branch_code,
    addressText: row.address_text,
    phone: row.phone,
    email: row.email,
    vatStatus: row.vat_status,
    defaultVatBps: Number(row.default_vat_bps),
    vatRateEffectiveUntil: row.vat_rate_effective_until,
    promptpayProxyType: row.promptpay_proxy_type,
    promptpayProxyValue: row.promptpay_proxy_value,
    promptpayDisplayName: row.promptpay_display_name,
    promptpayVerifiedAt:
      row.promptpay_verified_at !== null ? Number(row.promptpay_verified_at) : null,
    bankName: row.bank_name,
    bankAccountNo: row.bank_account_no,
    bankAccountName: row.bank_account_name,
    logoFileId: row.logo_file_id,
    signatureFileId: row.signature_file_id,
    updatedBy: row.updated_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

function projectClient(row: RawBillingClientRow): BillingClientDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    entityType: row.entity_type,
    legalName: row.legal_name,
    taxId13: row.tax_id_13,
    branchCode: row.branch_code,
    addressText: row.address_text,
    contactName: row.contact_name,
    contactEmail: row.contact_email,
    contactPhone: row.contact_phone,
    defaultWhtBps: row.default_wht_bps !== null ? Number(row.default_wht_bps) : null,
    archivedAt: row.archived_at !== null ? Number(row.archived_at) : null,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

function projectDocument(row: RawBillingDocumentRow): BillingDocumentDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    docType: row.doc_type,
    issuerKey: row.issuer_key,
    seriesCode: row.series_code,
    fiscalYear: Number(row.fiscal_year),
    docNo: row.doc_no,
    status: row.status,
    clientId: row.client_id,
    clientLegalName: row.client_legal_name,
    jobId: row.job_id,
    contentId: row.content_id,
    financeId: row.finance_id,
    parentQtId: row.parent_qt_id,
    parentInstallmentId: row.parent_installment_id ?? null,
    voidOfId: row.void_of_id,
    issueDate: row.issue_date,
    validUntilDate: row.valid_until_date,
    currency: row.currency,
    vatMode: row.vat_mode,
    vatBps: Number(row.vat_bps),
    pricingMode: row.pricing_mode,
    whtBps: Number(row.wht_bps),
    whtIncomeLabel: row.wht_income_label,
    subtotalSatang: Number(row.subtotal_satang),
    discountSatang: Number(row.discount_satang),
    taxableBaseSatang: Number(row.taxable_base_satang),
    vatSatang: Number(row.vat_satang),
    grossTotalSatang: Number(row.gross_total_satang),
    whtSatang: Number(row.wht_satang),
    netPayableSatang: Number(row.net_payable_satang),
    issuerSnapshot: parseJsonObjectSafe(row.issuer_snapshot_json),
    clientSnapshot: parseJsonObjectSafe(row.client_snapshot_json),
    paymentSnapshot: parseJsonObjectSafe(row.payment_snapshot_json),
    termsSnapshot: row.terms_snapshot,
    mediaRightsSnapshot: row.media_rights_snapshot,
    revisionLimitSnapshot: row.revision_limit_snapshot,
    templateVersion: row.template_version,
    archiveFileId: row.archive_file_id,
    archiveRenderState: row.archive_render_state,
    issuedAt: row.issued_at !== null ? Number(row.issued_at) : null,
    issuedBy: row.issued_by,
    acceptedAt: row.accepted_at !== null ? Number(row.accepted_at) : null,
    acceptedBy: row.accepted_by,
    voidedAt: row.voided_at !== null ? Number(row.voided_at) : null,
    voidBy: row.void_by,
    voidReason: row.void_reason,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

function projectItem(row: RawBillingItemRow): BillingDocumentItemDto {
  return {
    id: row.id,
    documentId: row.document_id,
    sortOrder: Number(row.sort_order),
    sourceType: row.source_type,
    sourceId: row.source_id,
    description: row.description,
    qtyX1000: Number(row.qty_x1000),
    unitLabel: row.unit_label,
    unitPriceSatang: Number(row.unit_price_satang),
    discountSatang: Number(row.discount_satang),
    lineTotalSatang: Number(row.line_total_satang),
    whtApplicable: Number(row.wht_applicable) === 1,
  };
}

function projectInstallment(row: RawBillingInstallmentRow): BillingInstallmentDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    qtDocumentId: row.qt_document_id,
    installmentNo: Number(row.installment_no),
    label: row.label,
    dueDate: row.due_date,
    baseAmountSatang: Number(row.base_amount_satang),
    vatSatang: Number(row.vat_satang),
    grossAmountSatang: Number(row.gross_amount_satang),
    whtSatang: Number(row.wht_satang),
    netTransferSatang: Number(row.net_transfer_satang),
    financeId: row.finance_id,
    financeReceiptId: row.finance_receipt_id,
    rcDocumentId: row.rc_document_id,
    rcDocumentStatus: row.rc_document_status ?? null,
    rcDocNo: row.rc_doc_no ?? null,
    status: row.status,
    actualReceivedSatang:
      row.actual_received_satang !== null ? Number(row.actual_received_satang) : null,
    actualWhtSatang:
      row.actual_wht_satang !== null ? Number(row.actual_wht_satang) : null,
    receivedDate: row.received_date,
    whtCertStatus: row.wht_cert_status,
    whtCertFileId: row.wht_cert_file_id,
    whtCertReceivedDate: row.wht_cert_received_date,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

// =============================================================================
// Shared Guards & Validators
// =============================================================================

async function assertBillingAccess(
  scope: Scope,
  allowedRoles: readonly WorkspaceRole[] = BILLING_STAFF_ROLES
): Promise<void> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "finance");

  let modRow: { enabled: number } | null;
  try {
    modRow = await scope.bindings.db
      .prepare(
        `SELECT enabled
         FROM workspace_modules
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
  if (!allowedRoles.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function assertOptionalTaxId13(raw: unknown, requestId: string): string | null {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    throw new DalError(422, "INVALID_INPUT", requestId, "taxId13 must be a string");
  }
  const digits = raw.replace(/[\s-]/g, "");
  if (!/^\d{13}$/.test(digits)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "taxId13 must be 13 digits");
  }
  return digits;
}

function assertBranchCode(raw: unknown, requestId: string): string {
  if (raw === null || raw === undefined || raw === "") {
    return "00000";
  }
  if (typeof raw !== "string") {
    throw new DalError(422, "INVALID_INPUT", requestId, "branchCode must be a string");
  }
  const trimmed = raw.trim();
  if (!/^\d{5}$/.test(trimmed)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "branchCode must be 5 digits");
  }
  return trimmed;
}

function assertBpsInRange(
  raw: unknown,
  maxBps: number,
  requestId: string,
  label: string
): number {
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > maxBps
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      `${label} must be an integer between 0 and ${maxBps}`
    );
  }
  return raw;
}

function assertNonNegativeSatang(
  raw: unknown,
  requestId: string,
  label: string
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
      `${label} must be an integer satang between 0 and ${MAX_MONEY_SATANG}`
    );
  }
  return raw;
}

function assertPositiveSatang(
  raw: unknown,
  requestId: string,
  label: string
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
      `${label} must be a positive integer satang`
    );
  }
  return raw;
}

function assertSeriesCode(raw: unknown, requestId: string): string {
  if (raw === null || raw === undefined || raw === "") {
    return "MAIN";
  }
  if (typeof raw !== "string") {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid seriesCode");
  }
  const upper = raw.trim().toUpperCase();
  if (!/^[A-Z0-9]{1,16}$/.test(upper)) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "seriesCode must be 1..16 uppercase alphanumeric characters"
    );
  }
  return upper;
}

function assertIssuerKey(raw: unknown, requestId: string): string {
  if (raw === null || raw === undefined || raw === "") {
    return "DEFAULT";
  }
  if (typeof raw !== "string") {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid issuerKey");
  }
  const upper = raw.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{1,32}$/.test(upper)) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "issuerKey must be 1..32 alphanumeric/dash/underscore characters"
    );
  }
  return upper;
}

async function assertReadyBillingFile(
  scope: Scope,
  fileId: string,
  expectedPurpose: BillingFilePurpose
): Promise<void> {
  let row: { id: string; purpose: string; state: string } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id, purpose, state
         FROM billing_files
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, fileId)
      .first<{ id: string; purpose: string; state: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (row.purpose !== expectedPurpose || row.state !== "ready") {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      `Billing file must be ready with purpose ${expectedPurpose}`
    );
  }
}

async function assertActiveClientInWorkspace(
  scope: Scope,
  clientId: string
): Promise<RawBillingClientRow> {
  let row: RawBillingClientRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT
           id, workspace_id, entity_type, legal_name, tax_id_13, branch_code,
           address_text, contact_name, contact_email, contact_phone,
           default_wht_bps, archived_at, created_by, created_at, updated_at, version
         FROM workspace_clients
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, clientId)
      .first<RawBillingClientRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (row.archived_at !== null) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Client is archived");
  }
  return row;
}

const BILLING_DOCUMENT_SELECT_SQL = `
  SELECT
    d.id, d.workspace_id, d.doc_type, d.issuer_key, d.series_code, d.fiscal_year,
    d.doc_no, d.status, d.client_id, c.legal_name AS client_legal_name,
    d.job_id, d.content_id, d.finance_id, d.parent_qt_id,
    (
      SELECT bi.id
      FROM billing_installments bi
      WHERE bi.workspace_id = d.workspace_id
        AND d.doc_type = 'RC'
        AND d.parent_qt_id IS NOT NULL
        AND (
          bi.rc_document_id = d.id
          OR (
            bi.qt_document_id = d.parent_qt_id
            AND d.finance_id IS NOT NULL
            AND bi.finance_id = d.finance_id
          )
        )
      ORDER BY CASE WHEN bi.rc_document_id = d.id THEN 0 ELSE 1 END, bi.installment_no ASC
      LIMIT 1
    ) AS parent_installment_id,
    d.void_of_id,
    d.issue_date, d.valid_until_date, d.currency,
    d.vat_mode, d.vat_bps, d.pricing_mode, d.wht_bps, d.wht_income_label,
    d.subtotal_satang, d.discount_satang, d.taxable_base_satang,
    d.vat_satang, d.gross_total_satang, d.wht_satang, d.net_payable_satang,
    d.issuer_snapshot_json, d.client_snapshot_json, d.payment_snapshot_json,
    d.terms_snapshot, d.media_rights_snapshot, d.revision_limit_snapshot,
    d.template_version, d.archive_file_id, d.archive_render_state,
    d.issued_at, d.issued_by, d.accepted_at, d.accepted_by,
    d.voided_at, d.void_by, d.void_reason,
    d.created_by, d.created_at, d.updated_at, d.version
  FROM billing_documents d
  INNER JOIN workspace_clients c
    ON c.workspace_id = d.workspace_id
   AND c.id = d.client_id
`;

// =============================================================================
// 1. Workspace Billing Profile (GET: staff, PUT: owner|manager only)
// =============================================================================

export async function getScopedBillingProfile(
  scope: Scope
): Promise<{ profile: BillingProfileDto | null }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);

  let row: RawBillingProfileRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT
           workspace_id, entity_type, legal_name, tax_id_13, branch_code,
           address_text, phone, email, vat_status, default_vat_bps,
           vat_rate_effective_until, promptpay_proxy_type, promptpay_proxy_value,
           promptpay_display_name, promptpay_verified_at,
           bank_name, bank_account_no, bank_account_name,
           logo_file_id, signature_file_id,
           updated_by, created_at, updated_at, version
         FROM workspace_billing_profiles
         WHERE workspace_id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId)
      .first<RawBillingProfileRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return { profile: row ? projectProfile(row) : null };
}

export async function upsertScopedBillingProfile(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ profile: BillingProfileDto; created: boolean; replayed: boolean }> {
  await assertBillingAccess(scope, BILLING_PROFILE_WRITE_ROLES);

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "promptpayVerifiedAt",
    "promptpay_verified_at",
    "updatedBy",
    "updated_by",
    "version",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "entityType",
      "legalName",
      "taxId13",
      "branchCode",
      "addressText",
      "phone",
      "email",
      "vatStatus",
      "defaultVatBps",
      "vatRateEffectiveUntil",
      "promptpayProxyType",
      "promptpayProxyValue",
      "promptpayDisplayName",
      "promptpayVerified",
      "bankName",
      "bankAccountNo",
      "bankAccountName",
      "logoFileId",
      "signatureFileId",
      "expectedVersion",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const entityType = assertEnumValue(
    body.entityType ?? "individual",
    BILLING_ENTITY_TYPES,
    scope.requestId,
    "entityType"
  );
  const legalName = assertRequiredText(
    body.legalName,
    200,
    scope.requestId,
    "legalName"
  );
  const taxId13 = assertOptionalTaxId13(body.taxId13, scope.requestId);
  const branchCode = assertBranchCode(body.branchCode, scope.requestId);
  const addressText = assertRequiredText(
    body.addressText,
    1000,
    scope.requestId,
    "addressText"
  );
  const phone = assertOptionalText(body.phone, 40, scope.requestId, "phone");
  const email = assertOptionalText(body.email, 160, scope.requestId, "email");
  const vatStatus = assertEnumValue(
    body.vatStatus ?? "not_registered",
    BILLING_VAT_STATUSES,
    scope.requestId,
    "vatStatus"
  );
  const defaultVatBps =
    body.defaultVatBps !== undefined
      ? assertBpsInRange(
          body.defaultVatBps,
          MAX_BILLING_VAT_BPS,
          scope.requestId,
          "defaultVatBps"
        )
      : DEFAULT_THAI_VAT_BPS;
  const vatRateEffectiveUntil = assertValidOptionalDateOnly(
    body.vatRateEffectiveUntil,
    scope.requestId,
    "vatRateEffectiveUntil"
  );

  const promptpayProxyType = assertOptionalEnumValue(
    body.promptpayProxyType,
    PROMPTPAY_PROXY_TYPES,
    scope.requestId,
    "promptpayProxyType"
  );
  const rawProxyValue = assertOptionalText(
    body.promptpayProxyValue,
    32,
    scope.requestId,
    "promptpayProxyValue"
  );
  if ((promptpayProxyType === null) !== (rawProxyValue === null)) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "promptpayProxyType and promptpayProxyValue must be provided together"
    );
  }
  let promptpayProxyValue: string | null = null;
  if (promptpayProxyType !== null && rawProxyValue !== null) {
    try {
      promptpayProxyValue = normalizePromptPayProxy(
        promptpayProxyType,
        rawProxyValue
      ).canonicalValue;
    } catch {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "Invalid PromptPay proxy value"
      );
    }
  }

  const promptpayDisplayName = assertOptionalText(
    body.promptpayDisplayName,
    160,
    scope.requestId,
    "promptpayDisplayName"
  );
  if (
    body.promptpayVerified !== undefined &&
    typeof body.promptpayVerified !== "boolean"
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "promptpayVerified must be a boolean"
    );
  }

  const bankName = assertOptionalText(body.bankName, 120, scope.requestId, "bankName");
  const bankAccountNo = assertOptionalText(
    body.bankAccountNo,
    40,
    scope.requestId,
    "bankAccountNo"
  );
  const bankAccountName = assertOptionalText(
    body.bankAccountName,
    160,
    scope.requestId,
    "bankAccountName"
  );
  const logoFileId = assertOptionalText(
    body.logoFileId,
    64,
    scope.requestId,
    "logoFileId"
  );
  const signatureFileId = assertOptionalText(
    body.signatureFileId,
    64,
    scope.requestId,
    "signatureFileId"
  );
  const expectedVersion =
    body.expectedVersion !== undefined
      ? assertExpectedVersion(body.expectedVersion, scope.requestId)
      : null;

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = "billing.profile.upsert.v1";
  const canonicalPayload = {
    entityType,
    legalName,
    taxId13,
    branchCode,
    addressText,
    phone,
    email,
    vatStatus,
    defaultVatBps,
    vatRateEffectiveUntil,
    promptpayProxyType,
    promptpayProxyValue,
    promptpayDisplayName,
    promptpayVerified: body.promptpayVerified ?? null,
    bankName,
    bankAccountNo,
    bankAccountName,
    logoFileId,
    signatureFileId,
    expectedVersion,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ created: boolean }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
    });
    if (replay.replayed) {
      const current = await getScopedBillingProfile(scope);
      if (!current.profile) {
        throw new DalError(404, "NOT_FOUND", scope.requestId);
      }
      return {
        profile: current.profile,
        created: replay.result.created,
        replayed: true,
      };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  if (logoFileId !== null) {
    await assertReadyBillingFile(scope, logoFileId, "billing_logo");
  }
  if (signatureFileId !== null) {
    await assertReadyBillingFile(scope, signatureFileId, "billing_signature");
  }

  const existing = (await getScopedBillingProfile(scope)).profile;
  if (existing && expectedVersion !== null && existing.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }
  if (!existing && expectedVersion !== null) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  // Determine promptpay_verified_at safely: any change to proxy/displayName resets verification
  // unless promptpayVerified === true is explicitly confirmed in this request.
  let nextVerifiedAt: number | null = null;
  const proxyUnchanged =
    existing !== null &&
    existing.promptpayProxyType === promptpayProxyType &&
    existing.promptpayProxyValue === promptpayProxyValue &&
    existing.promptpayDisplayName === promptpayDisplayName;

  if (body.promptpayVerified === true) {
    if (!promptpayProxyType || !promptpayProxyValue || !promptpayDisplayName) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "PromptPay verification requires proxyType, proxyValue, and displayName"
      );
    }
    nextVerifiedAt =
      proxyUnchanged && existing?.promptpayVerifiedAt
        ? existing.promptpayVerifiedAt
        : nowMs;
  } else if (body.promptpayVerified === false) {
    nextVerifiedAt = null;
  } else if (proxyUnchanged && existing) {
    nextVerifiedAt = existing.promptpayVerifiedAt;
  } else {
    nextVerifiedAt = null;
  }

  const db = scope.bindings.db;
  const created = existing === null;
  const statements: D1PreparedStatement[] = [];

  if (created) {
    statements.push(
      db
        .prepare(
          `INSERT INTO workspace_billing_profiles (
             workspace_id, entity_type, legal_name, tax_id_13, branch_code,
             address_text, phone, email, vat_status, default_vat_bps,
             vat_rate_effective_until, promptpay_proxy_type, promptpay_proxy_value,
             promptpay_display_name, promptpay_verified_at,
             bank_name, bank_account_no, bank_account_name,
             logo_file_id, signature_file_id,
             updated_by, created_at, updated_at, version
           )
           SELECT
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?,
             ?, ?, ?,
             ?, ?,
             ?, ?, ?, 1
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_PROFILE_WRITE_ROLES)}`
        )
        .bind(
          scope.workspaceId,
          entityType,
          legalName,
          taxId13,
          branchCode,
          addressText,
          phone,
          email,
          vatStatus,
          defaultVatBps,
          vatRateEffectiveUntil ?? "2027-09-30",
          promptpayProxyType,
          promptpayProxyValue,
          promptpayDisplayName,
          nextVerifiedAt,
          bankName,
          bankAccountNo,
          bankAccountName,
          logoFileId,
          signatureFileId,
          scope.userId,
          nowMs,
          nowMs,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        )
    );
  } else {
    statements.push(
      db
        .prepare(
          `UPDATE workspace_billing_profiles
           SET entity_type = ?,
               legal_name = ?,
               tax_id_13 = ?,
               branch_code = ?,
               address_text = ?,
               phone = ?,
               email = ?,
               vat_status = ?,
               default_vat_bps = ?,
               vat_rate_effective_until = ?,
               promptpay_proxy_type = ?,
               promptpay_proxy_value = ?,
               promptpay_display_name = ?,
               promptpay_verified_at = ?,
               bank_name = ?,
               bank_account_no = ?,
               bank_account_name = ?,
               logo_file_id = ?,
               signature_file_id = ?,
               updated_by = ?,
               updated_at = ?,
               version = version + 1
           WHERE workspace_id = ?
             AND version = ?
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_PROFILE_WRITE_ROLES)}`
        )
        .bind(
          entityType,
          legalName,
          taxId13,
          branchCode,
          addressText,
          phone,
          email,
          vatStatus,
          defaultVatBps,
          vatRateEffectiveUntil ?? existing.vatRateEffectiveUntil,
          promptpayProxyType,
          promptpayProxyValue,
          promptpayDisplayName,
          nextVerifiedAt,
          bankName,
          bankAccountNo,
          bankAccountName,
          logoFileId,
          signatureFileId,
          scope.userId,
          nowMs,
          scope.workspaceId,
          existing.version,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        )
    );
  }

  statements.push(
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: created ? "billing.profile_create" : "billing.profile_update",
      entityType: "billing_profile",
      entityId: scope.workspaceId,
      diff: {
        entityType,
        legalName,
        vatStatus,
        defaultVatBps,
        promptpayVerified: nextVerifiedAt !== null,
      },
      occurredAt: nowMs,
    })
  );

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: scope.workspaceId,
        result: { created },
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
      const recovered = await resolveIdempotencyConflict<{ created: boolean }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
        }
      );
      const latest = await getScopedBillingProfile(scope);
      if (!latest.profile) {
        throw new DalError(404, "NOT_FOUND", scope.requestId);
      }
      return {
        profile: latest.profile,
        created: recovered.result.created,
        replayed: true,
      };
    }
    throw error;
  }

  const saved = await getScopedBillingProfile(scope);
  if (!saved.profile) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  return { profile: saved.profile, created, replayed: false };
}

// =============================================================================
// 2. Workspace Clients CRUD (owner | manager | secretary)
// =============================================================================

export async function listScopedBillingClients(
  scope: Scope,
  query?: {
    search?: string;
    archived?: "active" | "archived" | "all";
    page?: number;
    limit?: number;
  }
): Promise<{
  items: BillingClientDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);

  const archived = query?.archived ?? "active";
  const page = query?.page ?? 1;
  const limit = query?.limit ?? DEFAULT_PAGE_SIZE;
  const offset = (page - 1) * limit;

  const whereClauses: string[] = ["workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  if (archived === "active") {
    whereClauses.push("archived_at IS NULL");
  } else if (archived === "archived") {
    whereClauses.push("archived_at IS NOT NULL");
  }

  const search = query?.search?.trim() ?? "";
  if (search.length > 0) {
    const pattern = `%${escapeLikePattern(search)}%`;
    whereClauses.push(
      "(legal_name LIKE ? ESCAPE '\\' OR COALESCE(contact_name, '') LIKE ? ESCAPE '\\' OR COALESCE(tax_id_13, '') LIKE ? ESCAPE '\\')"
    );
    bindings.push(pattern, pattern, pattern);
  }

  const whereSql = whereClauses.join(" AND ");
  const db = scope.bindings.db;

  try {
    const [countRow, rowsRes] = await Promise.all([
      db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM workspace_clients
           WHERE ${whereSql}`
        )
        .bind(...bindings)
        .first<{ total: number }>(),
      db
        .prepare(
          `SELECT
             id, workspace_id, entity_type, legal_name, tax_id_13, branch_code,
             address_text, contact_name, contact_email, contact_phone,
             default_wht_bps, archived_at, created_by, created_at, updated_at, version
           FROM workspace_clients
           WHERE ${whereSql}
           ORDER BY legal_name ASC, id ASC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, limit, offset)
        .all<RawBillingClientRow>(),
    ]);

    const total = Number(countRow?.total ?? 0);
    return {
      items: (rowsRes.results ?? []).map(projectClient),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function getScopedBillingClient(
  scope: Scope,
  clientId: string
): Promise<{ client: BillingClientDto }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = clientId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let row: RawBillingClientRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT
           id, workspace_id, entity_type, legal_name, tax_id_13, branch_code,
           address_text, contact_name, contact_email, contact_phone,
           default_wht_bps, archived_at, created_by, created_at, updated_at, version
         FROM workspace_clients
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawBillingClientRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  return { client: projectClient(row) };
}

export async function createScopedBillingClient(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ client: BillingClientDto; replayed: boolean }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "archivedAt",
    "archived_at",
    "version",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "entityType",
      "legalName",
      "taxId13",
      "branchCode",
      "addressText",
      "contactName",
      "contactEmail",
      "contactPhone",
      "defaultWhtBps",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const entityType = assertEnumValue(
    body.entityType ?? "juristic",
    BILLING_ENTITY_TYPES,
    scope.requestId,
    "entityType"
  );
  const legalName = assertRequiredText(
    body.legalName,
    200,
    scope.requestId,
    "legalName"
  );
  const taxId13 = assertOptionalTaxId13(body.taxId13, scope.requestId);
  const branchCode = assertBranchCode(body.branchCode, scope.requestId);
  const addressText = assertOptionalText(
    body.addressText,
    1000,
    scope.requestId,
    "addressText"
  );
  const contactName = assertOptionalText(
    body.contactName,
    160,
    scope.requestId,
    "contactName"
  );
  const contactEmail = assertOptionalText(
    body.contactEmail,
    160,
    scope.requestId,
    "contactEmail"
  );
  const contactPhone = assertOptionalText(
    body.contactPhone,
    40,
    scope.requestId,
    "contactPhone"
  );
  const defaultWhtBps =
    body.defaultWhtBps === null || body.defaultWhtBps === undefined
      ? null
      : assertBpsInRange(
          body.defaultWhtBps,
          MAX_BILLING_WHT_BPS,
          scope.requestId,
          "defaultWhtBps"
        );

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = "billing.client.create.v1";
  const canonicalPayload = {
    entityType,
    legalName,
    taxId13,
    branchCode,
    addressText,
    contactName,
    contactEmail,
    contactPhone,
    defaultWhtBps,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ clientId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedBillingClient(scope, resId);
      },
    });
    if (replay.replayed) {
      const found = await getScopedBillingClient(scope, replay.result.clientId);
      return { client: found.client, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const clientId = randomUUID();
  const db = scope.bindings.db;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO workspace_clients (
           id, workspace_id, entity_type, legal_name, tax_id_13, branch_code,
           address_text, contact_name, contact_email, contact_phone,
           default_wht_bps, archived_at, created_by, created_at, updated_at, version
         )
         SELECT
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, NULL, ?, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
      )
      .bind(
        clientId,
        scope.workspaceId,
        entityType,
        legalName,
        taxId13,
        branchCode,
        addressText,
        contactName,
        contactEmail,
        contactPhone,
        defaultWhtBps,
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
      action: "billing.client_create",
      entityType: "billing_client",
      entityId: clientId,
      diff: { entityType, legalName, defaultWhtBps },
      occurredAt: nowMs,
    }),
  ];

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: clientId,
        result: { clientId },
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
      const recovered = await resolveIdempotencyConflict<{ clientId: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resId) => {
            await getScopedBillingClient(scope, resId);
          },
        }
      );
      const found = await getScopedBillingClient(scope, recovered.result.clientId);
      return { client: found.client, replayed: true };
    }
    throw error;
  }

  const created = await getScopedBillingClient(scope, clientId);
  return { client: created.client, replayed: false };
}

export async function updateScopedBillingClient(
  scope: Scope,
  clientId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{ client: BillingClientDto }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = clientId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "archivedAt",
    "archived_at",
    "version",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "entityType",
      "legalName",
      "taxId13",
      "branchCode",
      "addressText",
      "contactName",
      "contactEmail",
      "contactPhone",
      "defaultWhtBps",
      "expectedVersion",
    ]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const current = (await getScopedBillingClient(scope, id)).client;
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (current.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const nextEntityType =
    body.entityType !== undefined
      ? assertEnumValue(
          body.entityType,
          BILLING_ENTITY_TYPES,
          scope.requestId,
          "entityType"
        )
      : current.entityType;
  const nextLegalName =
    body.legalName !== undefined
      ? assertRequiredText(body.legalName, 200, scope.requestId, "legalName")
      : current.legalName;
  const nextTaxId13 =
    body.taxId13 !== undefined
      ? assertOptionalTaxId13(body.taxId13, scope.requestId)
      : current.taxId13;
  const nextBranchCode =
    body.branchCode !== undefined
      ? assertBranchCode(body.branchCode, scope.requestId)
      : current.branchCode;
  const nextAddressText =
    body.addressText !== undefined
      ? assertOptionalText(body.addressText, 1000, scope.requestId, "addressText")
      : current.addressText;
  const nextContactName =
    body.contactName !== undefined
      ? assertOptionalText(body.contactName, 160, scope.requestId, "contactName")
      : current.contactName;
  const nextContactEmail =
    body.contactEmail !== undefined
      ? assertOptionalText(body.contactEmail, 160, scope.requestId, "contactEmail")
      : current.contactEmail;
  const nextContactPhone =
    body.contactPhone !== undefined
      ? assertOptionalText(body.contactPhone, 40, scope.requestId, "contactPhone")
      : current.contactPhone;
  const nextDefaultWhtBps =
    body.defaultWhtBps !== undefined
      ? body.defaultWhtBps === null
        ? null
        : assertBpsInRange(
            body.defaultWhtBps,
            MAX_BILLING_WHT_BPS,
            scope.requestId,
            "defaultWhtBps"
          )
      : current.defaultWhtBps;

  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE workspace_clients
           SET entity_type = ?,
               legal_name = ?,
               tax_id_13 = ?,
               branch_code = ?,
               address_text = ?,
               contact_name = ?,
               contact_email = ?,
               contact_phone = ?,
               default_wht_bps = ?,
               updated_at = ?,
               version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
        )
        .bind(
          nextEntityType,
          nextLegalName,
          nextTaxId13,
          nextBranchCode,
          nextAddressText,
          nextContactName,
          nextContactEmail,
          nextContactPhone,
          nextDefaultWhtBps,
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
        action: "billing.client_update",
        entityType: "billing_client",
        entityId: id,
        diff: {
          entityType: nextEntityType,
          legalName: nextLegalName,
          defaultWhtBps: nextDefaultWhtBps,
        },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return getScopedBillingClient(scope, id);
}

export async function archiveScopedBillingClient(
  scope: Scope,
  clientId: string,
  rawBody?: unknown,
  meta?: { nowMs?: number }
): Promise<{ client: BillingClientDto }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = clientId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let expectedVersion: number | null = null;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody !== "object" || Array.isArray(rawBody)) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId);
    }
    const body = rawBody as Record<string, unknown>;
    assertNoUnknownKeys(body, new Set(["expectedVersion"]), scope.requestId);
    if (body.expectedVersion !== undefined) {
      expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
    }
  }

  const current = (await getScopedBillingClient(scope, id)).client;
  if (current.archivedAt !== null) {
    return { client: current };
  }
  const versionToCheck = expectedVersion ?? current.version;
  if (current.version !== versionToCheck) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE workspace_clients
           SET archived_at = ?,
               updated_at = ?,
               version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
        )
        .bind(
          nowMs,
          nowMs,
          scope.workspaceId,
          id,
          versionToCheck,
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
        action: "billing.client_archive",
        entityType: "billing_client",
        entityId: id,
        diff: { archivedAt: nowMs },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return getScopedBillingClient(scope, id);
}

// =============================================================================
// 3. Billing Documents (List, Detail, Create Draft, Patch Draft)
// =============================================================================

interface ParsedDocumentItemInput {
  sourceType: BillingItemSourceType;
  sourceId: string | null;
  description: string;
  qtyX1000: number;
  unitLabel: string;
  unitPriceSatang: number;
  discountSatang: number;
  whtApplicable: boolean;
}

function parseDocumentItems(
  rawItems: unknown,
  requestId: string
): ParsedDocumentItemInput[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 200) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "items must be a non-empty array (1..200)"
    );
  }

  return rawItems.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new DalError(422, "INVALID_INPUT", requestId, `Invalid item at index ${idx}`);
    }
    const obj = entry as Record<string, unknown>;
    assertNoUnknownKeys(
      obj,
      new Set([
        "sourceType",
        "sourceId",
        "description",
        "qtyX1000",
        "unitLabel",
        "unitPriceSatang",
        "discountSatang",
        "whtApplicable",
      ]),
      requestId
    );
    const sourceType = assertEnumValue(
      obj.sourceType ?? "manual",
      BILLING_ITEM_SOURCE_TYPES,
      requestId,
      "sourceType"
    );
    const sourceId = assertOptionalText(obj.sourceId, 64, requestId, "sourceId");
    const description = assertRequiredText(
      obj.description,
      500,
      requestId,
      "description"
    );
    const qtyX1000 = obj.qtyX1000 ?? 1000;
    if (
      typeof qtyX1000 !== "number" ||
      !Number.isInteger(qtyX1000) ||
      qtyX1000 <= 0 ||
      qtyX1000 > MAX_QTY_X1000
    ) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid qtyX1000");
    }
    const unitLabel =
      assertOptionalText(obj.unitLabel, 40, requestId, "unitLabel") ?? "รายการ";
    const unitPriceSatang = assertNonNegativeSatang(
      obj.unitPriceSatang,
      requestId,
      "unitPriceSatang"
    );
    const discountSatang =
      obj.discountSatang !== undefined
        ? assertNonNegativeSatang(obj.discountSatang, requestId, "discountSatang")
        : 0;
    const whtApplicable =
      obj.whtApplicable === undefined
        ? true
        : typeof obj.whtApplicable === "boolean"
          ? obj.whtApplicable
          : (() => {
              throw new DalError(
                422,
                "INVALID_INPUT",
                requestId,
                "whtApplicable must be boolean"
              );
            })();

    return {
      sourceType,
      sourceId,
      description,
      qtyX1000,
      unitLabel,
      unitPriceSatang,
      discountSatang,
      whtApplicable,
    };
  });
}

function parseAndReconcileInstallments(
  rawInstallments: unknown,
  totals: {
    taxableBaseSatang: number;
    vatSatang: number;
    grossTotalSatang: number;
    whtSatang: number;
    netPayableSatang: number;
  },
  defaultDueDate: string | null,
  requestId: string
): ComputedInstallmentSplit[] {
  if (rawInstallments === undefined || rawInstallments === null) {
    return splitTotalsByShareBps(totals, [
      {
        label: "งวดเดียว (100%)",
        dueDate: defaultDueDate,
        shareBps: 10_000,
      },
    ]);
  }

  if (
    !Array.isArray(rawInstallments) ||
    rawInstallments.length === 0 ||
    rawInstallments.length > 24
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "installments must contain 1..24 entries"
    );
  }

  const first = rawInstallments[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid installment entry");
  }
  const usesShareBps = "shareBps" in (first as Record<string, unknown>);

  if (usesShareBps) {
    const splits = rawInstallments.map((entry, idx) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new DalError(
          422,
          "INVALID_INPUT",
          requestId,
          `Invalid installment at index ${idx}`
        );
      }
      const obj = entry as Record<string, unknown>;
      assertNoUnknownKeys(obj, new Set(["label", "dueDate", "shareBps"]), requestId);
      const label = assertRequiredText(obj.label, 160, requestId, "label");
      const dueDate = assertValidOptionalDateOnly(obj.dueDate, requestId, "dueDate");
      if (
        typeof obj.shareBps !== "number" ||
        !Number.isInteger(obj.shareBps) ||
        obj.shareBps <= 0 ||
        obj.shareBps > 10_000
      ) {
        throw new DalError(422, "INVALID_INPUT", requestId, "Invalid shareBps");
      }
      return { label, dueDate, shareBps: obj.shareBps };
    });

    try {
      return splitTotalsByShareBps(totals, splits);
    } catch (error) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        error instanceof Error ? error.message : "Invalid installment shares"
      );
    }
  }

  // Explicit satang installment entries
  const parsed: ComputedInstallmentSplit[] = [];
  let sumBase = 0;
  let sumVat = 0;
  let sumGross = 0;
  let sumWht = 0;
  let sumNet = 0;

  for (let i = 0; i < rawInstallments.length; i += 1) {
    const entry = rawInstallments[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        `Invalid installment at index ${i}`
      );
    }
    const obj = entry as Record<string, unknown>;
    assertNoUnknownKeys(
      obj,
      new Set([
        "label",
        "dueDate",
        "baseAmountSatang",
        "vatSatang",
        "grossAmountSatang",
        "whtSatang",
        "netTransferSatang",
      ]),
      requestId
    );
    const label = assertRequiredText(obj.label, 160, requestId, "label");
    const dueDate = assertValidOptionalDateOnly(obj.dueDate, requestId, "dueDate");
    const baseAmountSatang = assertNonNegativeSatang(
      obj.baseAmountSatang,
      requestId,
      "baseAmountSatang"
    );
    const vatSatang =
      obj.vatSatang !== undefined
        ? assertNonNegativeSatang(obj.vatSatang, requestId, "vatSatang")
        : 0;
    const expectedGross = baseAmountSatang + vatSatang;
    const grossAmountSatang =
      obj.grossAmountSatang !== undefined
        ? assertNonNegativeSatang(
            obj.grossAmountSatang,
            requestId,
            "grossAmountSatang"
          )
        : expectedGross;
    if (grossAmountSatang !== expectedGross) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        "Installment grossAmountSatang must equal baseAmountSatang + vatSatang"
      );
    }
    const whtSatang =
      obj.whtSatang !== undefined
        ? assertNonNegativeSatang(obj.whtSatang, requestId, "whtSatang")
        : 0;
    if (whtSatang > grossAmountSatang) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        "Installment whtSatang cannot exceed grossAmountSatang"
      );
    }
    const expectedNet = grossAmountSatang - whtSatang;
    const netTransferSatang =
      obj.netTransferSatang !== undefined
        ? assertNonNegativeSatang(
            obj.netTransferSatang,
            requestId,
            "netTransferSatang"
          )
        : expectedNet;
    if (netTransferSatang !== expectedNet) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        "Installment netTransferSatang must equal grossAmountSatang - whtSatang"
      );
    }

    sumBase += baseAmountSatang;
    sumVat += vatSatang;
    sumGross += grossAmountSatang;
    sumWht += whtSatang;
    sumNet += netTransferSatang;

    parsed.push({
      installmentNo: i + 1,
      label,
      dueDate,
      baseAmountSatang,
      vatSatang,
      grossAmountSatang,
      whtSatang,
      netTransferSatang,
    });
  }

  if (
    sumBase !== totals.taxableBaseSatang ||
    sumVat !== totals.vatSatang ||
    sumGross !== totals.grossTotalSatang ||
    sumWht !== totals.whtSatang ||
    sumNet !== totals.netPayableSatang
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "Installment totals must equal document totals"
    );
  }

  return parsed;
}

export async function listScopedBillingDocuments(
  scope: Scope,
  query?: {
    docType?: BillingDocType;
    status?: string;
    clientId?: string;
    jobId?: string;
    contentId?: string;
    search?: string;
    page?: number;
    limit?: number;
  }
): Promise<{
  items: BillingDocumentDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);

  const page = query?.page ?? 1;
  const limit = query?.limit ?? DEFAULT_PAGE_SIZE;
  const offset = (page - 1) * limit;

  const whereClauses: string[] = ["d.workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  if (query?.docType) {
    const dt = assertEnumValue(
      query.docType,
      BILLING_DOC_TYPES,
      scope.requestId,
      "docType"
    );
    whereClauses.push("d.doc_type = ?");
    bindings.push(dt);
  }
  if (query?.status) {
    const validStatuses: readonly string[] = [
      ...BILLING_QT_STATUSES,
      ...BILLING_RC_STATUSES,
    ];
    if (!validStatuses.includes(query.status)) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid status");
    }
    whereClauses.push("d.status = ?");
    bindings.push(query.status);
  }
  if (query?.clientId) {
    whereClauses.push("d.client_id = ?");
    bindings.push(query.clientId.trim());
  }
  if (query?.jobId) {
    whereClauses.push("d.job_id = ?");
    bindings.push(query.jobId.trim());
  }
  if (query?.contentId) {
    whereClauses.push("d.content_id = ?");
    bindings.push(query.contentId.trim());
  }
  const search = query?.search?.trim() ?? "";
  if (search.length > 0) {
    const pattern = `%${escapeLikePattern(search)}%`;
    whereClauses.push(
      "(COALESCE(d.doc_no, '') LIKE ? ESCAPE '\\' OR c.legal_name LIKE ? ESCAPE '\\')"
    );
    bindings.push(pattern, pattern);
  }

  const whereSql = whereClauses.join(" AND ");
  const db = scope.bindings.db;

  try {
    const [countRow, rowsRes] = await Promise.all([
      db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM billing_documents d
           INNER JOIN workspace_clients c
             ON c.workspace_id = d.workspace_id
            AND c.id = d.client_id
           WHERE ${whereSql}`
        )
        .bind(...bindings)
        .first<{ total: number }>(),
      db
        .prepare(
          `${BILLING_DOCUMENT_SELECT_SQL}
           WHERE ${whereSql}
           ORDER BY d.issue_date DESC, d.created_at DESC, d.id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, limit, offset)
        .all<RawBillingDocumentRow>(),
    ]);

    const total = Number(countRow?.total ?? 0);
    return {
      items: (rowsRes.results ?? []).map(projectDocument),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function getScopedBillingDocumentDetail(
  scope: Scope,
  documentId: string
): Promise<BillingDocumentDetailDto> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = documentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  let docRow: RawBillingDocumentRow | null;
  try {
    docRow = await db
      .prepare(
        `${BILLING_DOCUMENT_SELECT_SQL}
         WHERE d.workspace_id = ? AND d.id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawBillingDocumentRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!docRow) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  try {
    const [itemsRes, installmentsRes] = await Promise.all([
      db
        .prepare(
          `SELECT
             id, document_id, sort_order, source_type, source_id,
             description, qty_x1000, unit_label, unit_price_satang,
             discount_satang, line_total_satang, wht_applicable
           FROM billing_document_items
           WHERE workspace_id = ? AND document_id = ?
           ORDER BY sort_order ASC, id ASC`
        )
        .bind(scope.workspaceId, id)
        .all<RawBillingItemRow>(),
      db
        .prepare(
          `SELECT
             bi.id, bi.workspace_id, bi.qt_document_id, bi.installment_no, bi.label, bi.due_date,
             bi.base_amount_satang, bi.vat_satang, bi.gross_amount_satang, bi.wht_satang,
             bi.net_transfer_satang, bi.finance_id, bi.finance_receipt_id, bi.rc_document_id,
             rc.status AS rc_document_status, rc.doc_no AS rc_doc_no,
             bi.status, bi.actual_received_satang, bi.actual_wht_satang, bi.received_date,
             bi.wht_cert_status, bi.wht_cert_file_id, bi.wht_cert_received_date,
             bi.created_at, bi.updated_at, bi.version
           FROM billing_installments bi
           LEFT JOIN billing_documents rc
             ON rc.workspace_id = bi.workspace_id
            AND rc.id = bi.rc_document_id
           WHERE bi.workspace_id = ? AND bi.qt_document_id = ?
           ORDER BY bi.installment_no ASC, bi.id ASC`
        )
        .bind(scope.workspaceId, id)
        .all<RawBillingInstallmentRow>(),
    ]);

    return {
      document: projectDocument(docRow),
      items: (itemsRes.results ?? []).map(projectItem),
      installments: (installmentsRes.results ?? []).map(projectInstallment),
    };
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export async function createScopedBillingDocument(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ detail: BillingDocumentDetailDto; replayed: boolean }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, DOC_TOP_LEVEL_FORBIDDEN_FIELDS);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "docType",
      "issuerKey",
      "seriesCode",
      "clientId",
      "jobId",
      "contentId",
      "financeId",
      "parentQtId",
      "voidOfId",
      "issueDate",
      "validUntilDate",
      "vatMode",
      "vatBps",
      "pricingMode",
      "whtBps",
      "whtIncomeLabel",
      "discountSatang",
      "termsSnapshot",
      "mediaRightsSnapshot",
      "revisionLimitSnapshot",
      "templateVersion",
      "items",
      "installments",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const docType = assertEnumValue(
    body.docType ?? "QT",
    BILLING_DOC_TYPES,
    scope.requestId,
    "docType"
  );
  const issuerKey = assertIssuerKey(body.issuerKey, scope.requestId);
  const seriesCode = assertSeriesCode(body.seriesCode, scope.requestId);
  const clientId = assertRequiredText(body.clientId, 64, scope.requestId, "clientId");
  const jobId = assertOptionalText(body.jobId, 64, scope.requestId, "jobId");
  const contentId = assertOptionalText(body.contentId, 64, scope.requestId, "contentId");
  const financeId = assertOptionalText(body.financeId, 64, scope.requestId, "financeId");
  const parentQtId = assertOptionalText(body.parentQtId, 64, scope.requestId, "parentQtId");
  const voidOfId = assertOptionalText(body.voidOfId, 64, scope.requestId, "voidOfId");

  const issueDate =
    body.issueDate !== undefined
      ? assertValidOptionalDateOnly(body.issueDate, scope.requestId, "issueDate") ??
        getTodayBangkokDateOnly()
      : getTodayBangkokDateOnly();
  const fiscalYear = Number(issueDate.slice(0, 4));
  const validUntilDate = assertValidOptionalDateOnly(
    body.validUntilDate,
    scope.requestId,
    "validUntilDate"
  );

  const vatMode = assertEnumValue(
    body.vatMode ?? "none",
    BILLING_VAT_MODES,
    scope.requestId,
    "vatMode"
  );
  const rawVatBps =
    body.vatBps !== undefined
      ? assertBpsInRange(body.vatBps, MAX_BILLING_VAT_BPS, scope.requestId, "vatBps")
      : vatMode === "exclusive" || vatMode === "inclusive"
        ? DEFAULT_THAI_VAT_BPS
        : 0;
  const pricingMode = assertEnumValue(
    body.pricingMode ?? "gross",
    BILLING_PRICING_MODES,
    scope.requestId,
    "pricingMode"
  );
  const whtBps =
    body.whtBps !== undefined
      ? assertBpsInRange(body.whtBps, MAX_BILLING_WHT_BPS, scope.requestId, "whtBps")
      : 0;
  const whtIncomeLabel = assertOptionalText(
    body.whtIncomeLabel,
    160,
    scope.requestId,
    "whtIncomeLabel"
  );
  const discountSatang =
    body.discountSatang !== undefined
      ? assertNonNegativeSatang(body.discountSatang, scope.requestId, "discountSatang")
      : 0;
  const termsSnapshot = assertOptionalText(
    body.termsSnapshot,
    4000,
    scope.requestId,
    "termsSnapshot"
  );
  const mediaRightsSnapshot = assertOptionalText(
    body.mediaRightsSnapshot,
    2000,
    scope.requestId,
    "mediaRightsSnapshot"
  );
  const revisionLimitSnapshot = assertOptionalText(
    body.revisionLimitSnapshot,
    500,
    scope.requestId,
    "revisionLimitSnapshot"
  );
  const templateVersion =
    assertOptionalText(body.templateVersion, 32, scope.requestId, "templateVersion") ??
    "v1";

  const parsedItems = parseDocumentItems(body.items, scope.requestId);
  let totals;
  try {
    const lineInputs: BillingLineInput[] = parsedItems.map((it) => ({
      qtyX1000: it.qtyX1000,
      unitPriceSatang: it.unitPriceSatang,
      discountSatang: it.discountSatang,
      whtApplicable: it.whtApplicable,
    }));
    totals = computeDocumentTotals({
      items: lineInputs,
      documentDiscountSatang: discountSatang,
      vatMode,
      vatBps: rawVatBps,
      pricingMode,
      whtBps,
    });
  } catch (error) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      error instanceof Error ? error.message : "Invalid document totals"
    );
  }

  const installments =
    docType === "QT"
      ? parseAndReconcileInstallments(
          body.installments,
          totals,
          validUntilDate ?? issueDate,
          scope.requestId
        )
      : [];

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = "billing.document.create.v1";
  const canonicalPayload = {
    docType,
    issuerKey,
    seriesCode,
    clientId,
    jobId,
    contentId,
    financeId,
    parentQtId,
    voidOfId,
    issueDate,
    validUntilDate,
    vatMode,
    vatBps: totals.effectiveVatBps,
    pricingMode,
    whtBps,
    whtIncomeLabel,
    discountSatang,
    termsSnapshot,
    mediaRightsSnapshot,
    revisionLimitSnapshot,
    templateVersion,
    items: parsedItems,
    installments,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ documentId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedBillingDocumentDetail(scope, resId);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedBillingDocumentDetail(
        scope,
        replay.result.documentId
      );
      return { detail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  // Verify tenant-scoped parents before batch
  await assertActiveClientInWorkspace(scope, clientId);
  if (jobId !== null) {
    await assertActiveParentInWorkspace(scope, "jobs", jobId);
  }
  if (contentId !== null) {
    await assertActiveParentInWorkspace(scope, "content_items", contentId);
  }
  if (financeId !== null) {
    await assertActiveParentInWorkspace(scope, "finances", financeId);
  }
  if (parentQtId !== null) {
    const parentQt = await getScopedBillingDocumentDetail(scope, parentQtId);
    if (parentQt.document.docType !== "QT") {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "parentQtId must reference a QT");
    }
  }
  if (voidOfId !== null) {
    const voidTarget = await getScopedBillingDocumentDetail(scope, voidOfId);
    if (
      voidTarget.document.docType !== docType ||
      voidTarget.document.status !== "void"
    ) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "voidOfId must reference a voided document of the same type"
      );
    }
  }

  const documentId = randomUUID();
  const db = scope.bindings.db;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO billing_documents (
           id, workspace_id, doc_type, issuer_key, series_code, fiscal_year,
           doc_no, status, client_id, job_id, content_id, finance_id,
           parent_qt_id, void_of_id, issue_date, valid_until_date, currency,
           vat_mode, vat_bps, pricing_mode, wht_bps, wht_income_label,
           subtotal_satang, discount_satang, taxable_base_satang,
           vat_satang, gross_total_satang, wht_satang, net_payable_satang,
           issuer_snapshot_json, client_snapshot_json, payment_snapshot_json,
           terms_snapshot, media_rights_snapshot, revision_limit_snapshot,
           template_version, archive_file_id, archive_render_state,
           issued_at, issued_by, accepted_at, accepted_by,
           voided_at, void_by, void_reason,
           created_by, created_at, updated_at, version
         )
         SELECT
           ?, ?, ?, ?, ?, ?,
           NULL, 'draft', ?, ?, ?, ?,
           ?, ?, ?, ?, 'THB',
           ?, ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?,
           '{}', '{}', '{}',
           ?, ?, ?,
           ?, NULL, 'none',
           NULL, NULL, NULL, NULL,
           NULL, NULL, NULL,
           ?, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}
           AND EXISTS (
             SELECT 1 FROM workspace_clients c
             WHERE c.workspace_id = ? AND c.id = ? AND c.archived_at IS NULL
           )`
      )
      .bind(
        documentId,
        scope.workspaceId,
        docType,
        issuerKey,
        seriesCode,
        fiscalYear,
        clientId,
        jobId,
        contentId,
        financeId,
        parentQtId,
        voidOfId,
        issueDate,
        validUntilDate,
        vatMode,
        totals.effectiveVatBps,
        pricingMode,
        whtBps,
        whtIncomeLabel,
        totals.subtotalSatang,
        totals.discountSatang,
        totals.taxableBaseSatang,
        totals.vatSatang,
        totals.grossTotalSatang,
        totals.whtSatang,
        totals.netPayableSatang,
        termsSnapshot,
        mediaRightsSnapshot,
        revisionLimitSnapshot,
        templateVersion,
        scope.userId,
        nowMs,
        nowMs,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        scope.workspaceId,
        clientId
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
  ];

  for (let i = 0; i < parsedItems.length; i += 1) {
    const item = parsedItems[i];
    const computedLine = totals.lines[i];
    statements.push(
      db
        .prepare(
          `INSERT INTO billing_document_items (
             id, workspace_id, document_id, sort_order, source_type, source_id,
             description, qty_x1000, unit_label, unit_price_satang,
             discount_satang, line_total_satang, wht_applicable
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          randomUUID(),
          scope.workspaceId,
          documentId,
          i,
          item.sourceType,
          item.sourceId,
          item.description,
          item.qtyX1000,
          item.unitLabel,
          item.unitPriceSatang,
          computedLine.discountSatang,
          computedLine.lineTotalSatang,
          item.whtApplicable ? 1 : 0
        )
    );
  }

  for (const inst of installments) {
    const whtCertStatus: BillingWhtCertStatus =
      inst.whtSatang > 0 ? "pending" : "not_required";
    statements.push(
      db
        .prepare(
          `INSERT INTO billing_installments (
             id, workspace_id, qt_document_id, installment_no, label, due_date,
             base_amount_satang, vat_satang, gross_amount_satang, wht_satang,
             net_transfer_satang, finance_id, finance_receipt_id, rc_document_id,
             status, actual_received_satang, actual_wht_satang, received_date,
             wht_cert_status, wht_cert_file_id, wht_cert_received_date,
             created_at, updated_at, version
           ) VALUES (
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, NULL, NULL, NULL,
             'planned', NULL, NULL, NULL,
             ?, NULL, NULL,
             ?, ?, 1
           )`
        )
        .bind(
          randomUUID(),
          scope.workspaceId,
          documentId,
          inst.installmentNo,
          inst.label,
          inst.dueDate,
          inst.baseAmountSatang,
          inst.vatSatang,
          inst.grossAmountSatang,
          inst.whtSatang,
          inst.netTransferSatang,
          whtCertStatus,
          nowMs,
          nowMs
        )
    );
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "billing.document_create",
      entityType: "billing_document",
      entityId: documentId,
      diff: {
        docType,
        clientId,
        vatMode,
        pricingMode,
        whtBps,
        netPayableSatang: totals.netPayableSatang,
        itemCount: parsedItems.length,
        installmentCount: installments.length,
      },
      occurredAt: nowMs,
    })
  );

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: documentId,
        result: { documentId },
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
      const recovered = await resolveIdempotencyConflict<{ documentId: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resId) => {
            await getScopedBillingDocumentDetail(scope, resId);
          },
        }
      );
      const detail = await getScopedBillingDocumentDetail(
        scope,
        recovered.result.documentId
      );
      return { detail, replayed: true };
    }
    throw error;
  }

  const detail = await getScopedBillingDocumentDetail(scope, documentId);
  return { detail, replayed: false };
}

export async function updateScopedBillingDocumentDraft(
  scope: Scope,
  documentId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{ detail: BillingDocumentDetailDto }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = documentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    ...DOC_TOP_LEVEL_FORBIDDEN_FIELDS,
    "docType",
    "doc_type",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "issuerKey",
      "seriesCode",
      "clientId",
      "jobId",
      "contentId",
      "financeId",
      "issueDate",
      "validUntilDate",
      "vatMode",
      "vatBps",
      "pricingMode",
      "whtBps",
      "whtIncomeLabel",
      "discountSatang",
      "termsSnapshot",
      "mediaRightsSnapshot",
      "revisionLimitSnapshot",
      "templateVersion",
      "items",
      "installments",
      "expectedVersion",
    ]),
    scope.requestId
  );

  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);
  const current = await getScopedBillingDocumentDetail(scope, id);
  const doc = current.document;

  if (doc.status !== "draft") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Only draft billing documents can be edited"
    );
  }
  if (doc.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const nextIssuerKey =
    body.issuerKey !== undefined
      ? assertIssuerKey(body.issuerKey, scope.requestId)
      : doc.issuerKey;
  const nextSeriesCode =
    body.seriesCode !== undefined
      ? assertSeriesCode(body.seriesCode, scope.requestId)
      : doc.seriesCode;
  const nextClientId =
    body.clientId !== undefined
      ? assertRequiredText(body.clientId, 64, scope.requestId, "clientId")
      : doc.clientId;
  const nextJobId =
    body.jobId !== undefined
      ? assertOptionalText(body.jobId, 64, scope.requestId, "jobId")
      : doc.jobId;
  const nextContentId =
    body.contentId !== undefined
      ? assertOptionalText(body.contentId, 64, scope.requestId, "contentId")
      : doc.contentId;
  const nextFinanceId =
    body.financeId !== undefined
      ? assertOptionalText(body.financeId, 64, scope.requestId, "financeId")
      : doc.financeId;
  const nextIssueDate =
    body.issueDate !== undefined
      ? assertValidOptionalDateOnly(body.issueDate, scope.requestId, "issueDate") ??
        doc.issueDate
      : doc.issueDate;
  const nextFiscalYear = Number(nextIssueDate.slice(0, 4));
  const nextValidUntilDate =
    body.validUntilDate !== undefined
      ? assertValidOptionalDateOnly(
          body.validUntilDate,
          scope.requestId,
          "validUntilDate"
        )
      : doc.validUntilDate;
  const nextVatMode =
    body.vatMode !== undefined
      ? assertEnumValue(body.vatMode, BILLING_VAT_MODES, scope.requestId, "vatMode")
      : doc.vatMode;
  const nextRawVatBps =
    body.vatBps !== undefined
      ? assertBpsInRange(body.vatBps, MAX_BILLING_VAT_BPS, scope.requestId, "vatBps")
      : doc.vatBps;
  const nextPricingMode =
    body.pricingMode !== undefined
      ? assertEnumValue(
          body.pricingMode,
          BILLING_PRICING_MODES,
          scope.requestId,
          "pricingMode"
        )
      : doc.pricingMode;
  const nextWhtBps =
    body.whtBps !== undefined
      ? assertBpsInRange(body.whtBps, MAX_BILLING_WHT_BPS, scope.requestId, "whtBps")
      : doc.whtBps;
  const nextWhtIncomeLabel =
    body.whtIncomeLabel !== undefined
      ? assertOptionalText(body.whtIncomeLabel, 160, scope.requestId, "whtIncomeLabel")
      : doc.whtIncomeLabel;
  const nextDiscountSatang =
    body.discountSatang !== undefined
      ? assertNonNegativeSatang(body.discountSatang, scope.requestId, "discountSatang")
      : doc.discountSatang;
  const nextTermsSnapshot =
    body.termsSnapshot !== undefined
      ? assertOptionalText(body.termsSnapshot, 4000, scope.requestId, "termsSnapshot")
      : doc.termsSnapshot;
  const nextMediaRightsSnapshot =
    body.mediaRightsSnapshot !== undefined
      ? assertOptionalText(
          body.mediaRightsSnapshot,
          2000,
          scope.requestId,
          "mediaRightsSnapshot"
        )
      : doc.mediaRightsSnapshot;
  const nextRevisionLimitSnapshot =
    body.revisionLimitSnapshot !== undefined
      ? assertOptionalText(
          body.revisionLimitSnapshot,
          500,
          scope.requestId,
          "revisionLimitSnapshot"
        )
      : doc.revisionLimitSnapshot;
  const nextTemplateVersion =
    body.templateVersion !== undefined
      ? assertOptionalText(body.templateVersion, 32, scope.requestId, "templateVersion") ??
        doc.templateVersion
      : doc.templateVersion;

  const parsedItems: ParsedDocumentItemInput[] =
    body.items !== undefined
      ? parseDocumentItems(body.items, scope.requestId)
      : current.items.map((it) => ({
          sourceType: it.sourceType,
          sourceId: it.sourceId,
          description: it.description,
          qtyX1000: it.qtyX1000,
          unitLabel: it.unitLabel,
          unitPriceSatang: it.unitPriceSatang,
          discountSatang: it.discountSatang,
          whtApplicable: it.whtApplicable,
        }));

  let totals;
  try {
    totals = computeDocumentTotals({
      items: parsedItems.map((it) => ({
        qtyX1000: it.qtyX1000,
        unitPriceSatang: it.unitPriceSatang,
        discountSatang: it.discountSatang,
        whtApplicable: it.whtApplicable,
      })),
      documentDiscountSatang: nextDiscountSatang,
      vatMode: nextVatMode,
      vatBps: nextRawVatBps,
      pricingMode: nextPricingMode,
      whtBps: nextWhtBps,
    });
  } catch (error) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      error instanceof Error ? error.message : "Invalid document totals"
    );
  }

  let nextInstallments: ComputedInstallmentSplit[] | null = null;
  if (doc.docType === "QT") {
    const totalsChanged =
      totals.taxableBaseSatang !== doc.taxableBaseSatang ||
      totals.vatSatang !== doc.vatSatang ||
      totals.whtSatang !== doc.whtSatang ||
      totals.netPayableSatang !== doc.netPayableSatang;

    if (body.installments !== undefined) {
      nextInstallments = parseAndReconcileInstallments(
        body.installments,
        totals,
        nextValidUntilDate ?? nextIssueDate,
        scope.requestId
      );
    } else if (totalsChanged) {
      // Re-normalize a single-installment draft automatically; multi-installment drafts
      // require explicit installments when totals change so shares never drift silently.
      if (current.installments.length <= 1) {
        nextInstallments = parseAndReconcileInstallments(
          undefined,
          totals,
          current.installments[0]?.dueDate ?? nextValidUntilDate ?? nextIssueDate,
          scope.requestId
        );
      } else {
        throw new DalError(
          422,
          "INVALID_INPUT",
          scope.requestId,
          "installments must be supplied when changing totals on a multi-installment draft"
        );
      }
    }
  }

  if (nextClientId !== doc.clientId) {
    await assertActiveClientInWorkspace(scope, nextClientId);
  }
  if (nextJobId !== null && nextJobId !== doc.jobId) {
    await assertActiveParentInWorkspace(scope, "jobs", nextJobId);
  }
  if (nextContentId !== null && nextContentId !== doc.contentId) {
    await assertActiveParentInWorkspace(scope, "content_items", nextContentId);
  }
  if (nextFinanceId !== null && nextFinanceId !== doc.financeId) {
    await assertActiveParentInWorkspace(scope, "finances", nextFinanceId);
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE billing_documents
         SET issuer_key = ?,
             series_code = ?,
             fiscal_year = ?,
             client_id = ?,
             job_id = ?,
             content_id = ?,
             finance_id = ?,
             issue_date = ?,
             valid_until_date = ?,
             vat_mode = ?,
             vat_bps = ?,
             pricing_mode = ?,
             wht_bps = ?,
             wht_income_label = ?,
             subtotal_satang = ?,
             discount_satang = ?,
             taxable_base_satang = ?,
             vat_satang = ?,
             gross_total_satang = ?,
             wht_satang = ?,
             net_payable_satang = ?,
             terms_snapshot = ?,
             media_rights_snapshot = ?,
             revision_limit_snapshot = ?,
             template_version = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND status = 'draft'
           AND version = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
      )
      .bind(
        nextIssuerKey,
        nextSeriesCode,
        nextFiscalYear,
        nextClientId,
        nextJobId,
        nextContentId,
        nextFinanceId,
        nextIssueDate,
        nextValidUntilDate,
        nextVatMode,
        totals.effectiveVatBps,
        nextPricingMode,
        nextWhtBps,
        nextWhtIncomeLabel,
        totals.subtotalSatang,
        totals.discountSatang,
        totals.taxableBaseSatang,
        totals.vatSatang,
        totals.grossTotalSatang,
        totals.whtSatang,
        totals.netPayableSatang,
        nextTermsSnapshot,
        nextMediaRightsSnapshot,
        nextRevisionLimitSnapshot,
        nextTemplateVersion,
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
  ];

  if (body.items !== undefined) {
    statements.push(
      db
        .prepare(
          `DELETE FROM billing_document_items
           WHERE workspace_id = ? AND document_id = ?`
        )
        .bind(scope.workspaceId, id)
    );
    for (let i = 0; i < parsedItems.length; i += 1) {
      const item = parsedItems[i];
      const computedLine = totals.lines[i];
      statements.push(
        db
          .prepare(
            `INSERT INTO billing_document_items (
               id, workspace_id, document_id, sort_order, source_type, source_id,
               description, qty_x1000, unit_label, unit_price_satang,
               discount_satang, line_total_satang, wht_applicable
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            randomUUID(),
            scope.workspaceId,
            id,
            i,
            item.sourceType,
            item.sourceId,
            item.description,
            item.qtyX1000,
            item.unitLabel,
            item.unitPriceSatang,
            computedLine.discountSatang,
            computedLine.lineTotalSatang,
            item.whtApplicable ? 1 : 0
          )
      );
    }
  }

  if (nextInstallments !== null) {
    statements.push(
      db
        .prepare(
          `DELETE FROM billing_installments
           WHERE workspace_id = ? AND qt_document_id = ?`
        )
        .bind(scope.workspaceId, id)
    );
    for (const inst of nextInstallments) {
      const whtCertStatus: BillingWhtCertStatus =
        inst.whtSatang > 0 ? "pending" : "not_required";
      statements.push(
        db
          .prepare(
            `INSERT INTO billing_installments (
               id, workspace_id, qt_document_id, installment_no, label, due_date,
               base_amount_satang, vat_satang, gross_amount_satang, wht_satang,
               net_transfer_satang, finance_id, finance_receipt_id, rc_document_id,
               status, actual_received_satang, actual_wht_satang, received_date,
               wht_cert_status, wht_cert_file_id, wht_cert_received_date,
               created_at, updated_at, version
             ) VALUES (
               ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?,
               ?, NULL, NULL, NULL,
               'planned', NULL, NULL, NULL,
               ?, NULL, NULL,
               ?, ?, 1
             )`
          )
          .bind(
            randomUUID(),
            scope.workspaceId,
            id,
            inst.installmentNo,
            inst.label,
            inst.dueDate,
            inst.baseAmountSatang,
            inst.vatSatang,
            inst.grossAmountSatang,
            inst.whtSatang,
            inst.netTransferSatang,
            whtCertStatus,
            nowMs,
            nowMs
          )
      );
    }
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "billing.document_update_draft",
      entityType: "billing_document",
      entityId: id,
      diff: {
        vatMode: nextVatMode,
        pricingMode: nextPricingMode,
        whtBps: nextWhtBps,
        netPayableSatang: totals.netPayableSatang,
      },
      occurredAt: nowMs,
    })
  );

  await executeGuardedBatch(scope, statements, {
    onGuardFailStatus: 409,
    onGuardFailCode: "VERSION_CONFLICT",
  });

  const updated = await getScopedBillingDocumentDetail(scope, id);
  return { detail: updated };
}

// =============================================================================
// 4. Issue Document (Atomic Running Number + Immutable Snapshots)
// =============================================================================

export async function issueScopedBillingDocument(
  scope: Scope,
  documentId: string,
  rawBody?: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ detail: BillingDocumentDetailDto; replayed: boolean }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = documentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const body =
    rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
  assertNoUnknownKeys(
    body,
    new Set([
      "expectedVersion",
      "termsSnapshot",
      "mediaRightsSnapshot",
      "revisionLimitSnapshot",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const expectedVersion =
    body.expectedVersion !== undefined
      ? assertExpectedVersion(body.expectedVersion, scope.requestId)
      : null;
  const overrideTerms =
    body.termsSnapshot !== undefined
      ? assertOptionalText(body.termsSnapshot, 4000, scope.requestId, "termsSnapshot")
      : undefined;
  const overrideMediaRights =
    body.mediaRightsSnapshot !== undefined
      ? assertOptionalText(
          body.mediaRightsSnapshot,
          2000,
          scope.requestId,
          "mediaRightsSnapshot"
        )
      : undefined;
  const overrideRevisionLimit =
    body.revisionLimitSnapshot !== undefined
      ? assertOptionalText(
          body.revisionLimitSnapshot,
          500,
          scope.requestId,
          "revisionLimitSnapshot"
        )
      : undefined;

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `billing.document.issue.v1:${id}`;
  const canonicalPayload = {
    documentId: id,
    expectedVersion,
    termsSnapshot: overrideTerms ?? null,
    mediaRightsSnapshot: overrideMediaRights ?? null,
    revisionLimitSnapshot: overrideRevisionLimit ?? null,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ documentId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedBillingDocumentDetail(scope, resId);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedBillingDocumentDetail(
        scope,
        replay.result.documentId
      );
      return { detail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const current = await getScopedBillingDocumentDetail(scope, id);
  const doc = current.document;
  if (doc.status !== "draft") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Document is already issued or cannot be issued"
    );
  }
  const versionToCheck = expectedVersion ?? doc.version;
  if (doc.version !== versionToCheck) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }
  if (current.items.length === 0) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Cannot issue a document without line items"
    );
  }
  if (doc.docType === "QT" && current.installments.length === 0) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Cannot issue a quotation without installments"
    );
  }
  if (doc.docType === "QT" && doc.validUntilDate !== null) {
    if (doc.validUntilDate < doc.issueDate) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "validUntilDate cannot be earlier than issueDate"
      );
    }
    if (doc.validUntilDate < getTodayBangkokDateOnly()) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "Cannot issue quotation past its validUntilDate"
      );
    }
  }

  const db = scope.bindings.db;
  if (doc.docType === "RC") {
    if (doc.financeId === null) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "Standalone receipt (RC) requires financeId"
      );
    }

    const finRow = await db
      .prepare(
        `SELECT id
         FROM finances
         WHERE workspace_id = ? AND id = ? AND archived_at IS NULL
         LIMIT 1`
      )
      .bind(scope.workspaceId, doc.financeId)
      .first<{ id: string }>();
    if (!finRow) {
      throw new DalError(404, "NOT_FOUND", scope.requestId);
    }

    const linkedInstallment = await db
      .prepare(
        `SELECT id
         FROM billing_installments
         WHERE workspace_id = ? AND finance_id = ? AND status != 'void'
         LIMIT 1`
      )
      .bind(scope.workspaceId, doc.financeId)
      .first<{ id: string }>();
    if (linkedInstallment) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "Finance record belongs to an active quotation installment; use installment issue-rc"
      );
    }

    const existingActiveRc = await db
      .prepare(
        `SELECT id
         FROM billing_documents
         WHERE workspace_id = ?
           AND doc_type = 'RC'
           AND finance_id = ?
           AND status = 'issued'
           AND id != ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, doc.financeId, id)
      .first<{ id: string }>();
    if (existingActiveRc) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "An active receipt (RC) already exists for this finance record"
      );
    }

    const receivedRow = await db
      .prepare(
        `SELECT COALESCE(SUM(amount_satang), 0) AS received_satang
         FROM finance_receipts
         WHERE workspace_id = ? AND finance_id = ? AND voided_at IS NULL`
      )
      .bind(scope.workspaceId, doc.financeId)
      .first<{ received_satang: number }>();
    const totalReceivedSatang = Number(receivedRow?.received_satang ?? 0);
    if (totalReceivedSatang < doc.netPayableSatang) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "Recorded finance receipts are less than receipt netPayableSatang"
      );
    }
  }

  const { profile } = await getScopedBillingProfile(scope);
  if (!profile) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Workspace billing profile must be configured before issuing documents"
    );
  }
  const clientRow = await assertActiveClientInWorkspace(scope, doc.clientId);

  const issuerSnapshotJson = JSON.stringify({
    entityType: profile.entityType,
    legalName: profile.legalName,
    taxId13: profile.taxId13,
    branchCode: profile.branchCode,
    addressText: profile.addressText,
    phone: profile.phone,
    email: profile.email,
    vatStatus: profile.vatStatus,
    defaultVatBps: profile.defaultVatBps,
    vatRateEffectiveUntil: profile.vatRateEffectiveUntil,
    logoFileId: profile.logoFileId,
    signatureFileId: profile.signatureFileId,
  });

  const clientSnapshotJson = JSON.stringify({
    id: clientRow.id,
    entityType: clientRow.entity_type,
    legalName: clientRow.legal_name,
    taxId13: clientRow.tax_id_13,
    branchCode: clientRow.branch_code,
    addressText: clientRow.address_text,
    contactName: clientRow.contact_name,
    contactEmail: clientRow.contact_email,
    contactPhone: clientRow.contact_phone,
  });

  const paymentSnapshotJson = JSON.stringify({
    promptpayProxyType: profile.promptpayProxyType,
    promptpayProxyValue: profile.promptpayProxyValue,
    promptpayDisplayName: profile.promptpayDisplayName,
    promptpayVerifiedAt: profile.promptpayVerifiedAt,
    bankName: profile.bankName,
    bankAccountNo: profile.bankAccountNo,
    bankAccountName: profile.bankAccountName,
  });

  const rawFinalTerms =
    overrideTerms !== undefined ? overrideTerms : doc.termsSnapshot;
  const finalTerms =
    doc.docType === "RC" && rawFinalTerms === null
      ? RC_NON_TAX_INVOICE_NOTICE_TH
      : rawFinalTerms;
  const finalMediaRights =
    overrideMediaRights !== undefined
      ? overrideMediaRights
      : doc.mediaRightsSnapshot;
  const finalRevisionLimit =
    overrideRevisionLimit !== undefined
      ? overrideRevisionLimit
      : doc.revisionLimitSnapshot;

  const standaloneRcAtomicGuardSql =
    doc.docType === "RC"
      ? `
           AND billing_documents.finance_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM finances f
             WHERE f.workspace_id = billing_documents.workspace_id
               AND f.id = billing_documents.finance_id
               AND f.archived_at IS NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM billing_installments bi
             WHERE bi.workspace_id = billing_documents.workspace_id
               AND bi.finance_id = billing_documents.finance_id
               AND bi.status != 'void'
           )
           AND NOT EXISTS (
             SELECT 1 FROM billing_documents existing_rc
             WHERE existing_rc.workspace_id = billing_documents.workspace_id
               AND existing_rc.doc_type = 'RC'
               AND existing_rc.finance_id = billing_documents.finance_id
               AND existing_rc.status = 'issued'
               AND existing_rc.id != billing_documents.id
           )
           AND COALESCE((
             SELECT SUM(fr.amount_satang)
             FROM finance_receipts fr
             WHERE fr.workspace_id = billing_documents.workspace_id
               AND fr.finance_id = billing_documents.finance_id
               AND fr.voided_at IS NULL
           ), 0) >= billing_documents.net_payable_satang`
      : "";

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT OR IGNORE INTO document_number_counters (
           workspace_id, issuer_key, doc_type, fiscal_year, series_code,
           next_value, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?)`
      )
      .bind(
        scope.workspaceId,
        doc.issuerKey,
        doc.docType,
        doc.fiscalYear,
        doc.seriesCode,
        nowMs
      ),
    db
      .prepare(
        `UPDATE document_number_counters
         SET next_value = next_value + 1,
             updated_at = ?
         WHERE workspace_id = ?
           AND issuer_key = ?
           AND doc_type = ?
           AND fiscal_year = ?
           AND series_code = ?`
      )
      .bind(
        nowMs,
        scope.workspaceId,
        doc.issuerKey,
        doc.docType,
        doc.fiscalYear,
        doc.seriesCode
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    db
      .prepare(
        `UPDATE billing_documents
         SET doc_no = printf(
               '%s-%s-%04d-%04d',
               doc_type,
               series_code,
               fiscal_year,
               (
                 SELECT c.next_value - 1
                 FROM document_number_counters c
                 WHERE c.workspace_id = billing_documents.workspace_id
                   AND c.issuer_key = billing_documents.issuer_key
                   AND c.doc_type = billing_documents.doc_type
                   AND c.fiscal_year = billing_documents.fiscal_year
                   AND c.series_code = billing_documents.series_code
               )
             ),
             status = 'issued',
             issuer_snapshot_json = ?,
             client_snapshot_json = ?,
             payment_snapshot_json = ?,
             terms_snapshot = ?,
             media_rights_snapshot = ?,
             revision_limit_snapshot = ?,
             issued_at = ?,
             issued_by = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND status = 'draft'
           AND version = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}${standaloneRcAtomicGuardSql}`
      )
      .bind(
        issuerSnapshotJson,
        clientSnapshotJson,
        paymentSnapshotJson,
        finalTerms,
        finalMediaRights,
        finalRevisionLimit,
        nowMs,
        scope.userId,
        nowMs,
        scope.workspaceId,
        id,
        versionToCheck,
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
      action: "billing.document_issue",
      entityType: "billing_document",
      entityId: id,
      diff: {
        docType: doc.docType,
        seriesCode: doc.seriesCode,
        fiscalYear: doc.fiscalYear,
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
        result: { documentId: id },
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
      const recovered = await resolveIdempotencyConflict<{ documentId: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resId) => {
            await getScopedBillingDocumentDetail(scope, resId);
          },
        }
      );
      const detail = await getScopedBillingDocumentDetail(
        scope,
        recovered.result.documentId
      );
      return { detail, replayed: true };
    }
    throw error;
  }

  const detail = await getScopedBillingDocumentDetail(scope, id);
  return { detail, replayed: false };
}

// =============================================================================
// 5. Accept QT (issued -> accepted; NEVER records payment)
// =============================================================================

export async function acceptScopedQuotation(
  scope: Scope,
  documentId: string,
  rawBody?: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ detail: BillingDocumentDetailDto; replayed: boolean }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = documentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const body =
    rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
  assertNoUnknownKeys(body, new Set(["expectedVersion", "idempotencyKey"]), scope.requestId);
  const expectedVersion =
    body.expectedVersion !== undefined
      ? assertExpectedVersion(body.expectedVersion, scope.requestId)
      : null;

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `billing.qt.accept.v1:${id}`;
  const canonicalPayload = { documentId: id, expectedVersion };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ documentId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedBillingDocumentDetail(scope, resId);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedBillingDocumentDetail(
        scope,
        replay.result.documentId
      );
      return { detail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const current = await getScopedBillingDocumentDetail(scope, id);
  const doc = current.document;
  if (doc.docType !== "QT" || doc.status !== "issued") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Only an issued quotation can be accepted"
    );
  }
  const versionToCheck = expectedVersion ?? doc.version;
  if (doc.version !== versionToCheck) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const db = scope.bindings.db;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE billing_documents
         SET status = 'accepted',
             accepted_at = ?,
             accepted_by = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND doc_type = 'QT'
           AND status = 'issued'
           AND version = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
      )
      .bind(
        nowMs,
        scope.userId,
        nowMs,
        scope.workspaceId,
        id,
        versionToCheck,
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
      action: "billing.qt_accept",
      entityType: "billing_document",
      entityId: id,
      diff: { docNo: doc.docNo, status: "accepted" },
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
        result: { documentId: id },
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
      const recovered = await resolveIdempotencyConflict<{ documentId: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resId) => {
            await getScopedBillingDocumentDetail(scope, resId);
          },
        }
      );
      const detail = await getScopedBillingDocumentDetail(
        scope,
        recovered.result.documentId
      );
      return { detail, replayed: true };
    }
    throw error;
  }

  const detail = await getScopedBillingDocumentDetail(scope, id);
  return { detail, replayed: false };
}

// =============================================================================
// 6. Create Receivables from Accepted QT (1-click idempotent, NO auto-receipts)
// =============================================================================

export async function createScopedReceivablesFromQuotation(
  scope: Scope,
  documentId: string,
  rawBody?: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{
  detail: BillingDocumentDetailDto;
  createdFinanceIds: string[];
  replayed: boolean;
}> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = documentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const body =
    rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
  assertNoUnknownKeys(body, new Set(["idempotencyKey"]), scope.requestId);

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `billing.qt.create_receivables.v1:${id}`;
  const canonicalPayload = { documentId: id };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{
      documentId: string;
      createdFinanceIds: string[];
    }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedBillingDocumentDetail(scope, resId);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedBillingDocumentDetail(
        scope,
        replay.result.documentId
      );
      return {
        detail,
        createdFinanceIds: replay.result.createdFinanceIds,
        replayed: true,
      };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const current = await getScopedBillingDocumentDetail(scope, id);
  const doc = current.document;
  if (
    doc.docType !== "QT" ||
    (doc.status !== "accepted" && doc.status !== "partially_paid")
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Receivables can only be created from an accepted quotation"
    );
  }

  const pendingInstallments = current.installments.filter(
    (inst) => inst.status === "planned" && inst.financeId === null
  );

  const db = scope.bindings.db;
  const createdFinanceIds: string[] = [];
  const statements: D1PreparedStatement[] = [];

  if (pendingInstallments.length > 0) {
    // Check if the QT's own contentId is free for a single-installment QT
    let reusableContentId: string | null = null;
    if (current.installments.length === 1 && doc.contentId !== null) {
      const existingFin = await db
        .prepare(
          `SELECT id
           FROM finances
           WHERE workspace_id = ? AND content_id = ?
           LIMIT 1`
        )
        .bind(scope.workspaceId, doc.contentId)
        .first<{ id: string }>();
      if (!existingFin) {
        reusableContentId = doc.contentId;
      }
    }

    const docLabel = doc.docNo ?? doc.id.slice(0, 8);

    for (const inst of pendingInstallments) {
      const financeId = randomUUID();
      createdFinanceIds.push(financeId);

      let targetContentId: string;
      if (reusableContentId !== null) {
        targetContentId = reusableContentId;
        reusableContentId = null;
      } else {
        targetContentId = randomUUID();
        const itemCode = `${docLabel}-I${inst.installmentNo}`.slice(0, 64);
        const itemTitle = `${docLabel} · ${inst.label}`.slice(0, 180);
        statements.push(
          db
            .prepare(
              `INSERT INTO content_items (
                 id, workspace_id, code, job_id, assigned_to, pillar_id,
                 title, objective, platforms_json, format, goal,
                 content_type, media_kind, status, progress,
                 publish_date, publish_at, publish_time_known,
                 hashtags_json, created_by, archived_at, created_at, updated_at, version
               )
               SELECT
                 ?, ?, ?, ?, NULL, NULL,
                 ?, NULL, '[]', NULL, NULL,
                 'other', 'video', 'idea', 0,
                 NULL, NULL, 0,
                 '[]', ?, NULL, ?, ?, 1
               WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
                 AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
            )
            .bind(
              targetContentId,
              scope.workspaceId,
              itemCode,
              doc.jobId,
              itemTitle,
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
          })
        );
      }

      // Preserve exact expectedNetSatang === inst.netTransferSatang within finances'
      // CHECK(withholding_bps IN (0, 300)) constraint.
      let finFeeSatang = inst.netTransferSatang;
      let finWithholdingBps: 0 | 300 = 0;
      if (inst.vatSatang === 0 && doc.whtBps === 300) {
        const probe = computeFinanceNumbers({
          feeSatang: inst.baseAmountSatang,
          commissionIncomeSatang: 0,
          withholdingBps: 300,
          withholdingBase: "fee",
          receivedSatang: 0,
        });
        if (probe.expectedNetSatang === inst.netTransferSatang) {
          finFeeSatang = inst.baseAmountSatang;
          finWithholdingBps = 300;
        }
      }

      statements.push(
        db
          .prepare(
            `INSERT INTO finances (
               id, workspace_id, content_id, fee_satang, commission_income_satang,
               withholding_bps, withholding_base, due_date, invoice_file_id,
               created_by, archived_at, created_at, updated_at, version
             )
             SELECT
               ?, ?, ?, ?, 0,
               ?, 'fee', ?, NULL,
               ?, NULL, ?, ?, 1
             WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
          )
          .bind(
            financeId,
            scope.workspaceId,
            targetContentId,
            finFeeSatang,
            finWithholdingBps,
            inst.dueDate,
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
        db
          .prepare(
            `UPDATE billing_installments
             SET finance_id = ?,
                 status = 'receivable_created',
                 updated_at = ?,
                 version = version + 1
             WHERE workspace_id = ?
               AND id = ?
               AND status = 'planned'
               AND finance_id IS NULL
               AND version = ?`
          )
          .bind(financeId, nowMs, scope.workspaceId, inst.id, inst.version),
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
        action: "billing.qt_create_receivables",
        entityType: "billing_document",
        entityId: id,
        diff: {
          docNo: doc.docNo,
          createdFinanceIds,
        },
        occurredAt: nowMs,
      })
    );
  }

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: id,
        result: { documentId: id, createdFinanceIds },
        nowMs,
      })
    );
  }

  if (statements.length > 0) {
    try {
      await executeGuardedBatch(scope, statements, {
        onGuardFailStatus: 409,
        onGuardFailCode: "CONFLICT",
      });
    } catch (error) {
      if (validatedKey) {
        const recovered = await resolveIdempotencyConflict<{
          documentId: string;
          createdFinanceIds: string[];
        }>(scope, error, {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resId) => {
            await getScopedBillingDocumentDetail(scope, resId);
          },
        });
        const detail = await getScopedBillingDocumentDetail(
          scope,
          recovered.result.documentId
        );
        return {
          detail,
          createdFinanceIds: recovered.result.createdFinanceIds,
          replayed: true,
        };
      }
      throw error;
    }
  }

  const detail = await getScopedBillingDocumentDetail(scope, id);
  return { detail, createdFinanceIds, replayed: false };
}

// =============================================================================
// 7. Void Document (Requires voidReason, NEVER reuses doc_no)
// =============================================================================

export async function voidScopedBillingDocument(
  scope: Scope,
  documentId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ detail: BillingDocumentDetailDto; replayed: boolean }> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const id = documentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["voidReason", "expectedVersion", "idempotencyKey"]),
    scope.requestId
  );

  const voidReason = assertRequiredText(
    body.voidReason,
    500,
    scope.requestId,
    "voidReason"
  );
  const expectedVersion =
    body.expectedVersion !== undefined
      ? assertExpectedVersion(body.expectedVersion, scope.requestId)
      : null;

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `billing.document.void.v1:${id}`;
  const canonicalPayload = { documentId: id, voidReason, expectedVersion };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ documentId: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedBillingDocumentDetail(scope, resId);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedBillingDocumentDetail(
        scope,
        replay.result.documentId
      );
      return { detail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const current = await getScopedBillingDocumentDetail(scope, id);
  const doc = current.document;
  if (doc.status === "draft" || doc.status === "void") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Draft or already-voided documents cannot be voided"
    );
  }
  const versionToCheck = expectedVersion ?? doc.version;
  if (doc.version !== versionToCheck) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const db = scope.bindings.db;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE billing_documents
         SET status = 'void',
             voided_at = ?,
             void_by = ?,
             void_reason = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND status NOT IN ('draft', 'void')
           AND version = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
      )
      .bind(
        nowMs,
        scope.userId,
        voidReason,
        nowMs,
        scope.workspaceId,
        id,
        versionToCheck,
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

  if (doc.docType === "QT") {
    statements.push(
      db
        .prepare(
          `UPDATE billing_installments
           SET status = 'void',
               updated_at = ?,
               version = version + 1
           WHERE workspace_id = ?
             AND qt_document_id = ?
             AND status IN ('planned', 'receivable_created')`
        )
        .bind(nowMs, scope.workspaceId, id)
    );
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: "billing.document_void",
      entityType: "billing_document",
      entityId: id,
      diff: { docNo: doc.docNo, voidReason },
      occurredAt: nowMs,
    })
  );

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: id,
        result: { documentId: id },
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
      const recovered = await resolveIdempotencyConflict<{ documentId: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: validatedKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resId) => {
            await getScopedBillingDocumentDetail(scope, resId);
          },
        }
      );
      const detail = await getScopedBillingDocumentDetail(
        scope,
        recovered.result.documentId
      );
      return { detail, replayed: true };
    }
    throw error;
  }

  const detail = await getScopedBillingDocumentDetail(scope, id);
  return { detail, replayed: false };
}

// =============================================================================
// 8. Installment Operations: Match Payment, Issue RC, WHT Cert, PromptPay QR
// =============================================================================

async function loadScopedInstallment(
  scope: Scope,
  installmentId: string
): Promise<BillingInstallmentDto> {
  const id = installmentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  let row: RawBillingInstallmentRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT
           bi.id, bi.workspace_id, bi.qt_document_id, bi.installment_no, bi.label, bi.due_date,
           bi.base_amount_satang, bi.vat_satang, bi.gross_amount_satang, bi.wht_satang,
           bi.net_transfer_satang, bi.finance_id, bi.finance_receipt_id, bi.rc_document_id,
           rc.status AS rc_document_status, rc.doc_no AS rc_doc_no,
           bi.status, bi.actual_received_satang, bi.actual_wht_satang, bi.received_date,
           bi.wht_cert_status, bi.wht_cert_file_id, bi.wht_cert_received_date,
           bi.created_at, bi.updated_at, bi.version
         FROM billing_installments bi
         LEFT JOIN billing_documents rc
           ON rc.workspace_id = bi.workspace_id
          AND rc.id = bi.rc_document_id
         WHERE bi.workspace_id = ? AND bi.id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, id)
      .first<RawBillingInstallmentRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  return projectInstallment(row);
}

export async function matchScopedInstallmentPayment(
  scope: Scope,
  installmentId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{
  detail: BillingDocumentDetailDto;
  installment: BillingInstallmentDto;
  receiptId: string | null;
  replayed: boolean;
}> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const instId = installmentId.trim();
  if (!instId) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, ["status", "version"]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "actualReceivedSatang",
      "actualWhtSatang",
      "receivedDate",
      "financeReceiptId",
      "receiveFileId",
      "payerStakeholderId",
      "whtCertStatus",
      "expectedVersion",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const actualReceivedSatang = assertPositiveSatang(
    body.actualReceivedSatang,
    scope.requestId,
    "actualReceivedSatang"
  );
  if (
    typeof body.receivedDate !== "string" ||
    !isValidDateOnly(body.receivedDate.trim())
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "receivedDate must be a valid YYYY-MM-DD date"
    );
  }
  const receivedDate = body.receivedDate.trim();
  const financeReceiptId = assertOptionalText(
    body.financeReceiptId,
    64,
    scope.requestId,
    "financeReceiptId"
  );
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
  const explicitWhtCertStatus =
    body.whtCertStatus !== undefined
      ? assertEnumValue(
          body.whtCertStatus,
          BILLING_WHT_CERT_STATUSES,
          scope.requestId,
          "whtCertStatus"
        )
      : null;
  const expectedVersion =
    body.expectedVersion !== undefined
      ? assertExpectedVersion(body.expectedVersion, scope.requestId)
      : null;
  const explicitActualWhtSatang =
    body.actualWhtSatang !== undefined
      ? assertNonNegativeSatang(body.actualWhtSatang, scope.requestId, "actualWhtSatang")
      : null;

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `billing.installment.match_payment.v1:${instId}`;
  const canonicalPayload = {
    installmentId: instId,
    actualReceivedSatang,
    actualWhtSatang: explicitActualWhtSatang,
    receivedDate,
    financeReceiptId,
    receiveFileId,
    payerStakeholderId,
    whtCertStatus: explicitWhtCertStatus,
    expectedVersion,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{
      qtDocumentId: string;
      receiptId: string | null;
    }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        await loadScopedInstallment(scope, instId);
      },
    });
    if (replay.replayed) {
      const detail = await getScopedBillingDocumentDetail(
        scope,
        replay.result.qtDocumentId
      );
      const installment = detail.installments.find((i) => i.id === instId);
      if (!installment) {
        throw new DalError(404, "NOT_FOUND", scope.requestId);
      }
      return {
        detail,
        installment,
        receiptId: replay.result.receiptId,
        replayed: true,
      };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const installment = await loadScopedInstallment(scope, instId);
  const qtDetail = await getScopedBillingDocumentDetail(
    scope,
    installment.qtDocumentId
  );
  const qt = qtDetail.document;

  if (
    qt.docType !== "QT" ||
    (qt.status !== "accepted" && qt.status !== "partially_paid")
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Payment can only be matched on an accepted or partially paid quotation"
    );
  }
  if (installment.status !== "planned" && installment.status !== "receivable_created") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Installment is already paid or voided"
    );
  }
  const versionToCheck = expectedVersion ?? installment.version;
  if (installment.version !== versionToCheck) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const actualWhtSatang = explicitActualWhtSatang ?? installment.whtSatang;
  if (actualWhtSatang > installment.grossAmountSatang) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "actualWhtSatang cannot exceed installment grossAmountSatang"
    );
  }
  if (actualReceivedSatang + actualWhtSatang < installment.grossAmountSatang) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "actualReceivedSatang + actualWhtSatang must cover installment grossAmountSatang to close installment as paid"
    );
  }

  const nextWhtCertStatus: BillingWhtCertStatus =
    explicitWhtCertStatus ??
    (actualWhtSatang > 0
      ? installment.whtCertStatus === "received"
        ? "received"
        : "pending"
      : "not_required");

  const db = scope.bindings.db;
  if (receiveFileId !== null) {
    const fileRow = await db
      .prepare(
        `SELECT id, purpose, state
         FROM files
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, receiveFileId)
      .first<{ id: string; purpose: string; state: string }>();
    if (!fileRow) {
      throw new DalError(404, "NOT_FOUND", scope.requestId);
    }
    if (fileRow.purpose !== "receive" || fileRow.state !== "ready") {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "receiveFileId must be a ready receive file"
      );
    }
  }
  if (payerStakeholderId !== null) {
    await assertActiveStakeholderInWorkspace(scope, payerStakeholderId);
  }

  let linkedFinanceId: string | null = installment.financeId;
  let linkedReceiptId: string | null = financeReceiptId;
  const statements: D1PreparedStatement[] = [];

  if (financeReceiptId !== null) {
    const existingReceipt = await db
      .prepare(
        `SELECT id, finance_id, amount_satang, voided_at
         FROM finance_receipts
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, financeReceiptId)
      .first<{
        id: string;
        finance_id: string;
        amount_satang: number;
        voided_at: number | null;
      }>();
    if (!existingReceipt) {
      throw new DalError(404, "NOT_FOUND", scope.requestId);
    }
    if (existingReceipt.voided_at !== null) {
      throw new DalError(409, "CONFLICT", scope.requestId, "Finance receipt is voided");
    }
    if (
      installment.financeId !== null &&
      existingReceipt.finance_id !== installment.financeId
    ) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "financeReceiptId does not belong to this installment's finance record"
      );
    }
    if (Number(existingReceipt.amount_satang) !== actualReceivedSatang) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        scope.requestId,
        "actualReceivedSatang must match the selected finance receipt amount"
      );
    }
    const alreadyLinked = await db
      .prepare(
        `SELECT id
         FROM billing_installments
         WHERE workspace_id = ?
           AND finance_receipt_id = ?
           AND status != 'void'
           AND id != ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, financeReceiptId, instId)
      .first<{ id: string }>();
    if (alreadyLinked) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "Finance receipt is already linked to another installment"
      );
    }
    if (installment.financeId === null) {
      const parentFin = await db
        .prepare(
          `SELECT id
           FROM finances
           WHERE workspace_id = ? AND id = ? AND archived_at IS NULL
           LIMIT 1`
        )
        .bind(scope.workspaceId, existingReceipt.finance_id)
        .first<{ id: string }>();
      if (!parentFin) {
        throw new DalError(404, "NOT_FOUND", scope.requestId);
      }
      const financeAlreadyLinked = await db
        .prepare(
          `SELECT id
           FROM billing_installments
           WHERE workspace_id = ?
             AND finance_id = ?
             AND status != 'void'
             AND id != ?
           LIMIT 1`
        )
        .bind(scope.workspaceId, existingReceipt.finance_id, instId)
        .first<{ id: string }>();
      if (financeAlreadyLinked) {
        throw new DalError(
          409,
          "CONFLICT",
          scope.requestId,
          "Finance receivable is already linked to another installment"
        );
      }
      linkedFinanceId = existingReceipt.finance_id;
    }

    const parentFin = await db
      .prepare(
        `SELECT id
         FROM finances
         WHERE workspace_id = ? AND id = ? AND archived_at IS NULL
         LIMIT 1`
      )
      .bind(scope.workspaceId, linkedFinanceId)
      .first<{ id: string }>();
    if (!parentFin) {
      throw new DalError(404, "NOT_FOUND", scope.requestId);
    }

    const existingActiveRc = await db
      .prepare(
        `SELECT id
         FROM billing_documents
         WHERE workspace_id = ?
           AND doc_type = 'RC'
           AND finance_id = ?
           AND status = 'issued'
         LIMIT 1`
      )
      .bind(scope.workspaceId, linkedFinanceId)
      .first<{ id: string }>();
    if (existingActiveRc) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "Finance receivable already has an active issued receipt (RC)"
      );
    }
  } else if (installment.financeId !== null) {
    const existingActiveRc = await db
      .prepare(
        `SELECT id
         FROM billing_documents
         WHERE workspace_id = ?
           AND doc_type = 'RC'
           AND finance_id = ?
           AND status = 'issued'
         LIMIT 1`
      )
      .bind(scope.workspaceId, installment.financeId)
      .first<{ id: string }>();
    if (existingActiveRc) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "Finance receivable already has an active issued receipt (RC)"
      );
    }

    // Defense-in-depth (T-043): prevent duplicate receipt / double income when unlinked non-void receipt already exists
    const unlinkedRow = await db
      .prepare(
        `SELECT COUNT(*) AS unlinked_cnt
         FROM finance_receipts fr
         WHERE fr.workspace_id = ?
           AND fr.finance_id = ?
           AND fr.voided_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM billing_installments bi
             WHERE bi.workspace_id = fr.workspace_id
               AND bi.finance_receipt_id = fr.id
               AND bi.status != 'void'
           )`
      )
      .bind(scope.workspaceId, installment.financeId)
      .first<{ unlinked_cnt: number }>();
    if (Number(unlinkedRow?.unlinked_cnt ?? 0) > 0) {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "An unlinked Finance receipt already exists for this receivable; select and link that financeReceiptId instead of creating a duplicate"
      );
    }

    // Atomically create the corresponding finance_receipts + workspace_transactions inflow
    const finRow = await db
      .prepare(
        `SELECT fin.id, fin.content_id, c.code AS content_code, c.title AS content_title
         FROM finances fin
         INNER JOIN content_items c
           ON c.workspace_id = fin.workspace_id
          AND c.id = fin.content_id
         WHERE fin.workspace_id = ? AND fin.id = ? AND fin.archived_at IS NULL
         LIMIT 1`
      )
      .bind(scope.workspaceId, installment.financeId)
      .first<{
        id: string;
        content_id: string;
        content_code: string;
        content_title: string;
      }>();
    if (!finRow) {
      throw new DalError(404, "NOT_FOUND", scope.requestId);
    }

    const newReceiptId = randomUUID();
    linkedReceiptId = newReceiptId;
    const payerSnapshotExpr =
      payerStakeholderId !== null
        ? `(SELECT ws.name FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)`
        : `NULL`;
    const payerBindings =
      payerStakeholderId !== null ? [scope.workspaceId, payerStakeholderId] : [];
    const txTitle = `${finRow.content_code} ${finRow.content_title}`.trim().slice(0, 160);

    statements.push(
      db
        .prepare(
          `INSERT INTO finance_receipts (
             id, workspace_id, finance_id, amount_satang, received_date,
             receive_file_id, recorded_by, voided_at, void_reason, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}
             AND NOT EXISTS (
               SELECT 1 FROM finance_receipts fr
               WHERE fr.workspace_id = ?
                 AND fr.finance_id = ?
                 AND fr.voided_at IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM billing_installments bi
                   WHERE bi.workspace_id = fr.workspace_id
                     AND bi.finance_receipt_id = fr.id
                     AND bi.status != 'void'
                 )
             )`
        )
        .bind(
          newReceiptId,
          scope.workspaceId,
          installment.financeId,
          actualReceivedSatang,
          receivedDate,
          receiveFileId,
          scope.userId,
          nowMs,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId,
          scope.workspaceId,
          installment.financeId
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
             ?, 'THB', ?, ?, ?, 'income',
             ?, ${payerSnapshotExpr},
             'settled', ?, NULL,
             NULL, NULL, ?, ?, ?, 1
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
        )
        .bind(
          `tx-rcpt-${newReceiptId}`,
          scope.workspaceId,
          newReceiptId,
          finRow.content_id,
          actualReceivedSatang,
          receivedDate,
          txTitle,
          qt.clientLegalName.slice(0, 120),
          payerStakeholderId,
          ...payerBindings,
          nowMs,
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
      })
    );
  } else {
    // Branch C (T-042): matching a planned installment (finance_id IS NULL) atomically
    // provisions content_item (when needed), finances receivable, finance_receipts,
    // and workspace_transactions inflow so every paid installment and RC has Finance evidence.
    let targetContentId: string | null = null;
    let txTitle = "";
    if (qtDetail.installments.length === 1 && qt.contentId !== null) {
      const existingFin = await db
        .prepare(
          `SELECT id
           FROM finances
           WHERE workspace_id = ? AND content_id = ?
           LIMIT 1`
        )
        .bind(scope.workspaceId, qt.contentId)
        .first<{ id: string }>();
      if (!existingFin) {
        const contentRow = await db
          .prepare(
            `SELECT code, title
             FROM content_items
             WHERE workspace_id = ? AND id = ?
             LIMIT 1`
          )
          .bind(scope.workspaceId, qt.contentId)
          .first<{ code: string; title: string }>();
        if (contentRow) {
          targetContentId = qt.contentId;
          txTitle = `${contentRow.code} ${contentRow.title}`.trim().slice(0, 160);
        }
      }
    }

    const docLabel = qt.docNo ?? qt.id.slice(0, 8);
    if (targetContentId === null) {
      targetContentId = randomUUID();
      const itemCode = `${docLabel}-I${installment.installmentNo}`.slice(0, 64);
      const itemTitle = `${docLabel} · ${installment.label}`.slice(0, 180);
      txTitle = `${itemCode} ${itemTitle}`.trim().slice(0, 160);
      statements.push(
        db
          .prepare(
            `INSERT INTO content_items (
               id, workspace_id, code, job_id, assigned_to, pillar_id,
               title, objective, platforms_json, format, goal,
               content_type, media_kind, status, progress,
               publish_date, publish_at, publish_time_known,
               hashtags_json, created_by, archived_at, created_at, updated_at, version
             )
             SELECT
               ?, ?, ?, ?, NULL, NULL,
               ?, NULL, '[]', NULL, NULL,
               'other', 'video', 'idea', 0,
               NULL, NULL, 0,
               '[]', ?, NULL, ?, ?, 1
             WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
               AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
          )
          .bind(
            targetContentId,
            scope.workspaceId,
            itemCode,
            qt.jobId,
            itemTitle,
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
        })
      );
    }

    let finFeeSatang = installment.netTransferSatang;
    let finWithholdingBps: 0 | 300 = 0;
    if (installment.vatSatang === 0 && qt.whtBps === 300) {
      const probe = computeFinanceNumbers({
        feeSatang: installment.baseAmountSatang,
        commissionIncomeSatang: 0,
        withholdingBps: 300,
        withholdingBase: "fee",
        receivedSatang: 0,
      });
      if (probe.expectedNetSatang === installment.netTransferSatang) {
        finFeeSatang = installment.baseAmountSatang;
        finWithholdingBps = 300;
      }
    }

    const newFinanceId = randomUUID();
    linkedFinanceId = newFinanceId;
    const newReceiptId = randomUUID();
    linkedReceiptId = newReceiptId;
    const payerSnapshotExpr =
      payerStakeholderId !== null
        ? `(SELECT ws.name FROM workspace_stakeholders ws WHERE ws.workspace_id = ? AND ws.id = ? AND ws.archived_at IS NULL)`
        : `NULL`;
    const payerBindings =
      payerStakeholderId !== null ? [scope.workspaceId, payerStakeholderId] : [];

    statements.push(
      db
        .prepare(
          `INSERT INTO finances (
             id, workspace_id, content_id, fee_satang, commission_income_satang,
             withholding_bps, withholding_base, due_date, invoice_file_id,
             created_by, archived_at, created_at, updated_at, version
           )
           SELECT
             ?, ?, ?, ?, 0,
             ?, 'fee', ?, NULL,
             ?, NULL, ?, ?, 1
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
        )
        .bind(
          newFinanceId,
          scope.workspaceId,
          targetContentId,
          finFeeSatang,
          finWithholdingBps,
          installment.dueDate,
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
      db
        .prepare(
          `INSERT INTO finance_receipts (
             id, workspace_id, finance_id, amount_satang, received_date,
             receive_file_id, recorded_by, voided_at, void_reason, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
        )
        .bind(
          newReceiptId,
          scope.workspaceId,
          newFinanceId,
          actualReceivedSatang,
          receivedDate,
          receiveFileId,
          scope.userId,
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
             ?, 'THB', ?, ?, ?, 'income',
             ?, ${payerSnapshotExpr},
             'settled', ?, NULL,
             NULL, NULL, ?, ?, ?, 1
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
        )
        .bind(
          `tx-rcpt-${newReceiptId}`,
          scope.workspaceId,
          newReceiptId,
          targetContentId,
          actualReceivedSatang,
          receivedDate,
          txTitle,
          qt.clientLegalName.slice(0, 120),
          payerStakeholderId,
          ...payerBindings,
          nowMs,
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
      })
    );
  }

  const existingReceiptAtomicGuardSql =
    financeReceiptId !== null
      ? `
           AND EXISTS (
             SELECT 1 FROM finances f
             WHERE f.workspace_id = billing_installments.workspace_id
               AND f.id = ?
               AND f.archived_at IS NULL
           )
           AND EXISTS (
             SELECT 1 FROM finance_receipts fr
             WHERE fr.workspace_id = billing_installments.workspace_id
               AND fr.id = ?
               AND fr.finance_id = ?
               AND fr.voided_at IS NULL
               AND fr.amount_satang = ?
               AND (
                 billing_installments.finance_id IS NULL
                 OR fr.finance_id = billing_installments.finance_id
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM billing_installments other_bi
             WHERE other_bi.workspace_id = billing_installments.workspace_id
               AND other_bi.finance_receipt_id = ?
               AND other_bi.status != 'void'
               AND other_bi.id != billing_installments.id
           )`
      : "";
  const existingReceiptAtomicGuardBindings =
    financeReceiptId !== null
      ? [
          linkedFinanceId,
          financeReceiptId,
          linkedFinanceId,
          actualReceivedSatang,
          financeReceiptId,
        ]
      : [];

  const activeRcAtomicGuardSql = `
           AND NOT EXISTS (
             SELECT 1 FROM billing_documents existing_rc
             WHERE existing_rc.workspace_id = billing_installments.workspace_id
               AND existing_rc.doc_type = 'RC'
               AND existing_rc.finance_id = ?
               AND existing_rc.status = 'issued'
           )`;
  const activeRcAtomicGuardBindings = [linkedFinanceId];

  const financeConcurrencyGuardSql =
    installment.financeId === null
      ? financeReceiptId !== null
        ? `
           AND finance_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM billing_installments other_fin_bi
             WHERE other_fin_bi.workspace_id = billing_installments.workspace_id
               AND other_fin_bi.finance_id = ?
               AND other_fin_bi.status != 'void'
               AND other_fin_bi.id != billing_installments.id
           )`
        : `
           AND finance_id IS NULL`
      : `
           AND finance_id = ?`;
  const financeConcurrencyGuardBindings =
    installment.financeId === null
      ? financeReceiptId !== null
        ? [linkedFinanceId]
        : []
      : [installment.financeId];

  statements.push(
    db
      .prepare(
        `UPDATE billing_installments
         SET status = 'paid',
             finance_id = ?,
             actual_received_satang = ?,
             actual_wht_satang = ?,
             received_date = ?,
             finance_receipt_id = ?,
             wht_cert_status = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND status IN ('planned', 'receivable_created')
           AND version = ?
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}${financeConcurrencyGuardSql}${existingReceiptAtomicGuardSql}${activeRcAtomicGuardSql}`
      )
      .bind(
        linkedFinanceId,
        actualReceivedSatang,
        actualWhtSatang,
        receivedDate,
        linkedReceiptId,
        nextWhtCertStatus,
        nowMs,
        scope.workspaceId,
        instId,
        versionToCheck,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        ...financeConcurrencyGuardBindings,
        ...existingReceiptAtomicGuardBindings,
        ...activeRcAtomicGuardBindings
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    db
      .prepare(
        `UPDATE billing_documents
         SET status = CASE
               WHEN EXISTS (
                 SELECT 1 FROM billing_installments bi
                 WHERE bi.workspace_id = billing_documents.workspace_id
                   AND bi.qt_document_id = billing_documents.id
                   AND bi.status NOT IN ('paid', 'void')
               ) THEN 'partially_paid'
               ELSE 'paid'
             END,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND doc_type = 'QT'
           AND status IN ('accepted', 'partially_paid')`
      )
      .bind(nowMs, scope.workspaceId, qt.id),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "billing.installment_match_payment",
      entityType: "billing_installment",
      entityId: instId,
      diff: {
        qtDocumentId: qt.id,
        actualReceivedSatang,
        actualWhtSatang,
        receivedDate,
        financeId: linkedFinanceId,
        receiptId: linkedReceiptId,
      },
      occurredAt: nowMs,
    })
  );

  if (validatedKey && payloadHash) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: validatedKey,
        payloadHash,
        resourceId: instId,
        result: { qtDocumentId: qt.id, receiptId: linkedReceiptId },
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
        qtDocumentId: string;
        receiptId: string | null;
      }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async () => {
          await loadScopedInstallment(scope, instId);
        },
      });
      const detail = await getScopedBillingDocumentDetail(
        scope,
        recovered.result.qtDocumentId
      );
      const found = detail.installments.find((i) => i.id === instId);
      if (!found) {
        throw new DalError(404, "NOT_FOUND", scope.requestId);
      }
      return {
        detail,
        installment: found,
        receiptId: recovered.result.receiptId,
        replayed: true,
      };
    }
    throw error;
  }

  const detail = await getScopedBillingDocumentDetail(scope, qt.id);
  const updatedInst = detail.installments.find((i) => i.id === instId);
  if (!updatedInst) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  return {
    detail,
    installment: updatedInst,
    receiptId: linkedReceiptId,
    replayed: false,
  };
}

export async function issueScopedReceiptForInstallment(
  scope: Scope,
  installmentId: string,
  rawBody?: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{
  receiptDocument: BillingDocumentDetailDto;
  quotationDetail: BillingDocumentDetailDto;
  replayed: boolean;
}> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const instId = installmentId.trim();
  if (!instId) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const body =
    rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
  assertNoUnknownKeys(
    body,
    new Set([
      "issueDate",
      "seriesCode",
      "issuerKey",
      "termsSnapshot",
      "idempotencyKey",
    ]),
    scope.requestId
  );

  const explicitIssueDate =
    body.issueDate !== undefined
      ? assertValidOptionalDateOnly(body.issueDate, scope.requestId, "issueDate")
      : null;
  const explicitSeriesCode =
    body.seriesCode !== undefined
      ? assertSeriesCode(body.seriesCode, scope.requestId)
      : null;
  const explicitIssuerKey =
    body.issuerKey !== undefined
      ? assertIssuerKey(body.issuerKey, scope.requestId)
      : null;
  const explicitTerms =
    body.termsSnapshot !== undefined
      ? assertOptionalText(body.termsSnapshot, 4000, scope.requestId, "termsSnapshot")
      : null;

  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;
  const nowMs = meta?.nowMs ?? Date.now();
  const opName = `billing.installment.issue_rc.v1:${instId}`;
  const canonicalPayload = {
    installmentId: instId,
    issueDate: explicitIssueDate,
    seriesCode: explicitSeriesCode,
    issuerKey: explicitIssuerKey,
    termsSnapshot: explicitTerms,
  };

  let payloadHash: string | null = null;
  let validatedKey: string | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{
      rcDocumentId: string;
      qtDocumentId: string;
    }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resId) => {
        await getScopedBillingDocumentDetail(scope, resId);
      },
    });
    if (replay.replayed) {
      const [receiptDocument, quotationDetail] = await Promise.all([
        getScopedBillingDocumentDetail(scope, replay.result.rcDocumentId),
        getScopedBillingDocumentDetail(scope, replay.result.qtDocumentId),
      ]);
      return { receiptDocument, quotationDetail, replayed: true };
    }
    payloadHash = replay.payloadHash;
    validatedKey = replay.requestKey;
  }

  const installment = await loadScopedInstallment(scope, instId);
  if (installment.status !== "paid") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Receipt (RC) can only be issued for a paid installment"
    );
  }

  let voidOfId: string | null = null;
  if (installment.rcDocumentId !== null) {
    const existingRc = await getScopedBillingDocumentDetail(
      scope,
      installment.rcDocumentId
    );
    if (existingRc.document.status !== "void") {
      throw new DalError(
        409,
        "CONFLICT",
        scope.requestId,
        "An active receipt (RC) is already issued for this installment"
      );
    }
    voidOfId = existingRc.document.id;
  }

  const qtDetail = await getScopedBillingDocumentDetail(
    scope,
    installment.qtDocumentId
  );
  const qt = qtDetail.document;
  if (qt.docType !== "QT" || qt.status === "draft" || qt.status === "void") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Parent quotation is not eligible for receipt issuance"
    );
  }

  const issueDate =
    explicitIssueDate ?? installment.receivedDate ?? getTodayBangkokDateOnly();
  const fiscalYear = Number(issueDate.slice(0, 4));
  const seriesCode = explicitSeriesCode ?? qt.seriesCode;
  const issuerKey = explicitIssuerKey ?? qt.issuerKey;

  const actualWht = installment.actualWhtSatang ?? installment.whtSatang;
  const actualReceived =
    installment.actualReceivedSatang ?? installment.netTransferSatang;
  const rcTerms =
    explicitTerms ??
    (qt.termsSnapshot
      ? `${qt.termsSnapshot}\n${RC_NON_TAX_INVOICE_NOTICE_TH}`.slice(0, 4000)
      : RC_NON_TAX_INVOICE_NOTICE_TH);

  const rcDocumentId = randomUUID();
  const db = scope.bindings.db;

  // T-042: unconditionally require linked Finance receivable + non-void Finance receipt covering actualReceived before issuing RC
  if (installment.financeId === null || installment.financeReceiptId === null) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Receipt (RC) requires a recorded Finance receivable and non-void Finance receipt"
    );
  }

  const activeFinanceRow = await db
    .prepare(
      `SELECT id
       FROM finances
       WHERE workspace_id = ? AND id = ? AND archived_at IS NULL
       LIMIT 1`
    )
    .bind(scope.workspaceId, installment.financeId)
    .first<{ id: string }>();
  if (!activeFinanceRow) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Linked Finance receivable is missing or archived"
    );
  }

  const existingActiveRcForFinance = await db
    .prepare(
      `SELECT id
       FROM billing_documents
       WHERE workspace_id = ?
         AND doc_type = 'RC'
         AND finance_id = ?
         AND status = 'issued'
       LIMIT 1`
    )
    .bind(scope.workspaceId, installment.financeId)
    .first<{ id: string }>();
  if (existingActiveRcForFinance) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "An active receipt (RC) already exists for this finance record"
    );
  }

  const linkedReceiptRow = await db
    .prepare(
      `SELECT id, amount_satang, voided_at
       FROM finance_receipts
       WHERE workspace_id = ? AND id = ? AND finance_id = ?
       LIMIT 1`
    )
    .bind(scope.workspaceId, installment.financeReceiptId, installment.financeId)
    .first<{ id: string; amount_satang: number; voided_at: number | null }>();
  if (!linkedReceiptRow || linkedReceiptRow.voided_at !== null) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Linked Finance receipt is missing or voided"
    );
  }

  const receivedRow = await db
    .prepare(
      `SELECT COALESCE(SUM(amount_satang), 0) AS received_satang
       FROM finance_receipts
       WHERE workspace_id = ? AND finance_id = ? AND voided_at IS NULL`
    )
    .bind(scope.workspaceId, installment.financeId)
    .first<{ received_satang: number }>();
  if (Number(receivedRow?.received_satang ?? 0) < actualReceived) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Recorded finance receipts are less than installment actualReceivedSatang"
    );
  }

  const itemDescription = `${qt.docNo ?? qt.id} · ${installment.label}`.slice(
    0,
    500
  );

  const prevRcMatchSql =
    voidOfId !== null ? "rc_document_id = ?" : "rc_document_id IS NULL";
  const prevRcBindings = voidOfId !== null ? [voidOfId] : [];
  const financeReceiptsCoverageGuardSql = `
           AND EXISTS (
             SELECT 1 FROM finances f
             WHERE f.workspace_id = ?
               AND f.id = ?
               AND f.archived_at IS NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM billing_documents existing_rc
             WHERE existing_rc.workspace_id = ?
               AND existing_rc.doc_type = 'RC'
               AND existing_rc.finance_id = ?
               AND existing_rc.status = 'issued'
           )
           AND EXISTS (
             SELECT 1 FROM finance_receipts fr
             WHERE fr.workspace_id = ?
               AND fr.id = ?
               AND fr.finance_id = ?
               AND fr.voided_at IS NULL
           )
           AND COALESCE((
             SELECT SUM(fr.amount_satang)
             FROM finance_receipts fr
             WHERE fr.workspace_id = ?
               AND fr.finance_id = ?
               AND fr.voided_at IS NULL
           ), 0) >= ?`;
  const financeReceiptsCoverageGuardBindings = [
    scope.workspaceId,
    installment.financeId,
    scope.workspaceId,
    installment.financeId,
    scope.workspaceId,
    installment.financeReceiptId,
    installment.financeId,
    scope.workspaceId,
    installment.financeId,
    actualReceived,
  ];

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT OR IGNORE INTO document_number_counters (
           workspace_id, issuer_key, doc_type, fiscal_year, series_code,
           next_value, updated_at
         ) VALUES (?, ?, 'RC', ?, ?, 1, ?)`
      )
      .bind(scope.workspaceId, issuerKey, fiscalYear, seriesCode, nowMs),
    db
      .prepare(
        `UPDATE document_number_counters
         SET next_value = next_value + 1,
             updated_at = ?
         WHERE workspace_id = ?
           AND issuer_key = ?
           AND doc_type = 'RC'
           AND fiscal_year = ?
           AND series_code = ?`
      )
      .bind(nowMs, scope.workspaceId, issuerKey, fiscalYear, seriesCode),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    db
      .prepare(
        `INSERT INTO billing_documents (
           id, workspace_id, doc_type, issuer_key, series_code, fiscal_year,
           doc_no, status, client_id, job_id, content_id, finance_id,
           parent_qt_id, void_of_id, issue_date, valid_until_date, currency,
           vat_mode, vat_bps, pricing_mode, wht_bps, wht_income_label,
           subtotal_satang, discount_satang, taxable_base_satang,
           vat_satang, gross_total_satang, wht_satang, net_payable_satang,
           issuer_snapshot_json, client_snapshot_json, payment_snapshot_json,
           terms_snapshot, media_rights_snapshot, revision_limit_snapshot,
           template_version, archive_file_id, archive_render_state,
           issued_at, issued_by, accepted_at, accepted_by,
           voided_at, void_by, void_reason,
           created_by, created_at, updated_at, version
         )
         SELECT
           ?, ?, 'RC', ?, ?, ?,
           printf(
             'RC-%s-%04d-%04d',
             ?,
             ?,
             (
               SELECT c.next_value - 1
               FROM document_number_counters c
               WHERE c.workspace_id = ?
                 AND c.issuer_key = ?
                 AND c.doc_type = 'RC'
                 AND c.fiscal_year = ?
                 AND c.series_code = ?
             )
           ),
           'issued', ?, ?, ?, ?,
           ?, ?, ?, NULL, 'THB',
           ?, ?, ?, ?, ?,
           ?, 0, ?,
           ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, NULL, 'none',
           ?, ?, NULL, NULL,
           NULL, NULL, NULL,
           ?, ?, ?, 1
         WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}${financeReceiptsCoverageGuardSql}`
      )
      .bind(
        rcDocumentId,
        scope.workspaceId,
        issuerKey,
        seriesCode,
        fiscalYear,
        seriesCode,
        fiscalYear,
        scope.workspaceId,
        issuerKey,
        fiscalYear,
        seriesCode,
        qt.clientId,
        qt.jobId,
        qt.contentId,
        installment.financeId,
        qt.id,
        voidOfId,
        issueDate,
        qt.vatMode,
        qt.vatBps,
        qt.pricingMode,
        qt.whtBps,
        qt.whtIncomeLabel,
        installment.baseAmountSatang,
        installment.baseAmountSatang,
        installment.vatSatang,
        installment.grossAmountSatang,
        actualWht,
        actualReceived,
        JSON.stringify(qt.issuerSnapshot),
        JSON.stringify(qt.clientSnapshot),
        JSON.stringify(qt.paymentSnapshot),
        rcTerms,
        qt.mediaRightsSnapshot,
        qt.revisionLimitSnapshot,
        qt.templateVersion,
        nowMs,
        scope.userId,
        scope.userId,
        nowMs,
        nowMs,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        ...financeReceiptsCoverageGuardBindings
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    db
      .prepare(
        `INSERT INTO billing_document_items (
           id, workspace_id, document_id, sort_order, source_type, source_id,
           description, qty_x1000, unit_label, unit_price_satang,
           discount_satang, line_total_satang, wht_applicable
         ) VALUES (?, ?, ?, 0, 'manual', NULL, ?, 1000, 'งวด', ?, 0, ?, ?)`
      )
      .bind(
        randomUUID(),
        scope.workspaceId,
        rcDocumentId,
        itemDescription,
        installment.baseAmountSatang,
        installment.baseAmountSatang,
        actualWht > 0 ? 1 : 0
      ),
    db
      .prepare(
        `UPDATE billing_installments
         SET rc_document_id = ?,
             updated_at = ?,
             version = version + 1
         WHERE workspace_id = ?
           AND id = ?
           AND status = 'paid'
           AND ${prevRcMatchSql}
           AND version = ?`
      )
      .bind(
        rcDocumentId,
        nowMs,
        scope.workspaceId,
        instId,
        ...prevRcBindings,
        installment.version
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "billing.installment_issue_rc",
      entityType: "billing_document",
      entityId: rcDocumentId,
      diff: {
        qtDocumentId: qt.id,
        installmentId: instId,
        installmentNo: installment.installmentNo,
        actualReceivedSatang: actualReceived,
        voidOfId,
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
        resourceId: rcDocumentId,
        result: { rcDocumentId, qtDocumentId: qt.id },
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
        rcDocumentId: string;
        qtDocumentId: string;
      }>(scope, error, {
        operation: opName,
        requestKey: validatedKey,
        payload: canonicalPayload,
        nowMs,
        verifyReplayAccess: async (resId) => {
          await getScopedBillingDocumentDetail(scope, resId);
        },
      });
      const [receiptDocument, quotationDetail] = await Promise.all([
        getScopedBillingDocumentDetail(scope, recovered.result.rcDocumentId),
        getScopedBillingDocumentDetail(scope, recovered.result.qtDocumentId),
      ]);
      return { receiptDocument, quotationDetail, replayed: true };
    }
    throw error;
  }

  const [receiptDocument, quotationDetail] = await Promise.all([
    getScopedBillingDocumentDetail(scope, rcDocumentId),
    getScopedBillingDocumentDetail(scope, qt.id),
  ]);
  return { receiptDocument, quotationDetail, replayed: false };
}

export async function updateScopedInstallmentWhtCert(
  scope: Scope,
  installmentId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{
  installment: BillingInstallmentDto;
  detail: BillingDocumentDetailDto;
}> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);
  const instId = installmentId.trim();
  if (!instId) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set([
      "whtCertStatus",
      "whtCertFileId",
      "whtCertReceivedDate",
      "expectedVersion",
    ]),
    scope.requestId
  );

  const whtCertStatus = assertEnumValue(
    body.whtCertStatus,
    BILLING_WHT_CERT_STATUSES,
    scope.requestId,
    "whtCertStatus"
  );
  const whtCertFileId =
    body.whtCertFileId !== undefined
      ? assertOptionalText(body.whtCertFileId, 64, scope.requestId, "whtCertFileId")
      : undefined;
  const whtCertReceivedDate =
    body.whtCertReceivedDate !== undefined
      ? assertValidOptionalDateOnly(
          body.whtCertReceivedDate,
          scope.requestId,
          "whtCertReceivedDate"
        )
      : undefined;
  const expectedVersion = assertExpectedVersion(body.expectedVersion, scope.requestId);

  const current = await loadScopedInstallment(scope, instId);
  if (current.status === "void") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Cannot update 50 Tawi status on a voided installment"
    );
  }
  if (current.version !== expectedVersion) {
    throw new DalError(409, "VERSION_CONFLICT", scope.requestId);
  }

  const nextFileId =
    whtCertFileId !== undefined ? whtCertFileId : current.whtCertFileId;
  if (nextFileId !== null && nextFileId !== current.whtCertFileId) {
    await assertReadyBillingFile(scope, nextFileId, "wht_cert_50tawi");
  }

  const nextReceivedDate =
    whtCertReceivedDate !== undefined
      ? whtCertReceivedDate
      : whtCertStatus === "received"
        ? current.whtCertReceivedDate ?? getTodayBangkokDateOnly()
        : null;

  const nowMs = meta?.nowMs ?? Date.now();
  const db = scope.bindings.db;

  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE billing_installments
           SET wht_cert_status = ?,
               wht_cert_file_id = ?,
               wht_cert_received_date = ?,
               updated_at = ?,
               version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND status != 'void'
             AND version = ?
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(BILLING_STAFF_ROLES)}`
        )
        .bind(
          whtCertStatus,
          nextFileId,
          nextReceivedDate,
          nowMs,
          scope.workspaceId,
          instId,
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
        action: "billing.installment_wht_cert_update",
        entityType: "billing_installment",
        entityId: instId,
        diff: {
          whtCertStatus,
          whtCertFileId: nextFileId,
          whtCertReceivedDate: nextReceivedDate,
        },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  const detail = await getScopedBillingDocumentDetail(scope, current.qtDocumentId);
  const installment = detail.installments.find((i) => i.id === instId);
  if (!installment) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  return { installment, detail };
}

export async function getScopedInstallmentPromptPayQr(
  scope: Scope,
  installmentId: string
): Promise<InstallmentPromptPayQrDto> {
  await assertBillingAccess(scope, BILLING_STAFF_ROLES);

  const installment = await loadScopedInstallment(scope, installmentId);
  if (installment.status === "paid" || installment.status === "void") {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "PromptPay QR is unavailable for paid or voided installments"
    );
  }

  const qtDetail = await getScopedBillingDocumentDetail(
    scope,
    installment.qtDocumentId
  );
  const qt = qtDetail.document;
  if (
    qt.docType !== "QT" ||
    qt.status === "draft" ||
    qt.status === "paid" ||
    qt.status === "void" ||
    qt.status === "expired" ||
    !qt.docNo
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "PromptPay QR is only available for active issued/accepted quotations"
    );
  }

  if (
    qt.validUntilDate !== null &&
    qt.validUntilDate < getTodayBangkokDateOnly()
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Quotation has expired; PromptPay QR is unavailable"
    );
  }

  if (installment.netTransferSatang <= 0) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Installment net transfer amount must be positive"
    );
  }

  const { profile } = await getScopedBillingProfile(scope);
  if (
    !profile ||
    profile.promptpayVerifiedAt === null ||
    !profile.promptpayProxyType ||
    !profile.promptpayProxyValue ||
    !profile.promptpayDisplayName
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "PromptPay account must be verified before generating a QR code"
    );
  }

  // T-044: validate QT paymentSnapshot matches current verified PromptPay profile
  const snap = qt.paymentSnapshot;
  const snapType =
    typeof snap.promptpayProxyType === "string" && snap.promptpayProxyType
      ? snap.promptpayProxyType
      : null;
  const snapValue =
    typeof snap.promptpayProxyValue === "string" && snap.promptpayProxyValue
      ? snap.promptpayProxyValue
      : null;
  const snapName =
    typeof snap.promptpayDisplayName === "string" && snap.promptpayDisplayName
      ? snap.promptpayDisplayName
      : null;
  const snapVerifiedAt =
    snap.promptpayVerifiedAt !== null && snap.promptpayVerifiedAt !== undefined
      ? Number(snap.promptpayVerifiedAt)
      : null;

  if (snapType === null || snapValue === null || snapName === null) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Quotation was issued without PromptPay details; PromptPay QR is unavailable"
    );
  }
  if (
    snapType !== profile.promptpayProxyType ||
    snapValue !== profile.promptpayProxyValue ||
    snapName !== profile.promptpayDisplayName
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Workspace PromptPay profile no longer matches this quotation's payment snapshot"
    );
  }
  if (
    snapVerifiedAt !== null &&
    snapVerifiedAt !== profile.promptpayVerifiedAt
  ) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Workspace PromptPay verification no longer matches this quotation's payment snapshot"
    );
  }

  const qr = generatePromptPayQr({
    proxyType: profile.promptpayProxyType,
    proxyValue: profile.promptpayProxyValue,
    amountSatang: installment.netTransferSatang,
  });

  return {
    installmentId: installment.id,
    qtDocumentId: qt.id,
    qtDocNo: qt.docNo,
    installmentNo: installment.installmentNo,
    label: installment.label,
    amountSatang: installment.netTransferSatang,
    amountBaht: formatSatangDecimal(installment.netTransferSatang),
    currency: "THB",
    proxyType: qr.proxyType,
    maskedProxy: qr.maskedProxy,
    verifiedRecipientName: profile.promptpayDisplayName,
    promptpayVerifiedAt: profile.promptpayVerifiedAt,
    qrVersion: qr.qrVersion,
    qrSize: qr.qrSize,
    eccLevel: qr.eccLevel,
    payload: qr.payload,
    svg: qr.svg,
    disclaimerTh: PROMPTPAY_DISCLAIMER_TH,
    disclaimerEn: PROMPTPAY_DISCLAIMER_EN,
  };
}
