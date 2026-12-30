import { MAX_MONEY_SATANG } from "@/lib/v1/dal/constants";

export const BILLING_VAT_MODES = [
  "none",
  "exempt",
  "zero_rated",
  "exclusive",
  "inclusive",
] as const;

export type BillingVatMode = (typeof BILLING_VAT_MODES)[number];

export const BILLING_PRICING_MODES = ["gross", "net_after_wht"] as const;
export type BillingPricingMode = (typeof BILLING_PRICING_MODES)[number];

export const DEFAULT_THAI_VAT_BPS = 700;
export const MAX_BILLING_VAT_BPS = 1500;
export const MAX_BILLING_WHT_BPS = 1500;
export const MAX_QTY_X1000 = 1_000_000_000;

const ZERO = BigInt(0);
const TWO = BigInt(2);
const HUNDRED = BigInt(100);
const BPS_DENOMINATOR = BigInt(10_000);
const QTY_DENOMINATOR = BigInt(1_000);
const MAX_MONEY_SATANG_BIGINT = BigInt(MAX_MONEY_SATANG);

function assertSafeNonNegativeBigIntMoney(value: bigint, label: string): number {
  if (value < ZERO || value > MAX_MONEY_SATANG_BIGINT) {
    throw new RangeError(`${label} exceeds safe satang bounds`);
  }
  return Number(value);
}

function assertIntegerInRange(
  value: number,
  min: number,
  max: number,
  label: string
): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * Exact integer round-half-up for non-negative numerators and positive denominators.
 * Uses BigInt exclusively so large satang products never lose precision.
 */
export function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= ZERO) {
    throw new RangeError("denominator must be positive");
  }
  if (numerator < ZERO) {
    throw new RangeError("numerator must be non-negative");
  }
  return (numerator + denominator / TWO) / denominator;
}

export interface BillingLineInput {
  qtyX1000: number;
  unitPriceSatang: number;
  discountSatang?: number;
  whtApplicable: boolean;
}

export interface ComputedBillingLine {
  qtyX1000: number;
  unitPriceSatang: number;
  discountSatang: number;
  grossLineSatang: number;
  lineTotalSatang: number;
  whtApplicable: boolean;
}

export function computeLineTotalSatang(
  input: Pick<BillingLineInput, "qtyX1000" | "unitPriceSatang" | "discountSatang">
): { grossLineSatang: number; lineTotalSatang: number; discountSatang: number } {
  const qtyX1000 = assertIntegerInRange(
    input.qtyX1000,
    1,
    MAX_QTY_X1000,
    "qtyX1000"
  );
  const unitPriceSatang = assertIntegerInRange(
    input.unitPriceSatang,
    0,
    MAX_MONEY_SATANG,
    "unitPriceSatang"
  );
  const discountSatang = assertIntegerInRange(
    input.discountSatang ?? 0,
    0,
    MAX_MONEY_SATANG,
    "discountSatang"
  );

  const grossLineBig = roundHalfUp(
    BigInt(qtyX1000) * BigInt(unitPriceSatang),
    QTY_DENOMINATOR
  );
  const discountBig = BigInt(discountSatang);
  if (discountBig > grossLineBig) {
    throw new RangeError("line discountSatang cannot exceed line gross amount");
  }

  return {
    grossLineSatang: assertSafeNonNegativeBigIntMoney(grossLineBig, "grossLineSatang"),
    discountSatang,
    lineTotalSatang: assertSafeNonNegativeBigIntMoney(
      grossLineBig - discountBig,
      "lineTotalSatang"
    ),
  };
}

export interface ReverseNetAfterWhtResult {
  targetNetSatang: number;
  whtBps: number;
  baseSatang: number;
  whtSatang: number;
  verifiedNetSatang: number;
  roundingDeltaSatang: number;
}

/**
 * Computes pre-WHT base from an agreed net-after-WHT amount:
 *   base = roundHalfUp(net * 10000, 10000 - whtBps)
 * and back-verifies `verifiedNet = base - roundHalfUp(base * whtBps, 10000)`
 * so any 1-satang rounding delta is surfaced explicitly.
 */
