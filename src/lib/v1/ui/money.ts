import {
  MAX_MONEY_SATANG,
  type DerivedFinanceStatus,
  type WithholdingBase,
  type WithholdingBps,
} from "@/lib/v1/dal/constants";

/**
 * Pure string-to-integer-satang parser without floating-point arithmetic (§4.4).
 * Accepts optional commas and up to 2 decimal places (e.g. "12,345.67" -> 1234567).
 * Returns null for malformed, negative, or out-of-range values.
 */
export function parseThbToSatang(
  raw: string,
  options?: { allowZero?: boolean }
): number | null {
  const cleaned = raw.replace(/,/g, "").trim();
  if (cleaned.length === 0) {
    return options?.allowZero ? 0 : null;
  }
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) {
    return null;
  }
  const wholePart = Number(match[1]);
  if (!Number.isSafeInteger(wholePart)) {
    return null;
  }
  const fracRaw = match[2] ?? "";
  const fracPart = Number(fracRaw.padEnd(2, "0"));
  const satang = wholePart * 100 + fracPart;
  if (!Number.isSafeInteger(satang) || satang > MAX_MONEY_SATANG) {
    return null;
  }
  if (!options?.allowZero && satang <= 0) {
    return null;
  }
  return satang;
}

/**
 * Formats integer satang as a plain editable THB string (e.g. 125050 -> "1250.50", 10000 -> "100").
 */
export function satangToThbInput(satang: number): string {
  if (!Number.isFinite(satang)) {
    return "0";
  }
  const truncated = Math.trunc(satang);
  const abs = Math.abs(truncated);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  const sign = truncated < 0 ? "-" : "";
  if (frac === 0) {
    return `${sign}${whole}`;
  }
  return `${sign}${whole}.${String(frac).padStart(2, "0")}`;
}

/**
 * Formats integer satang for right-aligned tabular currency display.
 */
export function formatSatangCurrency(
  satang: number,
  locale: "th" | "en",
  currency = "THB"
): string {
  const truncated = Math.trunc(satang);
  const abs = Math.abs(truncated);
  const hasSatang = abs % 100 !== 0;
  const amount = truncated / 100;
  try {
    return new Intl.NumberFormat(locale === "th" ? "th-TH" : "en-US", {
      style: "currency",
      currency: currency || "THB",
      minimumFractionDigits: hasSatang ? 2 : 0,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    const sign = truncated < 0 ? "-" : "";
    const whole = Math.floor(abs / 100).toLocaleString("en-US");
    const frac = hasSatang ? `.${String(abs % 100).padStart(2, "0")}` : "";
    return `${sign}${currency || "THB"} ${whole}${frac}`;
  }
}

export interface ClientFinancePreview {
  grossSatang: number;
  withholdingBaseSatang: number;
  withholdingSatang: number;
  expectedNetSatang: number;
  receivedSatang: number;
  outstandingSatang: number;
  derivedStatus: DerivedFinanceStatus;
}

/**
 * Client-safe mirror of DAL `computeFinanceNumbers` (§4.4 integer satang round-half-up).
 */
export function computeFinancePreview(params: {
  feeSatang: number;
  commissionIncomeSatang: number;
  withholdingBps: WithholdingBps;
  withholdingBase: WithholdingBase;
  receivedSatang: number;
}): ClientFinancePreview {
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
