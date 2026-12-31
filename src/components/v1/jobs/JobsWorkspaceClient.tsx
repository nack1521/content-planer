"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import {
  isWorkspaceAccessLossStatus,
  stripDetailParamFromHistory,
} from "@/lib/v1/shell/workspace-cache";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import { V1PaginationBar } from "@/components/v1/ui/V1PaginationBar";
import {
  V1DrawerSkeleton,
  V1InlineTableSkeleton,
} from "@/components/v1/ui/V1Skeleton";
import type {
  ContentItemDto,
  JobKolDto,
  JobStaffDto,
  RoleScopedJobDto,
} from "@/lib/v1/dal/dto";
import {
  JOB_DELIVERY_STATUSES,
  JOB_INQUIRY_STATUSES,
  JOB_MODES,
  JOB_SHIPPING_STATUSES,
  JOB_STATUSES,
  type JobStatus,
} from "@/lib/v1/dal/constants";
import type { JobAssignmentDto, JobDetailDto } from "@/lib/v1/dal/jobs";
import type { TemplateDto } from "@/lib/v1/dal/views-templates";
import type { WorkspaceMemberItemDto } from "@/lib/v1/dal/workspace-settings";
import { buildWorkspacePath } from "@/lib/v1/i18n";
import { getTimelineSequenceWarnings } from "@/lib/v1/ui/dates";
import {
  DEFAULT_UI_PAGE_SIZE,
  parseUiPageSize,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";

type JobsViewMode = "table" | "card" | "kanban";
type DrawerTab = "overview" | "assignments" | "deliverables";

interface JobsInitialFilters {
  view: JobsViewMode;
  q: string;
  status: string;
  mode: string;
  archived: "active" | "archived" | "all";
  sortKey: string;
  detail: string | null;
}

interface JobsWorkspaceClientProps {
  initialItems: RoleScopedJobDto[];
  initialTotalCount: number;
  initialPage: number;
  initialTotalPages: number;
  initialPageSize?: UiPageSize;
  initialFilters: JobsInitialFilters;
  initialDeepLinkDetail: JobDetailDto | null;
  members: WorkspaceMemberItemDto[];
  jobTemplates: TemplateDto[];
  contentTemplates: TemplateDto[];
  loadError: { code: string; requestId: string } | null;
}

interface JobFormState {
  title: string;
  brand: string;
  mode: string;
  clipCount: string;
  postCount: string;
  deadlineDate: string;
  acceptedDate: string;
  shootDate: string;
  editDate: string;
  publishDate: string;
  budgetBaht: string;
  briefUrl: string;
  location: string;
  terms: string;
  description: string;
  privateNotes: string;
  inquiryStatus: string;
  shippingStatus: string;
  deliveryStatus: string;
  cancelReason: string;
}

const ALLOWED_JOB_TRANSITIONS: Readonly<Record<string, readonly JobStatus[]>> = {
  new: ["needs_info", "accepted", "declined"],
  needs_info: ["new", "accepted", "declined"],
  accepted: ["completed", "cancelled"],
  declined: [],
  completed: [],
  cancelled: [],
};

function isStaffJob(job: RoleScopedJobDto): job is JobStaffDto {
  return "budgetSatang" in job;
}

function isKolJob(job: RoleScopedJobDto): job is JobKolDto {
  return "agreedFeeSatang" in job;
}

function satangToBahtInput(satang: number): string {
  if (!Number.isFinite(satang) || satang <= 0) {
    return "0";
  }
  const baht = satang / 100;
  return Number.isInteger(baht) ? String(baht) : baht.toFixed(2);
}

function bahtInputToSatang(raw: string): number {
  const cleaned = raw.replace(/,/g, "").trim();
  if (!cleaned) {
    return 0;
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) {
    return 0;
  }
  return Math.round(num * 100);
}

function formatSatangMoney(
  satang: number,
  locale: "th" | "en",
  currency: string
): string {
  const amount = satang / 100;
  try {
    return new Intl.NumberFormat(locale === "th" ? "th-TH" : "en-US", {
      style: "currency",
      currency: currency || "THB",
      minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toLocaleString()} ${currency || "THB"}`;
  }
}

function buildJobBaseline(
  job: RoleScopedJobDto | null,
  includePrivateFinancials: boolean
): JobFormState {
  if (!job) {
    return {
      title: "",
      brand: "",
      mode: "online",
      clipCount: "0",
      postCount: "0",
      deadlineDate: "",
      acceptedDate: "",
      shootDate: "",
      editDate: "",
      publishDate: "",
      budgetBaht: "0",
      briefUrl: "",
      location: "",
      terms: "",
      description: "",
      privateNotes: "",
      inquiryStatus: "none",
      shippingStatus: "not_required",
      deliveryStatus: "not_started",
      cancelReason: "",
    };
  }
  const staff = includePrivateFinancials && isStaffJob(job) ? job : null;
  return {
    title: job.title,
    brand: job.brand ?? "",
    mode: job.mode,
    clipCount: String(job.clipCount),
    postCount: String(job.postCount),
    deadlineDate: job.deadlineDate ?? "",
    acceptedDate: job.acceptedDate ?? "",
    shootDate: job.shootDate ?? "",
    editDate: job.editDate ?? "",
    publishDate: job.publishDate ?? "",
    budgetBaht: staff ? satangToBahtInput(staff.budgetSatang) : "0",
    briefUrl: job.briefUrl ?? "",
    location: job.location ?? "",
    terms: job.terms ?? "",
    description: job.description ?? "",
    privateNotes: staff?.privateNotes ?? "",
    inquiryStatus: "inquiryStatus" in job ? job.inquiryStatus : "none",
    shippingStatus: job.shippingStatus,
    deliveryStatus: job.deliveryStatus,
    cancelReason: "cancelReason" in job ? (job.cancelReason ?? "") : "",
  };
}

export function JobsWorkspaceClient({
  initialItems,
  initialTotalCount,
  initialPage,
  initialTotalPages,
  initialPageSize = DEFAULT_UI_PAGE_SIZE,
  initialFilters,
  initialDeepLinkDetail,
  members,
  jobTemplates,
  contentTemplates,
  loadError,
}: JobsWorkspaceClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const {
    locale,
    messages,
    workspace,
    role,
    readWorkspaceCache,
    writeWorkspaceCache,
    invalidateWorkspaceCache,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();

  const isOwnerOrManager = role === "owner" || role === "manager";
  const isSecretary = role === "secretary";
  const isKol = role === "kol";
  const isViewer = role === "viewer";
  const canCreateOrEdit = isOwnerOrManager || isSecretary;
  const canDecideOrAssign = isOwnerOrManager;
  const canSeeBudgetAndPrivate = isOwnerOrManager || isSecretary;

  const [availableMembers, setAvailableMembers] = useState(members);
  const [availableJobTemplates, setAvailableJobTemplates] =
    useState(jobTemplates);
  const [availableContentTemplates, setAvailableContentTemplates] =
    useState(contentTemplates);
  const [items, setItems] = useState<RoleScopedJobDto[]>(initialItems);
  const [totalCount, setTotalCount] = useState(initialTotalCount);
  const [page, setPage] = useState(initialPage);
  const [totalPages, setTotalPages] = useState(initialTotalPages);
  const [pageSize, setPageSize] = useState<UiPageSize>(() =>
    parseUiPageSize(initialPageSize)
  );
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<{
    code: string;
    requestId: string;
  } | null>(loadError);

  const [viewMode, setViewMode] = useState<JobsViewMode>(initialFilters.view);
  const [search, setSearch] = useState(initialFilters.q);
  const [statusFilter, setStatusFilter] = useState(initialFilters.status);
  const [modeFilter, setModeFilter] = useState(initialFilters.mode);
  const [archivedFilter, setArchivedFilter] = useState<
    "active" | "archived" | "all"
  >(initialFilters.archived);
  const [sortKey, setSortKey] = useState(initialFilters.sortKey);

  const [applyingTemplate, setApplyingTemplate] = useState(false);
  const [stageMovingId, setStageMovingId] = useState<string | null>(null);
  const [stageError, setStageError] = useState<string | null>(null);

  const urlDetailParam = searchParams?.get("detail") ?? null;
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(
    initialFilters.detail
  );
  const [detailData, setDetailData] = useState<JobDetailDto | null>(
    initialDeepLinkDetail
  );
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("overview");
  const [mutating, setMutating] = useState(false);
  const [drawerError, setDrawerError] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);

  const [form, setForm] = useState<JobFormState>(() =>
    buildJobBaseline(initialDeepLinkDetail?.job ?? null, canSeeBudgetAndPrivate)
  );
  const [baseline, setBaseline] = useState<JobFormState>(() =>
    buildJobBaseline(initialDeepLinkDetail?.job ?? null, canSeeBudgetAndPrivate)
  );

  // Assignment form state (Owner/Manager only)
  const [assignUserId, setAssignUserId] = useState("");
  const [assignFeeBaht, setAssignFeeBaht] = useState("0");

  // Deliverable creation state (Owner/Manager only)
  const [delivCount, setDelivCount] = useState("1");
  const [delivTemplateId, setDelivTemplateId] = useState("");
  const [delivAssigneeId, setDelivAssigneeId] = useState("");
  const [delivPrefix, setDelivPrefix] = useState("");

  const returnFocusRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const accessLostRef = useRef(false);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const didMountFiltersRef = useRef(false);
  const lastSyncedDetailRef = useRef<string | null>(urlDetailParam);

  const resetLocalJobsState = useCallback(() => {
    accessLostRef.current = true;
    abortRef.current?.abort();
    const blank = buildJobBaseline(null, canSeeBudgetAndPrivate);
    setItems([]);
    setTotalCount(0);
    setPage(1);
    setTotalPages(1);
    setAvailableMembers([]);
    setAvailableJobTemplates([]);
    setAvailableContentTemplates([]);
    setSearch("");
    setStatusFilter("");
    setModeFilter("");
    setArchivedFilter("active");
    setAssignUserId("");
    setAssignFeeBaht("0");
    setDelivTemplateId("");
    setDelivAssigneeId("");
    setDelivPrefix("");
    setActiveDetailKey(null);
    setDetailData(null);
    setBaseline(blank);
    setForm(blank);
    setDrawerError(null);
    setStageError(null);
  }, [canSeeBudgetAndPrivate]);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    resetLocalJobsState();
  }, [workspaceClearedEpoch, resetLocalJobsState]);

  const titleInputId = useId();
  const brandInputId = useId();
  const modeInputId = useId();
  const deadlineInputId = useId();
  const acceptedDateInputId = useId();
  const shootDateInputId = useId();
  const editDateInputId = useId();
  const publishDateInputId = useId();
  const clipInputId = useId();
  const postInputId = useId();
  const budgetInputId = useId();
  const briefInputId = useId();
  const locationInputId = useId();
  const termsInputId = useId();
  const descInputId = useId();
  const privateNotesInputId = useId();
  const inquiryInputId = useId();
  const shippingInputId = useId();
  const deliveryInputId = useId();
  const cancelReasonInputId = useId();
  const assignMemberInputId = useId();
  const assignFeeInputId = useId();
  const delivCountInputId = useId();
  const delivTemplateInputId = useId();
  const delivAssigneeInputId = useId();
  const delivPrefixInputId = useId();

  const statusMap = messages.status as Record<string, string>;

  const modeLabel = useCallback(
    (mode: string) =>
      mode === "offline" ? messages.jobs.modeOffline : messages.jobs.modeOnline,
    [messages.jobs.modeOffline, messages.jobs.modeOnline]
  );

  const inquiryLabel = (value: string) => {
    if (value === "waiting") return messages.jobs.inquiryWaiting;
    if (value === "resolved") return messages.jobs.inquiryResolved;
    return messages.jobs.inquiryNone;
  };

  const shippingLabel = (value: string) => {
    if (value === "pending") return messages.jobs.shippingPending;
    if (value === "shipped") return messages.jobs.shippingShipped;
    if (value === "received") return messages.jobs.shippingReceived;
    return messages.jobs.shippingNotRequired;
  };

  const deliveryLabel = (value: string) => {
    if (value === "in_progress") return messages.jobs.deliveryInProgress;
    if (value === "delivered") return messages.jobs.deliveryDelivered;
    return messages.jobs.deliveryNotStarted;
  };

  const isDirty = useMemo(() => {
    if (!activeDetailKey || !canCreateOrEdit) {
      return false;
    }
    return JSON.stringify(form) !== JSON.stringify(baseline);
  }, [activeDetailKey, canCreateOrEdit, form, baseline]);

  const buildJobsUrl = useCallback(
    (overrides?: {
      targetPage?: number;
      targetLimit?: UiPageSize;
      detailKey?: string | null;
    }) => {
      const next = new URLSearchParams();
      const targetPage = overrides?.targetPage ?? page;
      const targetLimit = overrides?.targetLimit ?? pageSize;
      const targetDetail =
        overrides && "detailKey" in overrides
          ? overrides.detailKey
          : activeDetailKey;
      if (viewMode !== "table") next.set("view", viewMode);
      if (search.trim()) next.set("q", search.trim());
      if (statusFilter) next.set("status", statusFilter);
      if (modeFilter) next.set("mode", modeFilter);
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
      modeFilter,
      archivedFilter,
      sortKey,
      page,
      pageSize,
      activeDetailKey,
    ]
  );

  const handleAccessOrResourceLoss = useCallback(
    (status: number, code?: string, requestId?: string | null) => {
      resetLocalJobsState();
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
    [resetLocalJobsState, clearWorkspaceClientState]
  );

  const fetchJobs = useCallback(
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
      if (modeFilter) qs.set("mode", modeFilter);
      if (archivedFilter !== "active") qs.set("archived", archivedFilter);
      if (sortField) qs.set("sortField", sortField);
      if (sortDirection) qs.set("sortDirection", sortDirection);
      qs.set("page", String(targetPage));
      qs.set("limit", String(targetLimit));

      const cacheKey = `jobs:${qs.toString()}`;
      if (opts?.silent) {
        invalidateWorkspaceCache("jobs:");
      } else {
        const cached = readWorkspaceCache<{
          items?: RoleScopedJobDto[];
          totalCount?: number;
          page?: number;
          totalPages?: number;
        }>(cacheKey);
        if (cached?.items) {
          setItems(cached.items);
          setTotalCount(cached.totalCount ?? cached.items.length);
          setPage(cached.page ?? targetPage);
          setTotalPages(cached.totalPages ?? 1);
        } else {
          setLoading(true);
        }
      }
      setFetchError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: RoleScopedJobDto[];
          totalCount?: number;
          page?: number;
          totalPages?: number;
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
        setItems(data.items ?? []);
        setTotalCount(data.totalCount ?? 0);
        setPage(data.page ?? 1);
        setTotalPages(data.totalPages ?? 1);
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
      modeFilter,
      archivedFilter,
      readWorkspaceCache,
      writeWorkspaceCache,
      invalidateWorkspaceCache,
      handleAccessOrResourceLoss,
    ]
  );

  const loadJobDetail = useCallback(
    async (jobId: string) => {
      setLoadingDetail(true);
      setDrawerError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs/${encodeURIComponent(jobId)}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
          }
        );
        const data = (await res.json().catch(() => null)) as
          | ({ ok?: boolean; code?: string; requestId?: string } & Partial<JobDetailDto>)
          | null;
        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (!res.ok || !data?.job) {
          setDrawerError({
            text: messages.jobs.loadError,
            requestId: data?.requestId ?? null,
          });
          return;
        }
        const loaded: JobDetailDto = {
          job: data.job,
          assignments: data.assignments ?? [],
          contents: data.contents ?? [],
          activity: data.activity ?? [],
        };
        setDetailData(loaded);
        const nextBaseline = buildJobBaseline(
          loaded.job,
          canSeeBudgetAndPrivate
        );
        setBaseline(nextBaseline);
        setForm(nextBaseline);
      } catch {
        setDrawerError({ text: messages.jobs.loadError, requestId: null });
      } finally {
        setLoadingDetail(false);
      }
    },
    [
      workspace.id,
      messages.jobs.loadError,
      canSeeBudgetAndPrivate,
      handleAccessOrResourceLoss,
    ]
  );

  // Default to card view on mobile viewports (<768px) when URL has no explicit ?view=.
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    if (!urlParams.has("view") && window.innerWidth < 768) {
      const frame = window.requestAnimationFrame(() => {
        setViewMode("card");
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, []);

  // Refetch on filter/sort changes (debounced for search).
  useEffect(() => {
    if (!didMountFiltersRef.current) {
      didMountFiltersRef.current = true;
      return;
    }
    if (accessLostRef.current) {
      return;
    }
    const timer = window.setTimeout(() => {
      router.replace(buildJobsUrl({ targetPage: 1 }), { scroll: false });
      void fetchJobs({ targetPage: 1 });
    }, 220);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, statusFilter, modeFilter, archivedFilter, sortKey]);

  // Sync URL detail query when jumping from Cmd+K.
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
      if (!urlDetailParam) {
        setActiveDetailKey(null);
        return;
      }
      if (urlDetailParam === "new") {
        if (!canCreateOrEdit) return;
        const blank = buildJobBaseline(null, canSeeBudgetAndPrivate);
        setDetailData(null);
        setBaseline(blank);
        setForm(blank);
        setDrawerTab("overview");
        setActiveDetailKey("new");
        return;
      }
      setActiveDetailKey(urlDetailParam);
      setDrawerTab("overview");
      void loadJobDetail(urlDetailParam);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [urlDetailParam, canCreateOrEdit, canSeeBudgetAndPrivate, loadJobDetail]);

  const openCreateDrawer = (triggerEl?: HTMLElement | null) => {
    if (!canCreateOrEdit) return;
    if (triggerEl) returnFocusRef.current = triggerEl;
    const blank = buildJobBaseline(null, canSeeBudgetAndPrivate);
    setDetailData(null);
    setBaseline(blank);
    setForm(blank);
    setDrawerError(null);
    setDrawerTab("overview");
    setActiveDetailKey("new");
    lastSyncedDetailRef.current = "new";
    router.replace(buildJobsUrl({ detailKey: "new" }), { scroll: false });
  };

  const openJobDrawer = (
    job: RoleScopedJobDto,
    triggerEl?: HTMLElement | null
  ) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    const initialSnap = buildJobBaseline(job, canSeeBudgetAndPrivate);
    setDetailData({
      job,
      assignments: [],
      contents: [],
      activity: [],
    });
    setBaseline(initialSnap);
    setForm(initialSnap);
    setDrawerError(null);
    setDrawerTab("overview");
    setActiveDetailKey(job.id);
    lastSyncedDetailRef.current = job.id;
    router.replace(buildJobsUrl({ detailKey: job.id }), { scroll: false });
    void loadJobDetail(job.id);
  };

  const closeDrawer = () => {
    setActiveDetailKey(null);
    setDrawerError(null);
    lastSyncedDetailRef.current = null;
    router.replace(buildJobsUrl({ detailKey: null }), { scroll: false });
  };

  const handleViewChange = (nextView: JobsViewMode) => {
    setViewMode(nextView);
    const next = new URLSearchParams(searchParams?.toString() ?? "");
    if (nextView === "table") next.delete("view");
    else next.set("view", nextView);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const handlePageChange = (nextPage: number) => {
    setPage(nextPage);
    router.replace(buildJobsUrl({ targetPage: nextPage }), { scroll: false });
    void fetchJobs({ targetPage: nextPage });
  };

  const handlePageSizeChange = (nextSize: UiPageSize) => {
    setPageSize(nextSize);
    setPage(1);
    router.replace(buildJobsUrl({ targetPage: 1, targetLimit: nextSize }), {
      scroll: false,
    });
    void fetchJobs({ targetPage: 1, targetLimit: nextSize });
  };

  const handleClearFilters = () => {
    setSearch("");
    setStatusFilter("");
    setModeFilter("");
    setArchivedFilter("active");
    setSortKey("created_at:desc");
  };

  const handleSaveJob = async () => {
    if (mutating || !canCreateOrEdit) return;
    setMutating(true);
    setDrawerError(null);
    try {
      const isCreate = activeDetailKey === "new" || !detailData;
      const clipNum = Math.max(0, Math.min(1000, Number(form.clipCount) || 0));
      const postNum = Math.max(0, Math.min(1000, Number(form.postCount) || 0));

      const payload: Record<string, unknown> = {
        ...(isCreate ? {} : { expectedVersion: detailData.job.version }),
        title: form.title.trim(),
        brand: form.brand.trim() || null,
        mode: form.mode,
        clipCount: clipNum,
        postCount: postNum,
        deadlineDate: form.deadlineDate || null,
        acceptedDate: form.acceptedDate || null,
        shootDate: form.shootDate || null,
        editDate: form.editDate || null,
        publishDate: form.publishDate || null,
        briefUrl: form.briefUrl.trim() || null,
        location: form.location.trim() || null,
        terms: form.terms.trim() || null,
        description: form.description.trim() || null,
        inquiryStatus: form.inquiryStatus,
        shippingStatus: form.shippingStatus,
        deliveryStatus: form.deliveryStatus,
      };
      if (canSeeBudgetAndPrivate) {
        payload.budgetSatang = bahtInputToSatang(form.budgetBaht);
        payload.privateNotes = form.privateNotes.trim() || null;
      }
      if (!isCreate && form.cancelReason.trim()) {
        payload.cancelReason = form.cancelReason.trim();
      }

      const url = isCreate
        ? `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs`
        : `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs/${encodeURIComponent(detailData.job.id)}`;

      const res = await fetch(url, {
        method: isCreate ? "POST" : "PATCH",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        job?: RoleScopedJobDto;
        code?: string;
        requestId?: string;
      } | null;

      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }

      if (!res.ok || !data?.job) {
        setDrawerError({
          text:
            res.status === 409
              ? messages.app.conflictError
              : messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }

      await fetchJobs({ silent: true });
      if (isCreate) {
        openJobDrawer(data.job);
      } else {
        await loadJobDetail(data.job.id);
      }
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleStatusTransition = async (
    targetJob: RoleScopedJobDto,
    nextStatus: JobStatus,
    fromKanban = false
  ) => {
    if (mutating || stageMovingId) return;
    if (fromKanban) {
      setStageMovingId(targetJob.id);
      setStageError(null);
    } else {
      setMutating(true);
      setDrawerError(null);
    }

    try {
      const payload: Record<string, unknown> = {
        expectedVersion: targetJob.version,
        status: nextStatus,
      };
      if (
        !fromKanban &&
        (nextStatus === "declined" || nextStatus === "cancelled") &&
        form.cancelReason.trim()
      ) {
        payload.cancelReason = form.cancelReason.trim();
      }

      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs/${encodeURIComponent(targetJob.id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify(payload),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        job?: RoleScopedJobDto;
        code?: string;
        requestId?: string;
      } | null;

      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }

      if (!res.ok || !data?.job) {
        const errText =
          res.status === 409
            ? messages.app.conflictError
            : messages.app.genericError;
        if (fromKanban) {
          setStageError(errText);
        } else {
          setDrawerError({ text: errText, requestId: data?.requestId ?? null });
        }
        return;
      }

      await fetchJobs({ silent: true });
      if (!fromKanban && detailData && detailData.job.id === targetJob.id) {
        await loadJobDetail(targetJob.id);
      }
    } catch {
      if (fromKanban) {
        setStageError(messages.app.genericError);
      } else {
        setDrawerError({ text: messages.app.genericError, requestId: null });
      }
    } finally {
      if (fromKanban) {
        setStageMovingId(null);
      } else {
        setMutating(false);
      }
    }
  };

  const handleDuplicateJob = async () => {
    if (!detailData || mutating || !canCreateOrEdit) return;
    setMutating(true);
    setDrawerError(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs/${encodeURIComponent(detailData.job.id)}/duplicate`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: "{}",
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        job?: RoleScopedJobDto;
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok || !data?.job) {
        setDrawerError({
          text: messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      await fetchJobs({ silent: true });
      openJobDrawer(data.job);
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleArchiveJob = async () => {
    if (!detailData || mutating || !canDecideOrAssign) return;
    setMutating(true);
    setDrawerError(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs/${encodeURIComponent(detailData.job.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: detailData.job.version }),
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
      closeDrawer();
      await fetchJobs({ silent: true });
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleApplyJobTemplate = async (templateId: string) => {
    if (!templateId || applyingTemplate || !canCreateOrEdit) return;
    setApplyingTemplate(true);
    setStageError(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/templates/${encodeURIComponent(templateId)}/apply`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: "{}",
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        job?: RoleScopedJobDto;
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok || !data?.job) {
        setStageError(messages.app.genericError);
        return;
      }
      await fetchJobs({ silent: true });
      openJobDrawer(data.job);
    } catch {
      setStageError(messages.app.genericError);
    } finally {
      setApplyingTemplate(false);
    }
  };

  const handleAssignMember = async () => {
    if (!detailData || !canDecideOrAssign || !assignUserId || mutating) return;
    setMutating(true);
    setDrawerError(null);
    try {
      const existing = detailData.assignments.find(
        (a) => a.userId === assignUserId
      );
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs/${encodeURIComponent(detailData.job.id)}/assignments`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            assigneeUserId: assignUserId,
            feeSatang: bahtInputToSatang(assignFeeBaht),
            ...(existing ? { expectedVersion: existing.version } : {}),
          }),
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
      setAssignUserId("");
      setAssignFeeBaht("0");
      await loadJobDetail(detailData.job.id);
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleRemoveAssignment = async (assignment: JobAssignmentDto) => {
    if (!detailData || !canDecideOrAssign || mutating) return;
    setMutating(true);
    setDrawerError(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs/${encodeURIComponent(detailData.job.id)}/assignments/${encodeURIComponent(assignment.userId)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: assignment.version }),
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
      await loadJobDetail(detailData.job.id);
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleCreateDeliverables = async () => {
    if (!detailData || !canDecideOrAssign || mutating) return;
    const count = Math.max(1, Math.min(20, Number(delivCount) || 1));
    setMutating(true);
    setDrawerError(null);
    try {
      const payload: Record<string, unknown> = { count };
      if (delivTemplateId) payload.templateId = delivTemplateId;
      if (delivAssigneeId) payload.assignedTo = delivAssigneeId;
      if (delivPrefix.trim()) payload.titlePrefix = delivPrefix.trim();

      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/jobs/${encodeURIComponent(detailData.job.id)}/deliverables`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify(payload),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        items?: ContentItemDto[];
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok) {
        setDrawerError({
          text: messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      setDelivCount("1");
      setDelivPrefix("");
      await loadJobDetail(detailData.job.id);
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const hasActiveFilters =
    search.trim().length > 0 ||
    statusFilter !== "" ||
    modeFilter !== "" ||
    archivedFilter !== "active";

  const activeJob = detailData?.job ?? null;
  const isCreateMode = activeDetailKey === "new" || !activeJob;
  const allowedNextStatuses = useMemo(() => {
    if (!activeJob) return [] as JobStatus[];
    const allNext = ALLOWED_JOB_TRANSITIONS[activeJob.status] ?? [];
    if (canDecideOrAssign) return allNext;
    if (isSecretary) {
      return allNext.filter((s) => s === "new" || s === "needs_info");
    }
    return [] as JobStatus[];
  }, [activeJob, canDecideOrAssign, isSecretary]);

  const activeAssignments = useMemo(
    () => (detailData?.assignments ?? []).filter((a) => a.state === "active"),
    [detailData]
  );

  const jobTimelineWarnings = useMemo(
    () =>
      getTimelineSequenceWarnings({
        acceptedDate: form.acceptedDate,
        shootDate: form.shootDate,
        editDate: form.editDate,
        publishDate: form.publishDate,
      }),
    [form.acceptedDate, form.shootDate, form.editDate, form.publishDate]
  );

  const groupedByStatus = useMemo(() => {
    const map = new Map<JobStatus, RoleScopedJobDto[]>();
    for (const st of JOB_STATUSES) {
      map.set(st, []);
    }
    for (const job of items) {
      const bucket = map.get(job.status as JobStatus);
      if (bucket) {
        bucket.push(job);
      }
    }
    return map;
  }, [items]);

  return (
    <section className="space-y-4" data-v1-jobs-workspace="true">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-2xl leading-8 font-semibold text-[var(--v1-text)]">
            {messages.jobs.title}
          </h1>
          <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
            {totalCount} {messages.jobs.countLabel}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canCreateOrEdit && availableJobTemplates.length > 0 && (
            <select
              aria-label={messages.jobs.applyTemplate}
              disabled={applyingTemplate}
              value=""
              onChange={(e) => {
                if (e.target.value) {
                  void handleApplyJobTemplate(e.target.value);
                }
              }}
              className="v1-select"
            >
              <option value="">{messages.jobs.applyTemplate}</option>
              {availableJobTemplates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}
                </option>
              ))}
            </select>
          )}

          <div
            role="group"
            aria-label={messages.views.table}
            className="inline-flex rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] p-0.5"
          >
            {(["table", "card", "kanban"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={viewMode === mode}
                data-v1-jobs-view={mode}
                onClick={() => handleViewChange(mode)}
                className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] px-3 text-sm font-medium transition-colors ${
                  viewMode === mode
                    ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                    : "text-[var(--v1-text-muted)] hover:text-[var(--v1-text)]"
                }`}
              >
                {messages.views[mode]}
              </button>
            ))}
          </div>

          {canCreateOrEdit && (
            <button
              type="button"
              data-v1-new-job-button="true"
              onClick={(e) => openCreateDrawer(e.currentTarget)}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
            >
              {messages.jobs.newJobButton}
            </button>
          )}
        </div>
      </div>

      {/* Filter & sort bar */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:flex lg:flex-wrap lg:items-center">
        <input
          type="search"
          aria-label={messages.app.search}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={messages.jobs.searchPlaceholder}
          className="v1-input w-full min-w-0 sm:col-span-2 lg:flex-1 lg:basis-[220px]"
        />

        <select
          aria-label={messages.jobs.filterStatus}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="">
            {messages.jobs.filterStatus}: {messages.app.all}
          </option>
          {JOB_STATUSES.map((st) => (
            <option key={st} value={st}>
              {statusMap[st] ?? st}
            </option>
          ))}
        </select>

        <select
          aria-label={messages.jobs.filterMode}
          value={modeFilter}
          onChange={(e) => setModeFilter(e.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="">
            {messages.jobs.filterMode}: {messages.app.all}
          </option>
          {JOB_MODES.map((m) => (
            <option key={m} value={m}>
              {modeLabel(m)}
            </option>
          ))}
        </select>

        {!isKol && (
          <select
            aria-label={messages.jobs.filterArchived}
            value={archivedFilter}
            onChange={(e) =>
              setArchivedFilter(e.target.value as "active" | "archived" | "all")
            }
            className="v1-select w-full min-w-0 lg:w-auto"
          >
            <option value="active">{messages.planner.archivedActive}</option>
            <option value="archived">{messages.planner.archivedOnly}</option>
            <option value="all">{messages.planner.archivedAll}</option>
          </select>
        )}

        <select
          aria-label={messages.jobs.sortBy}
          value={sortKey}
          onChange={(e) => setSortKey(e.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="created_at:desc">{messages.jobs.sortCreatedDesc}</option>
          <option value="deadline_date:asc">{messages.jobs.sortDeadlineAsc}</option>
          <option value="title:asc">{messages.jobs.sortTitleAsc}</option>
          <option value="code:desc">{messages.jobs.sortCodeDesc}</option>
        </select>

        {hasActiveFilters && (
          <button
            type="button"
            onClick={handleClearFilters}
            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            {messages.app.clearFilters}
          </button>
        )}
      </div>

      {/* Banners */}
      {(isViewer || isKol) && (
        <p className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text-muted)]">
          {messages.app.readOnly}
        </p>
      )}

      {stageError && (
        <div
          role="alert"
          className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
        >
          {stageError}
        </div>
      )}

      {fetchError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-4 text-sm text-[var(--v1-danger)]"
        >
          <div>
            <p className="font-semibold">{messages.jobs.loadError}</p>
            <p className="mt-0.5 font-mono text-xs">
              {messages.app.requestRef}: {fetchError.requestId} ({fetchError.code})
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchJobs()}
            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] px-3 text-sm font-medium"
          >
            {messages.app.retry}
          </button>
        </div>
      )}

      {loading && (
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
          <V1InlineTableSkeleton label={messages.app.loading} rows={5} />
        </div>
      )}

      {/* Empty state */}
      {!loading && !fetchError && items.length === 0 && (
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-8 text-center">
          <p className="text-base font-medium text-[var(--v1-text)]">
            {hasActiveFilters
              ? messages.jobs.emptyFiltered
              : isKol
                ? messages.jobs.emptyKol
                : canCreateOrEdit
                  ? messages.jobs.emptyTitle
                  : messages.jobs.emptyReadOnly}
          </p>
          <div className="mt-4 flex justify-center gap-2">
            {hasActiveFilters ? (
              <button
                type="button"
                onClick={handleClearFilters}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-4 text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.app.clearFilters}
              </button>
            ) : (
              canCreateOrEdit && (
                <button
                  type="button"
                  onClick={(e) => openCreateDrawer(e.currentTarget)}
                  className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
                >
                  {messages.jobs.emptyAction}
                </button>
              )
            )}
          </div>
        </div>
      )}

      {/* Table view */}
      {!fetchError && items.length > 0 && viewMode === "table" && (
        <div className="overflow-x-auto rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-[var(--v1-border)] bg-[var(--v1-bg)] text-xs font-semibold text-[var(--v1-text-muted)]">
                <th className="px-3 py-3">{messages.jobs.colCode}</th>
                <th className="px-3 py-3">{messages.jobs.colTitle}</th>
                <th className="hidden px-3 py-3 sm:table-cell">
                  {messages.jobs.colBrand}
                </th>
                <th className="px-3 py-3">{messages.jobs.colStatus}</th>
                <th className="hidden px-3 py-3 md:table-cell">
                  {messages.jobs.colMode}
                </th>
                <th className="hidden px-3 py-3 md:table-cell">
                  {messages.jobs.colDeadline}
                </th>
                {(canSeeBudgetAndPrivate || isKol) && (
                  <th className="px-3 py-3 text-right">
                    {isKol ? messages.jobs.colFee : messages.jobs.colBudget}
                  </th>
                )}
                <th className="px-3 py-3 text-right">{messages.jobs.colAction}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--v1-border)]">
              {items.map((job) => (
                <tr
                  key={job.id}
                  data-v1-job-row={job.id}
                  className="transition-colors hover:bg-[var(--v1-hover-surface)]"
                >
                  <td className="v1-tabular px-3 py-2.5 font-mono text-xs text-[var(--v1-text-muted)]">
                    {job.code}
                  </td>
                  <td className="max-w-[240px] px-3 py-2.5 font-medium text-[var(--v1-text)]">
                    <span className="block truncate">{job.title}</span>
                  </td>
                  <td className="hidden px-3 py-2.5 text-[var(--v1-text-muted)] sm:table-cell">
                    {job.brand ?? ""}
                  </td>
                  <td className="px-3 py-2.5">
                    <V1StatusBadge status={job.status} messages={messages} />
                  </td>
                  <td className="hidden px-3 py-2.5 text-[var(--v1-text-muted)] md:table-cell">
                    {modeLabel(job.mode)}
                  </td>
                  <td className="v1-tabular hidden px-3 py-2.5 text-[var(--v1-text-muted)] md:table-cell">
                    {job.deadlineDate ?? ""}
                  </td>
                  {canSeeBudgetAndPrivate && (
                    <td className="v1-tabular px-3 py-2.5 text-right font-medium text-[var(--v1-text)]">
                      {isStaffJob(job)
                        ? formatSatangMoney(
                            job.budgetSatang,
                            locale,
                            workspace.currency
                          )
                        : ""}
                    </td>
                  )}
                  {isKol && (
                    <td className="v1-tabular px-3 py-2.5 text-right font-medium text-[var(--v1-text)]">
                      {isKolJob(job)
                        ? formatSatangMoney(
                            job.agreedFeeSatang,
                            locale,
                            workspace.currency
                          )
                        : ""}
                    </td>
                  )}
                  <td className="px-3 py-2.5 text-right">
                    <button
                      type="button"
                      data-v1-open-job={job.id}
                      onClick={(e) => openJobDrawer(job, e.currentTarget)}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.jobs.viewAction}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Card view */}
      {!fetchError && items.length > 0 && viewMode === "card" && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((job) => (
            <article
              key={job.id}
              data-v1-job-card={job.id}
              className="flex flex-col justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)]"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                    {job.code}
                  </span>
                  <V1StatusBadge status={job.status} messages={messages} />
                </div>
                <h2 className="text-base font-semibold text-[var(--v1-text)]">
                  {job.title}
                </h2>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--v1-text-muted)]">
                  {job.brand && <span>{job.brand}</span>}
                  <span>{modeLabel(job.mode)}</span>
                  {job.deadlineDate && (
                    <span className="v1-tabular">{job.deadlineDate}</span>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-[var(--v1-border)] pt-3">
                <div className="v1-tabular text-sm font-semibold text-[var(--v1-text)]">
                  {canSeeBudgetAndPrivate && isStaffJob(job)
                    ? formatSatangMoney(
                        job.budgetSatang,
                        locale,
                        workspace.currency
                      )
                    : isKol && isKolJob(job)
                      ? formatSatangMoney(
                          job.agreedFeeSatang,
                          locale,
                          workspace.currency
                        )
                      : ""}
                </div>
                <button
                  type="button"
                  data-v1-open-job={job.id}
                  onClick={(e) => openJobDrawer(job, e.currentTarget)}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                >
                  {messages.jobs.viewAction}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      {/* Kanban view */}
      {!fetchError && items.length > 0 && viewMode === "kanban" && (
        <div className="flex gap-3 overflow-x-auto pb-2">
          {JOB_STATUSES.map((st) => {
            const colJobs = groupedByStatus.get(st) ?? [];
            return (
              <div
                key={st}
                className="flex w-[280px] shrink-0 flex-col gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <V1StatusBadge status={st} messages={messages} />
                  <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                    {colJobs.length}
                  </span>
                </div>
                <div className="space-y-2">
                  {colJobs.map((job) => {
                    const nextOpts = (
                      ALLOWED_JOB_TRANSITIONS[job.status] ?? []
                    ).filter((target) =>
                      canDecideOrAssign
                        ? true
                        : isSecretary
                          ? target === "new" || target === "needs_info"
                          : false
                    );
                    return (
                      <div
                        key={job.id}
                        className="space-y-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                            {job.code}
                          </span>
                          {job.deadlineDate && (
                            <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                              {job.deadlineDate}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={(e) => openJobDrawer(job, e.currentTarget)}
                          className="block min-h-[44px] w-full text-left text-sm font-semibold text-[var(--v1-text)] hover:underline"
                        >
                          {job.title}
                        </button>
                        {nextOpts.length > 0 && (
                          <select
                            aria-label={`${messages.jobs.moveStageLabel}: ${job.title}`}
                            disabled={stageMovingId === job.id}
                            value=""
                            onChange={(e) => {
                              const val = e.target.value as JobStatus;
                              if (val) {
                                void handleStatusTransition(job, val, true);
                              }
                            }}
                            className="v1-select w-full"
                          >
                            <option value="">
                              {messages.jobs.moveStageLabel}
                            </option>
                            {nextOpts.map((opt) => (
                              <option key={opt} value={opt}>
                                {statusMap[opt] ?? opt}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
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

      {/* Job Detail Drawer */}
      <V1DetailDrawer
        open={activeDetailKey !== null}
        title={
          isCreateMode
            ? messages.jobs.newJobTitle
            : activeJob?.title || messages.jobs.detailTitle
        }
        subtitle={activeJob?.code}
        isDirty={isDirty}
        onClose={closeDrawer}
        onDiscardAndClose={() => {
          setForm(baseline);
          closeDrawer();
        }}
        returnFocusToRef={returnFocusRef}
        messages={messages}
        footer={
          canCreateOrEdit ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {!isCreateMode && (
                  <button
                    type="button"
                    disabled={mutating}
                    data-v1-job-duplicate="true"
                    onClick={() => void handleDuplicateJob()}
                    className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)] disabled:opacity-50"
                  >
                    {messages.app.duplicate}
                  </button>
                )}
                {!isCreateMode && canDecideOrAssign && (
                  <button
                    type="button"
                    disabled={mutating}
                    data-v1-job-archive="true"
                    onClick={() => void handleArchiveJob()}
                    className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-sm font-medium text-[var(--v1-danger)] disabled:opacity-50"
                  >
                    {messages.app.archive}
                  </button>
                )}
              </div>

              <button
                type="button"
                disabled={mutating || form.title.trim().length === 0}
                data-v1-job-save="true"
                onClick={() => void handleSaveJob()}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)] disabled:opacity-50"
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
              data-v1-job-drawer-error="true"
              className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
            >
              <p>{drawerError.text}</p>
              {drawerError.requestId && (
                <p className="mt-1 font-mono text-xs">
                  {messages.app.requestRef}: {drawerError.requestId}
                </p>
              )}
            </div>
          )}

          {loadingDetail && (
            <V1DrawerSkeleton label={messages.app.loading} />
          )}

          {!isCreateMode && activeJob && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--v1-border)] pb-3">
              <div className="flex flex-wrap items-center gap-2">
                <V1StatusBadge status={activeJob.status} messages={messages} />
                {activeJob.receivedAt && (
                  <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                    {messages.jobs.receivedAtLabel}:{" "}
                    {new Date(activeJob.receivedAt).toLocaleDateString(
                      locale === "th" ? "th-TH" : "en-US",
                      { timeZone: "Asia/Bangkok" }
                    )}
                  </span>
                )}
              </div>

              {allowedNextStatuses.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {allowedNextStatuses.map((nextSt) => {
                    const label =
                      nextSt === "accepted"
                        ? messages.jobs.actionAccept
                        : nextSt === "declined"
                          ? messages.jobs.actionDecline
                          : nextSt === "completed"
                            ? messages.jobs.actionComplete
                            : nextSt === "cancelled"
                              ? messages.jobs.actionCancel
                              : nextSt === "needs_info"
                                ? messages.jobs.actionNeedsInfo
                                : statusMap[nextSt] ?? nextSt;
                    const isDanger =
                      nextSt === "declined" || nextSt === "cancelled";
                    const isPrimary =
                      nextSt === "accepted" || nextSt === "completed";
                    return (
                      <button
                        key={nextSt}
                        type="button"
                        disabled={mutating}
                        data-v1-job-transition={nextSt}
                        onClick={() =>
                          void handleStatusTransition(activeJob, nextSt)
                        }
                        className={`inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] px-3 text-xs font-semibold transition-colors disabled:opacity-50 ${
                          isPrimary
                            ? "bg-[var(--v1-accent)] text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
                            : isDanger
                              ? "border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] text-[var(--v1-danger)]"
                              : "border border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Drawer Tabs */}
          {!isCreateMode && (
            <div
              role="tablist"
              className="flex flex-wrap gap-1 border-b border-[var(--v1-border)] pb-2"
            >
              {(
                [
                  ["overview", messages.jobs.tabOverview, true],
                  [
                    "assignments",
                    messages.jobs.tabAssignments,
                    !isKol && !isViewer,
                  ],
                  ["deliverables", messages.jobs.tabDeliverables, true],
                ] as const
              )
                .filter(([, , visible]) => visible)
                .map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={drawerTab === key}
                    data-v1-job-tab={key}
                    onClick={() => setDrawerTab(key)}
                    className={`inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] px-3 text-sm font-medium transition-colors ${
                      drawerTab === key
                        ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                        : "text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
            </div>
          )}

          {/* Overview Tab */}
          {(isCreateMode || drawerTab === "overview") && (
            <div className="space-y-4">
              {isKol && activeJob && isKolJob(activeJob) && (
                <div className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] px-3 py-2.5">
                  <p className="text-xs text-[var(--v1-text-muted)]">
                    {messages.jobs.ownFeeLabel}
                  </p>
                  <p className="v1-tabular mt-0.5 text-lg font-semibold text-[var(--v1-text)]">
                    {formatSatangMoney(
                      activeJob.agreedFeeSatang,
                      locale,
                      workspace.currency
                    )}
                  </p>
                </div>
              )}

              <div>
                <label
                  htmlFor={titleInputId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.jobs.titleLabel}
                </label>
                <input
                  id={titleInputId}
                  type="text"
                  disabled={!canCreateOrEdit}
                  value={form.title}
                  onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                  placeholder={messages.jobs.titlePlaceholder}
                  className="v1-input mt-1 w-full"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor={brandInputId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.brandLabel}
                  </label>
                  <input
                    id={brandInputId}
                    type="text"
                    disabled={!canCreateOrEdit}
                    value={form.brand}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, brand: e.target.value }))
                    }
                    placeholder={messages.jobs.brandPlaceholder}
                    className="v1-input mt-1 w-full"
                  />
                </div>

                <div>
                  <label
                    htmlFor={modeInputId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.modeLabel}
                  </label>
                  <select
                    id={modeInputId}
                    disabled={!canCreateOrEdit}
                    value={form.mode}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, mode: e.target.value }))
                    }
                    className="v1-select mt-1 w-full"
                  >
                    {JOB_MODES.map((m) => (
                      <option key={m} value={m}>
                        {modeLabel(m)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="min-w-0">
                  <label
                    htmlFor={deadlineInputId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.deadlineLabel}
                  </label>
                  <input
                    id={deadlineInputId}
                    type="date"
                    disabled={!canCreateOrEdit}
                    value={form.deadlineDate}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, deadlineDate: e.target.value }))
                    }
                    className="v1-input mt-1 w-full min-w-0"
                  />
                </div>
                <div className="min-w-0">
                  <label
                    htmlFor={clipInputId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.clipCountLabel}
                  </label>
                  <input
                    id={clipInputId}
                    type="number"
                    min={0}
                    max={1000}
                    disabled={!canCreateOrEdit}
                    value={form.clipCount}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, clipCount: e.target.value }))
                    }
                    className="v1-input v1-tabular mt-1 w-full min-w-0"
                  />
                </div>
                <div className="min-w-0">
                  <label
                    htmlFor={postInputId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.postCountLabel}
                  </label>
                  <input
                    id={postInputId}
                    type="number"
                    min={0}
                    max={1000}
                    disabled={!canCreateOrEdit}
                    value={form.postCount}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, postCount: e.target.value }))
                    }
                    className="v1-input v1-tabular mt-1 w-full min-w-0"
                  />
                </div>
              </div>

              {/* 4-Step Timeline Block */}
              <section
                data-v1-job-timeline="true"
                className="space-y-2.5 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3"
              >
                <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                  {messages.drawer.timelineTitle}
                </h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label
                      htmlFor={acceptedDateInputId}
                      className="block text-sm font-medium text-[var(--v1-text)]"
                    >
                      {messages.drawer.acceptedDateLabel}
                    </label>
                    <input
                      id={acceptedDateInputId}
                      type="date"
                      disabled={!canCreateOrEdit}
                      value={form.acceptedDate}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, acceptedDate: e.target.value }))
                      }
                      className="v1-input mt-1 w-full min-w-0"
                    />
                  </div>
                  <div className="min-w-0">
                    <label
                      htmlFor={shootDateInputId}
                      className="block text-sm font-medium text-[var(--v1-text)]"
                    >
                      {messages.drawer.shootDateLabel}
                    </label>
                    <input
                      id={shootDateInputId}
                      type="date"
                      disabled={!canCreateOrEdit}
                      value={form.shootDate}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, shootDate: e.target.value }))
                      }
                      className="v1-input mt-1 w-full min-w-0"
                    />
                  </div>
                  <div className="min-w-0">
                    <label
                      htmlFor={editDateInputId}
                      className="block text-sm font-medium text-[var(--v1-text)]"
                    >
                      {messages.drawer.editDateLabel}
                    </label>
                    <input
                      id={editDateInputId}
                      type="date"
                      disabled={!canCreateOrEdit}
                      value={form.editDate}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, editDate: e.target.value }))
                      }
                      className="v1-input mt-1 w-full min-w-0"
                    />
                  </div>
                  <div className="min-w-0">
                    <label
                      htmlFor={publishDateInputId}
                      className="block text-sm font-medium text-[var(--v1-text)]"
                    >
                      {messages.drawer.publishShortLabel}
                    </label>
                    <input
                      id={publishDateInputId}
                      type="date"
                      disabled={!canCreateOrEdit}
                      value={form.publishDate}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, publishDate: e.target.value }))
                      }
                      className="v1-input mt-1 w-full min-w-0"
                    />
                  </div>
                </div>
                {jobTimelineWarnings.length > 0 && (
                  <div
                    role="status"
                    data-v1-job-timeline-warning="true"
                    className="flex items-start gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] px-3 py-2 text-xs text-[var(--v1-warning)]"
                  >
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      className="mt-0.5 h-4 w-4 shrink-0"
                    >
                      <path
                        fillRule="evenodd"
                        d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z"
                        clipRule="evenodd"
                      />
                    </svg>
                    <span>{messages.drawer.timelineOrderWarning}</span>
                  </div>
                )}
              </section>

              {canSeeBudgetAndPrivate && (
                <div>
                  <label
                    htmlFor={budgetInputId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.budgetLabel}
                  </label>
                  <input
                    id={budgetInputId}
                    type="number"
                    min={0}
                    step="0.01"
                    value={form.budgetBaht}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, budgetBaht: e.target.value }))
                    }
                    className="v1-input v1-tabular mt-1 w-full text-right"
                  />
                </div>
              )}

              <div>
                <label
                  htmlFor={briefInputId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.jobs.briefUrlLabel}
                </label>
                <input
                  id={briefInputId}
                  type="url"
                  disabled={!canCreateOrEdit}
                  value={form.briefUrl}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, briefUrl: e.target.value }))
                  }
                  placeholder="https://..."
                  className="v1-input mt-1 w-full"
                />
              </div>

              <div>
                <label
                  htmlFor={locationInputId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.jobs.locationLabel}
                </label>
                <input
                  id={locationInputId}
                  type="text"
                  disabled={!canCreateOrEdit}
                  value={form.location}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, location: e.target.value }))
                  }
                  className="v1-input mt-1 w-full"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                {!isKol && (
                  <div>
                    <label
                      htmlFor={inquiryInputId}
                      className="block text-xs font-medium text-[var(--v1-text)]"
                    >
                      {messages.jobs.inquiryLabel}
                    </label>
                    <select
                      id={inquiryInputId}
                      disabled={!canCreateOrEdit}
                      value={form.inquiryStatus}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, inquiryStatus: e.target.value }))
                      }
                      className="v1-select mt-1 w-full"
                    >
                      {JOB_INQUIRY_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {inquiryLabel(s)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label
                    htmlFor={shippingInputId}
                    className="block text-xs font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.shippingLabel}
                  </label>
                  <select
                    id={shippingInputId}
                    disabled={!canCreateOrEdit}
                    value={form.shippingStatus}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, shippingStatus: e.target.value }))
                    }
                    className="v1-select mt-1 w-full"
                  >
                    {JOB_SHIPPING_STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {shippingLabel(s)}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor={deliveryInputId}
                    className="block text-xs font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.deliveryLabel}
                  </label>
                  <select
                    id={deliveryInputId}
                    disabled={!canCreateOrEdit}
                    value={form.deliveryStatus}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, deliveryStatus: e.target.value }))
                    }
                    className="v1-select mt-1 w-full"
                  >
                    {JOB_DELIVERY_STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {deliveryLabel(s)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label
                  htmlFor={termsInputId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.jobs.termsLabel}
                </label>
                <textarea
                  id={termsInputId}
                  rows={2}
                  disabled={!canCreateOrEdit}
                  value={form.terms}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, terms: e.target.value }))
                  }
                  className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
                />
              </div>

              <div>
                <label
                  htmlFor={descInputId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.jobs.descriptionLabel}
                </label>
                <textarea
                  id={descInputId}
                  rows={3}
                  disabled={!canCreateOrEdit}
                  value={form.description}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, description: e.target.value }))
                  }
                  className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
                />
              </div>

              {canSeeBudgetAndPrivate && (
                <div>
                  <label
                    htmlFor={privateNotesInputId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.privateNotesLabel}
                  </label>
                  <textarea
                    id={privateNotesInputId}
                    rows={2}
                    value={form.privateNotes}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, privateNotes: e.target.value }))
                    }
                    className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)]"
                  />
                </div>
              )}

              {!isCreateMode && canDecideOrAssign && (
                <div>
                  <label
                    htmlFor={cancelReasonInputId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.jobs.cancelReasonLabel}
                  </label>
                  <input
                    id={cancelReasonInputId}
                    type="text"
                    value={form.cancelReason}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, cancelReason: e.target.value }))
                    }
                    className="v1-input mt-1 w-full"
                  />
                </div>
              )}
            </div>
          )}

          {/* Assignments Tab (Team Owner/Manager manage; Secretary read-only without fee mutation) */}
          {!isCreateMode && drawerTab === "assignments" && !isKol && !isViewer && (
            <div className="space-y-4">
              {workspace.kind === "personal" ? (
                <p className="text-sm text-[var(--v1-text-muted)]">
                  {messages.jobs.assignPersonalUnavailable}
                </p>
              ) : (
                <>
                  {activeAssignments.length === 0 ? (
                    <p className="text-sm text-[var(--v1-text-muted)]">
                      {messages.jobs.assignmentsEmpty}
                    </p>
                  ) : (
                    <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-control)] border border-[var(--v1-border)]">
                      {activeAssignments.map((a) => (
                        <li
                          key={a.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm"
                        >
                          <div className="min-w-0">
                            <p className="truncate font-medium text-[var(--v1-text)]">
                              {a.displayName}
                            </p>
                            {canSeeBudgetAndPrivate && (
                              <p className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                                {formatSatangMoney(
                                  a.feeSatang,
                                  locale,
                                  workspace.currency
                                )}
                              </p>
                            )}
                          </div>
                          {canDecideOrAssign && (
                            <button
                              type="button"
                              disabled={mutating}
                              data-v1-remove-assignment={a.userId}
                              onClick={() => void handleRemoveAssignment(a)}
                              className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-xs font-medium text-[var(--v1-danger)] disabled:opacity-50"
                            >
                              {messages.jobs.assignRemoveButton}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  {canDecideOrAssign && (
                    <div className="space-y-3 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3">
                      <div>
                        <label
                          htmlFor={assignMemberInputId}
                          className="block text-sm font-medium text-[var(--v1-text)]"
                        >
                          {messages.jobs.assignMemberLabel}
                        </label>
                        <select
                          id={assignMemberInputId}
                          value={assignUserId}
                          onChange={(e) => setAssignUserId(e.target.value)}
                          className="v1-select mt-1 w-full"
                        >
                          <option value="">{messages.app.none}</option>
                          {availableMembers.map((m) => (
                            <option key={m.userId} value={m.userId}>
                              {m.displayName} ({messages.roles[m.role]})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label
                          htmlFor={assignFeeInputId}
                          className="block text-sm font-medium text-[var(--v1-text)]"
                        >
                          {messages.jobs.assignFeeLabel}
                        </label>
                        <input
                          id={assignFeeInputId}
                          type="number"
                          min={0}
                          step="0.01"
                          value={assignFeeBaht}
                          onChange={(e) => setAssignFeeBaht(e.target.value)}
                          className="v1-input v1-tabular mt-1 w-full text-right"
                        />
                      </div>

                      <button
                        type="button"
                        disabled={mutating || !assignUserId}
                        data-v1-assign-submit="true"
                        onClick={() => void handleAssignMember()}
                        className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)] disabled:opacity-50"
                      >
                        {messages.jobs.assignButton}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Deliverables Tab */}
          {!isCreateMode && drawerTab === "deliverables" && activeJob && (
            <div className="space-y-4">
              {detailData && detailData.contents.length > 0 ? (
                <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-control)] border border-[var(--v1-border)]">
                  {detailData.contents.map((c) => (
                    <li
                      key={c.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm"
                    >
                      <div className="min-w-0">
                        <p className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                          {c.code}
                        </p>
                        <p className="truncate font-medium text-[var(--v1-text)]">
                          {c.title}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <V1StatusBadge status={c.status} messages={messages} />
                        <Link
                          href={`${buildWorkspacePath(locale, workspace.id, "planner")}?detail=${encodeURIComponent(c.id)}`}
                          className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                        >
                          {messages.jobs.deliverablesOpenContent}
                        </Link>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-[var(--v1-text-muted)]">
                  {messages.jobs.deliverablesEmpty}
                </p>
              )}

              {canDecideOrAssign &&
                (activeJob.status === "accepted" ? (
                  <div className="space-y-3 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3">
                    <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                      {messages.jobs.deliverablesCreateHeading}
                    </h3>
                    <p className="text-xs text-[var(--v1-text-muted)]">
                      {messages.jobs.deliverablesInheritNote}
                    </p>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor={delivCountInputId}
                          className="block text-xs font-medium text-[var(--v1-text)]"
                        >
                          {messages.jobs.deliverablesCountLabel}
                        </label>
                        <input
                          id={delivCountInputId}
                          type="number"
                          min={1}
                          max={20}
                          value={delivCount}
                          onChange={(e) => setDelivCount(e.target.value)}
                          className="v1-input v1-tabular mt-1 w-full"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor={delivTemplateInputId}
                          className="block text-xs font-medium text-[var(--v1-text)]"
                        >
                          {messages.jobs.deliverablesTemplateLabel}
                        </label>
                        <select
                          id={delivTemplateInputId}
                          value={delivTemplateId}
                          onChange={(e) => setDelivTemplateId(e.target.value)}
                          className="v1-select mt-1 w-full"
                        >
                          <option value="">{messages.app.none}</option>
                          {availableContentTemplates.map((tpl) => (
                            <option key={tpl.id} value={tpl.id}>
                              {tpl.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {workspace.kind === "team" && activeAssignments.length > 0 && (
                      <div>
                        <label
                          htmlFor={delivAssigneeInputId}
                          className="block text-xs font-medium text-[var(--v1-text)]"
                        >
                          {messages.jobs.deliverablesAssigneeLabel}
                        </label>
                        <select
                          id={delivAssigneeInputId}
                          value={delivAssigneeId}
                          onChange={(e) => setDelivAssigneeId(e.target.value)}
                          className="v1-select mt-1 w-full"
                        >
                          <option value="">{messages.app.none}</option>
                          {activeAssignments.map((a) => (
                            <option key={a.userId} value={a.userId}>
                              {a.displayName}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div>
                      <label
                        htmlFor={delivPrefixInputId}
                        className="block text-xs font-medium text-[var(--v1-text)]"
                      >
                        {messages.jobs.deliverablesPrefixLabel}
                      </label>
                      <input
                        id={delivPrefixInputId}
                        type="text"
                        value={delivPrefix}
                        onChange={(e) => setDelivPrefix(e.target.value)}
                        className="v1-input mt-1 w-full"
                      />
                    </div>

                    <button
                      type="button"
                      disabled={mutating}
                      data-v1-deliverables-create="true"
                      onClick={() => void handleCreateDeliverables()}
                      className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)] disabled:opacity-50"
                    >
                      {messages.jobs.deliverablesCreateButton}
                    </button>
                  </div>
                ) : (
                  <p className="text-sm text-[var(--v1-text-muted)]">
                    {messages.jobs.deliverablesNeedAccepted}
                  </p>
                ))}
            </div>
          )}
        </div>
      </V1DetailDrawer>
    </section>
  );
}
