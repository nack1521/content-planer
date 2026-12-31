"use client";

import type { V1Messages } from "@/lib/v1/i18n";
import {
  DEFAULT_UI_PAGE_SIZE,
  parseUiPageSize,
  UI_PAGE_SIZE_OPTIONS,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";

interface V1PaginationBarProps {
  page: number;
  totalPages: number;
  pageSize: UiPageSize;
  totalCount?: number;
  countLabel?: string;
  loading?: boolean;
  variant?: "default" | "billing";
  messages: V1Messages;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange: (nextPageSize: UiPageSize) => void;
  dataPrefix?: string;
}

export function V1PaginationBar({
  page,
  totalPages,
  pageSize,
  totalCount,
  countLabel,
  loading = false,
  variant = "default",
  messages,
  onPageChange,
  onPageSizeChange,
  dataPrefix,
}: V1PaginationBarProps) {
  if (
    totalCount === 0 &&
    totalPages <= 1 &&
    pageSize === DEFAULT_UI_PAGE_SIZE
  ) {
    return null;
  }

  const isBilling = variant === "billing";
  const safeTotalPages = Math.max(1, totalPages);

  return (
    <nav
      aria-label={messages.app.pageOf}
      data-v1-pagination={dataPrefix ?? "true"}
      {...(dataPrefix ? { [`data-v1-${dataPrefix}-pagination`]: "true" } : {})}
      className={
        isBilling
          ? "bt-section-bar"
          : "flex flex-wrap items-center justify-between gap-2 pt-2"
      }
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span
          {...(dataPrefix
            ? { [`data-v1-${dataPrefix}-page-info`]: "true" }
            : {})}
          className={
            isBilling
              ? "bt-tabular text-[13.5px] text-[var(--bt-muted)]"
              : "v1-tabular text-sm text-[var(--v1-text-muted)]"
          }
        >
          {messages.app.pageOf} {page} / {safeTotalPages}
          {totalCount !== undefined && countLabel
            ? ` (${totalCount} ${countLabel})`
            : ""}
        </span>
        <select
          aria-label={messages.app.rowsPerPage}
          data-v1-page-size-select="true"
          {...(dataPrefix
            ? { [`data-v1-${dataPrefix}-page-size`]: "true" }
            : {})}
          disabled={loading}
          value={String(pageSize)}
          onChange={(event) => {
            const nextSize = parseUiPageSize(event.target.value);
            if (nextSize !== pageSize) {
              onPageSizeChange(nextSize);
            }
          }}
          className={
            isBilling
              ? "bt-select w-auto min-w-[112px]"
              : "v1-select w-auto min-w-[108px]"
          }
        >
          {UI_PAGE_SIZE_OPTIONS.map((opt) => (
            <option key={opt} value={String(opt)}>
              {opt} / {messages.app.perPageUnit}
            </option>
          ))}
        </select>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          {...(dataPrefix ? { [`data-v1-${dataPrefix}-prev`]: "true" } : {})}
          disabled={page <= 1 || loading}
          onClick={() => onPageChange(Math.max(1, page - 1))}
          className={
            isBilling
              ? "bt-btn min-h-[44px] min-w-[44px]"
              : "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] disabled:opacity-45"
          }
        >
          {messages.app.prev}
        </button>
        <button
          type="button"
          {...(dataPrefix ? { [`data-v1-${dataPrefix}-next`]: "true" } : {})}
          disabled={page >= safeTotalPages || loading}
          onClick={() => onPageChange(Math.min(safeTotalPages, page + 1))}
          className={
            isBilling
              ? "bt-btn min-h-[44px] min-w-[44px]"
              : "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] disabled:opacity-45"
          }
        >
          {messages.app.next}
        </button>
      </div>
    </nav>
  );
}
