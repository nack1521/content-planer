"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { isWorkspaceAccessLossStatus } from "@/lib/v1/shell/workspace-cache";
import { StakeholderQuickSelect } from "@/components/v1/stakeholders/StakeholderQuickSelect";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1PaginationBar } from "@/components/v1/ui/V1PaginationBar";
import {
  TRANSACTION_DIRECTIONS,
  TRANSACTION_SETTLEMENT_STATUSES,
  TRANSACTION_SORTS,
  type TransactionDirection,
  type TransactionSettlementStatus,
  type TransactionSort,
} from "@/lib/v1/dal/constants";
import type { StakeholderDto } from "@/lib/v1/dal/stakeholders";
import type {
  TransactionDto,
  TransactionListResult,
  TransactionSummaryDto,
} from "@/lib/v1/dal/transactions";
import { buildTransactionsCsv } from "@/lib/v1/ui/csv";
import {
  createIdempotencyKeyManager,
  type IdempotencyKeyManager,
} from "@/lib/v1/ui/idempotency";
import {
  formatSatangCurrency,
  parseThbToSatang,
  satangToThbInput,
} from "@/lib/v1/ui/money";
import {
  DEFAULT_UI_PAGE_SIZE,
  parseUiPageSize,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";

interface TransactionsLedgerPanelProps {
  initialData: TransactionListResult;
  stakeholders: StakeholderDto[];
  contentOptions: Array<{ id: string; code: string; title: string }>;
  onStakeholderCreated: (created: StakeholderDto) => void;
}

interface TransactionFormState {
  direction: TransactionDirection;
  amountThb: string;
  transactionDate: string;
  title: string;
  counterparty: string;
  category: string;
  contentId: string;
  payerStakeholderId: string;
  settlementStatus: TransactionSettlementStatus;
  note: string;
}

function getTodayBangkok(): string {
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

function buildTxBaseline(tx: TransactionDto | null): TransactionFormState {
  if (!tx) {
    return {
      direction: "outflow",
      amountThb: "",
      transactionDate: getTodayBangkok(),
      title: "",
      counterparty: "",
      category: "",
      contentId: "",
      payerStakeholderId: "",
      settlementStatus: "settled",
      note: "",
    };
  }
  return {
    direction: tx.direction,
    amountThb: satangToThbInput(tx.amountSatang),
    transactionDate: tx.transactionDate,
    title: tx.title,
    counterparty: tx.counterparty ?? "",
    category: tx.category ?? "",
    contentId: tx.contentId ?? "",
    payerStakeholderId: tx.payerStakeholderId ?? "",
    settlementStatus: tx.settlementStatus,
    note: tx.note ?? "",
  };
}

export function TransactionsLedgerPanel({
  initialData,
  stakeholders,
  contentOptions,
  onStakeholderCreated,
}: TransactionsLedgerPanelProps) {
  const router = useRouter();
  const pathname = usePathname();
  const {
    locale,
    messages,
    workspace,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();

  const [items, setItems] = useState<TransactionDto[]>(initialData.items);
  const [total, setTotal] = useState(initialData.total);
  const [page, setPage] = useState(initialData.page);
  const [pageSize, setPageSize] = useState<UiPageSize>(() =>
    parseUiPageSize(initialData.pageSize)
  );
  const [totalPages, setTotalPages] = useState(initialData.totalPages);
  const [summary, setSummary] = useState<TransactionSummaryDto | null>(
    initialData.summary
  );
  const [loading, setLoading] = useState(false);
  const [accessLost, setAccessLost] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<{
    kind: "error" | "warning";
    text: string;
    requestId?: string | null;
  } | null>(null);
  const [fetchError, setFetchError] = useState<{
    code: string;
    requestId: string;
  } | null>(null);

  // Filters
  const [search, setSearch] = useState("");
  const [directionFilter, setDirectionFilter] = useState("");
  const [payerFilter, setPayerFilter] = useState("");
  const [settlementFilter, setSettlementFilter] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [includeVoided, setIncludeVoided] = useState(false);
  const [sort, setSort] = useState<TransactionSort>("date_desc");

  // Drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeTx, setActiveTx] = useState<TransactionDto | null>(null);
  const [form, setForm] = useState<TransactionFormState>(() =>
    buildTxBaseline(null)
  );
  const [baseline, setBaseline] = useState<TransactionFormState>(() =>
    buildTxBaseline(null)
  );
  const [mutating, setMutating] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [drawerError, setDrawerError] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);
  const [voidReason, setVoidReason] = useState("");

  const returnFocusRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const accessLostRef = useRef(false);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const didMountRef = useRef(false);

  const idempotencyRef = useRef<IdempotencyKeyManager | null>(null);

  const getIdempotencyManager = useCallback((): IdempotencyKeyManager => {
    if (!idempotencyRef.current) {
      idempotencyRef.current = createIdempotencyKeyManager();
    }
    return idempotencyRef.current;
  }, []);

  const resetLocalTransactionsState = useCallback(() => {
    accessLostRef.current = true;
    abortRef.current?.abort();
    const blank = buildTxBaseline(null);
    setAccessLost(true);
    setItems([]);
    setTotal(0);
    setPage(1);
    setTotalPages(1);
    setSummary(null);
    setExportNotice(null);
    setSearch("");
    setDirectionFilter("");
    setPayerFilter("");
    setSettlementFilter("");
    setFromDate("");
    setToDate("");
    setIncludeVoided(false);
    setDrawerOpen(false);
    setActiveTx(null);
    setBaseline(blank);
    setForm(blank);
    setVoidReason("");
    setDrawerError(null);
    idempotencyRef.current?.clearAll();
  }, []);

  const handleAccessOrResourceLoss = useCallback(
    (status: number, code?: string, requestId?: string | null) => {
      resetLocalTransactionsState();
      clearWorkspaceClientState();
      setFetchError({
        code:
          code ??
          (status === 401
            ? "UNAUTHORIZED"
            : status === 403
              ? "FORBIDDEN"
              : "NOT_FOUND"),
        requestId: requestId ?? "-",
      });
    },
    [resetLocalTransactionsState, clearWorkspaceClientState]
  );

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    resetLocalTransactionsState();
  }, [workspaceClearedEpoch, resetLocalTransactionsState]);

  const fromDateId = useId();
  const toDateId = useId();
  const txDirectionId = useId();
  const txAmountId = useId();
  const txDateId = useId();
  const txTitleId = useId();
  const txCounterpartyId = useId();
  const txCategoryId = useId();
  const txContentId = useId();
  const txPayerId = useId();
  const txSettlementId = useId();
  const txNoteId = useId();
  const txVoidReasonId = useId();

  const isLinked = activeTx !== null && activeTx.sourceType !== "manual";
  const isVoided = activeTx !== null && activeTx.voidedAt !== null;

  const isDirty = useMemo(() => {
    if (!drawerOpen || isVoided) return false;
    return (
      JSON.stringify(form) !== JSON.stringify(baseline) ||
      voidReason.trim().length > 0
    );
  }, [drawerOpen, isVoided, form, baseline, voidReason]);

  const buildQueryParams = useCallback(
    (targetPage: number, limit: number = pageSize) => {
      const qs = new URLSearchParams();
      qs.set("page", String(targetPage));
      qs.set("limit", String(limit));
      if (search.trim()) qs.set("q", search.trim());
      if (directionFilter) qs.set("direction", directionFilter);
      if (payerFilter) qs.set("payerStakeholderId", payerFilter);
      if (settlementFilter) qs.set("settlementStatus", settlementFilter);
      if (fromDate) qs.set("from", fromDate);
      if (toDate) qs.set("to", toDate);
      if (includeVoided) qs.set("includeVoided", "1");
      if (sort) qs.set("sort", sort);
      return qs;
    },
    [
      pageSize,
      search,
      directionFilter,
      payerFilter,
      settlementFilter,
      fromDate,
      toDate,
      includeVoided,
      sort,
    ]
  );

  const syncTransactionsUrl = useCallback(
    (targetPage: number, targetLimit: UiPageSize) => {
      const next = new URLSearchParams();
      next.set("tab", "transactions");
      if (targetPage > 1) next.set("page", String(targetPage));
      if (targetLimit !== DEFAULT_UI_PAGE_SIZE) {
        next.set("limit", String(targetLimit));
      }
      router.replace(`${pathname}?${next.toString()}`, { scroll: false });
    },
    [pathname, router]
  );

  const fetchTransactions = useCallback(
    async (opts?: {
      targetPage?: number;
      targetLimit?: UiPageSize;
      silent?: boolean;
    }) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const targetPage = opts?.targetPage ?? page;
      const targetLimit = opts?.targetLimit ?? pageSize;
      const qs = buildQueryParams(targetPage, targetLimit);

      if (!opts?.silent) setLoading(true);
      setFetchError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/transactions?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        const data = (await res.json().catch(() => null)) as
          | ({ ok: true } & TransactionListResult)
          | { ok?: false; code?: string; requestId?: string }
          | null;

        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(
            res.status,
            data && "code" in data ? data.code : undefined,
            data && "requestId" in data ? data.requestId : null
          );
          return;
        }

        if (!res.ok || !data || !("items" in data)) {
          setFetchError({
            code: (data && "code" in data && data.code) || "SERVICE_UNAVAILABLE",
            requestId: (data && "requestId" in data && data.requestId) || "-",
          });
          return;
        }
        accessLostRef.current = false;
        setAccessLost(false);
        setItems(data.items);
        setTotal(data.total);
        setPage(data.page);
        setTotalPages(data.totalPages);
        setSummary(data.summary);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setFetchError({ code: "SERVICE_UNAVAILABLE", requestId: "-" });
      } finally {
        setLoading(false);
      }
    },
    [workspace.id, page, pageSize, buildQueryParams, handleAccessOrResourceLoss]
  );

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (accessLostRef.current) {
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchTransactions({ targetPage: 1 });
    }, 200);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    search,
    directionFilter,
    payerFilter,
    settlementFilter,
    fromDate,
    toDate,
    includeVoided,
    sort,
  ]);

  const openCreateDrawer = (triggerEl?: HTMLElement | null) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    const blank = buildTxBaseline(null);
    setActiveTx(null);
    setBaseline(blank);
    setForm(blank);
    setVoidReason("");
    setDrawerError(null);
    idempotencyRef.current?.clearAll();
    setDrawerOpen(true);
  };

  const openEditDrawer = (
    tx: TransactionDto,
    triggerEl?: HTMLElement | null
  ) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    const snap = buildTxBaseline(tx);
    setActiveTx(tx);
    setBaseline(snap);
    setForm(snap);
    setVoidReason("");
    setDrawerError(null);
    idempotencyRef.current?.clearAll();
    setDrawerOpen(true);
  };

  const closeDrawer = () => {
    setDrawerOpen(false);
    setActiveTx(null);
    setVoidReason("");
    setDrawerError(null);
    idempotencyRef.current?.clearAll();
  };

  const handleToggleSettlement = async (tx: TransactionDto) => {
    if (tx.voidedAt !== null || togglingId === tx.id) return;
    const nextStatus: TransactionSettlementStatus =
      tx.settlementStatus === "settled" ? "unsettled" : "settled";
    setTogglingId(tx.id);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/transactions/${encodeURIComponent(tx.id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedVersion: tx.version,
            settlementStatus: nextStatus,
          }),
        }
      );
      if (isWorkspaceAccessLossStatus(res.status)) {
        const errData = (await res.json().catch(() => null)) as {
          code?: string;
          requestId?: string;
        } | null;
        handleAccessOrResourceLoss(res.status, errData?.code, errData?.requestId);
        return;
      }
      if (res.ok) {
        await fetchTransactions({ silent: true });
      }
    } finally {
      setTogglingId(null);
    }
  };

  const handleSaveTransaction = async () => {
    if (mutating || isVoided) return;
    setDrawerError(null);

    if (!activeTx) {
      const amountSatang = parseThbToSatang(form.amountThb, {
        allowZero: false,
      });
      if (amountSatang === null) {
        setDrawerError({
          text: messages.expenses.amountInvalid,
          requestId: null,
        });
        return;
      }
      if (!form.title.trim()) {
        setDrawerError({
          text: messages.transactions.titlePlaceholder,
          requestId: null,
        });
        return;
      }
      setMutating(true);
      const createPayload = {
        direction: form.direction,
        amountSatang,
        transactionDate: form.transactionDate,
        title: form.title.trim(),
        counterparty: form.counterparty.trim() || null,
        category: form.category.trim() || null,
        contentId: form.contentId.trim() || null,
        payerStakeholderId: form.payerStakeholderId.trim() || null,
        settlementStatus: form.settlementStatus,
        note: form.note.trim() || null,
      };
      const key = getIdempotencyManager().getOrCreateKey(
        "transaction:create",
        createPayload
      );
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/transactions`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": key,
            },
            body: JSON.stringify(createPayload),
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          transaction?: TransactionDto;
          code?: string;
          requestId?: string;
        } | null;
        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (!res.ok || !data?.transaction) {
          setDrawerError({
            text: messages.app.genericError,
            requestId: data?.requestId ?? null,
          });
          return;
        }
        getIdempotencyManager().clear("transaction:create");
        closeDrawer();
        await fetchTransactions({ targetPage: 1, silent: true });
      } catch {
        setDrawerError({ text: messages.app.genericError, requestId: null });
      } finally {
        setMutating(false);
      }
      return;
    }

    // Update existing transaction
    setMutating(true);
    try {
      let patchBody: Record<string, unknown>;
      if (isLinked) {
        patchBody = {
          expectedVersion: activeTx.version,
          payerStakeholderId: form.payerStakeholderId.trim() || null,
          settlementStatus: form.settlementStatus,
          note: form.note.trim() || null,
        };
      } else {
        const amountSatang = parseThbToSatang(form.amountThb, {
          allowZero: false,
        });
        if (amountSatang === null) {
          setDrawerError({
            text: messages.expenses.amountInvalid,
            requestId: null,
          });
          setMutating(false);
          return;
        }
        patchBody = {
          expectedVersion: activeTx.version,
          direction: form.direction,
          amountSatang,
          transactionDate: form.transactionDate,
          title: form.title.trim(),
          counterparty: form.counterparty.trim() || null,
          category: form.category.trim() || null,
          contentId: form.contentId.trim() || null,
          payerStakeholderId: form.payerStakeholderId.trim() || null,
          settlementStatus: form.settlementStatus,
          note: form.note.trim() || null,
        };
      }

      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/transactions/${encodeURIComponent(activeTx.id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patchBody),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        transaction?: TransactionDto;
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok || !data?.transaction) {
        setDrawerError({
          text:
            res.status === 409
              ? messages.app.conflictError
              : messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      closeDrawer();
      await fetchTransactions({ silent: true });
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleVoidManual = async () => {
    if (!activeTx || isLinked || isVoided || mutating) return;
    const trimmed = voidReason.trim();
    if (!trimmed) {
      setDrawerError({
        text: messages.transactions.voidReasonPlaceholder,
        requestId: null,
      });
      return;
    }
    setMutating(true);
    setDrawerError(null);
    const scopeKey = `transaction:void:${activeTx.id}`;
    const payload = {
      expectedVersion: activeTx.version,
      voidReason: trimmed,
    };
    const key = getIdempotencyManager().getOrCreateKey(scopeKey, payload);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/transactions/${encodeURIComponent(activeTx.id)}/void`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify(payload),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok) {
        setDrawerError({
          text:
            res.status === 409
              ? messages.app.conflictError
              : messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      getIdempotencyManager().clear(scopeKey);
      closeDrawer();
      await fetchTransactions({ silent: true });
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleExportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    setExportNotice(null);
    try {
      const allRows: TransactionDto[] = [];
      let currentPage = 1;
      let maxPages = 1;
      let totalCount = 0;
      let wasTruncated = false;
      do {
        const qs = buildQueryParams(currentPage, 100);
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/transactions?${qs.toString()}`,
          { method: "GET", cache: "no-store", credentials: "same-origin" }
        );
        const data = (await res.json().catch(() => null)) as
          | ({ ok: true } & TransactionListResult)
          | { ok?: false; code?: string; requestId?: string }
          | null;
        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(
            res.status,
            data && "code" in data ? data.code : undefined,
            data && "requestId" in data ? data.requestId : null
          );
          return;
        }
        if (!res.ok || !data || !("items" in data) || !Array.isArray(data.items)) {
          setExportNotice({
            kind: "error",
            text: messages.transactions.exportError,
            requestId:
              data && "requestId" in data && typeof data.requestId === "string"
                ? data.requestId
                : null,
          });
          return;
        }
        allRows.push(...data.items);
        totalCount = data.total;
        if (data.totalPages > 20) {
          wasTruncated = true;
        }
        maxPages = Math.min(data.totalPages, 20);
        currentPage += 1;
      } while (currentPage <= maxPages);

      const csvText = buildTransactionsCsv(allRows, {
        headers: {
          date: messages.transactions.colDate,
          direction: messages.transactions.colDirection,
          sourceType: messages.transactions.colSource,
          title: messages.transactions.colTitle,
          counterparty: messages.transactions.counterpartyLabel,
          category: messages.transactions.categoryLabel,
          payer: messages.transactions.colPayer,
          settlementStatus: messages.transactions.colSettlement,
          amountThb: messages.transactions.amountLabel,
          note: messages.transactions.noteLabel,
          voidReason: messages.transactions.voidReasonLabel,
        },
        directionLabels: {
          inflow: messages.transactions.directionInflow,
          outflow: messages.transactions.directionOutflow,
        },
        sourceLabels: {
          expense: messages.transactions.sourceExpense,
          receipt: messages.transactions.sourceReceipt,
          manual: messages.transactions.sourceManual,
        },
        settlementLabels: {
          unsettled: messages.transactions.statusUnsettled,
          settled: messages.transactions.statusSettled,
        },
        unassignedPayer: messages.stakeholders.unassignedPayer,
      });

      const blob = new Blob([csvText], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `gridq-transactions-${getTodayBangkok()}.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);

      if (wasTruncated) {
        const numberFormat = new Intl.NumberFormat(
          locale === "th" ? "th-TH" : "en-US"
        );
        setExportNotice({
          kind: "warning",
          text: messages.transactions.exportTruncated
            .replace("{exported}", numberFormat.format(allRows.length))
            .replace("{total}", numberFormat.format(totalCount)),
        });
      }
    } catch {
      setExportNotice({
        kind: "error",
        text: messages.transactions.exportError,
        requestId: null,
      });
    } finally {
      setExporting(false);
    }
  };

  const visibleStakeholders = accessLost ? [] : stakeholders;
  const visibleContentOptions = accessLost ? [] : contentOptions;

  const hasActiveFilters = Boolean(
    search.trim() ||
      directionFilter ||
      payerFilter ||
      settlementFilter ||
      fromDate ||
      toDate ||
      includeVoided
  );

  const handleClearFilters = () => {
    setSearch("");
    setDirectionFilter("");
    setPayerFilter("");
    setSettlementFilter("");
    setFromDate("");
    setToDate("");
    setIncludeVoided(false);
    setSort("date_desc");
  };

  const sourceLabel = (src: TransactionDto["sourceType"]) => {
    if (src === "expense") return messages.transactions.sourceExpense;
    if (src === "receipt") return messages.transactions.sourceReceipt;
    return messages.transactions.sourceManual;
  };

  return (
    <div className="space-y-4" data-v1-transactions-panel="true">
      {/* Top Action Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="v1-tabular text-sm text-[var(--v1-text-muted)]">
          {total} {messages.transactions.colCount}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={exporting}
            data-v1-tx-export-csv="true"
            onClick={() => void handleExportCsv()}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)] disabled:opacity-50"
          >
            {exporting
              ? messages.transactions.exportingCsv
              : messages.transactions.exportCsv}
          </button>
          <button
            type="button"
            data-v1-tx-new-btn="true"
            onClick={(e) => openCreateDrawer(e.currentTarget)}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
          >
            {messages.transactions.newButton}
          </button>
        </div>
      </div>

      {exportNotice && (
        <div
          role={exportNotice.kind === "error" ? "alert" : "status"}
          data-v1-tx-export-notice={exportNotice.kind}
          className={`flex flex-wrap items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border px-3.5 py-2.5 text-sm ${
            exportNotice.kind === "error"
              ? "border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] text-[var(--v1-danger)]"
              : "border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] text-[var(--v1-warning)]"
          }`}
        >
          <p className="font-medium">
            {exportNotice.text}
            {exportNotice.requestId
              ? ` (${messages.app.requestRef}: ${exportNotice.requestId})`
              : ""}
          </p>
          <button
            type="button"
            onClick={() => setExportNotice(null)}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] px-2.5 text-xs font-semibold underline-offset-2 hover:underline"
          >
            {messages.app.close}
          </button>
        </div>
      )}

      {/* 3 Cashflow Summary Cards */}
      {summary && (
      <>
      <section
        aria-label={messages.finance.tabTransactions}
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
      >
        <div
          data-v1-tx-metric="inflow"
          className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-4 py-3 shadow-[var(--v1-shadow-card)]"
        >
          <p className="text-xs font-medium text-[var(--v1-text-muted)]">
            {messages.transactions.summaryInflow}
          </p>
          <p className="v1-tabular mt-1 text-right text-lg font-semibold text-[var(--v1-success)]">
            {formatSatangCurrency(
              summary.totalInflowSatang,
              locale,
              workspace.currency
            )}
          </p>
        </div>
        <div
          data-v1-tx-metric="outflow"
          className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-4 py-3 shadow-[var(--v1-shadow-card)]"
        >
          <p className="text-xs font-medium text-[var(--v1-text-muted)]">
            {messages.transactions.summaryOutflow}
          </p>
          <p className="v1-tabular mt-1 text-right text-lg font-semibold text-[var(--v1-danger)]">
            {formatSatangCurrency(
              summary.totalOutflowSatang,
              locale,
              workspace.currency
            )}
          </p>
        </div>
        <div
          data-v1-tx-metric="net"
          className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-4 py-3 shadow-[var(--v1-shadow-card)]"
        >
          <p className="text-xs font-medium text-[var(--v1-text-muted)]">
            {messages.transactions.summaryNet}
          </p>
          <p className="v1-tabular mt-1 text-right text-lg font-semibold text-[var(--v1-text)]">
            {formatSatangCurrency(
              summary.netCashflowSatang,
              locale,
              workspace.currency
            )}
          </p>
        </div>
      </section>

      {/* Payer Settlement Breakdown */}
      <section
        data-v1-payer-settlement="true"
        className="space-y-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-[var(--v1-text)]">
            {messages.transactions.settlementTitle}
          </h2>
          {payerFilter && (
            <button
              type="button"
              onClick={() => setPayerFilter("")}
              className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-xs font-medium text-[var(--v1-text)]"
            >
              {messages.app.clear}
            </button>
          )}
        </div>

        {summary.byStakeholder.length === 0 ? (
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.transactions.settlementEmpty}
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {summary.byStakeholder.map((entry) => {
              const filterValue = entry.stakeholderId ?? "none";
              const isSelected = payerFilter === filterValue;
              const displayName =
                entry.name ?? messages.stakeholders.unassignedPayer;
              return (
                <div
                  key={filterValue}
                  data-v1-settlement-card={filterValue}
                  className={`flex flex-col justify-between gap-2 rounded-[var(--v1-radius-control)] border p-3 ${
                    isSelected
                      ? "border-[var(--v1-accent)] bg-[var(--v1-active-pill)]/50"
                      : "border-[var(--v1-border)] bg-[var(--v1-bg)]"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-[var(--v1-text)]">
                        {displayName}
                      </p>
                      <p className="text-xs text-[var(--v1-text-muted)]">
                        {entry.roleLabel ? `${entry.roleLabel} · ` : ""}
                        {entry.transactionCount} {messages.transactions.colCount}
                        {entry.archived
                          ? ` · ${messages.stakeholders.archivedTag}`
                          : ""}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() =>
                        setPayerFilter(isSelected ? "" : filterValue)
                      }
                      className="inline-flex min-h-[44px] shrink-0 items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-2.5 text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.transactions.filterByPayer}
                    </button>
                  </div>

                  <dl className="grid grid-cols-3 gap-2 border-t border-[var(--v1-border)] pt-2 text-xs">
                    <div>
                      <dt className="text-[var(--v1-text-muted)]">
                        {messages.transactions.colPaidTotal}
                      </dt>
                      <dd className="v1-tabular font-semibold text-[var(--v1-text)]">
                        {formatSatangCurrency(
                          entry.outflowSatang,
                          locale,
                          workspace.currency
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--v1-text-muted)]">
                        {messages.transactions.colUnsettled}
                      </dt>
                      <dd className="v1-tabular font-semibold text-[var(--v1-warning)]">
                        {formatSatangCurrency(
                          entry.unsettledOutflowSatang,
                          locale,
                          workspace.currency
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--v1-text-muted)]">
                        {messages.transactions.colSettled}
                      </dt>
                      <dd className="v1-tabular font-semibold text-[var(--v1-success)]">
                        {formatSatangCurrency(
                          entry.settledOutflowSatang,
                          locale,
                          workspace.currency
                        )}
                      </dd>
                    </div>
                  </dl>
                </div>
              );
            })}
          </div>
        )}
      </section>
      </>
      )}

      {/* Filter Bar */}
      <div className="space-y-2.5 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <input
            type="search"
            aria-label={messages.app.search}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={messages.transactions.searchPlaceholder}
            className="v1-input w-full min-w-0 sm:col-span-2"
          />

          <select
            aria-label={messages.transactions.filterDirection}
            value={directionFilter}
            onChange={(e) => setDirectionFilter(e.target.value)}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.transactions.filterDirection}: {messages.app.all}
            </option>
            {TRANSACTION_DIRECTIONS.map((dir) => (
              <option key={dir} value={dir}>
                {dir === "inflow"
                  ? messages.transactions.directionInflow
                  : messages.transactions.directionOutflow}
              </option>
            ))}
          </select>

          <select
            aria-label={messages.transactions.filterPayer}
            value={payerFilter}
            onChange={(e) => setPayerFilter(e.target.value)}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.transactions.filterPayer}: {messages.app.all}
            </option>
            <option value="none">{messages.stakeholders.unassignedPayer}</option>
            {visibleStakeholders.map((stk) => (
              <option key={stk.id} value={stk.id}>
                {stk.name}
              </option>
            ))}
          </select>

          <select
            aria-label={messages.transactions.filterSettlement}
            value={settlementFilter}
            onChange={(e) => setSettlementFilter(e.target.value)}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.transactions.filterSettlement}: {messages.app.all}
            </option>
            {TRANSACTION_SETTLEMENT_STATUSES.map((st) => (
              <option key={st} value={st}>
                {st === "unsettled"
                  ? messages.transactions.statusUnsettled
                  : messages.transactions.statusSettled}
              </option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-1 items-end gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <div className="min-w-0">
            <label
              htmlFor={fromDateId}
              className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]"
            >
              {messages.transactions.filterFrom}
            </label>
            <input
              id={fromDateId}
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="v1-input w-full min-w-0"
            />
          </div>

          <div className="min-w-0">
            <label
              htmlFor={toDateId}
              className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]"
            >
              {messages.transactions.filterTo}
            </label>
            <input
              id={toDateId}
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="v1-input w-full min-w-0"
            />
          </div>

          <div className="min-w-0">
            <label className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]">
              {messages.finance.sortBy}
            </label>
            <select
              aria-label={messages.finance.sortBy}
              value={sort}
              onChange={(e) => setSort(e.target.value as TransactionSort)}
              className="v1-select w-full min-w-0"
            >
              {TRANSACTION_SORTS.map((s) => (
                <option key={s} value={s}>
                  {s === "date_desc"
                    ? messages.transactions.sortDateDesc
                    : s === "date_asc"
                      ? messages.transactions.sortDateAsc
                      : s === "amount_desc"
                        ? messages.transactions.sortAmountDesc
                        : messages.transactions.sortAmountAsc}
                </option>
              ))}
            </select>
          </div>

          <label className="inline-flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)]">
            <input
              type="checkbox"
              checked={includeVoided}
              onChange={(e) => setIncludeVoided(e.target.checked)}
              className="h-4 w-4 shrink-0 accent-[var(--v1-accent)]"
            />
            <span className="truncate">{messages.transactions.includeVoided}</span>
          </label>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={handleClearFilters}
              className="inline-flex min-h-[44px] w-full min-w-0 items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
            >
              {messages.app.clearFilters}
            </button>
          )}
        </div>
      </div>

      {/* Fetch error */}
      {fetchError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-4 text-sm text-[var(--v1-danger)]"
        >
          <div>
            <p className="font-semibold">{messages.transactions.loadError}</p>
            <p className="mt-0.5 text-xs">
              {messages.app.requestRef}: {fetchError.requestId}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchTransactions()}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-surface)] px-3.5 text-sm font-semibold text-[var(--v1-danger)]"
          >
            {messages.app.retry}
          </button>
        </div>
      )}

      {/* Loading */}
      {loading && (
        <div
          className="space-y-2"
          aria-busy="true"
          aria-label={messages.app.loading}
        >
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-14 animate-pulse rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]"
            />
          ))}
        </div>
      )}

      {/* Empty */}
      {!loading && !fetchError && items.length === 0 && (
        <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-8 text-center">
          <p className="text-base font-medium text-[var(--v1-text)]">
            {hasActiveFilters
              ? messages.transactions.emptyFiltered
              : messages.transactions.emptyTitle}
          </p>
          <div className="mt-4 flex justify-center gap-2">
            {hasActiveFilters ? (
              <button
                type="button"
                onClick={handleClearFilters}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-4 text-sm font-semibold text-[var(--v1-text)]"
              >
                {messages.app.clearFilters}
              </button>
            ) : (
              <button
                type="button"
                onClick={(e) => openCreateDrawer(e.currentTarget)}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
              >
                {messages.transactions.emptyAction}
              </button>
            )}
          </div>
        </section>
      )}

      {/* Desktop Table */}
      {!loading && items.length > 0 && (
        <>
          <div className="hidden overflow-x-auto rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)] md:block">
            <table className="w-full min-w-[780px] border-collapse text-left text-sm">
              <thead>
                <tr className="h-[44px] border-b border-[var(--v1-border)] bg-[var(--v1-bg)] text-xs font-semibold text-[var(--v1-text-muted)]">
                  <th className="px-3 py-2">{messages.transactions.colDate}</th>
                  <th className="px-3 py-2">{messages.transactions.colTitle}</th>
                  <th className="px-3 py-2">{messages.transactions.colSource}</th>
                  <th className="px-3 py-2">{messages.transactions.colPayer}</th>
                  <th className="px-3 py-2 text-right">
                    {messages.transactions.colAmount}
                  </th>
                  <th className="px-3 py-2">
                    {messages.transactions.colSettlement}
                  </th>
                  <th className="px-3 py-2 text-right">
                    {messages.transactions.colAction}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--v1-border)]">
                {items.map((tx) => {
                  const rowVoided = tx.voidedAt !== null;
                  return (
                    <tr
                      key={tx.id}
                      data-v1-tx-row={tx.id}
                      className={`min-h-[44px] transition-colors hover:bg-[var(--v1-hover-surface)] ${
                        rowVoided ? "opacity-60" : ""
                      }`}
                    >
                      <td className="v1-tabular px-3 py-2.5 whitespace-nowrap text-[var(--v1-text-muted)]">
                        {tx.transactionDate}
                      </td>
                      <td className="px-3 py-2.5">
                        <div
                          className={`max-w-[220px] truncate font-medium ${
                            rowVoided
                              ? "line-through text-[var(--v1-text-muted)]"
                              : "text-[var(--v1-text)]"
                          }`}
                        >
                          {tx.title}
                        </div>
                        <div className="text-xs text-[var(--v1-text-muted)]">
                          {tx.direction === "inflow"
                            ? messages.transactions.directionInflow
                            : messages.transactions.directionOutflow}
                          {tx.counterparty ? ` · ${tx.counterparty}` : ""}
                          {rowVoided ? ` · ${messages.transactions.voidedTag}` : ""}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-xs text-[var(--v1-text-muted)]">
                        {sourceLabel(tx.sourceType)}
                      </td>
                      <td className="px-3 py-2.5 text-[var(--v1-text)]">
                        {tx.payerNameSnapshot ??
                          messages.stakeholders.unassignedPayer}
                      </td>
                      <td
                        className={`v1-tabular px-3 py-2.5 text-right font-semibold whitespace-nowrap ${
                          tx.direction === "inflow"
                            ? "text-[var(--v1-success)]"
                            : "text-[var(--v1-text)]"
                        }`}
                      >
                        {tx.direction === "inflow" ? "+" : "-"}
                        {formatSatangCurrency(
                          tx.amountSatang,
                          locale,
                          workspace.currency
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        {!rowVoided ? (
                          <button
                            type="button"
                            disabled={togglingId === tx.id}
                            data-v1-tx-toggle-settlement={tx.id}
                            onClick={() => void handleToggleSettlement(tx)}
                            className={`inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border px-3 text-xs font-semibold ${
                              tx.settlementStatus === "settled"
                                ? "border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] text-[var(--v1-success)]"
                                : "border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] text-[var(--v1-warning)]"
                            }`}
                          >
                            {tx.settlementStatus === "settled"
                              ? messages.transactions.statusSettled
                              : messages.transactions.statusUnsettled}
                          </button>
                        ) : (
                          <span className="text-xs text-[var(--v1-danger)]">
                            {messages.transactions.voidedTag}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={(e) => openEditDrawer(tx, e.currentTarget)}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                        >
                          {messages.finance.viewAction}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Cards */}
          <div className="space-y-3 md:hidden">
            {items.map((tx) => {
              const rowVoided = tx.voidedAt !== null;
              return (
                <article
                  key={tx.id}
                  data-v1-tx-card={tx.id}
                  className={`space-y-2.5 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)] ${
                    rowVoided ? "opacity-60" : ""
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3
                        className={`truncate text-sm font-semibold ${
                          rowVoided
                            ? "line-through text-[var(--v1-text-muted)]"
                            : "text-[var(--v1-text)]"
                        }`}
                      >
                        {tx.title}
                      </h3>
                      <p className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                        {tx.transactionDate} · {sourceLabel(tx.sourceType)} ·{" "}
                        {tx.payerNameSnapshot ??
                          messages.stakeholders.unassignedPayer}
                      </p>
                    </div>
                    <span
                      className={`v1-tabular shrink-0 text-sm font-semibold ${
                        tx.direction === "inflow"
                          ? "text-[var(--v1-success)]"
                          : "text-[var(--v1-text)]"
                      }`}
                    >
                      {tx.direction === "inflow" ? "+" : "-"}
                      {formatSatangCurrency(
                        tx.amountSatang,
                        locale,
                        workspace.currency
                      )}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--v1-border)] pt-2.5">
                    {!rowVoided ? (
                      <button
                        type="button"
                        disabled={togglingId === tx.id}
                        data-v1-tx-toggle-settlement={tx.id}
                        onClick={() => void handleToggleSettlement(tx)}
                        className={`inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border px-3 text-xs font-semibold ${
                          tx.settlementStatus === "settled"
                            ? "border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] text-[var(--v1-success)]"
                            : "border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] text-[var(--v1-warning)]"
                        }`}
                      >
                        {tx.settlementStatus === "settled"
                          ? messages.transactions.statusSettled
                          : messages.transactions.statusUnsettled}
                      </button>
                    ) : (
                      <span className="text-xs text-[var(--v1-danger)]">
                        {messages.transactions.voidedTag}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={(e) => openEditDrawer(tx, e.currentTarget)}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)]"
                    >
                      {messages.finance.viewAction}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}

      <V1PaginationBar
        page={page}
        totalPages={totalPages}
        pageSize={pageSize}
        totalCount={total}
        loading={loading}
        messages={messages}
        onPageChange={(nextPage) => {
          setPage(nextPage);
          syncTransactionsUrl(nextPage, pageSize);
          void fetchTransactions({ targetPage: nextPage });
        }}
        onPageSizeChange={(nextSize) => {
          setPageSize(nextSize);
          setPage(1);
          syncTransactionsUrl(1, nextSize);
          void fetchTransactions({ targetPage: 1, targetLimit: nextSize });
        }}
      />

      {/* Create / Edit Manual or Linked Transaction Drawer */}
      <V1DetailDrawer
        open={drawerOpen}
        title={
          activeTx
            ? activeTx.title
            : messages.transactions.newTitle
        }
        subtitle={activeTx ? sourceLabel(activeTx.sourceType) : undefined}
        isDirty={isDirty}
        onClose={closeDrawer}
        onDiscardAndClose={closeDrawer}
        returnFocusToRef={returnFocusRef}
        messages={messages}
        footer={({ requestClose }) =>
          !isVoided ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={requestClose}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-4 text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.app.cancel}
              </button>
              <button
                type="button"
                disabled={mutating}
                data-v1-tx-save-btn="true"
                onClick={() => void handleSaveTransaction()}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
              >
                {mutating ? messages.app.saving : messages.app.save}
              </button>
            </div>
          ) : undefined
        }
      >
        <div className="space-y-4">
          {drawerError && (
            <div
              role="alert"
              className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
            >
              <p>{drawerError.text}</p>
              {drawerError.requestId && (
                <p className="mt-1 text-xs">
                  {messages.app.requestRef}: {drawerError.requestId}
                </p>
              )}
            </div>
          )}

          {isLinked && (
            <p className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] px-3 py-2 text-xs text-[var(--v1-text-muted)]">
              {messages.transactions.linkedReadOnlyHint}
            </p>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor={txDirectionId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.transactions.directionLabel}
              </label>
              <select
                id={txDirectionId}
                disabled={isLinked || isVoided}
                value={form.direction}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    direction: e.target.value as TransactionDirection,
                  }))
                }
                className="v1-select w-full"
              >
                <option value="outflow">
                  {messages.transactions.directionOutflow}
                </option>
                <option value="inflow">
                  {messages.transactions.directionInflow}
                </option>
              </select>
            </div>

            <div>
              <label
                htmlFor={txDateId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.transactions.dateLabel}
              </label>
              <input
                id={txDateId}
                type="date"
                disabled={isLinked || isVoided}
                value={form.transactionDate}
                onChange={(e) =>
                  setForm((f) => ({ ...f, transactionDate: e.target.value }))
                }
                className="v1-input w-full"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor={txAmountId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.transactions.amountLabel}
              </label>
              <input
                id={txAmountId}
                type="text"
                inputMode="decimal"
                disabled={isLinked || isVoided}
                value={form.amountThb}
                onChange={(e) =>
                  setForm((f) => ({ ...f, amountThb: e.target.value }))
                }
                placeholder="0"
                className="v1-input v1-tabular w-full text-right"
              />
            </div>

            <div>
              <label
                htmlFor={txSettlementId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.transactions.settlementLabel}
              </label>
              <select
                id={txSettlementId}
                disabled={isVoided}
                value={form.settlementStatus}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    settlementStatus: e.target
                      .value as TransactionSettlementStatus,
                  }))
                }
                className="v1-select w-full"
              >
                <option value="unsettled">
                  {messages.transactions.statusUnsettled}
                </option>
                <option value="settled">
                  {messages.transactions.statusSettled}
                </option>
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor={txTitleId}
              className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.transactions.titleLabel}
            </label>
            <input
              id={txTitleId}
              type="text"
              disabled={isLinked || isVoided}
              value={form.title}
              onChange={(e) =>
                setForm((f) => ({ ...f, title: e.target.value }))
              }
              placeholder={messages.transactions.titlePlaceholder}
              className="v1-input w-full"
            />
          </div>

          <StakeholderQuickSelect
            id={txPayerId}
            label={messages.transactions.payerLabel}
            noneLabel={messages.stakeholders.unassignedPayer}
            value={form.payerStakeholderId}
            disabled={isVoided}
            stakeholders={visibleStakeholders}
            onChange={(val) =>
              setForm((f) => ({
                ...f,
                payerStakeholderId: val,
                ...(!activeTx && f.direction === "outflow"
                  ? { settlementStatus: val ? "unsettled" : "settled" }
                  : {}),
              }))
            }
            onStakeholderCreated={onStakeholderCreated}
          />

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor={txCounterpartyId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.transactions.counterpartyLabel}
              </label>
              <input
                id={txCounterpartyId}
                type="text"
                disabled={isLinked || isVoided}
                value={form.counterparty}
                onChange={(e) =>
                  setForm((f) => ({ ...f, counterparty: e.target.value }))
                }
                className="v1-input w-full"
              />
            </div>

            <div>
              <label
                htmlFor={txCategoryId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.transactions.categoryLabel}
              </label>
              <input
                id={txCategoryId}
                type="text"
                disabled={isLinked || isVoided}
                value={form.category}
                onChange={(e) =>
                  setForm((f) => ({ ...f, category: e.target.value }))
                }
                className="v1-input w-full"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor={txContentId}
              className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.transactions.contentLabel}
            </label>
            <select
              id={txContentId}
              disabled={isLinked || isVoided}
              value={form.contentId}
              onChange={(e) =>
                setForm((f) => ({ ...f, contentId: e.target.value }))
              }
              className="v1-select w-full"
            >
              <option value="">{messages.app.none}</option>
              {visibleContentOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} · {c.title}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor={txNoteId}
              className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.transactions.noteLabel}
            </label>
            <textarea
              id={txNoteId}
              rows={3}
              disabled={isVoided}
              value={form.note}
              onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
              className="w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
            />
          </div>

          {/* Void section for manual transactions */}
          {activeTx && !isVoided && (
            <section className="space-y-2 border-t border-[var(--v1-border)] pt-4">
              <h3 className="text-sm font-semibold text-[var(--v1-danger)]">
                {messages.transactions.voidTitle}
              </h3>
              {isLinked ? (
                <p className="text-xs text-[var(--v1-text-muted)]">
                  {messages.transactions.linkedVoidHint}
                </p>
              ) : (
                <>
                  <label
                    htmlFor={txVoidReasonId}
                    className="block text-xs font-medium text-[var(--v1-text)]"
                  >
                    {messages.transactions.voidReasonLabel}
                  </label>
                  <input
                    id={txVoidReasonId}
                    type="text"
                    value={voidReason}
                    onChange={(e) => setVoidReason(e.target.value)}
                    placeholder={messages.transactions.voidReasonPlaceholder}
                    className="v1-input w-full"
                  />
                  <button
                    type="button"
                    disabled={mutating}
                    data-v1-tx-void-btn="true"
                    onClick={() => void handleVoidManual()}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-4 text-sm font-semibold text-[var(--v1-danger)] disabled:opacity-50"
                  >
                    {messages.transactions.voidButton}
                  </button>
                </>
              )}
            </section>
          )}
        </div>
      </V1DetailDrawer>
    </div>
  );
}
