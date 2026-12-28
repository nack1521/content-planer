import { DalError } from "@/lib/v1/dal/errors";
import { assertValidScope, type Scope, type WorkspaceRole } from "@/lib/v1/dal/scope";

// Explicit SQL column lists — SELECT * is prohibited in tenant DTO queries (§4.1 / §5 #7).
export const JOB_STAFF_SELECT_SQL = `
  j.id, j.workspace_id, j.code, j.title, j.brand, j.mode,
  j.clip_count, j.post_count, j.description, j.brief_url, j.location,
  j.budget_satang, j.terms, j.private_notes, j.status, j.received_at,
  j.deadline_date, j.accepted_date, j.shoot_date, j.edit_date, j.publish_date,
  j.inquiry_status, j.shipping_status, j.delivery_status,
  j.cancel_reason, j.archived_at, j.created_at, j.updated_at, j.version
`;

export const JOB_VIEWER_SELECT_SQL = `
  j.id, j.workspace_id, j.code, j.title, j.brand, j.mode,
  j.clip_count, j.post_count, j.description, j.brief_url, j.location,
  j.terms, j.status, j.received_at, j.deadline_date,
  j.accepted_date, j.shoot_date, j.edit_date, j.publish_date,
  j.inquiry_status, j.shipping_status, j.delivery_status,
  j.cancel_reason, j.archived_at, j.created_at, j.updated_at, j.version
`;

export const JOB_KOL_SELECT_SQL = `
  j.id, j.workspace_id, j.code, j.title, j.brand, j.mode,
  j.clip_count, j.post_count, j.description, j.brief_url, j.location,
  j.terms, j.status, j.received_at, j.deadline_date,
  j.accepted_date, j.shoot_date, j.edit_date, j.publish_date,
  j.shipping_status, j.delivery_status,
  j.archived_at, j.created_at, j.updated_at, j.version,
  ja.fee_satang AS kol_agreed_fee_satang
`;

export const CONTENT_ITEM_SELECT_SQL = `
  c.id, c.workspace_id, c.code, c.job_id, c.assigned_to, c.pillar_id,
  c.title, c.objective, c.platforms_json, c.format, c.goal,
  c.content_type, c.media_kind, c.status, c.progress,
  c.publish_date, c.publish_at, c.publish_time_known,
  c.product_received_date, c.accepted_date, c.shoot_date, c.edit_date,
  c.hook, c.production_detail, c.caption, c.cta,
  c.hashtags_json, c.notes, c.archived_at,
  c.created_at, c.updated_at, c.version
`;

export const CONTENT_ITEM_REDACTED_SELECT_SQL = `
  c.id, c.workspace_id, c.code, c.job_id, c.assigned_to, c.pillar_id,
  c.title, c.objective, c.platforms_json, c.format, c.goal,
  c.content_type, c.media_kind, c.status, c.progress,
  c.publish_date, c.publish_at, c.publish_time_known,
  c.product_received_date, c.accepted_date, c.shoot_date, c.edit_date,
  c.hook, c.production_detail, c.caption, c.cta,
  c.hashtags_json, c.archived_at,
  c.created_at, c.updated_at, c.version
`;

export function canReadContentNotes(role: WorkspaceRole): boolean {
  return role !== "viewer" && role !== "kol";
}

export function getContentItemSelectSqlForRole(role: WorkspaceRole): string {
  return canReadContentNotes(role)
    ? CONTENT_ITEM_SELECT_SQL
    : CONTENT_ITEM_REDACTED_SELECT_SQL;
}

export const TASK_SUMMARY_SELECT_SQL = `
  t.id, t.workspace_id, t.content_id, t.title, t.status,
  t.due_date, t.priority, t.task_type, t.updated_at, t.version
`;

