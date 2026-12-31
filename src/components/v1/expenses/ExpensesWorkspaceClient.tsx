"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
  EXPENSE_CATEGORIES,
  EXPENSE_STATUSES,
  type ExpenseCategory,
} from "@/lib/v1/dal/constants";
import type {
  ApprovalSlotDto,
  EligibleApproverDto,
  ExpenseDetailDto,
  ExpenseDto,
} from "@/lib/v1/dal/expenses";
import type { StakeholderDto } from "@/lib/v1/dal/stakeholders";
import { buildWorkspacePath } from "@/lib/v1/i18n";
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

type ExpensesViewMode = "table" | "card";

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

interface ExpensesInitialFilters {
  view: ExpensesViewMode;
  hasExplicitView: boolean;
  q: string;
  status: string;
  category: string;
  payerStakeholderId: string;
  pendingMyApproval: boolean;
  archived: "active" | "archived" | "all";
  sortKey: string;
  detail: string | null;
}

interface ExpensesWorkspaceClientProps {
  initialItems: ExpenseDto[];
  initialTotalCount: number;
  initialPage: number;
  initialTotalPages: number;
  initialPageSize?: UiPageSize;
  initialSlots: ApprovalSlotDto[];
  eligibleMembers: EligibleApproverDto[];
  initialSlotsConfigured: boolean;
  initialQuota: { usedBytes: number; limitBytes: number };
  contentOptions: Array<{ id: string; code: string; title: string }>;
  initialStakeholders: StakeholderDto[];
  initialFilters: ExpensesInitialFilters;
  initialDeepLinkDetail: ExpenseDetailDto | null;
  loadError: { code: string; requestId: string } | null;
}

interface ExpenseFormState {
  category: ExpenseCategory;
  contentId: string;
  amountThb: string;
  payee: string;
  payerStakeholderId: string;
  expenseDate: string;
  description: string;
  replacementOf: string;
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

function buildExpenseBaseline(expense: ExpenseDto | null): ExpenseFormState {
  if (!expense) {
    return {
      category: "management",
      contentId: "",
      amountThb: "",
      payee: "",
      payerStakeholderId: "",
      expenseDate: getTodayBangkokDateOnly(),
      description: "",
      replacementOf: "",
    };
  }
  return {
    category: expense.category,
    contentId: expense.contentId ?? "",
    amountThb: satangToThbInput(expense.amountSatang),
    payee: expense.payee,
    payerStakeholderId: expense.payerStakeholderId ?? "",
    expenseDate: expense.expenseDate ?? "",
    description: expense.description ?? "",
    replacementOf: expense.replacementOf ?? "",
  };
}

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib < 0.01 && bytes > 0) {
    return "0.01 MiB";
  }
  return `${mib.toFixed(mib >= 10 ? 1 : 2)} MiB`;
}