export function computeReverseNetAfterWht(input: {
  targetNetSatang: number;
  whtBps: number;
}): ReverseNetAfterWhtResult {
  const targetNetSatang = assertIntegerInRange(
    input.targetNetSatang,
    0,
    MAX_MONEY_SATANG,
    "targetNetSatang"
  );
  const whtBps = assertIntegerInRange(
    input.whtBps,
    0,
    MAX_BILLING_WHT_BPS,
    "whtBps"
  );

  const targetBig = BigInt(targetNetSatang);
  const whtBpsBig = BigInt(whtBps);
  const baseBig = roundHalfUp(
    targetBig * BPS_DENOMINATOR,
    BPS_DENOMINATOR - whtBpsBig
  );
  const whtBig = roundHalfUp(baseBig * whtBpsBig, BPS_DENOMINATOR);
  const verifiedNetBig = baseBig - whtBig;
  const roundingDeltaBig = verifiedNetBig - targetBig;

  return {
    targetNetSatang,
    whtBps,
    baseSatang: assertSafeNonNegativeBigIntMoney(baseBig, "baseSatang"),
    whtSatang: assertSafeNonNegativeBigIntMoney(whtBig, "whtSatang"),
    verifiedNetSatang: assertSafeNonNegativeBigIntMoney(
      verifiedNetBig,
      "verifiedNetSatang"
    ),
    roundingDeltaSatang: Number(roundingDeltaBig),
  };
}

export interface ComputeDocumentTotalsInput {
  items: readonly BillingLineInput[];
  documentDiscountSatang?: number;
  vatMode: BillingVatMode;
  vatBps?: number;
  pricingMode?: BillingPricingMode;
  whtBps?: number;
}

export interface ComputedDocumentTotals {
  lines: ComputedBillingLine[];
  vatMode: BillingVatMode;
  effectiveVatBps: number;
  pricingMode: BillingPricingMode;
  whtBps: number;
  subtotalSatang: number;
  discountSatang: number;
  taxableBaseSatang: number;
  vatSatang: number;
  grossTotalSatang: number;
  whtBaseSatang: number;
  whtSatang: number;
  netPayableSatang: number;
  verifiedNetSatang: number | null;
  roundingDeltaSatang: number;
}

/**
 * Computes all QT/RC totals in exact integer satang with zero floating point.
 * Supports all 5 Thai VAT modes (`none`, `exempt`, `zero_rated`, `exclusive`, `inclusive`),
 * both `gross` and `net_after_wht` pricing modes, and configurable `whtBps` (0..1500).
 */
