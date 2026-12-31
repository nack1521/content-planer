"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { BillingWorkspace } from "@/components/v1/billing/BillingWorkspace";
import { TransactionsLedgerPanel } from "@/components/v1/finance/TransactionsLedgerPanel";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import {
  isWorkspaceAccessLossStatus,
  stripDetailParamFromHistory,
} from "@/lib/v1/shell/workspace-cache";
import { StakeholderQuickSelect } from "@/components/v1/stakeholders/StakeholderQuickSelect";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import { V1PaginationBar } from "@/components/v1/ui/V1PaginationBar";
import { V1InlineTableSkeleton } from "@/components/v1/ui/V1Skeleton";
import {
  DERIVED_FINANCE_STATUSES,
  type WithholdingBase,
  type WithholdingBps,
} from "@/lib/v1/dal/constants";
import type {
  FinanceDetailDto,
  FinanceItemDto,
  WorkspaceFinanceSummaryDto,
} from "@/lib/v1/dal/finances";
import type { StakeholderDto } from "@/lib/v1/dal/stakeholders";
import type { TransactionListResult } from "@/lib/v1/dal/transactions";
import {
  createIdempotencyKeyManager,
  type IdempotencyKeyManager,
} from "@/lib/v1/ui/idempotency";
import {
  computeFinancePreview,
  formatSatangCurrency,
  parseThbToSatang,
  satangToThbInput,
} from "@/lib/v1/ui/money";
import {
  DEFAULT_UI_PAGE_SIZE,
  parseUiPageSize,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";

type FinanceViewMode = "table" | "card";

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

interface FinanceInitialFilters {
  view: FinanceViewMode;
  hasExplicitView: boolean;
  q: string;
  status: string;
  dueFrom: string;
  dueTo: string;
  receivedFrom: string;
  receivedTo: string;
  archived: "active" | "archived" | "all";
  sortKey: string;
  detail: string | null;
}

interface FinanceWorkspaceClientProps {
  initialItems: FinanceItemDto[];
  initialTotalCount: number;
  initialPage: number;
  initialTotalPages: number;
  initialPageSize?: UiPageSize;
  initialSummary: WorkspaceFinanceSummaryDto;
  initialQuota: { usedBytes: number; limitBytes: number };
  contentOptions: Array<{ id: string; code: string; title: string }>;
  initialTab: "bills" | "transactions" | "documents";
  initialStakeholders: StakeholderDto[];
  initialTransactionsData: TransactionListResult;
  initialFilters: FinanceInitialFilters;
  initialDeepLinkDetail: FinanceDetailDto | null;
  loadError: { code: string; requestId: string } | null;
}

interface FinanceFormState {
  contentId: string;
  feeThb: string;
  commissionThb: string;
  withholdingBps: WithholdingBps;
  withholdingBase: WithholdingBase;
  dueDate: string;
}

function getTodayBangkokDateOnly(): string {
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

function buildFinanceBaseline(finance: FinanceItemDto | null): FinanceFormState {
  if (!finance) {
    return {
      contentId: "",
      feeThb: "",
      commissionThb: "0",
      withholdingBps: 300,
      withholdingBase: "fee",
      dueDate: "",
    };
  }
  return {
    contentId: finance.contentId,
    feeThb: satangToThbInput(finance.feeSatang),
    commissionThb: satangToThbInput(finance.commissionIncomeSatang),
    withholdingBps: finance.withholdingBps,
    withholdingBase: finance.withholdingBase,
    dueDate: finance.dueDate ?? "",
  };
}

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib < 0.01 && bytes > 0) {
    return "0.01 MiB";
  }
  return `${mib.toFixed(mib >= 10 ? 1 : 2)} MiB`;
}

