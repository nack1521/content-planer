import { MAX_QTY_X1000 } from "@/lib/v1/billing/money-tax";
import type {
  BillingDocumentDto,
  BillingProfileDto,
} from "@/lib/v1/dal/billing";
import type {
  BillingUploadableFilePurpose,
  ScopedBillingFileDto,
} from "@/lib/v1/dal/billing-files";
import type { V1Locale, V1Messages } from "@/lib/v1/i18n";

export const MAX_BRANDING_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_WHT_PDF_BYTES = 10 * 1024 * 1024;

export function getTodayBangkokDate(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Bangkok",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function isQuotationExpiredByDate(
  doc: Pick<BillingDocumentDto, "docType" | "validUntilDate">
): boolean {
  return (
    doc.docType === "QT" &&
    doc.validUntilDate !== null &&
    doc.validUntilDate < getTodayBangkokDate()
  );
}

/**
 * Mirrors server-side T-044 rule in getScopedInstallmentPromptPayQr:
 * rejects if snapshot lacks PromptPay details, if proxy/name changed, or if
 * a locked promptpayVerifiedAt timestamp no longer matches the current profile.
 */
export function doesProfileMatchPaymentSnapshot(
  profile: BillingProfileDto | null,
  paymentSnapshot: Record<string, unknown>
): boolean {
  if (
    !profile ||
    profile.promptpayVerifiedAt === null ||
    !profile.promptpayProxyType ||
    !profile.promptpayProxyValue ||
    !profile.promptpayDisplayName
  ) {
    return false;
  }
  const snapType =
    typeof paymentSnapshot.promptpayProxyType === "string" &&
    paymentSnapshot.promptpayProxyType
      ? paymentSnapshot.promptpayProxyType
      : null;
  const snapValue =
    typeof paymentSnapshot.promptpayProxyValue === "string" &&
    paymentSnapshot.promptpayProxyValue
      ? paymentSnapshot.promptpayProxyValue
      : null;
  const snapName =
    typeof paymentSnapshot.promptpayDisplayName === "string" &&
    paymentSnapshot.promptpayDisplayName
      ? paymentSnapshot.promptpayDisplayName
      : null;
  const snapVerifiedAt =
    paymentSnapshot.promptpayVerifiedAt !== null &&
    paymentSnapshot.promptpayVerifiedAt !== undefined
      ? Number(paymentSnapshot.promptpayVerifiedAt)
      : null;

  if (snapType === null || snapValue === null || snapName === null) {
    return false;
  }
  if (
    snapType !== profile.promptpayProxyType ||
    snapValue !== profile.promptpayProxyValue ||
    snapName !== profile.promptpayDisplayName
  ) {
    return false;
  }
  if (
    snapVerifiedAt !== null &&
    snapVerifiedAt !== profile.promptpayVerifiedAt
  ) {
    return false;
  }
  return true;
}

/**
 * Formats integer satang with exact 2 decimals and thousands separators (zero float loss).
 */
export function formatSatangFixed(satang: number, locale: V1Locale): string {
  const truncated = Math.trunc(satang);
  const negative = truncated < 0;
  const abs = Math.abs(truncated);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  const wholeFormatted = new Intl.NumberFormat(
    locale === "th" ? "th-TH" : "en-US"
  ).format(whole);
  return `${negative ? "-" : ""}${wholeFormatted}.${frac}`;
}

export function formatSatangBaht(satang: number, locale: V1Locale): string {
  return `฿${formatSatangFixed(satang, locale)}`;
}

export function formatSignedSatangBaht(satang: number, locale: V1Locale): string {
  const truncated = Math.trunc(satang);
  if (truncated > 0) {
    return `+฿${formatSatangFixed(truncated, locale)}`;
  }
  if (truncated < 0) {
    return `-฿${formatSatangFixed(Math.abs(truncated), locale)}`;
  }
  return `฿0.00`;
}

/**
 * Parses a decimal quantity string with up to 3 fraction digits into integer qty_x1000.
 */
export function parseQtyToX1000(raw: string): number | null {
  const cleaned = raw.replace(/,/g, "").trim();
  const match = /^(\d+)(?:\.(\d{1,3}))?$/.exec(cleaned);
  if (!match) {
    return null;
  }
  const whole = Number(match[1]);
  const frac = Number((match[2] ?? "").padEnd(3, "0"));
  const result = whole * 1000 + frac;
  if (!Number.isInteger(result) || result <= 0 || result > MAX_QTY_X1000) {
    return null;
  }
  return result;
}

export function formatQtyX1000(qtyX1000: number): string {
  const whole = Math.floor(qtyX1000 / 1000);
  const frac = qtyX1000 % 1000;
  if (frac === 0) {
    return String(whole);
  }
  return `${whole}.${String(frac).padStart(3, "0").replace(/0+$/, "")}`;
}

/**
 * Parses a percentage string ("0".."15" with up to 2 decimals) into integer bps (0..1500).
 */
export function parsePercentToBps(raw: string, maxBps = 1500): number | null {
  const cleaned = raw.replace(/,/g, "").trim();
  if (!cleaned) {
    return 0;
  }
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) {
    return null;
  }
  const whole = Number(match[1]);
  const frac = Number((match[2] ?? "").padEnd(2, "0"));
  const bps = whole * 100 + frac;
  if (!Number.isInteger(bps) || bps < 0 || bps > maxBps) {
    return null;
  }
  return bps;
}