export function computeDocumentTotals(
  input: ComputeDocumentTotalsInput
): ComputedDocumentTotals {
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new RangeError("At least one line item is required");
  }

  const vatMode = input.vatMode;
  if (!(BILLING_VAT_MODES as readonly string[]).includes(vatMode)) {
    throw new RangeError(`Unsupported vatMode: ${String(vatMode)}`);
  }

  const pricingMode: BillingPricingMode = input.pricingMode ?? "gross";
  if (!(BILLING_PRICING_MODES as readonly string[]).includes(pricingMode)) {
    throw new RangeError(`Unsupported pricingMode: ${String(pricingMode)}`);
  }

  const rawVatBps =
    input.vatBps !== undefined
      ? assertIntegerInRange(input.vatBps, 0, MAX_BILLING_VAT_BPS, "vatBps")
      : vatMode === "exclusive" || vatMode === "inclusive"
        ? DEFAULT_THAI_VAT_BPS
        : 0;
  const effectiveVatBps =
    vatMode === "exclusive" || vatMode === "inclusive" ? rawVatBps : 0;

  const whtBps = assertIntegerInRange(
    input.whtBps ?? 0,
    0,
    MAX_BILLING_WHT_BPS,
    "whtBps"
  );
  const documentDiscountSatang = assertIntegerInRange(
    input.documentDiscountSatang ?? 0,
    0,
    MAX_MONEY_SATANG,
    "documentDiscountSatang"
  );

  const lines: ComputedBillingLine[] = [];
  let subtotalBig = ZERO;
  let whtEligibleRawBig = ZERO;

  for (const item of input.items) {
    const computed = computeLineTotalSatang(item);
    const lineBig = BigInt(computed.lineTotalSatang);
    subtotalBig += lineBig;
    if (item.whtApplicable) {
      whtEligibleRawBig += lineBig;
    }
    lines.push({
      qtyX1000: item.qtyX1000,
      unitPriceSatang: item.unitPriceSatang,
      discountSatang: computed.discountSatang,
      grossLineSatang: computed.grossLineSatang,
      lineTotalSatang: computed.lineTotalSatang,
      whtApplicable: item.whtApplicable,
    });
  }

  const discountBig = BigInt(documentDiscountSatang);
  if (discountBig > subtotalBig) {
    throw new RangeError("documentDiscountSatang cannot exceed subtotalSatang");
  }

  const netAfterDiscountBig = subtotalBig - discountBig;
  const whtDiscountBig =
    discountBig > ZERO && subtotalBig > ZERO
      ? roundHalfUp(discountBig * whtEligibleRawBig, subtotalBig)
      : ZERO;
  const whtEligibleAfterDiscountBig = whtEligibleRawBig - whtDiscountBig;
  const nonWhtAfterDiscountBig = netAfterDiscountBig - whtEligibleAfterDiscountBig;

  const vatBpsBig = BigInt(effectiveVatBps);
  const whtBpsBig = BigInt(whtBps);

  let taxableBaseBig: bigint;
  let vatBig: bigint;
  let grossTotalBig: bigint;
  let whtBaseBig: bigint;
  let whtBig: bigint;
  let netPayableBig: bigint;
  let verifiedNetSatang: number | null = null;
  let roundingDeltaSatang = 0;

  if (pricingMode === "gross") {
    if (vatMode === "exclusive") {
      taxableBaseBig = netAfterDiscountBig;
      vatBig = roundHalfUp(taxableBaseBig * vatBpsBig, BPS_DENOMINATOR);
      grossTotalBig = taxableBaseBig + vatBig;
      whtBaseBig = whtEligibleAfterDiscountBig;
    } else if (vatMode === "inclusive") {
      grossTotalBig = netAfterDiscountBig;
      taxableBaseBig = roundHalfUp(
        grossTotalBig * BPS_DENOMINATOR,
        BPS_DENOMINATOR + vatBpsBig
      );
      vatBig = grossTotalBig - taxableBaseBig;
      whtBaseBig =
        whtEligibleAfterDiscountBig === netAfterDiscountBig
          ? taxableBaseBig
          : roundHalfUp(
              whtEligibleAfterDiscountBig * BPS_DENOMINATOR,
              BPS_DENOMINATOR + vatBpsBig
            );
    } else {
      taxableBaseBig = netAfterDiscountBig;
      vatBig = ZERO;
      grossTotalBig = netAfterDiscountBig;
      whtBaseBig = whtEligibleAfterDiscountBig;
    }

    whtBig = roundHalfUp(whtBaseBig * whtBpsBig, BPS_DENOMINATOR);
    netPayableBig = grossTotalBig - whtBig;
  } else {
    // pricingMode === "net_after_wht"
    if (vatMode === "inclusive") {
      // Target includes VAT and is net of WHT: net = base * (1 + vat - wht)
      const whtPartBaseBig = roundHalfUp(
        whtEligibleAfterDiscountBig * BPS_DENOMINATOR,
        BPS_DENOMINATOR + vatBpsBig - whtBpsBig
      );
      const nonWhtPartBaseBig = roundHalfUp(
        nonWhtAfterDiscountBig * BPS_DENOMINATOR,
        BPS_DENOMINATOR + vatBpsBig
      );
      taxableBaseBig = whtPartBaseBig + nonWhtPartBaseBig;
      vatBig = roundHalfUp(taxableBaseBig * vatBpsBig, BPS_DENOMINATOR);
      grossTotalBig = taxableBaseBig + vatBig;
      whtBaseBig = whtPartBaseBig;
      whtBig = roundHalfUp(whtBaseBig * whtBpsBig, BPS_DENOMINATOR);
      netPayableBig = grossTotalBig - whtBig;
      verifiedNetSatang = assertSafeNonNegativeBigIntMoney(
        netPayableBig,
        "verifiedNetSatang"
      );
      roundingDeltaSatang = Number(netPayableBig - netAfterDiscountBig);
    } else {
      // Agreed target is pre-VAT net after WHT (standard Thai KOL / freelancer flow)
      const reverse = computeReverseNetAfterWht({
        targetNetSatang: assertSafeNonNegativeBigIntMoney(
          whtEligibleAfterDiscountBig,
          "whtEligibleAfterDiscountSatang"
        ),
        whtBps,
      });
      whtBaseBig = BigInt(reverse.baseSatang);
      whtBig = BigInt(reverse.whtSatang);
      taxableBaseBig = whtBaseBig + nonWhtAfterDiscountBig;
      vatBig =
        vatMode === "exclusive"
          ? roundHalfUp(taxableBaseBig * vatBpsBig, BPS_DENOMINATOR)
          : ZERO;
      grossTotalBig = taxableBaseBig + vatBig;
      netPayableBig = grossTotalBig - whtBig;
      verifiedNetSatang = assertSafeNonNegativeBigIntMoney(
        BigInt(reverse.verifiedNetSatang) + nonWhtAfterDiscountBig,
        "verifiedNetSatang"
      );
      roundingDeltaSatang = reverse.roundingDeltaSatang;
    }
  }

  return {
    lines,
    vatMode,
    effectiveVatBps,
    pricingMode,
    whtBps,
    subtotalSatang: assertSafeNonNegativeBigIntMoney(subtotalBig, "subtotalSatang"),
    discountSatang: documentDiscountSatang,
    taxableBaseSatang: assertSafeNonNegativeBigIntMoney(
      taxableBaseBig,
      "taxableBaseSatang"
    ),
    vatSatang: assertSafeNonNegativeBigIntMoney(vatBig, "vatSatang"),
    grossTotalSatang: assertSafeNonNegativeBigIntMoney(
      grossTotalBig,
      "grossTotalSatang"
    ),
    whtBaseSatang: assertSafeNonNegativeBigIntMoney(whtBaseBig, "whtBaseSatang"),
    whtSatang: assertSafeNonNegativeBigIntMoney(whtBig, "whtSatang"),
    netPayableSatang: assertSafeNonNegativeBigIntMoney(
      netPayableBig,
      "netPayableSatang"
    ),
    verifiedNetSatang,
    roundingDeltaSatang,
  };
}