export interface JobProductionDto {
  id: string;
  workspaceId: string;
  code: string;
  title: string;
  brand: string | null;
  mode: string;
  clipCount: number;
  postCount: number;
  description: string | null;
  briefUrl: string | null;
  location: string | null;
  terms: string | null;
  status: string;
  receivedAt: number | null;
  deadlineDate: string | null;
  acceptedDate: string | null;
  shootDate: string | null;
  editDate: string | null;
  publishDate: string | null;
  shippingStatus: string;
  deliveryStatus: string;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface JobStaffDto extends JobProductionDto {
  budgetSatang: number;
  privateNotes: string | null;
  inquiryStatus: string;
  cancelReason: string | null;
}

export interface JobViewerDto extends JobProductionDto {
  inquiryStatus: string;
  cancelReason: string | null;
}

export interface JobKolDto extends JobProductionDto {
  agreedFeeSatang: number;
}

export type RoleScopedJobDto = JobStaffDto | JobViewerDto | JobKolDto;

export interface RawJobRow {
  id: string;
  workspace_id: string;
  code: string;
  title: string;
  brand: string | null;
  mode: string;
  clip_count: number;
  post_count: number;
  description: string | null;
  brief_url: string | null;
  location: string | null;
  budget_satang?: number;
  terms: string | null;
  private_notes?: string | null;
  status: string;
  received_at: number | null;
  deadline_date: string | null;
  accepted_date?: string | null;
  shoot_date?: string | null;
  edit_date?: string | null;
  publish_date?: string | null;
  inquiry_status?: string;
  shipping_status: string;
  delivery_status: string;
  cancel_reason?: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
  kol_agreed_fee_satang?: number;
}

/**
 * Projects a job row strictly according to the caller's role allowlist (§3.2 / SEC05 / SEC22).
 * - Owner / Manager / Secretary: full staff projection including budgetSatang & privateNotes
 * - Viewer: production projection only (zero financial fields, zero privateNotes)
 * - KOL: assigned projection with own agreedFeeSatang only (zero budgetSatang, zero privateNotes)
 */
export function projectJobForRole(
  role: WorkspaceRole,
  row: RawJobRow
): RoleScopedJobDto {
  const base: JobProductionDto = {
    id: row.id,
    workspaceId: row.workspace_id,
    code: row.code,
    title: row.title,
    brand: row.brand,
    mode: row.mode,
    clipCount: row.clip_count,
    postCount: row.post_count,
    description: row.description,
    briefUrl: row.brief_url,
    location: row.location,
    terms: row.terms,
    status: row.status,
    receivedAt: row.received_at,
    deadlineDate: row.deadline_date,
    acceptedDate: row.accepted_date ?? null,
    shootDate: row.shoot_date ?? null,
    editDate: row.edit_date ?? null,
    publishDate: row.publish_date ?? null,
    shippingStatus: row.shipping_status,
    deliveryStatus: row.delivery_status,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };

  if (role === "kol") {
    return {
      ...base,
      agreedFeeSatang: Number(row.kol_agreed_fee_satang ?? 0),
    };
  }

  if (role === "viewer") {
    return {
      ...base,
      inquiryStatus: row.inquiry_status ?? "none",
      cancelReason: row.cancel_reason ?? null,
    };
  }

  return {
    ...base,
    budgetSatang: Number(row.budget_satang ?? 0),
    privateNotes: row.private_notes ?? null,
    inquiryStatus: row.inquiry_status ?? "none",
    cancelReason: row.cancel_reason ?? null,
  };
}

export interface ContentItemDto {
  id: string;
  workspaceId: string;
  code: string;
  jobId: string | null;
  assignedTo: string | null;
  pillarId: string | null;
  title: string;
  objective: string | null;
  platforms: string[];
  format: string | null;
  goal: string | null;
  contentType: string;
  mediaKind: string;
  status: string;
  progress: number;
  publishDate: string | null;
  publishAt: number | null;
  publishTimeKnown: boolean;
  productReceivedDate: string | null;
  acceptedDate: string | null;
  shootDate: string | null;
  editDate: string | null;
  hook: string | null;
  productionDetail: string | null;
  caption: string | null;
  cta: string | null;
  hashtags: string[];
  notes?: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface RawContentItemRow {
  id: string;
  workspace_id: string;
  code: string;
  job_id: string | null;
  assigned_to: string | null;
  pillar_id: string | null;
  title: string;
  objective: string | null;
  platforms_json: string;
  format: string | null;
  goal: string | null;
  content_type: string;
  media_kind: string;
  status: string;
  progress: number;
  publish_date: string | null;
  publish_at: number | null;
  publish_time_known: number;
  product_received_date: string | null;
  accepted_date?: string | null;
  shoot_date: string | null;
  edit_date: string | null;
  hook: string | null;
  production_detail: string | null;
  caption: string | null;
  cta: string | null;
  hashtags_json: string;
  notes?: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

function safeParseStringArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function projectContentItemForRole(
  row: RawContentItemRow,
  role: WorkspaceRole
): ContentItemDto {
  const projected: ContentItemDto = {
    id: row.id,
    workspaceId: row.workspace_id,
    code: row.code,
    jobId: row.job_id,
    assignedTo: row.assigned_to,
    pillarId: row.pillar_id,
    title: row.title,
    objective: row.objective,
    platforms: safeParseStringArray(row.platforms_json),
    format: row.format,
    goal: row.goal,
    contentType: row.content_type,
    mediaKind: row.media_kind,
    status: row.status,
    progress: row.progress,
    publishDate: row.publish_date,
    publishAt: row.publish_at,
    publishTimeKnown: row.publish_time_known === 1,
    productReceivedDate: row.product_received_date,
    acceptedDate: row.accepted_date ?? null,
    shootDate: row.shoot_date,
    editDate: row.edit_date,
    hook: row.hook,
    productionDetail: row.production_detail,
    caption: row.caption,
    cta: row.cta,
    hashtags: safeParseStringArray(row.hashtags_json),
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
  if (canReadContentNotes(role)) {
    projected.notes = row.notes ?? null;
  }
  return projected;
}

export function projectContentItem(row: RawContentItemRow): ContentItemDto {
  return projectContentItemForRole(row, "owner");
}

export interface FinanceStaffDto {
  id: string;
  workspaceId: string;
  contentId: string;
  feeSatang: number;
  commissionIncomeSatang: number;
  withholdingBps: number;
  withholdingBase: string;
  dueDate: string | null;
  invoiceFileId: string | null;
  version: number;
}

export interface RawFinanceRow {
  id: string;
  workspace_id: string;
  content_id: string;
  fee_satang: number;
  commission_income_satang: number;
  withholding_bps: number;
  withholding_base: string;
  due_date: string | null;
  invoice_file_id: string | null;
  version: number;
}

const FINANCIAL_READ_ROLES = new Set<WorkspaceRole>([
  "owner",
  "manager",
  "secretary",
]);

export function assertFinancialReadScope(scope: Scope): void {
  assertValidScope(scope);
  if (!FINANCIAL_READ_ROLES.has(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
}

export function projectFinanceForScope(
  scope: Scope,
  row: RawFinanceRow
): FinanceStaffDto {
  assertFinancialReadScope(scope);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    contentId: row.content_id,
    feeSatang: row.fee_satang,
    commissionIncomeSatang: row.commission_income_satang,
    withholdingBps: row.withholding_bps,
    withholdingBase: row.withholding_base,
    dueDate: row.due_date,
    invoiceFileId: row.invoice_file_id,
    version: row.version,
  };
}

export interface ScopedTaskSummaryDto {
  id: string;
  workspaceId: string;
  contentId: string | null;
  title: string;
  status: string;
  dueDate: string | null;
  priority: string | null;
  taskType: string | null;
  updatedAt: number;
  version: number;
}

export interface RawTaskSummaryRow {
  id: string;
  workspace_id: string;
  content_id: string | null;
  title: string;
  status: string;
  due_date: string | null;
  priority: string | null;
  task_type: string | null;
  updated_at: number;
  version: number;
}

export function projectTaskSummary(
  row: RawTaskSummaryRow
): ScopedTaskSummaryDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    contentId: row.content_id,
    title: row.title,
    status: row.status,
    dueDate: row.due_date,
    priority: row.priority,
    taskType: row.task_type,
    updatedAt: row.updated_at,
    version: row.version,
  };
}
