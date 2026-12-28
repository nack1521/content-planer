import type { TransactionDto } from "@/lib/v1/dal/transactions";
import { satangToThbInput } from "@/lib/v1/ui/money";

const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula injection (CSV/Excel/Sheets) by prefixing
 * leading `=`, `+`, `-`, `@`, `\t`, or `\r` with a single quote, then RFC 4180 escaping.
 */
export function sanitizeCsvCell(raw: unknown): string {
  if (raw === null || raw === undefined) {
    return "";
  }
  let text = String(raw);
  if (CSV_FORMULA_PREFIX.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export interface TransactionCsvLabels {
  headers: {
    date: string;
    direction: string;
    sourceType: string;
    title: string;
    counterparty: string;
    category: string;
    payer: string;
    settlementStatus: string;
    amountThb: string;
    note: string;
    voidReason: string;
  };
  directionLabels: Record<TransactionDto["direction"], string>;
  sourceLabels: Record<TransactionDto["sourceType"], string>;
  settlementLabels: Record<TransactionDto["settlementStatus"], string>;
  unassignedPayer: string;
}

/**
 * Builds a UTF-8 BOM CSV string from workspace transactions with formula-injection protection.
 */
export function buildTransactionsCsv(
  items: readonly TransactionDto[],
  labels: TransactionCsvLabels
): string {
  const headerRow = [
    labels.headers.date,
    labels.headers.direction,
    labels.headers.sourceType,
    labels.headers.title,
    labels.headers.counterparty,
    labels.headers.category,
    labels.headers.payer,
    labels.headers.settlementStatus,
    labels.headers.amountThb,
    labels.headers.note,
    labels.headers.voidReason,
  ]
    .map(sanitizeCsvCell)
    .join(",");

  const dataRows = items.map((item) => {
    const amountThb = satangToThbInput(item.amountSatang);
    return [
      item.transactionDate,
      labels.directionLabels[item.direction] ?? item.direction,
      labels.sourceLabels[item.sourceType] ?? item.sourceType,
      item.title,
      item.counterparty ?? "",
      item.category ?? "",
      item.payerNameSnapshot ?? labels.unassignedPayer,
      labels.settlementLabels[item.settlementStatus] ?? item.settlementStatus,
      amountThb,
      item.note ?? "",
      item.voidReason ?? "",
    ]
      .map(sanitizeCsvCell)
      .join(",");
  });

  return `\uFEFF${[headerRow, ...dataRows].join("\r\n")}\r\n`;
}