export function FinanceWorkspaceClient({
  initialItems,
  initialTotalCount,
  initialPage,
  initialTotalPages,
  initialPageSize = DEFAULT_UI_PAGE_SIZE,
  initialSummary,
  initialQuota,
  contentOptions,
  initialTab,
  initialStakeholders,
  initialTransactionsData,
  initialFilters,
  initialDeepLinkDetail,
  loadError,
}: FinanceWorkspaceClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const {
    locale,
    messages,
    workspace,
    role,
    flags,
    readWorkspaceCache,
    writeWorkspaceCache,
    invalidateWorkspaceCache,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();
  const canSeeDocuments =
    role === "owner" || role === "manager" || role === "secretary";

  const uploadsEnabled = flags.uploads !== false;

  const [activeTab, setActiveTab] = useState<
    "bills" | "transactions" | "documents"
  >(initialTab === "documents" && !canSeeDocuments ? "bills" : initialTab);
  const [stakeholders, setStakeholders] =
    useState<StakeholderDto[]>(initialStakeholders);
  const [availableContentOptions, setAvailableContentOptions] =
    useState(contentOptions);
  const handleStakeholderCreated = useCallback((created: StakeholderDto) => {
    setStakeholders((prev) =>
      prev.some((s) => s.id === created.id) ? prev : [...prev, created]
    );
  }, []);

  const [items, setItems] = useState<FinanceItemDto[]>(initialItems);
  const [totalCount, setTotalCount] = useState(initialTotalCount);
  const [page, setPage] = useState(initialPage);
  const [totalPages, setTotalPages] = useState(initialTotalPages);
  const [pageSize, setPageSize] = useState<UiPageSize>(() =>
    parseUiPageSize(initialPageSize)
  );
  const [summary, setSummary] = useState<WorkspaceFinanceSummaryDto | null>(
    initialSummary
  );
  const [quota, setQuota] = useState(initialQuota);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<{
    code: string;
    requestId: string;
  } | null>(loadError);

  const [viewMode, setViewMode] = useState<FinanceViewMode>(initialFilters.view);
  const viewExplicitRef = useRef<boolean>(initialFilters.hasExplicitView);

  const [search, setSearch] = useState(initialFilters.q);
  const [statusFilter, setStatusFilter] = useState(initialFilters.status);
  const [dueFromFilter, setDueFromFilter] = useState(initialFilters.dueFrom);
  const [dueToFilter, setDueToFilter] = useState(initialFilters.dueTo);
  const [receivedFromFilter, setReceivedFromFilter] = useState(
    initialFilters.receivedFrom
  );
  const [receivedToFilter, setReceivedToFilter] = useState(
    initialFilters.receivedTo
  );
  const [archivedFilter, setArchivedFilter] = useState<
    "active" | "archived" | "all"
  >(initialFilters.archived);
  const [sortKey, setSortKey] = useState(initialFilters.sortKey);

  const urlDetailParam = searchParams?.get("detail") ?? null;
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(
    initialFilters.detail
  );
  const [activeDetail, setActiveDetail] = useState<FinanceDetailDto | null>(
    initialDeepLinkDetail
  );
  const [form, setForm] = useState<FinanceFormState>(() =>
    buildFinanceBaseline(initialDeepLinkDetail?.finance ?? null)
  );
  const [baseline, setBaseline] = useState<FinanceFormState>(() =>
    buildFinanceBaseline(initialDeepLinkDetail?.finance ?? null)
  );
  const [mutating, setMutating] = useState(false);
  const [drawerError, setDrawerError] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);

  // Invoice upload state
  const [uploadingInvoice, setUploadingInvoice] = useState(false);
  const [invoiceError, setInvoiceError] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);

  // Append-only receipt form state
  const [defaultReceiptDate, setDefaultReceiptDate] = useState(() =>
    getTodayBangkokDateOnly()
  );
  const [receiptAmountThb, setReceiptAmountThb] = useState("");
  const [receiptDate, setReceiptDate] = useState(() =>
    getTodayBangkokDateOnly()
  );
  const [receiptPayerStakeholderId, setReceiptPayerStakeholderId] =
    useState("");
  const [receiptSlipFileId, setReceiptSlipFileId] = useState<string | null>(
    null
  );
  const [uploadingReceiptSlip, setUploadingReceiptSlip] = useState(false);
  const [receiptError, setReceiptError] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);
  const [voidingReceiptId, setVoidingReceiptId] = useState<string | null>(null);
  const [voidReceiptReason, setVoidReceiptReason] = useState("");

  const invoiceInputRef = useRef<HTMLInputElement | null>(null);
  const receiptSlipInputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const accessLostRef = useRef(false);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const didMountFiltersRef = useRef(false);
  const lastSyncedDetailRef = useRef<string | null>(urlDetailParam);

  const idempotencyRef = useRef<IdempotencyKeyManager | null>(null);
  // T-034: monotonic session token + active finance id ref prevent cross-record upload/finalize races.
  const drawerSessionTokenRef = useRef(0);
  const activeFinanceIdRef = useRef<string | null>(
    initialDeepLinkDetail?.finance.id ?? null
  );

  const getIdempotencyManager = useCallback((): IdempotencyKeyManager => {
    if (!idempotencyRef.current) {
      idempotencyRef.current = createIdempotencyKeyManager();
    }
    return idempotencyRef.current;
  }, []);

  const resetReceiptDraft = useCallback(() => {
    const today = getTodayBangkokDateOnly();
    setDefaultReceiptDate(today);
    setReceiptDate(today);
    setReceiptAmountThb("");
    setReceiptPayerStakeholderId("");
    setReceiptSlipFileId(null);
    setVoidingReceiptId(null);
    setVoidReceiptReason("");
    setReceiptError(null);
  }, []);

  const resetLocalFinanceState = useCallback(() => {
    accessLostRef.current = true;
    drawerSessionTokenRef.current += 1;
    activeFinanceIdRef.current = null;
    abortRef.current?.abort();
    const blank = buildFinanceBaseline(null);
    setItems([]);
    setTotalCount(0);
    setPage(1);
    setTotalPages(1);
    setSummary(null);
    setQuota({ usedBytes: 0, limitBytes: 100 * 1024 * 1024 });
    setStakeholders([]);
    setAvailableContentOptions([]);
    setSearch("");
    setStatusFilter("");
    setDueFromFilter("");
    setDueToFilter("");
    setReceivedFromFilter("");
    setReceivedToFilter("");
    setArchivedFilter("active");
    setActiveDetailKey(null);
    setActiveDetail(null);
    setBaseline(blank);
    setForm(blank);
    setDrawerError(null);
    setInvoiceError(null);
    setUploadingInvoice(false);
    setUploadingReceiptSlip(false);
    resetReceiptDraft();
    idempotencyRef.current?.clearAll();
  }, [resetReceiptDraft]);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    resetLocalFinanceState();
  }, [workspaceClearedEpoch, resetLocalFinanceState]);

  const contentSelectId = useId();
  const feeInputId = useId();
  const commissionInputId = useId();
  const bpsSelectId = useId();
  const baseSelectId = useId();
  const dueDateInputId = useId();
  const invoiceUploadId = useId();
  const receiptAmountId = useId();
  const receiptDateId = useId();
  const receiptPayerId = useId();
  const receiptSlipUploadId = useId();
  const dueFromFilterId = useId();
  const dueToFilterId = useId();
  const receivedFromFilterId = useId();
  const receivedToFilterId = useId();

  const activeFinance = activeDetail?.finance ?? null;

  const isDirty = useMemo(() => {
    if (!activeDetailKey) return false;
    const coreDirty = JSON.stringify(form) !== JSON.stringify(baseline);
    const receiptDraftDirty =
      receiptAmountThb.trim() !== "" ||
      receiptPayerStakeholderId !== "" ||
      receiptSlipFileId !== null ||
      receiptDate !== defaultReceiptDate ||
      voidReceiptReason.trim() !== "";
    return coreDirty || receiptDraftDirty;
  }, [
    activeDetailKey,
    form,
    baseline,
    receiptAmountThb,
    receiptPayerStakeholderId,
    receiptSlipFileId,
    receiptDate,
    defaultReceiptDate,
    voidReceiptReason,
  ]);

  const livePreview = useMemo(() => {
    const feeSatang = parseThbToSatang(form.feeThb, { allowZero: true }) ?? 0;
    const commissionSatang =
      parseThbToSatang(form.commissionThb, { allowZero: true }) ?? 0;
    return computeFinancePreview({
      feeSatang,
      commissionIncomeSatang: commissionSatang,
      withholdingBps: form.withholdingBps,
      withholdingBase: form.withholdingBase,
      receivedSatang: activeFinance?.receivedSatang ?? 0,
    });
  }, [form, activeFinance]);

  const getFinanceStatusLabel = useCallback(
    (status: string): string => {
      if (status === "received") {
        return messages.finance.statusReceived;
      }
      const map = messages.status as Record<string, string>;
      return map[status] ?? status;
    },
    [messages]
  );

  const buildFinanceUrl = useCallback(
    (overrides?: {
      targetPage?: number;
      targetLimit?: UiPageSize;
      detailKey?: string | null;
      viewOverride?: FinanceViewMode;
      tabOverride?: "bills" | "transactions" | "documents";
    }) => {
      const next = new URLSearchParams();
      const targetTab = overrides?.tabOverride ?? activeTab;
      if (targetTab === "transactions") {
        next.set("tab", "transactions");
        return `${pathname}?${next.toString()}`;
      }
      if (targetTab === "documents") {
        next.set("tab", "documents");
        return `${pathname}?${next.toString()}`;
      }
      const targetPage = overrides?.targetPage ?? page;
      const targetLimit = overrides?.targetLimit ?? pageSize;
      const targetView = overrides?.viewOverride ?? viewMode;
      const targetDetail =
        overrides && "detailKey" in overrides
          ? overrides.detailKey
          : activeDetailKey;
      if (viewExplicitRef.current || overrides?.viewOverride) {
        next.set("view", targetView);
      } else if (targetView !== "table") {
        next.set("view", targetView);
      }
      if (search.trim()) next.set("q", search.trim());
      if (statusFilter) next.set("status", statusFilter);
      if (dueFromFilter) next.set("dueFrom", dueFromFilter);
      if (dueToFilter) next.set("dueTo", dueToFilter);
      if (receivedFromFilter) next.set("receivedFrom", receivedFromFilter);
      if (receivedToFilter) next.set("receivedTo", receivedToFilter);
      if (archivedFilter !== "active") next.set("archived", archivedFilter);
      if (sortKey !== "due_date:asc") next.set("sort", sortKey);
      if (targetPage > 1) next.set("page", String(targetPage));
      if (targetLimit !== DEFAULT_UI_PAGE_SIZE) {
        next.set("limit", String(targetLimit));
      }
      if (targetDetail) next.set("detail", targetDetail);
      const qs = next.toString();
      return qs ? `${pathname}?${qs}` : pathname;
    },
    [
      pathname,
      activeTab,
      viewMode,
      search,
      statusFilter,
      dueFromFilter,
      dueToFilter,
      receivedFromFilter,
      receivedToFilter,
      archivedFilter,
      sortKey,
      page,
      pageSize,
      activeDetailKey,
    ]
  );

  const handleAccessOrResourceLoss = useCallback(
    (status: number, code?: string, requestId?: string | null) => {
      resetLocalFinanceState();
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
      stripDetailParamFromHistory();
    },
    [resetLocalFinanceState, clearWorkspaceClientState]
  );

  const handleTabChange = (
    nextTab: "bills" | "transactions" | "documents"
  ) => {
    setActiveTab(nextTab);
    router.replace(buildFinanceUrl({ tabOverride: nextTab }), {
      scroll: false,
    });
  };

  const fetchFinances = useCallback(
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
      const [sortField, sortDirection] = sortKey.split(":");
      const qs = new URLSearchParams();
      if (search.trim()) qs.set("q", search.trim());
      if (statusFilter) qs.set("status", statusFilter);
      if (dueFromFilter) qs.set("dueFrom", dueFromFilter);
      if (dueToFilter) qs.set("dueTo", dueToFilter);
      if (receivedFromFilter) qs.set("receivedFrom", receivedFromFilter);
      if (receivedToFilter) qs.set("receivedTo", receivedToFilter);
      if (archivedFilter !== "active") qs.set("archived", archivedFilter);
      if (sortField) qs.set("sortField", sortField);
      if (sortDirection) qs.set("sortDirection", sortDirection);
      qs.set("page", String(targetPage));
      qs.set("limit", String(targetLimit));

      const cacheKey = `finance:${qs.toString()}`;
      if (opts?.silent) {
        invalidateWorkspaceCache("finance:");
        invalidateWorkspaceCache("summary:");
      } else {
        const cached = readWorkspaceCache<{
          items?: FinanceItemDto[];
          total?: number;
          page?: number;
          limit?: number;
          summary?: WorkspaceFinanceSummaryDto;
        }>(cacheKey);
        if (cached?.items) {
          const total = cached.total ?? cached.items.length;
          const limit = cached.limit ?? targetLimit;
          setItems(cached.items);
          setTotalCount(total);
          setPage(cached.page ?? targetPage);
          setTotalPages(Math.max(1, Math.ceil(total / limit)));
          if (cached.summary) {
            setSummary(cached.summary);
          }
        } else {
          setLoading(true);
        }
      }
      setFetchError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/finances?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: FinanceItemDto[];
          total?: number;
          page?: number;
          limit?: number;
          summary?: WorkspaceFinanceSummaryDto;
          code?: string;
          requestId?: string;
        } | null;

        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }

        if (!res.ok || !data?.ok) {
          setFetchError({
            code: data?.code ?? "SERVICE_UNAVAILABLE",
            requestId: data?.requestId ?? "-",
          });
          return;
        }
        accessLostRef.current = false;
        writeWorkspaceCache(cacheKey, data);
        const total = data.total ?? 0;
        const limit = data.limit ?? targetLimit;
        setItems(data.items ?? []);
        setTotalCount(total);
        setPage(data.page ?? 1);
        setTotalPages(Math.max(1, Math.ceil(total / limit)));
        if (data.summary) {
          setSummary(data.summary);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setFetchError({ code: "SERVICE_UNAVAILABLE", requestId: "-" });
      } finally {
        setLoading(false);
      }
    },
    [
      workspace.id,
      page,
      pageSize,
      sortKey,
      search,
      statusFilter,
      dueFromFilter,
      dueToFilter,
      receivedFromFilter,
      receivedToFilter,
      archivedFilter,
      readWorkspaceCache,
      writeWorkspaceCache,
      invalidateWorkspaceCache,
      handleAccessOrResourceLoss,
    ]
  );

  const applyFinanceDetail = useCallback((detail: FinanceDetailDto) => {
    setActiveDetail(detail);
    const snap = buildFinanceBaseline(detail.finance);
    setBaseline(snap);
    setForm(snap);
    setVoidingReceiptId(null);
    setVoidReceiptReason("");
  }, []);

  const loadFinanceDetail = useCallback(
    async (financeId: string, expectedSessionToken?: number) => {
      const sessionToken =
        expectedSessionToken ?? drawerSessionTokenRef.current;
      setDrawerError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/finances/${encodeURIComponent(financeId)}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
          }
        );
        if (
          drawerSessionTokenRef.current !== sessionToken ||
          activeFinanceIdRef.current !== financeId
        ) {
          return;
        }
        const data = (await res.json().catch(() => null)) as
          | ({ ok: true; requestId?: string } & FinanceDetailDto)
          | { ok?: false; code?: string; requestId?: string }
          | null;

        if (
          drawerSessionTokenRef.current !== sessionToken ||
          activeFinanceIdRef.current !== financeId
        ) {
          return;
        }
        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(
            res.status,
            data && "code" in data ? data.code : undefined,
            data?.requestId
          );
          return;
        }
        if (!res.ok || !data || !("finance" in data)) {
          setDrawerError({
            text: messages.finance.loadError,
            requestId: data?.requestId ?? null,
          });
          return;
        }
        applyFinanceDetail({
          finance: data.finance,
          receipts: data.receipts,
        });
      } catch {
        if (
          drawerSessionTokenRef.current !== sessionToken ||
          activeFinanceIdRef.current !== financeId
        ) {
          return;
        }
        setDrawerError({ text: messages.finance.loadError, requestId: null });
      }
    },
    [
      workspace.id,
      messages.finance.loadError,
      applyFinanceDetail,
      handleAccessOrResourceLoss,
    ]
  );

  // Default to card view on mobile (<768px) only when URL has no explicit ?view=.
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    if (!urlParams.has("view") && window.innerWidth < 768) {
      const frame = window.requestAnimationFrame(() => {
        setViewMode("card");
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, []);

  useEffect(() => {
    if (!didMountFiltersRef.current) {
      didMountFiltersRef.current = true;
      return;
    }
    if (accessLostRef.current) {
      return;
    }
    const timer = window.setTimeout(() => {
      router.replace(buildFinanceUrl({ targetPage: 1 }), { scroll: false });
      void fetchFinances({ targetPage: 1 });
    }, 220);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    search,
    statusFilter,
    dueFromFilter,
    dueToFilter,
    receivedFromFilter,
    receivedToFilter,
    archivedFilter,
    sortKey,
  ]);

  useEffect(() => {
    if (accessLostRef.current) {
      lastSyncedDetailRef.current = urlDetailParam;
      return;
    }
    if (urlDetailParam === lastSyncedDetailRef.current) {
      return;
    }
    lastSyncedDetailRef.current = urlDetailParam;
    const timer = window.setTimeout(() => {
      drawerSessionTokenRef.current += 1;
      const nextToken = drawerSessionTokenRef.current;
      idempotencyRef.current?.clearAll();
      setUploadingInvoice(false);
      setUploadingReceiptSlip(false);
      resetReceiptDraft();
      if (!urlDetailParam) {
        activeFinanceIdRef.current = null;
        setActiveDetailKey(null);
        return;
      }
      if (urlDetailParam === "new") {
        activeFinanceIdRef.current = null;
        const blank = buildFinanceBaseline(null);
        setActiveDetail(null);
        setBaseline(blank);
        setForm(blank);
        setActiveDetailKey("new");
        return;
      }
      activeFinanceIdRef.current = urlDetailParam;
      setActiveDetailKey(urlDetailParam);
      void loadFinanceDetail(urlDetailParam, nextToken);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [urlDetailParam, loadFinanceDetail, resetReceiptDraft]);

  const openCreateDrawer = (triggerEl?: HTMLElement | null) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    drawerSessionTokenRef.current += 1;
    activeFinanceIdRef.current = null;
    const blank = buildFinanceBaseline(null);
    setActiveDetail(null);
    setBaseline(blank);
    setForm(blank);
    setDrawerError(null);
    setInvoiceError(null);
    setUploadingInvoice(false);
    setUploadingReceiptSlip(false);
    resetReceiptDraft();
    idempotencyRef.current?.clearAll();
    setActiveDetailKey("new");
    lastSyncedDetailRef.current = "new";
    router.replace(buildFinanceUrl({ detailKey: "new" }), { scroll: false });
  };

  const openFinanceDrawer = (
    finance: FinanceItemDto,
    triggerEl?: HTMLElement | null
  ) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    drawerSessionTokenRef.current += 1;
    const nextToken = drawerSessionTokenRef.current;
    activeFinanceIdRef.current = finance.id;
    const snap = buildFinanceBaseline(finance);
    setActiveDetail({ finance, receipts: [] });
    setBaseline(snap);
    setForm(snap);
    setDrawerError(null);
    setInvoiceError(null);
    setUploadingInvoice(false);
    setUploadingReceiptSlip(false);
    resetReceiptDraft();
    idempotencyRef.current?.clearAll();
    setActiveDetailKey(finance.id);
    lastSyncedDetailRef.current = finance.id;
    router.replace(buildFinanceUrl({ detailKey: finance.id }), {
      scroll: false,
    });
    void loadFinanceDetail(finance.id, nextToken);
  };

  const closeDrawer = () => {
    drawerSessionTokenRef.current += 1;
    activeFinanceIdRef.current = null;
    setActiveDetailKey(null);
    setDrawerError(null);
    setInvoiceError(null);
    setUploadingInvoice(false);
    setUploadingReceiptSlip(false);
    resetReceiptDraft();
    idempotencyRef.current?.clearAll();
    lastSyncedDetailRef.current = null;
    router.replace(buildFinanceUrl({ detailKey: null }), { scroll: false });
  };

  const handleViewChange = (nextView: FinanceViewMode) => {
    viewExplicitRef.current = true;
    setViewMode(nextView);
    router.replace(buildFinanceUrl({ viewOverride: nextView }), {
      scroll: false,
    });
  };

  const handlePageChange = (nextPage: number) => {
    setPage(nextPage);
    router.replace(buildFinanceUrl({ targetPage: nextPage }), { scroll: false });
    void fetchFinances({ targetPage: nextPage });
  };

  const handlePageSizeChange = (nextSize: UiPageSize) => {
    setPageSize(nextSize);
    setPage(1);
    router.replace(buildFinanceUrl({ targetPage: 1, targetLimit: nextSize }), {
      scroll: false,
    });
    void fetchFinances({ targetPage: 1, targetLimit: nextSize });
  };

  const handleClearFilters = () => {
    setSearch("");
    setStatusFilter("");
    setDueFromFilter("");
    setDueToFilter("");
    setReceivedFromFilter("");
    setReceivedToFilter("");
    setArchivedFilter("active");
    setSortKey("due_date:asc");
  };

  const handleSaveFinance = async () => {
    if (mutating) return;
    const feeSatang = parseThbToSatang(form.feeThb, { allowZero: true });
    const commissionIncomeSatang = parseThbToSatang(form.commissionThb, {
      allowZero: true,
    });
    if (feeSatang === null || commissionIncomeSatang === null) {
      setDrawerError({
        text: messages.finance.amountInvalid,
        requestId: null,
      });
      return;
    }

    if (!activeFinance && !form.contentId.trim()) {
      setDrawerError({
        text: messages.finance.selectContentPlaceholder,
        requestId: null,
      });
      return;
    }

    setMutating(true);
    setDrawerError(null);
    try {
      if (!activeFinance) {
        const createPayload = {
          contentId: form.contentId.trim(),
          feeSatang,
          commissionIncomeSatang,
          withholdingBps: form.withholdingBps,
          withholdingBase: form.withholdingBase,
          dueDate: form.dueDate.trim() || null,
        };
        const idempotencyKey = getIdempotencyManager().getOrCreateKey(
          "finance:create",
          createPayload
        );
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/finances`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": idempotencyKey,
            },
            body: JSON.stringify(createPayload),
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          finance?: FinanceItemDto;
          code?: string;
          message?: string;
          requestId?: string;
        } | null;

        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (!res.ok || !data?.finance) {
          setDrawerError({
            text: data?.message || messages.app.genericError,
            requestId: data?.requestId ?? null,
          });
          return;
        }
        getIdempotencyManager().clear("finance:create");
        const createdId = data.finance.id;
        drawerSessionTokenRef.current += 1;
        const nextToken = drawerSessionTokenRef.current;
        activeFinanceIdRef.current = createdId;
        setActiveDetailKey(createdId);
        lastSyncedDetailRef.current = createdId;
        router.replace(buildFinanceUrl({ detailKey: createdId }), {
          scroll: false,
        });
        await loadFinanceDetail(createdId, nextToken);
        await fetchFinances({ silent: true });
      } else {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/finances/${encodeURIComponent(activeFinance.id)}`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              feeSatang,
              commissionIncomeSatang,
              withholdingBps: form.withholdingBps,
              withholdingBase: form.withholdingBase,
              dueDate: form.dueDate.trim() || null,
              expectedVersion: activeFinance.version,
            }),
          }
        );
        const data = (await res.json().catch(() => null)) as
          | ({
              ok?: boolean;
              code?: string;
              message?: string;
              requestId?: string;
            } & Partial<FinanceDetailDto>)
          | null;

        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (!res.ok || !data?.finance || !data.receipts) {
          setDrawerError({
            text:
              res.status === 409
                ? messages.app.conflictError
                : data?.message || messages.app.genericError,
            requestId: data?.requestId ?? null,
          });
          if (res.status === 409) {
            await loadFinanceDetail(activeFinance.id);
          }
          return;
        }
        applyFinanceDetail({
          finance: data.finance,
          receipts: data.receipts,
        });
        await fetchFinances({ silent: true });
      }
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const uploadPrivateFinanceFile = useCallback(
    async (
      file: File,
      purpose: "invoice" | "receive",
      targetFinanceId: string
    ): Promise<
      | { fileId: string }
      | { error: string; requestId: string | null; status?: number; code?: string }
    > => {
      if (!targetFinanceId) {
        return { error: messages.app.genericError, requestId: null };
      }
      if (file.size <= 0 || file.size > MAX_FILE_SIZE_BYTES) {
        return { error: messages.items.uploadErrorOversize, requestId: null };
      }

      const initRes = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/files/upload-url`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            purpose,
            targetId: targetFinanceId,
            originalName:
              file.name || (purpose === "invoice" ? "invoice.pdf" : "receipt.jpg"),
            declaredMime:
              file.type ||
              (purpose === "invoice"
                ? "application/pdf"
                : "application/octet-stream"),
            sizeBytes: file.size,
          }),
        }
      );
      const initData = (await initRes.json().catch(() => null)) as {
        ok?: boolean;
        file?: { id: string };
        uploadUrl?: string;
        quotaUsedBytes?: number;
        quotaLimitBytes?: number;
        code?: string;
        requestId?: string;
      } | null;

      if (!initRes.ok || !initData?.file?.id || !initData.uploadUrl) {
        const text =
          initData?.code === "QUOTA_EXCEEDED"
            ? messages.items.uploadErrorQuota
            : initData?.code === "MODULE_DISABLED"
              ? messages.items.uploadsDisabled
              : initRes.status === 413
                ? messages.items.uploadErrorOversize
                : initRes.status === 422
                  ? messages.items.uploadErrorInvalid
                  : messages.app.genericError;
        return {
          error: text,
          requestId: initData?.requestId ?? null,
          status: initRes.status,
          code: initData?.code,
        };
      }

      if (
        typeof initData.quotaUsedBytes === "number" &&
        typeof initData.quotaLimitBytes === "number"
      ) {
        setQuota({
          usedBytes: initData.quotaUsedBytes,
          limitBytes: initData.quotaLimitBytes,
        });
      }

      const putRes = await fetch(initData.uploadUrl, {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "Content-Type":
            file.type ||
            (purpose === "invoice"
              ? "application/pdf"
              : "application/octet-stream"),
        },
        body: file,
      });
      if (!putRes.ok) {
        return {
          error:
            putRes.status === 413
              ? messages.items.uploadErrorOversize
              : messages.app.genericError,
          requestId: null,
          status: putRes.status,
        };
      }

      const finRes = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/files/${encodeURIComponent(initData.file.id)}/finalize`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            targetId: targetFinanceId,
            attachToTarget: false,
          }),
        }
      );
      const finData = (await finRes.json().catch(() => null)) as {
        ok?: boolean;
        file?: { id: string };
        code?: string;
        requestId?: string;
      } | null;

      if (!finRes.ok || !finData?.file?.id) {
        const text =
          finData?.code === "QUOTA_EXCEEDED"
            ? messages.items.uploadErrorQuota
            : finRes.status === 422
              ? messages.items.uploadErrorInvalid
              : messages.app.genericError;
        return {
          error: text,
          requestId: finData?.requestId ?? null,
          status: finRes.status,
          code: finData?.code,
        };
      }

      return { fileId: finData.file.id };
    },
    [workspace.id, messages]
  );

  const handleInvoiceUpload = async (file: File) => {
    if (!activeFinance || !uploadsEnabled || uploadingInvoice) return;
    const targetFinanceId = activeFinance.id;
    const targetVersion = activeFinance.version;
    const sessionToken = drawerSessionTokenRef.current;
    setUploadingInvoice(true);
    setInvoiceError(null);
    try {
      const uploaded = await uploadPrivateFinanceFile(
        file,
        "invoice",
        targetFinanceId
      );
      if (
        drawerSessionTokenRef.current !== sessionToken ||
        activeFinanceIdRef.current !== targetFinanceId
      ) {
        return;
      }
      if ("error" in uploaded) {
        if (uploaded.status && isWorkspaceAccessLossStatus(uploaded.status)) {
          handleAccessOrResourceLoss(
            uploaded.status,
            uploaded.code,
            uploaded.requestId
          );
          return;
        }
        setInvoiceError({ text: uploaded.error, requestId: uploaded.requestId });
        return;
      }
      const patchRes = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/finances/${encodeURIComponent(targetFinanceId)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            invoiceFileId: uploaded.fileId,
            expectedVersion: targetVersion,
          }),
        }
      );
      if (
        drawerSessionTokenRef.current !== sessionToken ||
        activeFinanceIdRef.current !== targetFinanceId
      ) {
        return;
      }
      const patchData = (await patchRes.json().catch(() => null)) as
        | ({
            ok?: boolean;
            code?: string;
            message?: string;
            requestId?: string;
          } & Partial<FinanceDetailDto>)
        | null;
      if (
        drawerSessionTokenRef.current !== sessionToken ||
        activeFinanceIdRef.current !== targetFinanceId
      ) {
        return;
      }
      if (isWorkspaceAccessLossStatus(patchRes.status)) {
        handleAccessOrResourceLoss(
          patchRes.status,
          patchData?.code,
          patchData?.requestId
        );
        return;
      }
      if (!patchRes.ok || !patchData?.finance || !patchData.receipts) {
        setInvoiceError({
          text: patchData?.message || messages.app.genericError,
          requestId: patchData?.requestId ?? null,
        });
        return;
      }
      applyFinanceDetail({
        finance: patchData.finance,
        receipts: patchData.receipts,
      });
      await fetchFinances({ silent: true });
    } catch {
      if (
        drawerSessionTokenRef.current === sessionToken &&
        activeFinanceIdRef.current === targetFinanceId
      ) {
        setInvoiceError({ text: messages.app.genericError, requestId: null });
      }
    } finally {
      if (drawerSessionTokenRef.current === sessionToken) {
        setUploadingInvoice(false);
      }
      if (invoiceInputRef.current) invoiceInputRef.current.value = "";
    }
  };

  const handleReceiptSlipUpload = async (file: File) => {
    if (!activeFinance || !uploadsEnabled || uploadingReceiptSlip) return;
    const targetFinanceId = activeFinance.id;
    const sessionToken = drawerSessionTokenRef.current;
    setUploadingReceiptSlip(true);
    setReceiptError(null);
    try {
      const uploaded = await uploadPrivateFinanceFile(
        file,
        "receive",
        targetFinanceId
      );
      if (
        drawerSessionTokenRef.current !== sessionToken ||
        activeFinanceIdRef.current !== targetFinanceId
      ) {
        return;
      }
      if ("error" in uploaded) {
        if (uploaded.status && isWorkspaceAccessLossStatus(uploaded.status)) {
          handleAccessOrResourceLoss(
            uploaded.status,
            uploaded.code,
            uploaded.requestId
          );
          return;
        }
        setReceiptError({ text: uploaded.error, requestId: uploaded.requestId });
        return;
      }
      setReceiptSlipFileId(uploaded.fileId);
    } catch {
      if (
        drawerSessionTokenRef.current === sessionToken &&
        activeFinanceIdRef.current === targetFinanceId
      ) {
        setReceiptError({ text: messages.app.genericError, requestId: null });
      }
    } finally {
      if (drawerSessionTokenRef.current === sessionToken) {
        setUploadingReceiptSlip(false);
      }
      if (receiptSlipInputRef.current) receiptSlipInputRef.current.value = "";
    }
  };

  const openSignedFileDownload = async (fileId: string) => {
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/files/${encodeURIComponent(fileId)}/download-url`,
        {
          method: "GET",
          cache: "no-store",
          credentials: "same-origin",
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        url?: string;
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok || !data?.url) {
        setDrawerError({
          text: messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      window.open(data.url, "_blank", "noopener,noreferrer");
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    }
  };

  const handleAddReceipt = async () => {
    if (!activeFinance || mutating) return;
    const amountSatang = parseThbToSatang(receiptAmountThb, {
      allowZero: false,
    });
    if (amountSatang === null) {
      setReceiptError({
        text: messages.finance.amountInvalid,
        requestId: null,
      });
      return;
    }

    setMutating(true);
    setReceiptError(null);
    const receiptScope = `finance:receipt:create:${activeFinance.id}`;
    const receiptPayload = {
      amountSatang,
      receivedDate: receiptDate,
      receiveFileId: receiptSlipFileId,
      payerStakeholderId: receiptPayerStakeholderId.trim() || null,
    };
    const idempotencyKey = getIdempotencyManager().getOrCreateKey(
      receiptScope,
      receiptPayload
    );
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/finances/${encodeURIComponent(activeFinance.id)}/receipts`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(receiptPayload),
        }
      );
      const data = (await res.json().catch(() => null)) as
        | ({
            ok?: boolean;
            code?: string;
            message?: string;
            requestId?: string;
          } & Partial<FinanceDetailDto>)
        | null;

      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok || !data?.finance || !data.receipts) {
        setReceiptError({
          text: data?.message || messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      getIdempotencyManager().clear(receiptScope);
      resetReceiptDraft();
      applyFinanceDetail({
        finance: data.finance,
        receipts: data.receipts,
      });
      await fetchFinances({ silent: true });
    } catch {
      setReceiptError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleVoidReceipt = async (receiptId: string) => {
    if (!activeFinance || mutating) return;
    const trimmed = voidReceiptReason.trim();
    if (!trimmed) {
      setReceiptError({
        text: messages.finance.receiptVoidReasonPlaceholder,
        requestId: null,
      });
      return;
    }
    setMutating(true);
    setReceiptError(null);
    const voidScope = `finance:receipt:void:${activeFinance.id}:${receiptId}`;
    const voidPayload = { voidReason: trimmed };
    const idempotencyKey = getIdempotencyManager().getOrCreateKey(
      voidScope,
      voidPayload
    );
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/finances/${encodeURIComponent(activeFinance.id)}/receipts/${encodeURIComponent(receiptId)}/void`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(voidPayload),
        }
      );
      const data = (await res.json().catch(() => null)) as
        | ({
            ok?: boolean;
            code?: string;
            message?: string;
            requestId?: string;
          } & Partial<FinanceDetailDto>)
        | null;

      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok || !data?.finance || !data.receipts) {
        setReceiptError({
          text: data?.message || messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      getIdempotencyManager().clear(voidScope);
      applyFinanceDetail({
        finance: data.finance,
        receipts: data.receipts,
      });
      await fetchFinances({ silent: true });
    } catch {
      setReceiptError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const quotaPct = useMemo(() => {
    if (quota.limitBytes <= 0) return 0;
    return Math.min(100, Math.round((quota.usedBytes / quota.limitBytes) * 100));
  }, [quota]);

  const hasActiveFilters =
    search.trim().length > 0 ||
    statusFilter.length > 0 ||
    dueFromFilter.length > 0 ||
    dueToFilter.length > 0 ||
    receivedFromFilter.length > 0 ||
    receivedToFilter.length > 0 ||
    archivedFilter !== "active";

  const summaryMetrics = summary
    ? [
        {
          key: "gross",
          label: messages.finance.summaryGross,
          value: summary.totalGrossSatang,
        },
        {
          key: "withholding",
          label: messages.finance.summaryWithholding,
          value: summary.totalWithholdingSatang,
        },
        {
          key: "expectedNet",
          label: messages.finance.summaryExpectedNet,
          value: summary.totalExpectedNetSatang,
        },
        {
          key: "received",
          label: messages.finance.summaryReceived,
          value: summary.totalReceivedSatang,
        },
        {
          key: "outstanding",
          label: messages.finance.summaryOutstanding,
          value: summary.totalOutstandingSatang,
        },
        {
          key: "contentExpenses",
          label: messages.finance.summaryContentExpenses,
          value: summary.contentLinkedApprovedExpensesSatang,
        },
        {
          key: "unlinkedOverhead",
          label: messages.finance.summaryUnlinkedOverhead,
          value: summary.unlinkedApprovedExpensesSatang,
        },
        {
          key: "netAfterExpenses",
          label: messages.finance.summaryNetAfterExpenses,
          value: summary.workspaceNetAfterApprovedExpensesSatang,
        },
      ]
    : [];

  return (
    <div
      className="space-y-4"
      data-v1-finance-workspace="true"
      data-v1-view={viewMode}
    >
      {/* Header row */}
      <div
        className="flex flex-wrap items-center justify-between gap-3"
        data-print-hide="true"
      >
        <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
          <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
            {messages.finance.title}
          </h1>
          {activeTab === "bills" && (
            <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
              {totalCount} {messages.finance.countLabel}
            </span>
          )}
        </div>

        {activeTab === "bills" && (
          <button
            type="button"
            data-v1-new-finance-btn="true"
            onClick={(event) => openCreateDrawer(event.currentTarget)}
            className="inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] transition-colors hover:bg-[var(--v1-accent-hover)] active:bg-[var(--v1-accent-active)]"
          >
            {messages.finance.newFinanceButton}
          </button>
        )}
      </div>

      {/* Finance tabs: Bills & Receipts, Transactions & Payers, Documents */}
      <div
        role="tablist"
        aria-label={messages.finance.title}
        data-print-hide="true"
        className="flex flex-wrap gap-1 border-b border-[var(--v1-border)] pb-2"
      >
        {(canSeeDocuments
          ? (["bills", "transactions", "documents"] as const)
          : (["bills", "transactions"] as const)
        ).map((tab) => {
          const selected = activeTab === tab;
          return (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={selected}
              data-v1-finance-tab={tab}
              onClick={() => handleTabChange(tab)}
              className={`inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] border px-4 text-sm font-medium transition-colors ${
                selected
                  ? "border-[var(--v1-border-control)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]"
                  : "border-transparent text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)] hover:text-[var(--v1-text)]"
              }`}
            >
              {tab === "bills"
                ? messages.finance.tabBills
                : tab === "transactions"
                  ? messages.finance.tabTransactions
                  : messages.finance.tabDocuments}
            </button>
          );
        })}
      </div>

      {activeTab === "documents" && canSeeDocuments ? (
        <BillingWorkspace
          finances={items}
          stakeholders={stakeholders}
          onRefreshFinances={() => fetchFinances({ silent: true })}
        />
      ) : activeTab === "transactions" ? (
        <TransactionsLedgerPanel
          initialData={initialTransactionsData}
          stakeholders={stakeholders}
          contentOptions={availableContentOptions}
          onStakeholderCreated={handleStakeholderCreated}
        />
      ) : (
        <>

      {/* Workspace Summary Strip */}
      <section
        aria-label={messages.finance.title}
        data-v1-finance-summary="true"
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
      >
        {summaryMetrics.map((metric) => (
          <div
            key={metric.key}
            data-v1-finance-metric={metric.key}
            className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-4 py-3 shadow-[var(--v1-shadow-card)]"
          >
            <p className="text-xs font-medium text-[var(--v1-text-muted)]">
              {metric.label}
            </p>
            <p className="v1-tabular mt-1 text-right text-lg leading-7 font-semibold text-[var(--v1-text)]">
              {formatSatangCurrency(metric.value, locale, workspace.currency)}
            </p>
          </div>
        ))}
      </section>

      {/* Quota strip */}
      {summary !== null && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-4 py-2.5 text-sm">
          <span className="font-medium text-[var(--v1-text)]">
            {messages.finance.quotaLabel}
          </span>
          <span className="v1-tabular text-[var(--v1-text-muted)]">
            {messages.finance.quotaUsedOf} {formatMiB(quota.usedBytes)} /{" "}
            {formatMiB(quota.limitBytes)} ({quotaPct}%)
          </span>
        </div>
      )}

      {/* Filter toolbar */}
      <div className="space-y-2.5 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6">
          <input
            type="search"
            aria-label={messages.app.search}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={messages.finance.searchPlaceholder}
            className="v1-input w-full min-w-0 sm:col-span-2"
          />

          <select
            aria-label={messages.finance.filterStatus}
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.finance.filterStatus}: {messages.app.all}
            </option>
            {DERIVED_FINANCE_STATUSES.map((st) => (
              <option key={st} value={st}>
                {getFinanceStatusLabel(st)}
              </option>
            ))}
          </select>

          <select
            aria-label={messages.finance.filterArchived}
            value={archivedFilter}
            onChange={(event) =>
              setArchivedFilter(event.target.value as "active" | "archived" | "all")
            }
            className="v1-select w-full min-w-0"
          >
            <option value="active">{messages.planner.archivedActive}</option>
            <option value="archived">{messages.planner.archivedOnly}</option>
            <option value="all">{messages.planner.archivedAll}</option>
          </select>

          <select
            aria-label={messages.finance.sortBy}
            value={sortKey}
            onChange={(event) => setSortKey(event.target.value)}
            className="v1-select w-full min-w-0"
          >
            <option value="due_date:asc">{messages.finance.sortDueAsc}</option>
            <option value="created_at:desc">{messages.finance.sortCreatedDesc}</option>
            <option value="fee_satang:desc">{messages.finance.sortFeeDesc}</option>
          </select>

          <div
            role="group"
            aria-label={messages.views.table}
            className="flex items-center justify-end gap-1"
          >
            {(["table", "card"] as const).map((mode) => {
              const active = viewMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={active}
                  data-v1-view-btn={mode}
                  onClick={() => handleViewChange(mode)}
                  className={`inline-flex min-h-[44px] min-w-[44px] flex-1 items-center justify-center rounded-[var(--v1-radius-control)] border px-3 text-sm font-medium transition-colors ${
                    active
                      ? "border-[var(--v1-border-control)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]"
                      : "border-transparent text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)] hover:text-[var(--v1-text)]"
                  }`}
                >
                  {mode === "table" ? messages.views.table : messages.views.card}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 items-end gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="min-w-0">
            <label
              htmlFor={dueFromFilterId}
              className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]"
            >
              {messages.finance.filterDueFrom}
            </label>
            <input
              id={dueFromFilterId}
              type="date"
              value={dueFromFilter}
              onChange={(event) => setDueFromFilter(event.target.value)}
              className="v1-input w-full min-w-0"
            />
          </div>

          <div className="min-w-0">
            <label
              htmlFor={dueToFilterId}
              className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]"
            >
              {messages.finance.filterDueTo}
            </label>
            <input
              id={dueToFilterId}
              type="date"
              value={dueToFilter}
              onChange={(event) => setDueToFilter(event.target.value)}
              className="v1-input w-full min-w-0"
            />
          </div>

          <div className="min-w-0">
            <label
              htmlFor={receivedFromFilterId}
              className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]"
            >
              {messages.finance.filterReceivedFrom}
            </label>
            <input
              id={receivedFromFilterId}
              type="date"
              value={receivedFromFilter}
              onChange={(event) => setReceivedFromFilter(event.target.value)}
              className="v1-input w-full min-w-0"
            />
          </div>

          <div className="min-w-0">
            <label
              htmlFor={receivedToFilterId}
              className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]"
            >
              {messages.finance.filterReceivedTo}
            </label>
            <input
              id={receivedToFilterId}
              type="date"
              value={receivedToFilter}
              onChange={(event) => setReceivedToFilter(event.target.value)}
              className="v1-input w-full min-w-0"
            />
          </div>
        </div>

        {hasActiveFilters && (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleClearFilters}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
            >
              {messages.app.clearFilters}
            </button>
          </div>
        )}
      </div>

      {/* Fetch error */}
      {fetchError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-4 text-sm text-[var(--v1-danger)]"
        >
          <div>
            <p className="font-semibold">{messages.finance.loadError}</p>
            <p className="mt-0.5 text-xs">
              {messages.app.requestRef}: {fetchError.requestId}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchFinances()}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-surface)] px-3.5 text-sm font-semibold text-[var(--v1-danger)]"
          >
            {messages.app.retry}
          </button>
        </div>
      )}

      {/* Loading skeleton */}
      {loading && (
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
          <V1InlineTableSkeleton label={messages.app.loading} rows={5} />
        </div>
      )}

      {/* Empty state */}
      {!loading && !fetchError && items.length === 0 && (
        <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-8 text-center">
          <p className="text-base font-medium text-[var(--v1-text)]">
            {hasActiveFilters
              ? messages.finance.emptyFiltered
              : messages.finance.emptyTitle}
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
                onClick={(event) => openCreateDrawer(event.currentTarget)}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
              >
                {messages.finance.emptyAction}
              </button>
            )}
          </div>
        </section>
      )}

      {/* Table view (A2) */}
      {!loading && items.length > 0 && viewMode === "table" && (
        <div className="overflow-x-auto rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)]">
          <table className="w-full min-w-[740px] border-collapse text-left text-sm">
            <thead className="sticky top-0 z-10 bg-[var(--v1-surface)]">
              <tr className="h-[44px] border-b border-[var(--v1-border)] text-xs font-semibold text-[var(--v1-text-muted)]">
                <th className="px-3 py-2">{messages.finance.colContent}</th>
                <th className="px-3 py-2">{messages.finance.colDueDate}</th>
                <th className="px-3 py-2 text-right">
                  {messages.finance.colExpectedNet}
                </th>
                <th className="px-3 py-2 text-right">
                  {messages.finance.colReceived}
                </th>
                <th className="px-3 py-2 text-right">
                  {messages.finance.colOutstanding}
                </th>
                <th className="px-3 py-2">{messages.finance.colStatus}</th>
                <th className="px-3 py-2 text-right">
                  {messages.finance.colAction}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--v1-border)]">
              {items.map((fin) => (
                <tr
                  key={fin.id}
                  data-v1-finance-row={fin.id}
                  className="min-h-[44px] transition-colors hover:bg-[var(--v1-hover-surface)]"
                >
                  <td className="px-3 py-2.5">
                    <div className="max-w-[240px] truncate font-medium text-[var(--v1-text)]">
                      {fin.contentTitle}
                    </div>
                    <div className="text-xs text-[var(--v1-text-muted)]">
                      {fin.contentCode}
                    </div>
                  </td>
                  <td className="v1-tabular px-3 py-2.5 whitespace-nowrap text-[var(--v1-text-muted)]">
                    {fin.dueDate ?? messages.app.none}
                  </td>
                  <td className="v1-tabular px-3 py-2.5 text-right font-medium whitespace-nowrap text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      fin.expectedNetSatang,
                      locale,
                      workspace.currency
                    )}
                  </td>
                  <td className="v1-tabular px-3 py-2.5 text-right whitespace-nowrap text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      fin.receivedSatang,
                      locale,
                      workspace.currency
                    )}
                  </td>
                  <td className="v1-tabular px-3 py-2.5 text-right font-semibold whitespace-nowrap text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      fin.outstandingSatang,
                      locale,
                      workspace.currency
                    )}
                  </td>
                  <td className="px-3 py-2.5">
                    <V1StatusBadge
                      status={fin.derivedStatus}
                      label={getFinanceStatusLabel(fin.derivedStatus)}
                      messages={messages}
                    />
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={(event) =>
                        openFinanceDrawer(fin, event.currentTarget)
                      }
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.finance.viewAction}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Card view */}
      {!loading && items.length > 0 && viewMode === "card" && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {items.map((fin) => (
            <article
              key={fin.id}
              data-v1-finance-card={fin.id}
              className="flex flex-col justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="truncate text-base font-semibold text-[var(--v1-text)]">
                    {fin.contentTitle}
                  </h2>
                  <p className="mt-0.5 text-sm text-[var(--v1-text-muted)]">
                    {fin.contentCode} ·{" "}
                    {fin.dueDate ?? messages.app.none}
                  </p>
                </div>
                <V1StatusBadge
                  status={fin.derivedStatus}
                  label={getFinanceStatusLabel(fin.derivedStatus)}
                  messages={messages}
                />
              </div>

              <dl className="grid grid-cols-3 gap-2 text-sm">
                <div>
                  <dt className="text-xs text-[var(--v1-text-muted)]">
                    {messages.finance.colExpectedNet}
                  </dt>
                  <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      fin.expectedNetSatang,
                      locale,
                      workspace.currency
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[var(--v1-text-muted)]">
                    {messages.finance.colReceived}
                  </dt>
                  <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      fin.receivedSatang,
                      locale,
                      workspace.currency
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[var(--v1-text-muted)]">
                    {messages.finance.colOutstanding}
                  </dt>
                  <dd className="v1-tabular font-semibold text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      fin.outstandingSatang,
                      locale,
                      workspace.currency
                    )}
                  </dd>
                </div>
              </dl>

              <div className="flex justify-end border-t border-[var(--v1-border)] pt-3">
                <button
                  type="button"
                  onClick={(event) =>
                    openFinanceDrawer(fin, event.currentTarget)
                  }
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                >
                  {messages.finance.viewAction}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      <V1PaginationBar
        page={page}
        totalPages={totalPages}
        pageSize={pageSize}
        totalCount={totalCount}
        loading={loading}
        messages={messages}
        onPageChange={handlePageChange}
        onPageSizeChange={handlePageSizeChange}
      />

      {/* Create / Detail Drawer */}
      <V1DetailDrawer
        open={Boolean(activeDetailKey)}
        title={
          activeFinance
            ? activeFinance.contentTitle
            : messages.finance.newFinanceTitle
        }
        subtitle={activeFinance ? activeFinance.contentCode : undefined}
        isDirty={isDirty}
        onClose={closeDrawer}
        onDiscardAndClose={closeDrawer}
        returnFocusToRef={returnFocusRef}
        messages={messages}
        footer={({ requestClose }) => (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              data-v1-finance-cancel-btn="true"
              onClick={requestClose}
              className="inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-4 text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.app.cancel}
            </button>
            <button
              type="button"
              disabled={mutating}
              data-v1-finance-save-btn="true"
              onClick={() => void handleSaveFinance()}
              className="inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
            >
              {mutating ? messages.app.saving : messages.app.save}
            </button>
          </div>
        )}
      >
        <div className="space-y-5">
          {drawerError && (
            <div
              role="alert"
              data-v1-finance-error="true"
              className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2.5 text-sm text-[var(--v1-danger)]"
            >
              <p>{drawerError.text}</p>
              {drawerError.requestId && (
                <p className="mt-1 text-xs">
                  {messages.app.requestRef}: {drawerError.requestId}
                </p>
              )}
            </div>
          )}

          {/* Core Finance Form */}
          <div className="space-y-3.5">
            {!activeFinance && (
              <div>
                <label
                  htmlFor={contentSelectId}
                  className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.finance.contentLabel}
                </label>
                <select
                  id={contentSelectId}
                  value={form.contentId}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, contentId: e.target.value }))
                  }
                  className="v1-select w-full"
                >
                  <option value="">
                    {messages.finance.selectContentPlaceholder}
                  </option>
                  {availableContentOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code} · {c.title}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor={feeInputId}
                  className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.finance.feeLabel}
                </label>
                <input
                  id={feeInputId}
                  type="text"
                  inputMode="decimal"
                  value={form.feeThb}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, feeThb: e.target.value }))
                  }
                  placeholder="0"
                  className="v1-input v1-tabular w-full text-right"
                />
              </div>

              <div>
                <label
                  htmlFor={commissionInputId}
                  className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.finance.commissionLabel}
                </label>
                <input
                  id={commissionInputId}
                  type="text"
                  inputMode="decimal"
                  value={form.commissionThb}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      commissionThb: e.target.value,
                    }))
                  }
                  placeholder="0"
                  className="v1-input v1-tabular w-full text-right"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor={bpsSelectId}
                  className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.finance.withholdingRateLabel}
                </label>
                <select
                  id={bpsSelectId}
                  value={String(form.withholdingBps)}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      withholdingBps: (Number(e.target.value) === 0
                        ? 0
                        : 300) as WithholdingBps,
                    }))
                  }
                  className="v1-select w-full"
                >
                  <option value="300">{messages.finance.withholding3}</option>
                  <option value="0">{messages.finance.withholding0}</option>
                </select>
              </div>

              <div className="min-w-0">
                <label
                  htmlFor={baseSelectId}
                  className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.finance.withholdingBaseLabel}
                </label>
                <select
                  id={baseSelectId}
                  value={form.withholdingBase}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      withholdingBase: e.target.value as WithholdingBase,
                    }))
                  }
                  className="v1-select w-full min-w-0"
                >
                  <option value="fee">{messages.finance.baseFeeOnly}</option>
                  <option value="fee_and_commission">
                    {messages.finance.baseFeeAndCommission}
                  </option>
                </select>
              </div>

              <p className="text-xs text-[var(--v1-text-muted)] sm:col-span-2">
                {messages.finance.withholdingNote}
              </p>
            </div>

            <div className="min-w-0">
              <label
                htmlFor={dueDateInputId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.finance.dueDateLabel}
              </label>
              <input
                id={dueDateInputId}
                type="date"
                value={form.dueDate}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, dueDate: e.target.value }))
                }
                className="v1-input w-full min-w-0"
              />
            </div>
          </div>

          {/* Live Calculated Breakdown */}
          <section className="space-y-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3.5 text-sm">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold text-[var(--v1-text)]">
                {messages.finance.previewTitle}
              </h3>
              <V1StatusBadge
                status={livePreview.derivedStatus}
                label={getFinanceStatusLabel(livePreview.derivedStatus)}
                messages={messages}
              />
            </div>
            <dl className="space-y-1.5">
              <div className="flex justify-between gap-2">
                <dt className="text-[var(--v1-text-muted)]">
                  {messages.finance.summaryGross}
                </dt>
                <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                  {formatSatangCurrency(
                    livePreview.grossSatang,
                    locale,
                    workspace.currency
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[var(--v1-text-muted)]">
                  {messages.finance.summaryWithholding}
                </dt>
                <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                  {formatSatangCurrency(
                    livePreview.withholdingSatang,
                    locale,
                    workspace.currency
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-2 border-t border-[var(--v1-border)] pt-1.5">
                <dt className="font-semibold text-[var(--v1-text)]">
                  {messages.finance.summaryExpectedNet}
                </dt>
                <dd className="v1-tabular font-semibold text-[var(--v1-text)]">
                  {formatSatangCurrency(
                    livePreview.expectedNetSatang,
                    locale,
                    workspace.currency
                  )}
                </dd>
              </div>
              {activeFinance && (
                <>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[var(--v1-text-muted)]">
                      {messages.finance.summaryReceived}
                    </dt>
                    <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                      {formatSatangCurrency(
                        livePreview.receivedSatang,
                        locale,
                        workspace.currency
                      )}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="font-medium text-[var(--v1-text)]">
                      {messages.finance.summaryOutstanding}
                    </dt>
                    <dd className="v1-tabular font-semibold text-[var(--v1-text)]">
                      {formatSatangCurrency(
                        livePreview.outstandingSatang,
                        locale,
                        workspace.currency
                      )}
                    </dd>
                  </div>
                </>
              )}
            </dl>
          </section>

          {/* Content-linked Expenses Summary */}
          {activeFinance && (
            <section className="space-y-1.5 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] p-3.5 text-sm">
              <h3 className="font-semibold text-[var(--v1-text)]">
                {messages.finance.contentExpenseBoxTitle}
              </h3>
              <dl className="space-y-1">
                <div className="flex justify-between gap-2">
                  <dt className="text-[var(--v1-text-muted)]">
                    {messages.finance.contentApprovedExpensesLabel}
                  </dt>
                  <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      activeFinance.contentApprovedExpensesSatang,
                      locale,
                      workspace.currency
                    )}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[var(--v1-text-muted)]">
                    {messages.finance.contentPaidExpensesLabel}
                  </dt>
                  <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      activeFinance.contentPaidExpensesSatang,
                      locale,
                      workspace.currency
                    )}
                  </dd>
                </div>
                <div className="flex justify-between gap-2 border-t border-[var(--v1-border)] pt-1.5">
                  <dt className="font-semibold text-[var(--v1-text)]">
                    {messages.finance.contentNetAfterExpensesLabel}
                  </dt>
                  <dd className="v1-tabular font-semibold text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      activeFinance.netAfterApprovedExpensesSatang,
                      locale,
                      workspace.currency
                    )}
                  </dd>
                </div>
              </dl>
            </section>
          )}

          {/* Invoice PDF Section */}
          <section className="space-y-2.5 border-t border-[var(--v1-border)] pt-4">
            <h3 className="text-sm font-semibold text-[var(--v1-text)]">
              {messages.finance.invoiceSectionTitle}
            </h3>

            {!activeFinance ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.finance.invoiceSaveFirst}
              </p>
            ) : (
              <>
                {invoiceError && (
                  <div
                    role="alert"
                    className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
                  >
                    <p>{invoiceError.text}</p>
                    {invoiceError.requestId && (
                      <p className="mt-1 text-xs">
                        {messages.app.requestRef}: {invoiceError.requestId}
                      </p>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {activeFinance.invoiceFileId ? (
                    <button
                      type="button"
                      onClick={() =>
                        void openSignedFileDownload(activeFinance.invoiceFileId!)
                      }
                      className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.finance.invoiceDownloadButton}
                    </button>
                  ) : (
                    <span className="text-sm text-[var(--v1-text-muted)]">
                      {messages.finance.invoiceNoFile}
                    </span>
                  )}

                  {uploadsEnabled ? (
                    <>
                      <input
                        ref={invoiceInputRef}
                        id={invoiceUploadId}
                        type="file"
                        accept="application/pdf"
                        disabled={uploadingInvoice}
                        onChange={(event) => {
                          const f = event.target.files?.[0];
                          if (f) void handleInvoiceUpload(f);
                        }}
                        className="sr-only"
                      />
                      <label
                        htmlFor={invoiceUploadId}
                        className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                      >
                        {uploadingInvoice
                          ? messages.finance.invoiceUploading
                          : messages.finance.invoiceUploadButton}
                      </label>
                    </>
                  ) : (
                    <span className="text-xs text-[var(--v1-text-muted)]">
                      {messages.items.uploadsDisabled}
                    </span>
                  )}
                </div>
                <p className="text-xs text-[var(--v1-text-muted)]">
                  {messages.finance.invoiceHint}
                </p>
              </>
            )}
          </section>

          {/* Multi-Receipts Panel (Append-only) */}
          {activeFinance && activeDetail && (
            <section className="space-y-3 border-t border-[var(--v1-border)] pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                  {messages.finance.receiptsSectionTitle}
                </h3>
                <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                  {formatSatangCurrency(
                    activeFinance.receivedSatang,
                    locale,
                    workspace.currency
                  )}{" "}
                  /{" "}
                  {formatSatangCurrency(
                    activeFinance.expectedNetSatang,
                    locale,
                    workspace.currency
                  )}
                </span>
              </div>

              {receiptError && (
                <div
                  role="alert"
                  className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
                >
                  <p>{receiptError.text}</p>
                  {receiptError.requestId && (
                    <p className="mt-1 text-xs">
                      {messages.app.requestRef}: {receiptError.requestId}
                    </p>
                  )}
                </div>
              )}

              {/* Existing receipts */}
              {activeDetail.receipts.length === 0 ? (
                <p className="text-sm text-[var(--v1-text-muted)]">
                  {messages.finance.receiptsEmpty}
                </p>
              ) : (
                <ul className="space-y-2 text-sm">
                  {activeDetail.receipts.map((rec) => {
                    const isVoided = rec.voidedAt !== null;
                    const isVoidPromptOpen = voidingReceiptId === rec.id;
                    return (
                      <li
                        key={rec.id}
                        data-v1-receipt-row={rec.id}
                        className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <span
                              className={`v1-tabular font-semibold ${
                                isVoided
                                  ? "line-through text-[var(--v1-text-muted)]"
                                  : "text-[var(--v1-text)]"
                              }`}
                            >
                              {formatSatangCurrency(
                                rec.amountSatang,
                                locale,
                                workspace.currency
                              )}
                            </span>
                            <span className="ml-2 text-xs text-[var(--v1-text-muted)]">
                              {rec.receivedDate} · {rec.recordedByName}
                              {rec.payerNameSnapshot
                                ? ` · ${rec.payerNameSnapshot}`
                                : ""}
                            </span>
                          </div>
                          {isVoided && (
                            <span className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-2 py-0.5 text-xs font-medium text-[var(--v1-danger)]">
                              {messages.finance.receiptVoidedTag}
                            </span>
                          )}
                        </div>

                        {rec.voidReason && (
                          <p className="mt-1 text-xs text-[var(--v1-danger)]">
                            {rec.voidReason}
                          </p>
                        )}

                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {rec.receiveFileId && (
                            <button
                              type="button"
                              onClick={() =>
                                void openSignedFileDownload(rec.receiveFileId!)
                              }
                              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-xs font-medium text-[var(--v1-text)]"
                            >
                              {messages.finance.openReceiptSlip}
                            </button>
                          )}

                          {!isVoided && !isVoidPromptOpen && (
                            <button
                              type="button"
                              onClick={() => {
                                setVoidingReceiptId(rec.id);
                                setVoidReceiptReason("");
                              }}
                              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-xs font-semibold text-[var(--v1-danger)]"
                            >
                              {messages.finance.voidReceiptButton}
                            </button>
                          )}
                        </div>

                        {!isVoided && isVoidPromptOpen && (
                          <div className="mt-2 space-y-2 border-t border-[var(--v1-border)] pt-2">
                            <input
                              type="text"
                              value={voidReceiptReason}
                              onChange={(e) =>
                                setVoidReceiptReason(e.target.value)
                              }
                              placeholder={
                                messages.finance.receiptVoidReasonPlaceholder
                              }
                              className="v1-input w-full"
                            />
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={mutating}
                                onClick={() => void handleVoidReceipt(rec.id)}
                                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-xs font-semibold text-[var(--v1-danger)] disabled:opacity-50"
                              >
                                {messages.finance.voidReceiptButton}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setVoidingReceiptId(null);
                                  setVoidReceiptReason("");
                                }}
                                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-xs font-medium text-[var(--v1-text)]"
                              >
                                {messages.app.cancel}
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {/* Add receipt form */}
              {activeFinance.outstandingSatang > 0 && (
                <div className="space-y-3 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] p-3">
                  <p className="text-xs text-[var(--v1-text-muted)]">
                    {messages.finance.receiptOverpayHint}
                  </p>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor={receiptAmountId}
                        className="mb-1 block text-xs font-medium text-[var(--v1-text)]"
                      >
                        {messages.finance.receiptAmountLabel}
                      </label>
                      <input
                        id={receiptAmountId}
                        type="text"
                        inputMode="decimal"
                        value={receiptAmountThb}
                        onChange={(e) => setReceiptAmountThb(e.target.value)}
                        placeholder={satangToThbInput(
                          activeFinance.outstandingSatang
                        )}
                        className="v1-input v1-tabular w-full text-right"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={receiptDateId}
                        className="mb-1 block text-xs font-medium text-[var(--v1-text)]"
                      >
                        {messages.finance.receiptDateLabel}
                      </label>
                      <input
                        id={receiptDateId}
                        type="date"
                        value={receiptDate}
                        onChange={(e) => setReceiptDate(e.target.value)}
                        className="v1-input w-full"
                      />
                    </div>
                  </div>

                  <StakeholderQuickSelect
                    id={receiptPayerId}
                    label={messages.finance.receiptPayerLabel}
                    noneLabel={messages.finance.receiptPayerNone}
                    value={receiptPayerStakeholderId}
                    stakeholders={stakeholders}
                    onChange={setReceiptPayerStakeholderId}
                    onStakeholderCreated={handleStakeholderCreated}
                  />

                  {uploadsEnabled && (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        ref={receiptSlipInputRef}
                        id={receiptSlipUploadId}
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        disabled={uploadingReceiptSlip}
                        onChange={(event) => {
                          const f = event.target.files?.[0];
                          if (f) void handleReceiptSlipUpload(f);
                        }}
                        className="sr-only"
                      />
                      <label
                        htmlFor={receiptSlipUploadId}
                        className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                      >
                        {uploadingReceiptSlip
                          ? messages.app.loading
                          : messages.finance.receiptSlipUploadButton}
                      </label>
                      {receiptSlipFileId && (
                        <span className="text-xs font-medium text-[var(--v1-success)]">
                          {messages.finance.receiptSlipAttached}
                        </span>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={mutating || uploadingReceiptSlip}
                    data-v1-add-receipt-btn="true"
                    onClick={() => void handleAddReceipt()}
                    className="inline-flex min-h-[44px] w-full items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
                  >
                    {mutating
                      ? messages.finance.addingReceipt
                      : messages.finance.addReceiptButton}
                  </button>
                </div>
              )}
            </section>
          )}
        </div>
      </V1DetailDrawer>
        </>
      )}
    </div>
  );
}