export interface InstallmentSplitInput {
  label: string;
  dueDate: string | null;
  shareBps: number;
}

export interface ComputedInstallmentSplit {
  installmentNo: number;
  label: string;
  dueDate: string | null;
  baseAmountSatang: number;
  vatSatang: number;
  grossAmountSatang: number;
  whtSatang: number;
  netTransferSatang: number;
}

/**
 * Splits computed document totals across installments by shareBps (must sum to 10000).
 * Remainder satang from rounding is absorbed into the final installment so sums
 * reconcile to the exact satang of the quotation totals.
 */
export function splitTotalsByShareBps(
  totals: Pick<
    ComputedDocumentTotals,
    "taxableBaseSatang" | "vatSatang" | "grossTotalSatang" | "whtSatang" | "netPayableSatang"
  >,
  splits: readonly InstallmentSplitInput[]
): ComputedInstallmentSplit[] {
  if (splits.length === 0) {
    throw new RangeError("At least one installment is required");
  }
  let shareSum = 0;
  for (const s of splits) {
    assertIntegerInRange(s.shareBps, 1, 10_000, "shareBps");
    shareSum += s.shareBps;
  }
  if (shareSum !== 10_000) {
    throw new RangeError("Installment shareBps must sum to 10000");
  }

  let remBase = BigInt(totals.taxableBaseSatang);
  let remVat = BigInt(totals.vatSatang);
  let remWht = BigInt(totals.whtSatang);

  const result: ComputedInstallmentSplit[] = [];
  for (let i = 0; i < splits.length; i += 1) {
    const split = splits[i];
    const isLast = i === splits.length - 1;
    const shareBig = BigInt(split.shareBps);

    const baseBig = isLast
      ? remBase
      : roundHalfUp(BigInt(totals.taxableBaseSatang) * shareBig, BPS_DENOMINATOR);
    const vatBig = isLast
      ? remVat
      : roundHalfUp(BigInt(totals.vatSatang) * shareBig, BPS_DENOMINATOR);
    const whtBig = isLast
      ? remWht
      : roundHalfUp(BigInt(totals.whtSatang) * shareBig, BPS_DENOMINATOR);

    remBase -= baseBig;
    remVat -= vatBig;
    remWht -= whtBig;

    const grossBig = baseBig + vatBig;
    const netBig = grossBig - whtBig;

    result.push({
      installmentNo: i + 1,
      label: split.label,
      dueDate: split.dueDate,
      baseAmountSatang: assertSafeNonNegativeBigIntMoney(baseBig, "baseAmountSatang"),
      vatSatang: assertSafeNonNegativeBigIntMoney(vatBig, "vatSatang"),
      grossAmountSatang: assertSafeNonNegativeBigIntMoney(grossBig, "grossAmountSatang"),
      whtSatang: assertSafeNonNegativeBigIntMoney(whtBig, "whtSatang"),
      netTransferSatang: assertSafeNonNegativeBigIntMoney(netBig, "netTransferSatang"),
    });
  }

  return result;
}

/**
 * Formats non-negative integer satang as a decimal string with exactly 2 fraction digits
 * using BigInt arithmetic (never floating point). Example: 1040000 -> "10400.00".
 */
export function formatSatangDecimal(amountSatang: number): string {
  assertIntegerInRange(amountSatang, 0, MAX_MONEY_SATANG, "amountSatang");
  const big = BigInt(amountSatang);
  const baht = big / HUNDRED;
  const satang = big % HUNDRED;
  return `${baht.toString()}.${satang.toString().padStart(2, "0")}`;
}