function formatBangkokTimestamp(ms: number | null, locale: "th" | "en"): string {
  if (!ms) return "-";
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

export function ExpensesWorkspaceClient({
  initialItems,
  initialTotalCount,
  initialPage,
  initialTotalPages,
  initialPageSize = DEFAULT_UI_PAGE_SIZE,
  initialSlots,
  eligibleMembers,
  initialSlotsConfigured,
  initialQuota,
  contentOptions,
  initialStakeholders,
  initialFilters,
  initialDeepLinkDetail,
  loadError,
}: ExpensesWorkspaceClientProps) {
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

  const isTeam = workspace.kind === "team";
  const isOwner = role === "owner";
  const uploadsEnabled = flags.uploads !== false;

  const [availableEligibleMembers, setAvailableEligibleMembers] =
    useState(eligibleMembers);
  const [availableContentOptions, setAvailableContentOptions] =
    useState(contentOptions);
  const [accessLost, setAccessLost] = useState(false);
  const [items, setItems] = useState<ExpenseDto[]>(initialItems);
  const [totalCount, setTotalCount] = useState(initialTotalCount);
  const [page, setPage] = useState(initialPage);
  const [totalPages, setTotalPages] = useState(initialTotalPages);
  const [pageSize, setPageSize] = useState<UiPageSize>(() =>
    parseUiPageSize(initialPageSize)
  );
  const [quota, setQuota] = useState(initialQuota);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<{
    code: string;
    requestId: string;
  } | null>(loadError);

  const [slots, setSlots] = useState<ApprovalSlotDto[]>(initialSlots);
  const [slotsConfigured, setSlotsConfigured] = useState(initialSlotsConfigured);
  const [slotsDrawerOpen, setSlotsDrawerOpen] = useState(false);
  const [slot1Primary, setSlot1Primary] = useState(
    () => initialSlots.find((s) => s.slot === 1)?.primaryUserId ?? ""
  );
  const [slot1Backup, setSlot1Backup] = useState(
    () => initialSlots.find((s) => s.slot === 1)?.backupUserId ?? ""
  );
  const [slot2Primary, setSlot2Primary] = useState(
    () => initialSlots.find((s) => s.slot === 2)?.primaryUserId ?? ""
  );
  const [slot2Backup, setSlot2Backup] = useState(
    () => initialSlots.find((s) => s.slot === 2)?.backupUserId ?? ""
  );
  const [savingSlots, setSavingSlots] = useState(false);
  const [slotsFeedback, setSlotsFeedback] = useState<{
    kind: "success" | "error";
    text: string;
    requestId?: string | null;
  } | null>(null);

  const [viewMode, setViewMode] = useState<ExpensesViewMode>(
    initialFilters.view
  );
  const viewExplicitRef = useRef<boolean>(initialFilters.hasExplicitView);

  const [stakeholders, setStakeholders] =
    useState<StakeholderDto[]>(initialStakeholders);
  const [search, setSearch] = useState(initialFilters.q);
  const [statusFilter, setStatusFilter] = useState(initialFilters.status);
  const [categoryFilter, setCategoryFilter] = useState(initialFilters.category);
  const [payerFilter, setPayerFilter] = useState(
    initialFilters.payerStakeholderId
  );
  const [pendingMineOnly, setPendingMineOnly] = useState(
    initialFilters.pendingMyApproval
  );
  const [archivedFilter, setArchivedFilter] = useState<
    "active" | "archived" | "all"
  >(initialFilters.archived);
  const [sortKey, setSortKey] = useState(initialFilters.sortKey);

  const urlDetailParam = searchParams?.get("detail") ?? null;
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(
    initialFilters.detail
  );
  const [activeDetail, setActiveDetail] = useState<ExpenseDetailDto | null>(
    initialDeepLinkDetail
  );
  const [form, setForm] = useState<ExpenseFormState>(() =>
    buildExpenseBaseline(initialDeepLinkDetail?.expense ?? null)
  );
  const [baseline, setBaseline] = useState<ExpenseFormState>(() =>
    buildExpenseBaseline(initialDeepLinkDetail?.expense ?? null)
  );
  const [mutating, setMutating] = useState(false);
  const [drawerError, setDrawerError] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);

  // Workflow inputs inside drawer
  const [decisionComment, setDecisionComment] = useState("");
  const [voidReason, setVoidReason] = useState("");
  const [pendingFirstSlipId, setPendingFirstSlipId] = useState<string | null>(
    null
  );

  // Private R2 slip upload & signed preview
  const [signedSlipUrl, setSignedSlipUrl] = useState<string | null>(null);
  const [loadingSlip, setLoadingSlip] = useState(false);
  const [uploadingSlip, setUploadingSlip] = useState(false);
  const [uploadError, setUploadError] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);

  const slipInputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const slotsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const accessLostRef = useRef(false);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const didMountFiltersRef = useRef(false);
  const lastSyncedDetailRef = useRef<string | null>(urlDetailParam);

  const idempotencyRef = useRef<IdempotencyKeyManager | null>(null);

  const getIdempotencyManager = useCallback((): IdempotencyKeyManager => {
    if (!idempotencyRef.current) {
      idempotencyRef.current = createIdempotencyKeyManager();
    }
    return idempotencyRef.current;
  }, []);

  const resetLocalExpensesState = useCallback(() => {
    accessLostRef.current = true;
    abortRef.current?.abort();
    const blank = buildExpenseBaseline(null);
    setAccessLost(true);
    setItems([]);
    setTotalCount(0);
    setPage(1);
    setTotalPages(1);
    setQuota({ usedBytes: 0, limitBytes: 100 * 1024 * 1024 });
    setStakeholders([]);
    setAvailableEligibleMembers([]);
    setAvailableContentOptions([]);
    setSlots([]);
    setSlotsConfigured(false);
    setSlotsDrawerOpen(false);
    setSlot1Primary("");
    setSlot1Backup("");
    setSlot2Primary("");
    setSlot2Backup("");
    setSlotsFeedback(null);
    setSearch("");
    setStatusFilter("");
    setCategoryFilter("");
    setPayerFilter("");
    setPendingMineOnly(false);
    setArchivedFilter("active");
    setActiveDetailKey(null);
    setActiveDetail(null);
    setSignedSlipUrl(null);
    setBaseline(blank);
    setForm(blank);
    setDecisionComment("");
    setVoidReason("");
    setPendingFirstSlipId(null);
    setDrawerError(null);
    setUploadError(null);
    idempotencyRef.current?.clearAll();
  }, []);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    resetLocalExpensesState();
  }, [workspaceClearedEpoch, resetLocalExpensesState]);

  const categoryInputId = useId();
  const contentInputId = useId();
  const amountInputId = useId();
  const payeeInputId = useId();
  const payerInputId = useId();
  const expenseDateInputId = useId();
  const descInputId = useId();
  const slipUploadId = useId();
  const decisionCommentId = useId();
  const voidReasonId = useId();
  const slot1PrimaryId = useId();
  const slot1BackupId = useId();
  const slot2PrimaryId = useId();
  const slot2BackupId = useId();

  const categoryLabels = useMemo<Record<ExpenseCategory, string>>(
    () => ({
      management: messages.expenses.categoryManagement,
      item: messages.expenses.categoryItem,
      commission: messages.expenses.categoryCommission,
      other: messages.expenses.categoryOther,
    }),
    [messages.expenses]
  );

  const activeExpense = activeDetail?.expense ?? null;
  const isEditable =
    !activeExpense ||
    (activeExpense.status !== "paid" && activeExpense.status !== "void");

  const isDirty = useMemo(() => {
    if (!activeDetailKey || !isEditable) return false;
    return JSON.stringify(form) !== JSON.stringify(baseline);
  }, [activeDetailKey, isEditable, form, baseline]);

  const buildExpensesUrl = useCallback(
    (overrides?: {
      targetPage?: number;
      targetLimit?: UiPageSize;
      detailKey?: string | null;
      viewOverride?: ExpensesViewMode;
    }) => {
      const next = new URLSearchParams();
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
      if (categoryFilter) next.set("category", categoryFilter);
      if (payerFilter) next.set("payerStakeholderId", payerFilter);
      if (pendingMineOnly) next.set("pendingMyApproval", "1");
      if (archivedFilter !== "active") next.set("archived", archivedFilter);
      if (sortKey !== "created_at:desc") next.set("sort", sortKey);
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
      viewMode,
      search,
      statusFilter,
      categoryFilter,
      payerFilter,
      pendingMineOnly,
      archivedFilter,
      sortKey,
      page,
      pageSize,
      activeDetailKey,
    ]
  );

  const handleAccessOrResourceLoss = useCallback(
    (status: number, code?: string, requestId?: string | null) => {
      resetLocalExpensesState();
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
    [resetLocalExpensesState, clearWorkspaceClientState]
  );

  const fetchExpenses = useCallback(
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
      if (categoryFilter) qs.set("category", categoryFilter);
      if (payerFilter) qs.set("payerStakeholderId", payerFilter);
      if (pendingMineOnly) qs.set("pendingMyApproval", "1");
      if (archivedFilter !== "active") qs.set("archived", archivedFilter);
      if (sortField) qs.set("sortField", sortField);
      if (sortDirection) qs.set("sortDirection", sortDirection);
      qs.set("page", String(targetPage));
      qs.set("limit", String(targetLimit));

      const cacheKey = `expenses:${qs.toString()}`;
      if (opts?.silent) {
        invalidateWorkspaceCache("expenses:");
        invalidateWorkspaceCache("summary:");
      } else {
        const cached = readWorkspaceCache<{
          items?: ExpenseDto[];
          total?: number;
          page?: number;
          limit?: number;
        }>(cacheKey);
        if (cached?.items) {
          const total = cached.total ?? cached.items.length;
          const limit = cached.limit ?? targetLimit;
          setItems(cached.items);
          setTotalCount(total);
          setPage(cached.page ?? targetPage);
          setTotalPages(Math.max(1, Math.ceil(total / limit)));
        } else {
          setLoading(true);
        }
      }
      setFetchError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/expenses?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: ExpenseDto[];
          total?: number;
          page?: number;
          limit?: number;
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
        setAccessLost(false);
        writeWorkspaceCache(cacheKey, data);
        const total = data.total ?? 0;
        const limit = data.limit ?? targetLimit;
        setItems(data.items ?? []);
        setTotalCount(total);
        setPage(data.page ?? 1);
        setTotalPages(Math.max(1, Math.ceil(total / limit)));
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
      categoryFilter,
      payerFilter,
      pendingMineOnly,
      archivedFilter,
      readWorkspaceCache,
      writeWorkspaceCache,
      invalidateWorkspaceCache,
      handleAccessOrResourceLoss,
    ]
  );

  const loadSignedSlipUrl = useCallback(
    async (fileId: string) => {
      setLoadingSlip(true);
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
        if (res.ok && data?.url) {
          setSignedSlipUrl(data.url);
        } else {
          setSignedSlipUrl(null);
        }
      } catch {
        setSignedSlipUrl(null);
      } finally {
        setLoadingSlip(false);
      }
    },
    [workspace.id, handleAccessOrResourceLoss]
  );

  const applyExpenseDetail = useCallback(
    (detail: ExpenseDetailDto) => {
      setActiveDetail(detail);
      const nextBaseline = buildExpenseBaseline(detail.expense);
      setBaseline(nextBaseline);
      setForm(nextBaseline);
      setPendingFirstSlipId(null);
      setDecisionComment("");
      setVoidReason("");
      if (detail.expense.slipFileId) {
        void loadSignedSlipUrl(detail.expense.slipFileId);
      } else {
        setSignedSlipUrl(null);
      }
    },
    [loadSignedSlipUrl]
  );

  const loadExpenseDetail = useCallback(
    async (expenseId: string) => {
      setDrawerError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/expenses/${encodeURIComponent(expenseId)}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
          }
        );
        const data = (await res.json().catch(() => null)) as
          | ({ ok: true; requestId?: string } & ExpenseDetailDto)
          | { ok?: false; code?: string; requestId?: string }
          | null;

        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(
            res.status,
            data && "code" in data ? data.code : undefined,
            data?.requestId
          );
          return;
        }
        if (!res.ok || !data || !("expense" in data)) {
          setDrawerError({
            text: messages.expenses.loadError,
            requestId: data?.requestId ?? null,
          });
          return;
        }
        applyExpenseDetail({
          expense: data.expense,
          currentRevisionSlots: data.currentRevisionSlots,
          approvals: data.approvals,
          eligibleSlotsForCurrentUser: data.eligibleSlotsForCurrentUser,
          eligibleRejectSlotsForCurrentUser:
            data.eligibleRejectSlotsForCurrentUser ?? [],
          canCurrentUserApprove: data.canCurrentUserApprove,
          canCurrentUserReject: Boolean(data.canCurrentUserReject),
          needsRevisionReset: data.needsRevisionReset,
        });
      } catch {
        setDrawerError({ text: messages.expenses.loadError, requestId: null });
      }
    },
    [
      workspace.id,
      messages.expenses.loadError,
      applyExpenseDetail,
      handleAccessOrResourceLoss,
    ]
  );

  useEffect(() => {
    const fileId = initialDeepLinkDetail?.expense.slipFileId;
    if (!fileId) return;
    let cancelled = false;
    (async () => {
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
        if (cancelled) return;
        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (res.ok && data?.url) {
          setSignedSlipUrl(data.url);
        }
      } catch {
        // Ignore transient preview errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialDeepLinkDetail, workspace.id, handleAccessOrResourceLoss]);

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
      router.replace(buildExpensesUrl({ targetPage: 1 }), { scroll: false });
      void fetchExpenses({ targetPage: 1 });
    }, 220);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    search,
    statusFilter,
    categoryFilter,
    payerFilter,
    pendingMineOnly,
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
      idempotencyRef.current?.clearAll();
      if (!urlDetailParam) {
        setActiveDetailKey(null);
        setSignedSlipUrl(null);
        return;
      }
      if (urlDetailParam === "new") {
        const blank = buildExpenseBaseline(null);
        setActiveDetail(null);
        setBaseline(blank);
        setForm(blank);
        setSignedSlipUrl(null);
        setPendingFirstSlipId(null);
        setActiveDetailKey("new");
        return;
      }
      setActiveDetailKey(urlDetailParam);
      void loadExpenseDetail(urlDetailParam);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [urlDetailParam, loadExpenseDetail]);

  const openCreateDrawer = (
    triggerEl?: HTMLElement | null,
    replacementSource?: ExpenseDto | null
  ) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    const initialForm: ExpenseFormState = replacementSource
      ? {
          category: replacementSource.category,
          contentId: replacementSource.contentId ?? "",
          amountThb: satangToThbInput(replacementSource.amountSatang),
          payee: replacementSource.payee,
          payerStakeholderId: replacementSource.payerStakeholderId ?? "",
          expenseDate:
            replacementSource.expenseDate ?? getTodayBangkokDateOnly(),
          description: replacementSource.description ?? "",
          replacementOf: replacementSource.id,
        }
      : buildExpenseBaseline(null);
    setActiveDetail(null);
    setBaseline(initialForm);
    setForm(initialForm);
    setSignedSlipUrl(null);
    setPendingFirstSlipId(null);
    setDrawerError(null);
    setUploadError(null);
    setDecisionComment("");
    setVoidReason("");
    idempotencyRef.current?.clearAll();
    setActiveDetailKey("new");
    lastSyncedDetailRef.current = "new";
    router.replace(buildExpensesUrl({ detailKey: "new" }), { scroll: false });
  };

  const openExpenseDrawer = (
    expense: ExpenseDto,
    triggerEl?: HTMLElement | null
  ) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    setDrawerError(null);
    setUploadError(null);
    setSignedSlipUrl(null);
    setPendingFirstSlipId(null);
    idempotencyRef.current?.clearAll();
    const snap = buildExpenseBaseline(expense);
    setBaseline(snap);
    setForm(snap);
    setActiveDetail({
      expense,
      currentRevisionSlots: [],
      approvals: [],
      eligibleSlotsForCurrentUser: [],
      eligibleRejectSlotsForCurrentUser: [],
      canCurrentUserApprove: false,
      canCurrentUserReject: false,
      needsRevisionReset: false,
    });
    setActiveDetailKey(expense.id);
    lastSyncedDetailRef.current = expense.id;
    router.replace(buildExpensesUrl({ detailKey: expense.id }), {
      scroll: false,
    });
    void loadExpenseDetail(expense.id);
  };

  const closeDrawer = () => {
    setActiveDetailKey(null);
    setDrawerError(null);
    setUploadError(null);
    setSignedSlipUrl(null);
    setPendingFirstSlipId(null);
    idempotencyRef.current?.clearAll();
    lastSyncedDetailRef.current = null;
    router.replace(buildExpensesUrl({ detailKey: null }), { scroll: false });
  };

  const handleViewChange = (nextView: ExpensesViewMode) => {
    viewExplicitRef.current = true;
    setViewMode(nextView);
    router.replace(buildExpensesUrl({ viewOverride: nextView }), {
      scroll: false,
    });
  };

  const handlePageChange = (nextPage: number) => {
    setPage(nextPage);
    router.replace(buildExpensesUrl({ targetPage: nextPage }), {
      scroll: false,
    });
    void fetchExpenses({ targetPage: nextPage });
  };

  const handlePageSizeChange = (nextSize: UiPageSize) => {
    setPageSize(nextSize);
    setPage(1);
    router.replace(buildExpensesUrl({ targetPage: 1, targetLimit: nextSize }), {
      scroll: false,
    });
    void fetchExpenses({ targetPage: 1, targetLimit: nextSize });
  };

  const handleClearFilters = () => {
    setSearch("");
    setStatusFilter("");
    setCategoryFilter("");
    setPayerFilter("");
    setPendingMineOnly(false);
    setArchivedFilter("active");
    setSortKey("created_at:desc");
  };

  const mapServerError = useCallback(
    (status: number, code?: string, message?: string): string => {
      if (code === "DUPLICATE_SLIP") {
        return messages.expenses.slipDuplicateError;
      }
      if (status === 409 || code === "VERSION_CONFLICT") {
        return message || messages.app.conflictError;
      }
      return message || messages.app.genericError;
    },
    [messages]
  );

  const handleSaveSlots = async () => {
    if (!isOwner || !isTeam || savingSlots) return;
    setSavingSlots(true);
    setSlotsFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/approval-slots`,
        {
          method: "PUT",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            slots: [
              {
                slot: 1,
                primaryUserId: slot1Primary,
                backupUserId: slot1Backup || null,
              },
              {
                slot: 2,
                primaryUserId: slot2Primary,
                backupUserId: slot2Backup || null,
              },
            ],
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        slots?: ApprovalSlotDto[];
        configured?: boolean;
        message?: string;
        code?: string;
        requestId?: string;
      } | null;

      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok || !data?.ok) {
        setSlotsFeedback({
          kind: "error",
          text: mapServerError(res.status, data?.code, data?.message),
          requestId: data?.requestId ?? null,
        });
        return;
      }
      setSlots(data.slots ?? []);
      setSlotsConfigured(Boolean(data.configured));
      setSlotsFeedback({
        kind: "success",
        text: messages.expenses.slotsSaved,
      });
    } catch {
      setSlotsFeedback({
        kind: "error",
        text: messages.app.genericError,
        requestId: null,
      });
    } finally {
      setSavingSlots(false);
    }
  };

  const handleSaveExpense = async () => {
    if (mutating || !isEditable) return;
    const amountSatang = parseThbToSatang(form.amountThb, { allowZero: false });
    if (amountSatang === null) {
      setDrawerError({
        text: messages.expenses.amountInvalid,
        requestId: null,
      });
      return;
    }
    const payeeTrimmed = form.payee.trim();
    if (!payeeTrimmed) {
      setDrawerError({
        text: messages.expenses.payeePlaceholder,
        requestId: null,
      });
      return;
    }

    setMutating(true);
    setDrawerError(null);
    try {
      const contentIdValue = form.contentId.trim() || null;
      const descValue = form.description.trim() || null;
      const payerIdValue = form.payerStakeholderId.trim() || null;
      const expenseDateValue = form.expenseDate.trim() || null;

      if (!activeExpense) {
        const createPayload = {
          category: form.category,
          contentId: contentIdValue,
          amountSatang,
          payee: payeeTrimmed,
          payerStakeholderId: payerIdValue,
          expenseDate: expenseDateValue,
          description: descValue,
          replacementOf: form.replacementOf.trim() || null,
        };
        const idempotencyKey = getIdempotencyManager().getOrCreateKey(
          "expense:create",
          createPayload
        );
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/expenses`,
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
          expense?: ExpenseDto;
          code?: string;
          message?: string;
          requestId?: string;
        } | null;

        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (!res.ok || !data?.expense) {
          setDrawerError({
            text: mapServerError(res.status, data?.code, data?.message),
            requestId: data?.requestId ?? null,
          });
          return;
        }

        getIdempotencyManager().clear("expense:create");
        const createdId = data.expense.id;
        setActiveDetailKey(createdId);
        lastSyncedDetailRef.current = createdId;
        router.replace(buildExpensesUrl({ detailKey: createdId }), {
          scroll: false,
        });
        await loadExpenseDetail(createdId);
        await fetchExpenses({ silent: true });
      } else {
        const patchBody: Record<string, unknown> = {
          category: form.category,
          contentId: contentIdValue,
          amountSatang,
          payee: payeeTrimmed,
          expenseDate: expenseDateValue,
          description: descValue,
          expectedVersion: activeExpense.version,
        };
        if (payerIdValue !== (activeExpense.payerStakeholderId ?? null)) {
          patchBody.payerStakeholderId = payerIdValue;
        }
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/expenses/${encodeURIComponent(activeExpense.id)}`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(patchBody),
          }
        );
        const data = (await res.json().catch(() => null)) as
          | ({
              ok?: boolean;
              code?: string;
              message?: string;
              requestId?: string;
            } & Partial<ExpenseDetailDto>)
          | null;

        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (!res.ok || !data?.expense || !data.currentRevisionSlots || !data.approvals || !data.eligibleSlotsForCurrentUser) {
          setDrawerError({
            text: mapServerError(res.status, data?.code, data?.message),
            requestId: data?.requestId ?? null,
          });
          if (res.status === 409) {
            await loadExpenseDetail(activeExpense.id);
          }
          return;
        }
        applyExpenseDetail({
          expense: data.expense,
          currentRevisionSlots: data.currentRevisionSlots,
          approvals: data.approvals,
          eligibleSlotsForCurrentUser: data.eligibleSlotsForCurrentUser,
          eligibleRejectSlotsForCurrentUser:
            data.eligibleRejectSlotsForCurrentUser ?? [],
          canCurrentUserApprove: Boolean(data.canCurrentUserApprove),
          canCurrentUserReject: Boolean(data.canCurrentUserReject),
          needsRevisionReset: Boolean(data.needsRevisionReset),
        });
        await fetchExpenses({ silent: true });
      }
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const runSlipUpload = useCallback(
    async (file: File) => {
      if (!activeExpense || !uploadsEnabled || uploadingSlip) return;
      if (activeExpense.status === "paid" || activeExpense.status === "void") {
        return;
      }
      setUploadError(null);

      if (file.size <= 0 || file.size > MAX_FILE_SIZE_BYTES) {
        setUploadError({
          text: messages.items.uploadErrorOversize,
          requestId: null,
        });
        return;
      }

      setUploadingSlip(true);
      try {
        const initRes = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/files/upload-url`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              purpose: "expense_slip",
              targetId: activeExpense.id,
              originalName: file.name || "transfer-slip.jpg",
              declaredMime: file.type || "application/octet-stream",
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

        if (isWorkspaceAccessLossStatus(initRes.status)) {
          handleAccessOrResourceLoss(
            initRes.status,
            initData?.code,
            initData?.requestId
          );
          return;
        }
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
          setUploadError({ text, requestId: initData?.requestId ?? null });
          return;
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
            "Content-Type": file.type || "application/octet-stream",
          },
          body: file,
        });
        if (isWorkspaceAccessLossStatus(putRes.status)) {
          handleAccessOrResourceLoss(putRes.status);
          return;
        }
        if (!putRes.ok) {
          setUploadError({
            text:
              putRes.status === 413
                ? messages.items.uploadErrorOversize
                : messages.app.genericError,
            requestId: null,
          });
          return;
        }

        const finRes = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/files/${encodeURIComponent(initData.file.id)}/finalize`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              targetId: activeExpense.id,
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

        if (isWorkspaceAccessLossStatus(finRes.status)) {
          handleAccessOrResourceLoss(
            finRes.status,
            finData?.code,
            finData?.requestId
          );
          return;
        }
        if (!finRes.ok || !finData?.file) {
          const text =
            finData?.code === "DUPLICATE_SLIP"
              ? messages.expenses.slipDuplicateError
              : finData?.code === "QUOTA_EXCEEDED"
                ? messages.items.uploadErrorQuota
                : finRes.status === 422
                  ? messages.items.uploadErrorInvalid
                  : messages.app.genericError;
          setUploadError({ text, requestId: finData?.requestId ?? null });
          return;
        }

        const finalizedFileId = finData.file.id;

        // If expense is already approved with no slip yet, keep approval intact and stage slip for Mark Paid.
        if (activeExpense.status === "approved" && !activeExpense.slipFileId) {
          setPendingFirstSlipId(finalizedFileId);
          await loadSignedSlipUrl(finalizedFileId);
          return;
        }

        // Otherwise attach slip via PATCH (resets revision if pending/approved per SEC14).
        const patchRes = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/expenses/${encodeURIComponent(activeExpense.id)}`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              slipFileId: finalizedFileId,
              expectedVersion: activeExpense.version,
            }),
          }
        );
        const patchData = (await patchRes.json().catch(() => null)) as
          | ({
              ok?: boolean;
              code?: string;
              message?: string;
              requestId?: string;
            } & Partial<ExpenseDetailDto>)
          | null;

        if (isWorkspaceAccessLossStatus(patchRes.status)) {
          handleAccessOrResourceLoss(
            patchRes.status,
            patchData?.code,
            patchData?.requestId
          );
          return;
        }
        if (
          !patchRes.ok ||
          !patchData?.expense ||
          !patchData.currentRevisionSlots ||
          !patchData.approvals ||
          !patchData.eligibleSlotsForCurrentUser
        ) {
          setUploadError({
            text: mapServerError(
              patchRes.status,
              patchData?.code,
              patchData?.message
            ),
            requestId: patchData?.requestId ?? null,
          });
          return;
        }

        applyExpenseDetail({
          expense: patchData.expense,
          currentRevisionSlots: patchData.currentRevisionSlots,
          approvals: patchData.approvals,
          eligibleSlotsForCurrentUser: patchData.eligibleSlotsForCurrentUser,
          eligibleRejectSlotsForCurrentUser:
            patchData.eligibleRejectSlotsForCurrentUser ?? [],
          canCurrentUserApprove: Boolean(patchData.canCurrentUserApprove),
          canCurrentUserReject: Boolean(patchData.canCurrentUserReject),
          needsRevisionReset: Boolean(patchData.needsRevisionReset),
        });
        await fetchExpenses({ silent: true });
      } catch {
        setUploadError({ text: messages.app.genericError, requestId: null });
      } finally {
        setUploadingSlip(false);
        if (slipInputRef.current) {
          slipInputRef.current.value = "";
        }
      }
    },
    [
      activeExpense,
      uploadsEnabled,
      uploadingSlip,
      workspace.id,
      messages,
      loadSignedSlipUrl,
      mapServerError,
      applyExpenseDetail,
      fetchExpenses,
      handleAccessOrResourceLoss,
    ]
  );

  const runWorkflowAction = async (
    endpoint: string,
    payload: Record<string, unknown>,
    withIdempotency = true
  ) => {
    if (!activeExpense || mutating) return;
    setMutating(true);
    setDrawerError(null);
    const actionScope = `expense:action:${activeExpense.id}:${endpoint}`;
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (withIdempotency) {
        headers["Idempotency-Key"] = getIdempotencyManager().getOrCreateKey(
          actionScope,
          payload
        );
      }
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/expenses/${encodeURIComponent(activeExpense.id)}/${endpoint}`,
        {
          method: "POST",
          credentials: "same-origin",
          headers,
          body: JSON.stringify(payload),
        }
      );
      const data = (await res.json().catch(() => null)) as
        | ({
            ok?: boolean;
            code?: string;
            message?: string;
            requestId?: string;
          } & Partial<ExpenseDetailDto>)
        | null;

      const isSlotRuleForbidden =
        res.status === 403 &&
        endpoint === "approve" &&
        typeof data?.message === "string" &&
        /(requester|slot|approver)/i.test(data.message);
      if (isWorkspaceAccessLossStatus(res.status) && !isSlotRuleForbidden) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }

      if (
        !res.ok ||
        !data?.expense ||
        !data.currentRevisionSlots ||
        !data.approvals ||
        !data.eligibleSlotsForCurrentUser
      ) {
        setDrawerError({
          text: mapServerError(res.status, data?.code, data?.message),
          requestId: data?.requestId ?? null,
        });
        if (res.status === 409) {
          await loadExpenseDetail(activeExpense.id);
        }
        return;
      }

      if (withIdempotency) {
        getIdempotencyManager().clear(actionScope);
      }
      applyExpenseDetail({
        expense: data.expense,
        currentRevisionSlots: data.currentRevisionSlots,
        approvals: data.approvals,
        eligibleSlotsForCurrentUser: data.eligibleSlotsForCurrentUser,
        eligibleRejectSlotsForCurrentUser:
          data.eligibleRejectSlotsForCurrentUser ?? [],
        canCurrentUserApprove: Boolean(data.canCurrentUserApprove),
        canCurrentUserReject: Boolean(data.canCurrentUserReject),
        needsRevisionReset: Boolean(data.needsRevisionReset),
      });
      await fetchExpenses({ silent: true });
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleSubmitForApproval = async () => {
    if (!activeExpense || !isTeam) return;
    await runWorkflowAction("submit", {
      expectedVersion: activeExpense.version,
    });
  };

  const handleApprovalDecision = async (decision: "approved" | "rejected") => {
    if (!activeExpense || !activeDetail) return;
    if (decision === "approved" && !activeDetail.canCurrentUserApprove) return;
    if (decision === "rejected" && !activeDetail.canCurrentUserReject) return;
    const trimmedComment = decisionComment.trim();
    if (decision === "rejected" && !trimmedComment) {
      setDrawerError({
        text: messages.expenses.rejectCommentRequired,
        requestId: null,
      });
      return;
    }
    const chosenSlot =
      decision === "approved"
        ? activeDetail.eligibleSlotsForCurrentUser[0]
        : activeDetail.eligibleRejectSlotsForCurrentUser[0];
    await runWorkflowAction("approvals", {
      decision,
      comment: trimmedComment || null,
      expectedRevision: activeExpense.revision,
      expectedVersion: activeExpense.version,
      ...(chosenSlot ? { slot: chosenSlot } : {}),
    });
  };

  const handleResetRevision = async () => {
    if (!activeExpense || !isOwner) return;
    await runWorkflowAction(
      "reset-revision",
      { expectedVersion: activeExpense.version },
      false
    );
  };

  const handleMarkPaid = async () => {
    if (!activeExpense || activeExpense.status !== "approved") return;
    const effectiveSlip = activeExpense.slipFileId ?? pendingFirstSlipId;
    if (!effectiveSlip) {
      setDrawerError({
        text: messages.expenses.markPaidNeedSlip,
        requestId: null,
      });
      return;
    }
    await runWorkflowAction("mark-paid", {
      expectedVersion: activeExpense.version,
      ...(pendingFirstSlipId && !activeExpense.slipFileId
        ? { slipFileId: pendingFirstSlipId }
        : {}),
    });
  };

  const handleVoidExpense = async () => {
    if (!activeExpense || activeExpense.status === "void") return;
    const trimmed = voidReason.trim();
    if (!trimmed) {
      setDrawerError({
        text: messages.expenses.voidReasonRequired,
        requestId: null,
      });
      return;
    }
    await runWorkflowAction("void", {
      expectedVersion: activeExpense.version,
      voidReason: trimmed,
    });
  };

  const quotaPct = useMemo(() => {
    if (quota.limitBytes <= 0) return 0;
    return Math.min(100, Math.round((quota.usedBytes / quota.limitBytes) * 100));
  }, [quota]);

  const hasActiveFilters =
    search.trim().length > 0 ||
    statusFilter.length > 0 ||
    categoryFilter.length > 0 ||
    payerFilter.length > 0 ||
    pendingMineOnly ||
    archivedFilter !== "active";

  const statusMap = messages.status as Record<string, string>;
  const effectiveDisplaySlipId =
    activeExpense?.slipFileId ?? pendingFirstSlipId;

  return (
    <div
      className="space-y-4"
      data-v1-expenses-workspace="true"
      data-v1-view={viewMode}
    >
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
          <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
            {messages.expenses.title}
          </h1>
          <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
            {totalCount} {messages.expenses.countLabel}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isTeam && (
            <button
              ref={slotsTriggerRef}
              type="button"
              data-v1-approval-slots-trigger="true"
              onClick={() => {
                setSlotsFeedback(null);
                setSlotsDrawerOpen(true);
              }}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)]"
            >
              {messages.expenses.slotsButton}
            </button>
          )}
          <button
            type="button"
            data-v1-new-expense-btn="true"
            onClick={(event) => openCreateDrawer(event.currentTarget)}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] transition-colors hover:bg-[var(--v1-accent-hover)] active:bg-[var(--v1-accent-active)]"
          >
            {messages.expenses.newExpenseButton}
          </button>
        </div>
      </div>

      {/* Personal workspace draft-only rule notice */}
      {!isTeam && (
        <div
          role="note"
          data-v1-personal-expense-notice="true"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-4 py-3 text-sm text-[var(--v1-text-muted)]"
        >
          <span>{messages.expenses.personalDraftNotice}</span>
          <Link
            href={`${buildWorkspacePath(locale, workspace.id, "finance")}?tab=transactions`}
            className="inline-flex min-h-[44px] items-center font-medium text-[var(--v1-accent)] underline underline-offset-2"
          >
            {messages.expenses.openTransactionsLink}
          </Link>
        </div>
      )}

      {/* Storage quota and Team slot readiness strip */}
      {!accessLost && (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-4 py-3 text-sm">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-medium text-[var(--v1-text)]">
            {messages.expenses.quotaLabel}:
          </span>
          <span className="v1-tabular text-[var(--v1-text-muted)]">
            {messages.expenses.quotaUsedOf} {formatMiB(quota.usedBytes)} /{" "}
            {formatMiB(quota.limitBytes)} ({quotaPct}%)
          </span>
        </div>
        {isTeam && (
          <span
            className={`text-sm font-medium ${
              slotsConfigured
                ? "text-[var(--v1-success)]"
                : "text-[var(--v1-warning)]"
            }`}
          >
            {slotsConfigured
              ? messages.expenses.slotsConfigured
              : messages.expenses.slotsUnconfigured}
          </span>
        )}
      </div>
      )}

      {/* Filter toolbar */}
      <div className="grid grid-cols-1 gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3 sm:grid-cols-2 lg:flex lg:flex-wrap lg:items-center">
        <input
          type="search"
          aria-label={messages.app.search}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={messages.expenses.searchPlaceholder}
          className="v1-input w-full min-w-0 sm:col-span-2 lg:flex-1 lg:basis-[220px]"
        />

        <select
          aria-label={messages.expenses.filterStatus}
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="">
            {messages.expenses.filterStatus}: {messages.app.all}
          </option>
          {EXPENSE_STATUSES.map((st) => (
            <option key={st} value={st}>
              {statusMap[st] ?? st}
            </option>
          ))}
        </select>

        <select
          aria-label={messages.expenses.filterCategory}
          value={categoryFilter}
          onChange={(event) => setCategoryFilter(event.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="">
            {messages.expenses.filterCategory}: {messages.app.all}
          </option>
          {EXPENSE_CATEGORIES.map((cat) => (
            <option key={cat} value={cat}>
              {categoryLabels[cat]}
            </option>
          ))}
        </select>

        <select
          aria-label={messages.expenses.filterPayer}
          value={payerFilter}
          onChange={(event) => setPayerFilter(event.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="">
            {messages.expenses.filterPayer}: {messages.app.all}
          </option>
          {stakeholders.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>

        {isTeam && (
          <label className="inline-flex min-h-[44px] w-full min-w-0 cursor-pointer items-center gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] lg:w-auto">
            <input
              type="checkbox"
              checked={pendingMineOnly}
              onChange={(event) => setPendingMineOnly(event.target.checked)}
              className="h-4 w-4 shrink-0 accent-[var(--v1-accent)]"
            />
            <span className="truncate">{messages.expenses.filterPendingMine}</span>
          </label>
        )}

        <select
          aria-label={messages.expenses.filterArchived}
          value={archivedFilter}
          onChange={(event) =>
            setArchivedFilter(event.target.value as "active" | "archived" | "all")
          }
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="active">{messages.planner.archivedActive}</option>
          <option value="archived">{messages.planner.archivedOnly}</option>
          <option value="all">{messages.planner.archivedAll}</option>
        </select>

        <select
          aria-label={messages.expenses.sortBy}
          value={sortKey}
          onChange={(event) => setSortKey(event.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="created_at:desc">{messages.expenses.sortCreatedDesc}</option>
          <option value="amount_satang:desc">{messages.expenses.sortAmountDesc}</option>
          <option value="status:asc">{messages.expenses.sortStatusAsc}</option>
          <option value="paid_at:desc">{messages.expenses.sortPaidDesc}</option>
        </select>

        {hasActiveFilters && (
          <button
            type="button"
            onClick={handleClearFilters}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            {messages.app.clearFilters}
          </button>
        )}

        <div
          role="group"
          aria-label={messages.views.table}
          className="ml-auto inline-flex items-center gap-1"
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
                className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border px-3 text-sm font-medium transition-colors ${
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

      {/* Fetch error */}
      {fetchError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-4 text-sm text-[var(--v1-danger)]"
        >
          <div>
            <p className="font-semibold">{messages.expenses.loadError}</p>
            <p className="mt-0.5 text-xs">
              {messages.app.requestRef}: {fetchError.requestId}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchExpenses()}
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
              ? messages.expenses.emptyFiltered
              : messages.expenses.emptyTitle}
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
                {messages.expenses.emptyAction}
              </button>
            )}
          </div>
        </section>
      )}

      {/* Table view (A2) */}
      {!loading && items.length > 0 && viewMode === "table" && (
        <div className="overflow-x-auto rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)]">
          <table className="w-full min-w-[680px] border-collapse text-left text-sm">
            <thead className="sticky top-0 z-10 bg-[var(--v1-surface)]">
              <tr className="h-[44px] border-b border-[var(--v1-border)] text-xs font-semibold text-[var(--v1-text-muted)]">
                <th className="px-3 py-2">{messages.expenses.colPayee}</th>
                <th className="px-3 py-2">{messages.expenses.colPayer}</th>
                <th className="px-3 py-2">{messages.expenses.colCategory}</th>
                <th className="px-3 py-2">{messages.expenses.colContent}</th>
                <th className="px-3 py-2 text-right">
                  {messages.expenses.colAmount}
                </th>
                <th className="px-3 py-2">{messages.expenses.colStatus}</th>
                {isTeam && (
                  <th className="px-3 py-2 text-right">
                    {messages.expenses.colApprovals}
                  </th>
                )}
                <th className="px-3 py-2 text-right">
                  {messages.expenses.colAction}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--v1-border)]">
              {items.map((exp) => (
                <tr
                  key={exp.id}
                  data-v1-expense-row={exp.id}
                  className="min-h-[44px] transition-colors hover:bg-[var(--v1-hover-surface)]"
                >
                  <td className="px-3 py-2.5 font-medium text-[var(--v1-text)]">
                    <div className="max-w-[220px] truncate">{exp.payee}</div>
                    <div className="text-xs text-[var(--v1-text-muted)]">
                      {exp.requesterName} · R{exp.revision}
                      {exp.expenseDate ? ` · ${exp.expenseDate}` : ""}
                    </div>
                  </td>
                  <td className="px-3 py-2.5 text-[var(--v1-text-muted)]">
                    {exp.payerNameSnapshot ?? messages.expenses.payerNoneOption}
                  </td>
                  <td className="px-3 py-2.5 text-[var(--v1-text-muted)]">
                    {categoryLabels[exp.category]}
                  </td>
                  <td className="px-3 py-2.5 text-[var(--v1-text-muted)]">
                    {exp.contentCode ? (
                      <span className="truncate">
                        {exp.contentCode} {exp.contentTitle}
                      </span>
                    ) : (
                      <span>{messages.expenses.unlinkedOverhead}</span>
                    )}
                  </td>
                  <td className="v1-tabular px-3 py-2.5 text-right font-semibold whitespace-nowrap text-[var(--v1-text)]">
                    {formatSatangCurrency(
                      exp.amountSatang,
                      locale,
                      workspace.currency
                    )}
                  </td>
                  <td className="px-3 py-2.5">
                    <V1StatusBadge status={exp.status} messages={messages} />
                  </td>
                  {isTeam && (
                    <td className="v1-tabular px-3 py-2.5 text-right text-[var(--v1-text-muted)]">
                      {exp.approvalsCount}/2
                    </td>
                  )}
                  <td className="px-3 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={(event) =>
                        openExpenseDrawer(exp, event.currentTarget)
                      }
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.expenses.viewAction}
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
          {items.map((exp) => (
            <article
              key={exp.id}
              data-v1-expense-card={exp.id}
              className="flex flex-col justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="truncate text-base font-semibold text-[var(--v1-text)]">
                    {exp.payee}
                  </h2>
                  <p className="mt-0.5 text-sm text-[var(--v1-text-muted)]">
                    {categoryLabels[exp.category]} · {exp.requesterName} · R
                    {exp.revision}
                  </p>
                </div>
                <V1StatusBadge status={exp.status} messages={messages} />
              </div>

              <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <span className="truncate text-[var(--v1-text-muted)]">
                  {exp.contentCode
                    ? `${exp.contentCode} ${exp.contentTitle ?? ""}`
                    : messages.expenses.unlinkedOverhead}
                </span>
                <span className="v1-tabular text-base font-semibold text-[var(--v1-text)]">
                  {formatSatangCurrency(
                    exp.amountSatang,
                    locale,
                    workspace.currency
                  )}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-[var(--v1-border)] pt-3">
                <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                  {exp.payerNameSnapshot
                    ? `${messages.expenses.colPayer}: ${exp.payerNameSnapshot}`
                    : messages.expenses.payerNoneOption}
                  {exp.expenseDate ? ` · ${exp.expenseDate}` : ""}
                  {isTeam
                    ? ` · ${messages.expenses.colApprovals}: ${exp.approvalsCount}/2`
                    : ""}
                </span>
                <button
                  type="button"
                  onClick={(event) =>
                    openExpenseDrawer(exp, event.currentTarget)
                  }
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                >
                  {messages.expenses.viewAction}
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

      {/* Approver Slots Drawer (Team workspace) */}
      <V1DetailDrawer
        open={slotsDrawerOpen}
        title={messages.expenses.slotsTitle}
        isDirty={false}
        onClose={() => setSlotsDrawerOpen(false)}
        onDiscardAndClose={() => setSlotsDrawerOpen(false)}
        returnFocusToRef={slotsTriggerRef}
        messages={messages}
        footer={
          isOwner ? (
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSlotsDrawerOpen(false)}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-4 text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.app.close}
              </button>
              <button
                type="button"
                disabled={savingSlots || !slot1Primary || !slot2Primary}
                onClick={() => void handleSaveSlots()}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
              >
                {savingSlots
                  ? messages.app.saving
                  : messages.expenses.saveSlotsButton}
              </button>
            </div>
          ) : undefined
        }
      >
        <div className="space-y-5">
          {!isOwner && (
            <p className="text-sm text-[var(--v1-text-muted)]">
              {messages.expenses.slotsReadOnlyNote}
            </p>
          )}

          {slotsFeedback && (
            <div
              role="alert"
              className={`rounded-[var(--v1-radius-control)] border px-3 py-2.5 text-sm ${
                slotsFeedback.kind === "success"
                  ? "border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] text-[var(--v1-success)]"
                  : "border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] text-[var(--v1-danger)]"
              }`}
            >
              <p>{slotsFeedback.text}</p>
              {slotsFeedback.requestId && (
                <p className="mt-1 text-xs">
                  {messages.app.requestRef}: {slotsFeedback.requestId}
                </p>
              )}
            </div>
          )}

          {isOwner ? (
            <>
              <div className="space-y-3">
                <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                  {messages.expenses.slot1Label}
                </h3>
                <div>
                  <label
                    htmlFor={slot1PrimaryId}
                    className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.expenses.primaryApproverLabel}
                  </label>
                  <select
                    id={slot1PrimaryId}
                    value={slot1Primary}
                    onChange={(e) => setSlot1Primary(e.target.value)}
                    className="v1-select w-full"
                  >
                    <option value="">
                      {messages.expenses.selectMemberPlaceholder}
                    </option>
                    {availableEligibleMembers.map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.displayName} ({messages.roles[m.role]})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label
                    htmlFor={slot1BackupId}
                    className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.expenses.backupApproverLabel}
                  </label>
                  <select
                    id={slot1BackupId}
                    value={slot1Backup}
                    onChange={(e) => setSlot1Backup(e.target.value)}
                    className="v1-select w-full"
                  >
                    <option value="">{messages.expenses.noBackupOption}</option>
                    {availableEligibleMembers.map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.displayName} ({messages.roles[m.role]})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-3 border-t border-[var(--v1-border)] pt-4">
                <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                  {messages.expenses.slot2Label}
                </h3>
                <div>
                  <label
                    htmlFor={slot2PrimaryId}
                    className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.expenses.primaryApproverLabel}
                  </label>
                  <select
                    id={slot2PrimaryId}
                    value={slot2Primary}
                    onChange={(e) => setSlot2Primary(e.target.value)}
                    className="v1-select w-full"
                  >
                    <option value="">
                      {messages.expenses.selectMemberPlaceholder}
                    </option>
                    {availableEligibleMembers.map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.displayName} ({messages.roles[m.role]})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label
                    htmlFor={slot2BackupId}
                    className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.expenses.backupApproverLabel}
                  </label>
                  <select
                    id={slot2BackupId}
                    value={slot2Backup}
                    onChange={(e) => setSlot2Backup(e.target.value)}
                    className="v1-select w-full"
                  >
                    <option value="">{messages.expenses.noBackupOption}</option>
                    {availableEligibleMembers.map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.displayName} ({messages.roles[m.role]})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              {slots.length === 0 ? (
                <p className="text-sm text-[var(--v1-text-muted)]">
                  {messages.expenses.slotsUnconfigured}
                </p>
              ) : (
                slots.map((s) => (
                  <div
                    key={s.slot}
                    className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] p-3 text-sm"
                  >
                    <p className="font-semibold text-[var(--v1-text)]">
                      {s.slot === 1
                        ? messages.expenses.slot1Label
                        : messages.expenses.slot2Label}
                    </p>
                    <p className="mt-1 text-[var(--v1-text)]">
                      {messages.expenses.primaryApproverLabel}:{" "}
                      {s.primaryDisplayName}
                    </p>
                    {s.backupDisplayName && (
                      <p className="mt-0.5 text-[var(--v1-text-muted)]">
                        {messages.expenses.backupApproverLabel}:{" "}
                        {s.backupDisplayName}
                      </p>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </V1DetailDrawer>

      {/* Expense Create / Detail Drawer */}
      <V1DetailDrawer
        open={Boolean(activeDetailKey)}
        title={
          activeExpense
            ? activeExpense.payee
            : messages.expenses.newExpenseTitle
        }
        subtitle={
          activeExpense
            ? `${messages.expenses.revisionLabel} ${activeExpense.revision} · ${activeExpense.requesterName}`
            : undefined
        }
        isDirty={isDirty}
        onClose={closeDrawer}
        onDiscardAndClose={closeDrawer}
        returnFocusToRef={returnFocusRef}
        messages={messages}
        footer={
          isEditable
            ? ({ requestClose }) => (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={requestClose}
                    className="inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-4 text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.app.cancel}
                  </button>
                  <button
                    type="button"
                    disabled={mutating}
                    data-v1-expense-save-btn="true"
                    onClick={() => void handleSaveExpense()}
                    className="inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
                  >
                    {mutating ? messages.app.saving : messages.app.save}
                  </button>
                </div>
              )
            : undefined
        }
      >
        <div className="space-y-5">
          {drawerError && (
            <div
              role="alert"
              data-v1-expense-error="true"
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

          {activeExpense && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <V1StatusBadge status={activeExpense.status} messages={messages} />
              <span className="v1-tabular text-base font-semibold text-[var(--v1-text)]">
                {formatSatangCurrency(
                  activeExpense.amountSatang,
                  locale,
                  workspace.currency
                )}
              </span>
            </div>
          )}

          {activeExpense &&
            (activeExpense.status === "pending" ||
              activeExpense.status === "approved") && (
              <div
                role="note"
                className="rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] px-3 py-2.5 text-sm text-[var(--v1-warning)]"
              >
                {messages.expenses.editResetWarning}
              </div>
            )}

          {activeExpense?.paidAt && (
            <p className="text-sm text-[var(--v1-text-muted)]">
              {messages.expenses.paidAtLabel}:{" "}
              <span className="v1-tabular font-medium text-[var(--v1-text)]">
                {formatBangkokTimestamp(activeExpense.paidAt, locale)}
              </span>
            </p>
          )}

          {activeExpense?.voidReason && (
            <div className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-3 text-sm text-[var(--v1-danger)]">
              <p className="font-semibold">
                {messages.expenses.voidReasonDisplayLabel}
              </p>
              <p className="mt-0.5">{activeExpense.voidReason}</p>
              <button
                type="button"
                onClick={() => openCreateDrawer(null, activeExpense)}
                className="mt-3 inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-semibold text-[var(--v1-text)]"
              >
                {messages.expenses.createReplacementButton}
              </button>
            </div>
          )}

          {form.replacementOf && !activeExpense && (
            <p className="text-xs text-[var(--v1-text-muted)]">
              {messages.expenses.replacementOfLabel}: {form.replacementOf}
            </p>
          )}

          {/* Core Expense Form */}
          <div className="space-y-3.5">
            <div>
              <label
                htmlFor={categoryInputId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.expenses.categoryLabel}
              </label>
              <select
                id={categoryInputId}
                disabled={!isEditable}
                value={form.category}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    category: e.target.value as ExpenseCategory,
                  }))
                }
                className="v1-select w-full"
              >
                {EXPENSE_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {categoryLabels[cat]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor={contentInputId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.expenses.contentLabel}
              </label>
              <select
                id={contentInputId}
                disabled={!isEditable}
                value={form.contentId}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, contentId: e.target.value }))
                }
                className="v1-select w-full"
              >
                <option value="">{messages.expenses.unlinkedOverhead}</option>
                {availableContentOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code} · {c.title}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor={amountInputId}
                  className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.expenses.amountLabel}
                </label>
                <input
                  id={amountInputId}
                  type="text"
                  inputMode="decimal"
                  disabled={!isEditable}
                  value={form.amountThb}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, amountThb: e.target.value }))
                  }
                  placeholder={messages.expenses.amountPlaceholder}
                  className="v1-input v1-tabular w-full text-right"
                />
              </div>

              <div className="min-w-0">
                <label
                  htmlFor={expenseDateInputId}
                  className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.expenses.expenseDateLabel}
                </label>
                <input
                  id={expenseDateInputId}
                  type="date"
                  disabled={!isEditable}
                  value={form.expenseDate}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      expenseDate: e.target.value,
                    }))
                  }
                  className="v1-input w-full min-w-0"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor={payeeInputId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.expenses.payeeLabel}
              </label>
              <input
                id={payeeInputId}
                type="text"
                disabled={!isEditable}
                value={form.payee}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, payee: e.target.value }))
                }
                placeholder={messages.expenses.payeePlaceholder}
                className="v1-input w-full"
              />
            </div>

            <StakeholderQuickSelect
              id={payerInputId}
              label={messages.expenses.payerLabel}
              noneLabel={messages.expenses.payerNoneOption}
              value={form.payerStakeholderId}
              disabled={!isEditable}
              stakeholders={stakeholders}
              onChange={(payerStakeholderId) =>
                setForm((prev) => ({ ...prev, payerStakeholderId }))
              }
              onStakeholderCreated={(created) =>
                setStakeholders((prev) =>
                  prev.some((s) => s.id === created.id)
                    ? prev
                    : [...prev, created]
                )
              }
            />

            <div>
              <label
                htmlFor={descInputId}
                className="mb-1 block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.expenses.descriptionLabel}
              </label>
              <textarea
                id={descInputId}
                rows={3}
                disabled={!isEditable}
                value={form.description}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, description: e.target.value }))
                }
                placeholder={messages.expenses.descriptionPlaceholder}
                className="w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-65"
              />
            </div>
          </div>

          {/* Transfer Slip R2 Section */}
          <section className="space-y-3 border-t border-[var(--v1-border)] pt-4">
            <h3 className="text-sm font-semibold text-[var(--v1-text)]">
              {messages.expenses.slipSectionTitle}
            </h3>

            {!activeExpense ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.expenses.slipSaveFirst}
              </p>
            ) : (
              <>
                {uploadError && (
                  <div
                    role="alert"
                    className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
                  >
                    <p>{uploadError.text}</p>
                    {uploadError.requestId && (
                      <p className="mt-1 text-xs">
                        {messages.app.requestRef}: {uploadError.requestId}
                      </p>
                    )}
                  </div>
                )}

                {effectiveDisplaySlipId ? (
                  <div className="space-y-2">
                    {signedSlipUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={signedSlipUrl}
                        alt={messages.expenses.slipSectionTitle}
                        width={420}
                        height={280}
                        className="max-h-64 w-auto rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] object-contain"
                      />
                    ) : (
                      <p className="text-sm text-[var(--v1-text-muted)]">
                        {loadingSlip
                          ? messages.app.loading
                          : messages.expenses.slipNoFile}
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        void loadSignedSlipUrl(effectiveDisplaySlipId)
                      }
                      className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm text-[var(--v1-text)]"
                    >
                      {messages.expenses.slipReloadButton}
                    </button>
                  </div>
                ) : (
                  <p className="text-sm text-[var(--v1-text-muted)]">
                    {messages.expenses.slipNoFile}
                  </p>
                )}

                {activeExpense.status === "approved" &&
                  activeExpense.slipFileId && (
                    <p className="text-xs text-[var(--v1-text-muted)]">
                      {messages.expenses.slipLockedApproved}
                    </p>
                  )}

                {isEditable && (
                  <div className="space-y-1.5">
                    {!uploadsEnabled ? (
                      <p className="text-sm text-[var(--v1-text-muted)]">
                        {messages.items.uploadsDisabled}
                      </p>
                    ) : (
                      <>
                        <input
                          ref={slipInputRef}
                          id={slipUploadId}
                          type="file"
                          accept="image/jpeg,image/png,image/webp"
                          disabled={uploadingSlip}
                          onChange={(event) => {
                            const f = event.target.files?.[0];
                            if (f) void runSlipUpload(f);
                          }}
                          className="sr-only"
                        />
                        <label
                          htmlFor={slipUploadId}
                          className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                        >
                          {uploadingSlip
                            ? messages.expenses.slipUploading
                            : messages.expenses.slipUploadButton}
                        </label>
                        <p className="text-xs text-[var(--v1-text-muted)]">
                          {messages.expenses.slipHint}
                        </p>
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          {/* Dual-Approval Workflow Section (Team Workspace only) */}
          {isTeam && activeExpense && activeDetail && (
            <section className="space-y-4 border-t border-[var(--v1-border)] pt-4">
              <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                {messages.expenses.workflowSectionTitle}
              </h3>

              {/* Submit button for draft / rejected */}
              {(activeExpense.status === "draft" ||
                activeExpense.status === "rejected") && (
                <button
                  type="button"
                  disabled={mutating || isDirty}
                  data-v1-expense-submit-btn="true"
                  onClick={() => void handleSubmitForApproval()}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
                >
                  {mutating
                    ? messages.expenses.submitting
                    : messages.expenses.submitButton}
                </button>
              )}

              {/* SEC27 / Deadlock Revision reset notice */}
              {activeDetail.needsRevisionReset && (
                <div
                  role="alert"
                  data-v1-needs-revision-reset="true"
                  className="space-y-2.5 rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] p-3 text-sm text-[var(--v1-warning)]"
                >
                  <p>{messages.expenses.resetRevisionNotice}</p>
                  {isOwner && (
                    <button
                      type="button"
                      disabled={mutating}
                      data-v1-expense-reset-btn="true"
                      onClick={() => void handleResetRevision()}
                      className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-surface)] px-3.5 text-sm font-semibold text-[var(--v1-warning)]"
                    >
                      {messages.expenses.resetRevisionButton}
                    </button>
                  )}
                </div>
              )}

              {/* Current Revision Snapshot Slots */}
              {activeDetail.currentRevisionSlots.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-semibold text-[var(--v1-text-muted)]">
                    {messages.expenses.snapshotSlotsTitle}
                  </p>
                  <ul className="space-y-1 text-sm">
                    {activeDetail.currentRevisionSlots.map((rs) => (
                      <li
                        key={rs.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 py-2"
                      >
                        <span className="font-medium text-[var(--v1-text)]">
                          {rs.slot === 1
                            ? messages.expenses.slot1Label
                            : messages.expenses.slot2Label}
                        </span>
                        <span className="text-[var(--v1-text-muted)]">
                          {rs.primaryDisplayName}
                          {rs.backupDisplayName
                            ? ` / ${rs.backupDisplayName}`
                            : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Recorded Approvals */}
              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-[var(--v1-text-muted)]">
                  {messages.expenses.approvalsListTitle}
                </p>
                {activeDetail.approvals.length === 0 ? (
                  <p className="text-sm text-[var(--v1-text-muted)]">
                    {messages.expenses.approvalsEmpty}
                  </p>
                ) : (
                  <ul className="space-y-1.5 text-sm">
                    {activeDetail.approvals.map((app) => (
                      <li
                        key={app.id}
                        className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 py-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-[var(--v1-text)]">
                            {app.approverName} (R{app.revision} · #{app.slot})
                          </span>
                          <V1StatusBadge
                            status={app.decision}
                            messages={messages}
                          />
                        </div>
                        {app.comment && (
                          <p className="mt-1 text-xs text-[var(--v1-text-muted)]">
                            {app.comment}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Approve / Reject Controls (T-033: allow Reject even when Approve is deadlocked) */}
              {(activeDetail.canCurrentUserApprove ||
                activeDetail.canCurrentUserReject) && (
                <div className="space-y-2.5 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] p-3">
                  {!activeDetail.canCurrentUserApprove &&
                    activeDetail.canCurrentUserReject && (
                      <p
                        role="note"
                        data-v1-reject-only-notice="true"
                        className="text-xs text-[var(--v1-warning)]"
                      >
                        {messages.expenses.rejectOnlyNotice}
                      </p>
                    )}
                  <label
                    htmlFor={decisionCommentId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.expenses.decisionCommentLabel}
                  </label>
                  <textarea
                    id={decisionCommentId}
                    rows={2}
                    value={decisionComment}
                    onChange={(e) => setDecisionComment(e.target.value)}
                    placeholder={messages.expenses.decisionCommentPlaceholder}
                    className="w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)]"
                  />
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={mutating || !activeDetail.canCurrentUserApprove}
                      data-v1-expense-approve-btn="true"
                      onClick={() => void handleApprovalDecision("approved")}
                      className="inline-flex min-h-[44px] flex-1 cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {messages.expenses.approveButton}
                    </button>
                    <button
                      type="button"
                      disabled={mutating || !activeDetail.canCurrentUserReject}
                      data-v1-expense-reject-btn="true"
                      onClick={() => void handleApprovalDecision("rejected")}
                      className="inline-flex min-h-[44px] flex-1 cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-4 text-sm font-semibold text-[var(--v1-danger)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {messages.expenses.rejectButton}
                    </button>
                  </div>
                </div>
              )}

              {/* Mark Paid Action */}
              {activeExpense.status === "approved" && (
                <div className="space-y-2">
                  {!effectiveDisplaySlipId && (
                    <p className="text-xs text-[var(--v1-warning)]">
                      {messages.expenses.markPaidNeedSlip}
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={mutating || !effectiveDisplaySlipId}
                    data-v1-expense-mark-paid-btn="true"
                    onClick={() => void handleMarkPaid()}
                    className="inline-flex min-h-[44px] w-full items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
                  >
                    {messages.expenses.markPaidButton}
                  </button>
                </div>
              )}
            </section>
          )}

          {/* Void Section (any non-void saved expense) */}
          {activeExpense && activeExpense.status !== "void" && (
            <section className="space-y-2.5 border-t border-[var(--v1-border)] pt-4">
              <h3 className="text-sm font-semibold text-[var(--v1-danger)]">
                {messages.expenses.voidSectionTitle}
              </h3>
              <label
                htmlFor={voidReasonId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.expenses.voidReasonLabel}
              </label>
              <input
                id={voidReasonId}
                type="text"
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder={messages.expenses.voidReasonPlaceholder}
                className="v1-input w-full"
              />
              <button
                type="button"
                disabled={mutating}
                data-v1-expense-void-btn="true"
                onClick={() => void handleVoidExpense()}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-4 text-sm font-semibold text-[var(--v1-danger)] disabled:opacity-50"
              >
                {messages.expenses.voidButton}
              </button>
            </section>
          )}
        </div>
      </V1DetailDrawer>
    </div>
  );
}