export function bpsToPercentString(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = bps % 100;
  if (frac === 0) {
    return String(whole);
  }
  return `${whole}.${String(frac).padStart(2, "0").replace(/0+$/, "")}`;
}

export function formatBangkokTimestamp(ms: number | null, locale: V1Locale): string {
  if (!ms) return "";
  try {
    return new Intl.DateTimeFormat(locale === "th" ? "th-TH" : "en-US", {
      timeZone: "Asia/Bangkok",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 16);
  }
}

export function billingFileReadUrl(workspaceId: string, fileId: string): string {
  return `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/files/${encodeURIComponent(fileId)}`;
}

export function svgToSafeDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function maskProxyDisplay(
  proxyType: string | null,
  proxyValue: string | null
): string {
  if (!proxyValue) return "";
  const digits = proxyValue.replace(/\D/g, "");
  if (digits.length <= 4) return "****";
  const tail = digits.slice(-4);
  if (proxyType === "mobile" && digits.length === 10) {
    return `${digits.slice(0, 3)}-XXX-${tail}`;
  }
  return `${"*".repeat(digits.length - 4)}${tail}`;
}

export interface ApiErrorInfo {
  status: number;
  code: string;
  requestId: string | null;
  text: string;
}

export function formatBillingApiError(
  status: number,
  payload: { code?: string; requestId?: string } | null,
  messages: V1Messages
): ApiErrorInfo {
  const code = payload?.code ?? "SERVICE_UNAVAILABLE";
  const requestId = payload?.requestId ?? null;
  const b = messages.billing;

  let text = messages.app.genericError;
  if (status === 401) {
    text = b.errorUnauthorized;
  } else if (status === 403) {
    text = b.errorForbidden;
  } else if (status === 404) {
    text = b.errorNotFound;
  } else if (status === 409) {
    text =
      code === "VERSION_CONFLICT"
        ? messages.app.conflictError
        : code === "IDEMPOTENCY_PAYLOAD_MISMATCH"
          ? b.errorIdempotencyMismatch
          : b.errorConflict;
  } else if (status === 422) {
    text =
      code === "QUOTA_EXCEEDED" ? b.errorQuotaExceeded : b.errorInvalidInput;
  } else if (status >= 500 || status === 0) {
    text = b.errorServiceUnavailable;
  }

  return { status, code, requestId, text };
}

/**
 * Uploads a private billing file through the 3-step Phase 1A R2 pipeline:
 * 1) POST /billing/files/upload-url
 * 2) PUT  uploadUrl (signed quarantine token)
 * 3) POST /billing/files/[fileId]/finalize
 */
export async function uploadBillingFileFlow(params: {
  workspaceId: string;
  purpose: BillingUploadableFilePurpose;
  file: File;
  signal?: AbortSignal;
}): Promise<
  | { ok: true; file: ScopedBillingFileDto }
  | { ok: false; status: number; code: string; requestId: string | null }
> {
  const { workspaceId, purpose, file, signal } = params;
  const maxBytes =
    purpose === "wht_cert_50tawi" ? MAX_WHT_PDF_BYTES : MAX_BRANDING_FILE_BYTES;
  if (file.size <= 0 || file.size > maxBytes) {
    return { ok: false, status: 422, code: "INVALID_INPUT", requestId: null };
  }

  const declaredMime =
    file.type || (purpose === "wht_cert_50tawi" ? "application/pdf" : "");

  const initRes = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/files/upload-url`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        purpose,
        originalName: file.name || "upload",
        declaredMime,
        sizeBytes: file.size,
      }),
      signal,
    }
  );
  const initData = (await initRes.json().catch(() => null)) as {
    ok?: boolean;
    file?: ScopedBillingFileDto;
    uploadUrl?: string;
    code?: string;
    requestId?: string;
  } | null;

  if (!initRes.ok || !initData?.file || !initData.uploadUrl) {
    return {
      ok: false,
      status: initRes.status,
      code: initData?.code ?? "INVALID_INPUT",
      requestId: initData?.requestId ?? null,
    };
  }

  // Convert absolute uploadUrl to same-origin path when running behind proxy/localhost
  let putTarget = initData.uploadUrl;
  try {
    const parsed = new URL(initData.uploadUrl);
    putTarget = `${parsed.pathname}${parsed.search}`;
  } catch {
    // Keep as-is if already relative
  }

  const putRes = await fetch(putTarget, {
    method: "PUT",
    headers: { "Content-Type": declaredMime || "application/octet-stream" },
    body: file,
    signal,
  });
  const putData = (await putRes.json().catch(() => null)) as {
    ok?: boolean;
    code?: string;
    requestId?: string;
  } | null;

  if (!putRes.ok || !putData?.ok) {
    return {
      ok: false,
      status: putRes.status,
      code: putData?.code ?? "SERVICE_UNAVAILABLE",
      requestId: putData?.requestId ?? null,
    };
  }

  const finRes = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/files/${encodeURIComponent(initData.file.id)}/finalize`,
    {
      method: "POST",
      credentials: "same-origin",
      signal,
    }
  );
  const finData = (await finRes.json().catch(() => null)) as {
    ok?: boolean;
    file?: ScopedBillingFileDto;
    code?: string;
    requestId?: string;
  } | null;

  if (!finRes.ok || !finData?.file) {
    return {
      ok: false,
      status: finRes.status,
      code: finData?.code ?? "INVALID_INPUT",
      requestId: finData?.requestId ?? null,
    };
  }

  return { ok: true, file: finData.file };
}
