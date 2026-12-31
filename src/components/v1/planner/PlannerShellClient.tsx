"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ContentDetailDrawer } from "@/components/v1/planner/ContentDetailDrawer";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import {
  isWorkspaceAccessLossStatus,
  stripDetailParamFromHistory,
} from "@/lib/v1/shell/workspace-cache";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import { V1PaginationBar } from "@/components/v1/ui/V1PaginationBar";
import { V1InlineTableSkeleton } from "@/components/v1/ui/V1Skeleton";
import type { ContentItemDto } from "@/lib/v1/dal/dto";
import { V1_PLATFORMS } from "@/lib/v1/dal/constants";
import {
  CONTENT_FORMATS,
  CONTENT_GOALS,
  CONTENT_STATUSES,
  getBangkokDateOnly,
  KOL_EDITABLE_CONTENT_STATUSES,
} from "@/lib/v1/dal/validation";
import type {
  SavedViewDto,
  TemplateDto,
} from "@/lib/v1/dal/views-templates";
import type { ContentPillarDto } from "@/lib/v1/dal/workspace-settings";
import {
  getCompactMilestoneSummary,
  type MilestoneStageKey,
} from "@/lib/v1/ui/dates";
import {
  DEFAULT_UI_PAGE_SIZE,
  parseUiPageSize,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";

type PlannerViewMode = "table" | "card" | "kanban";

interface PlannerInitialFilters {
  view: PlannerViewMode;
  q: string;
  status: string;
  platform: string;
  pillarId: string;
  format: string;
  goal: string;
  archived: "active" | "archived" | "all";
  sortKey: string;
  detail: string | null;
}

interface PlannerShellClientProps {
  initialItems: ContentItemDto[];
  initialTotalCount: number;
  initialPage: number;
  initialTotalPages: number;
  initialPageSize?: UiPageSize;
  initialFilters?: PlannerInitialFilters;
  initialDeepLinkItem?: ContentItemDto | null;
  pillars: ContentPillarDto[];
  initialSavedViews: SavedViewDto[];
  initialTemplates: TemplateDto[];
  loadError: { code: string; requestId: string } | null;
}

export function PlannerShellClient({
  initialItems,
  initialTotalCount,
  initialPage,
  initialTotalPages,
  initialPageSize = DEFAULT_UI_PAGE_SIZE,
  initialFilters,
  initialDeepLinkItem = null,
  pillars,
  initialSavedViews,
  initialTemplates,
  loadError,
}: PlannerShellClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const {
    locale,
    messages,
    workspace,
    role,
    favourites,
    readWorkspaceCache,
    writeWorkspaceCache,
    invalidateWorkspaceCache,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();

  const isReadOnly = role === "viewer";
  const isKol = role === "kol";
  const canCreate = role === "owner" || role === "manager" || role === "secretary";
  const canManageShared = role === "owner" || role === "manager";

  const [availablePillars, setAvailablePillars] = useState(pillars);
  const [availableTemplates, setAvailableTemplates] =
    useState(initialTemplates);
  const [items, setItems] = useState<ContentItemDto[]>(initialItems);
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

  const [viewMode, setViewMode] = useState<PlannerViewMode>(() => {
    if (initialFilters) return initialFilters.view;
    const raw = searchParams?.get("view");
    return raw === "card" || raw === "kanban" || raw === "table" ? raw : "table";
  });
  const [search, setSearch] = useState(
    initialFilters?.q ?? searchParams?.get("q") ?? ""
  );
  const [statusFilter, setStatusFilter] = useState(
    initialFilters?.status ?? searchParams?.get("status") ?? ""
  );
  const [platformFilter, setPlatformFilter] = useState(
    initialFilters?.platform ?? searchParams?.get("platform") ?? ""
  );
  const [pillarFilter, setPillarFilter] = useState(
    initialFilters?.pillarId ?? searchParams?.get("pillarId") ?? ""
  );
  const [formatFilter, setFormatFilter] = useState(
    initialFilters?.format ?? searchParams?.get("format") ?? ""
  );
  const [goalFilter, setGoalFilter] = useState(
    initialFilters?.goal ?? searchParams?.get("goal") ?? ""
  );
  const [archivedFilter, setArchivedFilter] = useState<
    "active" | "archived" | "all"
  >(
    initialFilters?.archived ??
      ((searchParams?.get("archived") as "active" | "archived" | "all") ||
        "active")
  );
  const [sortKey, setSortKey] = useState(
    initialFilters?.sortKey ?? (searchParams?.get("sort") || "created_at:desc")
  );

  const [savedViews, setSavedViews] = useState<SavedViewDto[]>(initialSavedViews);
  const [activeViewId, setActiveViewId] = useState<string>("");
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [newViewName, setNewViewName] = useState("");
  const [newViewVisibility, setNewViewVisibility] = useState<"private" | "workspace">(
    "private"
  );
  const [applyingTemplate, setApplyingTemplate] = useState(false);

  const [favContentIds, setFavContentIds] = useState<Set<string>>(
    () =>
      new Set(
        favourites
          .filter((f) => f.targetType === "content")
          .map((f) => f.targetId)
      )
  );

  const urlDetailParam =
    searchParams?.get("detail") ?? searchParams?.get("item") ?? null;
  const initialDetailKey =
    initialFilters !== undefined ? initialFilters.detail : urlDetailParam;
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(
    initialDetailKey
  );
  const [deepLinkItem, setDeepLinkItem] = useState<ContentItemDto | null>(
    initialDeepLinkItem
  );
  const lastSyncedUrlDetailRef = useRef<string | null>(urlDetailParam);
  const returnFocusElRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const accessLostRef = useRef(false);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const didMountFiltersRef = useRef(false);
  const didMountUrlOnlyRef = useRef(false);

  const resetLocalPlannerState = useCallback(() => {
    accessLostRef.current = true;
    abortRef.current?.abort();
    setItems([]);
    setTotalCount(0);
    setPage(1);
    setTotalPages(1);
    setAvailablePillars([]);
    setAvailableTemplates([]);
    setSavedViews([]);
    setActiveViewId("");
    setSaveViewOpen(false);
    setNewViewName("");
    setFavContentIds(new Set());
    setSearch("");
    setStatusFilter("");
    setPlatformFilter("");
    setPillarFilter("");
    setFormatFilter("");
    setGoalFilter("");
    setArchivedFilter("active");
    setActiveDetailKey(null);
    setDeepLinkItem(null);
  }, []);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    resetLocalPlannerState();
  }, [workspaceClearedEpoch, resetLocalPlannerState]);

  const pillarNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of availablePillars) {
      map.set(p.id, locale === "th" ? p.nameTh : p.nameEn);
    }
    return map;
  }, [availablePillars, locale]);

  const fetchItems = useCallback(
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
      if (platformFilter) qs.set("platform", platformFilter);
      if (pillarFilter) qs.set("pillarId", pillarFilter);
      if (formatFilter) qs.set("format", formatFilter);
      if (goalFilter) qs.set("goal", goalFilter);
      if (archivedFilter !== "active") qs.set("archived", archivedFilter);
      if (sortField) qs.set("sortField", sortField);
      if (sortDirection) qs.set("sortDirection", sortDirection);
      qs.set("page", String(targetPage));
      qs.set("limit", String(targetLimit));

      const cacheKey = `planner:${qs.toString()}`;
      const cached = !opts?.silent
        ? readWorkspaceCache<{
            items?: ContentItemDto[];
            totalCount?: number;
            page?: number;
            totalPages?: number;
          }>(cacheKey)
        : null;
      if (cached?.items) {
        setItems(cached.items);
        setTotalCount(cached.totalCount ?? cached.items.length);
        setPage(cached.page ?? targetPage);
        setTotalPages(cached.totalPages ?? 1);
      } else if (!opts?.silent) {
        setLoading(true);
      }
      setFetchError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: ContentItemDto[];
          totalCount?: number;
          page?: number;
          totalPages?: number;
          code?: string;
          requestId?: string;
        } | null;

        if (isWorkspaceAccessLossStatus(res.status)) {
          resetLocalPlannerState();
          clearWorkspaceClientState();
          setFetchError({
            code:
              data?.code ??
              (res.status === 401
                ? "UNAUTHORIZED"
                : res.status === 403
                  ? "FORBIDDEN"
                  : "NOT_FOUND"),
            requestId: data?.requestId ?? "-",
          });
          stripDetailParamFromHistory();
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
      platformFilter,
      pillarFilter,
      formatFilter,
      goalFilter,
      archivedFilter,
      readWorkspaceCache,
      writeWorkspaceCache,
      clearWorkspaceClientState,
      resetLocalPlannerState,
    ]
  );

  const buildPlannerUrl = useCallback(
    (overrides?: {
      targetPage?: number;
      targetLimit?: UiPageSize;
      detailKey?: string | null;
    }) => {
      const nextParams = new URLSearchParams();
      const targetPage = overrides?.targetPage ?? page;
      const targetLimit = overrides?.targetLimit ?? pageSize;
      const targetDetail =
        overrides && "detailKey" in overrides
          ? overrides.detailKey
          : activeDetailKey;
      if (viewMode !== "table") nextParams.set("view", viewMode);
      if (search.trim()) nextParams.set("q", search.trim());
      if (statusFilter) nextParams.set("status", statusFilter);
      if (platformFilter) nextParams.set("platform", platformFilter);
      if (pillarFilter) nextParams.set("pillarId", pillarFilter);
      if (formatFilter) nextParams.set("format", formatFilter);
      if (goalFilter) nextParams.set("goal", goalFilter);
      if (archivedFilter !== "active") nextParams.set("archived", archivedFilter);
      if (sortKey !== "created_at:desc") nextParams.set("sort", sortKey);
      if (targetPage > 1) nextParams.set("page", String(targetPage));
      if (targetLimit !== DEFAULT_UI_PAGE_SIZE) {
        nextParams.set("limit", String(targetLimit));
      }
      if (targetDetail) nextParams.set("detail", targetDetail);
      const qStr = nextParams.toString();
      return qStr ? `${pathname}?${qStr}` : pathname;
    },
    [
      pathname,
      viewMode,
      search,
      statusFilter,
      platformFilter,
      pillarFilter,
      formatFilter,
      goalFilter,
      archivedFilter,
      sortKey,
      page,
      pageSize,
      activeDetailKey,
    ]
  );

  // Sync URL and fetch only when filters/sort/page actually change after SSR mount.
  useEffect(() => {
    if (!didMountFiltersRef.current) {
      didMountFiltersRef.current = true;
      return;
    }
    if (accessLostRef.current) {
      return;
    }
    const timer = window.setTimeout(() => {
      lastSyncedUrlDetailRef.current = activeDetailKey;
      router.replace(buildPlannerUrl(), { scroll: false });
      void fetchItems();
    }, 150);

    return () => window.clearTimeout(timer);
    // Intentionally excludes viewMode/activeDetailKey so toggling view or drawer does not refetch list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    search,
    statusFilter,
    platformFilter,
    pillarFilter,
    formatFilter,
    goalFilter,
    archivedFilter,
    sortKey,
    page,
    pageSize,
  ]);

  // Sync URL when viewMode or activeDetailKey changes without refetching list.
  useEffect(() => {
    if (!didMountUrlOnlyRef.current) {
      didMountUrlOnlyRef.current = true;
      return;
    }
    if (accessLostRef.current) {
      return;
    }
    lastSyncedUrlDetailRef.current = activeDetailKey;
    router.replace(buildPlannerUrl(), { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, activeDetailKey]);

  // Sync external URL navigation (e.g., CommandPalette deep link or browser back/forward).
  useEffect(() => {
    if (accessLostRef.current) {
      lastSyncedUrlDetailRef.current = urlDetailParam;
      return;
    }
    if (urlDetailParam !== lastSyncedUrlDetailRef.current) {
      lastSyncedUrlDetailRef.current = urlDetailParam;
      setActiveDetailKey(urlDetailParam);
    }
  }, [urlDetailParam]);

  const handleAccessOrResourceLoss = useCallback(
    (status: number, code?: string, requestId?: string | null) => {
      resetLocalPlannerState();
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
    [resetLocalPlannerState, clearWorkspaceClientState]
  );

  // Client-side deep-link loader when target item is outside the current page.
  useEffect(() => {
    if (!activeDetailKey || activeDetailKey === "new") {
      return;
    }
    if (items.some((i) => i.id === activeDetailKey)) {
      return;
    }
    if (deepLinkItem?.id === activeDetailKey) {
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(activeDetailKey)}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          item?: ContentItemDto;
          code?: string;
          requestId?: string;
        } | null;
        if (cancelled) return;
        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (res.ok && data?.ok && data.item) {
          setDeepLinkItem(data.item);
        } else {
          setDeepLinkItem(null);
          setActiveDetailKey(null);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        if (!cancelled) {
          setDeepLinkItem(null);
          setActiveDetailKey(null);
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeDetailKey, items, deepLinkItem?.id, workspace.id, handleAccessOrResourceLoss]);

  const openDrawer = (key: string, triggerEl?: HTMLElement | null) => {
    if (triggerEl) {
      returnFocusElRef.current = triggerEl;
    }
    setActiveDetailKey(key);
  };

  const closeDrawer = () => {
    setActiveDetailKey(null);
    setDeepLinkItem(null);
  };

  const activeItem = useMemo(() => {
    if (!activeDetailKey || activeDetailKey === "new") {
      return null;
    }
    return (
      items.find((i) => i.id === activeDetailKey) ??
      (deepLinkItem?.id === activeDetailKey ? deepLinkItem : null)
    );
  }, [activeDetailKey, items, deepLinkItem]);

  const hasFilters = Boolean(
    search.trim() ||
      statusFilter ||
      platformFilter ||
      pillarFilter ||
      formatFilter ||
      goalFilter ||
      archivedFilter !== "active"
  );

  const clearAllFilters = () => {
    setSearch("");
    setStatusFilter("");
    setPlatformFilter("");
    setPillarFilter("");
    setFormatFilter("");
    setGoalFilter("");
    setArchivedFilter("active");
    setSortKey("created_at:desc");
    setActiveViewId("");
    setPage(1);
  };

  // Optimistic Kanban stage move with rollback + refetch on 409/403 (§7.2).
  const handleStageMove = async (item: ContentItemDto, nextStatus: string) => {
    if (isReadOnly || item.status === nextStatus) {
      return;
    }
    const prevItems = items;
    setItems((curr) =>
      curr.map((it) => (it.id === item.id ? { ...it, status: nextStatus } : it))
    );
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(item.id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            expectedVersion: item.version,
            status: nextStatus,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        item?: ContentItemDto;
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (!res.ok || !data?.item) {
        setItems(prevItems);
        setFetchError({
          code: data?.code ?? "CONFLICT",
          requestId: data?.requestId ?? "-",
        });
        void fetchItems({ silent: true });
        return;
      }
      setItems((curr) =>
        curr.map((it) => (it.id === item.id ? data.item! : it))
      );
      invalidateWorkspaceCache("planner:");
      invalidateWorkspaceCache("calendar:");
      invalidateWorkspaceCache("summary:");
    } catch {
      setItems(prevItems);
      void fetchItems({ silent: true });
    }
  };

  const applySavedView = (viewId: string) => {
    setActiveViewId(viewId);
    if (!viewId) {
      clearAllFilters();
      return;
    }
    const view = savedViews.find((v) => v.id === viewId);
    if (!view) {
      return;
    }
    if (
      view.viewType === "table" ||
      view.viewType === "card" ||
      view.viewType === "kanban"
    ) {
      setViewMode(view.viewType);
    }
    setSearch(view.config.search ?? "");
    setStatusFilter(view.config.status ?? "");
    setPlatformFilter(view.config.platform ?? "");
    setPillarFilter(view.config.pillarId ?? "");
    setFormatFilter(view.config.format ?? "");
    setGoalFilter(view.config.goal ?? "");
    setArchivedFilter(view.config.archived ?? "active");
    if (view.config.sortField) {
      setSortKey(
        `${view.config.sortField}:${view.config.sortDirection ?? "desc"}`
      );
    }
    setPage(1);
  };

  const handleSaveCurrentView = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newViewName.trim();
    if (!name) {
      return;
    }
    const [sortField, sortDirection] = sortKey.split(":");
    const config: Record<string, unknown> = {};
    if (search.trim()) config.search = search.trim();
    if (statusFilter) config.status = statusFilter;
    if (platformFilter) config.platform = platformFilter;
    if (pillarFilter) config.pillarId = pillarFilter;
    if (formatFilter) config.format = formatFilter;
    if (goalFilter) config.goal = goalFilter;
    if (archivedFilter !== "active") config.archived = archivedFilter;
    if (sortField) config.sortField = sortField;
    if (sortDirection) config.sortDirection = sortDirection;

    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/saved-views`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          moduleKey: "planner",
          visibility: canManageShared ? newViewVisibility : "private",
          name,
          viewType: viewMode,
          config,
        }),
      }
    );
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      view?: SavedViewDto;
      code?: string;
      requestId?: string;
    } | null;
    if (isWorkspaceAccessLossStatus(res.status)) {
      handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
      return;
    }
    if (res.ok && data?.view) {
      setSavedViews((prev) => [...prev, data.view!]);
      setActiveViewId(data.view.id);
      setNewViewName("");
      setSaveViewOpen(false);
    }
  };

  const handleApplyTemplate = async (templateId: string) => {
    if (!templateId || applyingTemplate || !canCreate) {
      return;
    }
    setApplyingTemplate(true);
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
        item?: ContentItemDto;
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }
      if (res.ok && data?.item) {
        await fetchItems({ targetPage: 1 });
        setActiveDetailKey(data.item.id);
      }
    } finally {
      setApplyingTemplate(false);
    }
  };

  const handleToggleFavourite = async (contentId: string) => {
    const pinned = favContentIds.has(contentId);
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/favourites`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: pinned ? "remove" : "add",
          targetType: "content",
          targetId: contentId,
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
      setFavContentIds((prev) => {
        const next = new Set(prev);
        if (pinned) next.delete(contentId);
        else next.add(contentId);
        return next;
      });
      router.refresh();
    }
  };

  const statusMap = messages.status as Record<string, string>;
  const platformMap = messages.platforms as Record<string, string>;
  const formatMap = messages.formats as Record<string, string>;
  const goalMap = messages.goals as Record<string, string>;
  const moveStages = isKol ? KOL_EDITABLE_CONTENT_STATUSES : CONTENT_STATUSES;
  const [todayBangkok] = useState(() => getBangkokDateOnly(Date.now()));
  const milestoneStageLabels = useMemo<Record<MilestoneStageKey, string>>(
    () => ({
      accepted: messages.calendar.kindAccepted,
      shoot: messages.calendar.kindShoot,
      edit: messages.calendar.kindEdit,
      publish: messages.calendar.kindPublish,
    }),
    [messages.calendar]
  );

  const renderMilestoneText = (item: ContentItemDto): string => {
    const next = getCompactMilestoneSummary(
      {
        acceptedDate: item.acceptedDate,
        shootDate: item.shootDate,
        editDate: item.editDate,
        publishDate: item.publishDate,
      },
      todayBangkok
    );
    if (!next) return "-";
    return `${milestoneStageLabels[next.stage]} ${next.date}`;
  };

  return (
    <div className="space-y-4" data-v1-page="planner">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
            {messages.planner.title}
          </h1>
          <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
            {totalCount} {messages.planner.countLabel}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isReadOnly && (
            <span className="inline-flex min-h-[36px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text-muted)]">
              {messages.app.readOnly}
            </span>
          )}

          <div
            role="group"
            aria-label={messages.views.savedViews}
            className="inline-flex rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] p-0.5"
          >
            {(["table", "card", "kanban"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={viewMode === mode}
                data-v1-view-mode={mode}
                onClick={() => setViewMode(mode)}
                className={`inline-flex min-h-[44px] items-center rounded-[6px] px-3 text-xs font-medium transition-colors ${
                  viewMode === mode
                    ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                    : "text-[var(--v1-text-muted)] hover:text-[var(--v1-text)]"
                }`}
              >
                {messages.views[mode]}
              </button>
            ))}
          </div>

          {canCreate && availableTemplates.length > 0 && (
            <select
              aria-label={messages.views.applyTemplate}
              disabled={applyingTemplate}
              value=""
              data-v1-apply-template-select="true"
              onChange={(e) => void handleApplyTemplate(e.target.value)}
              className="v1-select"
            >
              <option value="">{messages.views.applyTemplate}</option>
              {availableTemplates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}
                </option>
              ))}
            </select>
          )}

          {canCreate && (
            <button
              type="button"
              data-v1-open-draft-button="true"
              onClick={(e) => openDrawer("new", e.currentTarget)}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] transition-colors hover:bg-[var(--v1-accent-hover)]"
            >
              {messages.planner.openDraftButton}
            </button>
          )}
        </div>
      </div>

      {/* Filters, Sort, and Saved Views bar */}
      <div className="space-y-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3 shadow-[var(--v1-shadow-card)]">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6">
          <input
            type="search"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder={messages.planner.searchPlaceholder}
            aria-label={messages.app.search}
            data-v1-planner-search="true"
            className="v1-input w-full min-w-0 sm:col-span-2"
          />

          <select
            aria-label={messages.planner.filterStatus}
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.planner.filterStatus}: {messages.app.all}
            </option>
            {CONTENT_STATUSES.map((st) => (
              <option key={st} value={st}>
                {statusMap[st] ?? st}
              </option>
            ))}
          </select>

          <select
            aria-label={messages.planner.filterPlatform}
            value={platformFilter}
            onChange={(e) => {
              setPlatformFilter(e.target.value);
              setPage(1);
            }}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.planner.filterPlatform}: {messages.app.all}
            </option>
            {V1_PLATFORMS.map((pl) => (
              <option key={pl} value={pl}>
                {platformMap[pl] ?? pl}
              </option>
            ))}
          </select>

          <select
            aria-label={messages.planner.filterPillar}
            value={pillarFilter}
            onChange={(e) => {
              setPillarFilter(e.target.value);
              setPage(1);
            }}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.planner.filterPillar}: {messages.app.all}
            </option>
            {availablePillars.map((p) => (
              <option key={p.id} value={p.id}>
                {locale === "th" ? p.nameTh : p.nameEn}
              </option>
            ))}
          </select>

          <select
            aria-label={messages.planner.sortBy}
            value={sortKey}
            onChange={(e) => {
              setSortKey(e.target.value);
              setPage(1);
            }}
            className="v1-select w-full min-w-0"
          >
            <option value="created_at:desc">{messages.planner.sortCreatedDesc}</option>
            <option value="publish_date:asc">{messages.planner.sortPublishAsc}</option>
            <option value="title:asc">{messages.planner.sortTitleAsc}</option>
            <option value="code:desc">{messages.planner.sortCodeDesc}</option>
          </select>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6">
          <select
            aria-label={messages.planner.filterFormat}
            value={formatFilter}
            onChange={(e) => {
              setFormatFilter(e.target.value);
              setPage(1);
            }}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.planner.filterFormat}: {messages.app.all}
            </option>
            {CONTENT_FORMATS.map((f) => (
              <option key={f} value={f}>
                {formatMap[f] ?? f}
              </option>
            ))}
          </select>

          <select
            aria-label={messages.planner.filterGoal}
            value={goalFilter}
            onChange={(e) => {
              setGoalFilter(e.target.value);
              setPage(1);
            }}
            className="v1-select w-full min-w-0"
          >
            <option value="">
              {messages.planner.filterGoal}: {messages.app.all}
            </option>
            {CONTENT_GOALS.map((g) => (
              <option key={g} value={g}>
                {goalMap[g] ?? g}
              </option>
            ))}
          </select>

          <select
            aria-label={messages.planner.filterArchived}
            value={archivedFilter}
            onChange={(e) => {
              setArchivedFilter(
                e.target.value as "active" | "archived" | "all"
              );
              setPage(1);
            }}
            className="v1-select w-full min-w-0"
          >
            <option value="active">{messages.planner.archivedActive}</option>
            <option value="archived">{messages.planner.archivedOnly}</option>
            <option value="all">{messages.planner.archivedAll}</option>
          </select>

          <select
            aria-label={messages.views.savedViews}
            value={activeViewId}
            data-v1-saved-view-select="true"
            onChange={(e) => applySavedView(e.target.value)}
            className="v1-select w-full min-w-0"
          >
            <option value="">{messages.views.defaultView}</option>
            {savedViews.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name} (
                {v.visibility === "workspace"
                  ? messages.views.workspaceView
                  : messages.views.privateView}
                )
              </option>
            ))}
          </select>

          <button
            type="button"
            data-v1-save-view-trigger="true"
            onClick={() => setSaveViewOpen((prev) => !prev)}
            className="inline-flex min-h-[44px] w-full min-w-0 cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            {messages.views.saveView}
          </button>

          {hasFilters && (
            <button
              type="button"
              onClick={clearAllFilters}
              className="inline-flex min-h-[44px] w-full min-w-0 cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text-muted)] hover:text-[var(--v1-text)]"
            >
              {messages.app.clearFilters}
            </button>
          )}
        </div>

        {saveViewOpen && (
          <form
            onSubmit={handleSaveCurrentView}
            className="flex flex-wrap items-center gap-2 border-t border-[var(--v1-border)] pt-2"
          >
            <input
              type="text"
              required
              value={newViewName}
              onChange={(e) => setNewViewName(e.target.value)}
              placeholder={messages.views.viewNamePlaceholder}
              data-v1-save-view-name="true"
              className="v1-input min-w-[180px] flex-1"
            />
            {canManageShared && (
              <select
                value={newViewVisibility}
                onChange={(e) =>
                  setNewViewVisibility(
                    e.target.value as "private" | "workspace"
                  )
                }
                className="v1-select"
              >
                <option value="private">{messages.views.privateView}</option>
                <option value="workspace">{messages.views.workspaceView}</option>
              </select>
            )}
            <button
              type="submit"
              data-v1-save-view-submit="true"
              className="inline-flex min-h-[44px] cursor-pointer items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
            >
              {messages.app.save}
            </button>
          </form>
        )}
      </div>

      {fetchError && (
        <section
          role="alert"
          className="rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-4 text-[var(--v1-danger)]"
        >
          <p className="text-sm font-semibold">{messages.planner.loadError}</p>
          <p className="mt-1 font-mono text-xs">
            {messages.app.requestRef}: {fetchError.requestId} ({fetchError.code})
          </p>
          <button
            type="button"
            onClick={() => void fetchItems()}
            className="mt-3 inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-surface)] px-4 text-sm font-semibold text-[var(--v1-text)]"
          >
            {messages.app.retry}
          </button>
        </section>
      )}

      {loading && (
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
          <V1InlineTableSkeleton label={messages.app.loading} rows={5} />
        </div>
      )}

      {!loading && items.length === 0 ? (
        <section
          data-v1-planner-empty="true"
          className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]"
        >
          <p className="text-base font-medium text-[var(--v1-text)]">
            {hasFilters
              ? messages.planner.emptyFiltered
              : messages.planner.emptyTitle}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            {hasFilters && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-4 text-sm font-semibold text-[var(--v1-text)]"
              >
                {messages.app.clearFilters}
              </button>
            )}
            {canCreate && !hasFilters && (
              <button
                type="button"
                onClick={(e) => openDrawer("new", e.currentTarget)}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
              >
                {messages.planner.emptyAction}
              </button>
            )}
          </div>
        </section>
      ) : viewMode === "kanban" ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {CONTENT_STATUSES.map((colStatus) => {
            const colItems = items.filter((it) => it.status === colStatus);
            return (
              <section
                key={colStatus}
                className="flex flex-col gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <V1StatusBadge status={colStatus} messages={messages} />
                  <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                    {colItems.length}
                  </span>
                </div>
                <div className="space-y-2">
                  {colItems.map((item) => (
                    <article
                      key={item.id}
                      className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3"
                    >
                      <p className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                        {item.code}
                      </p>
                      <button
                        type="button"
                        onClick={(e) => openDrawer(item.id, e.currentTarget)}
                        className="mt-1 block w-full text-left text-sm font-semibold text-[var(--v1-text)] underline-offset-4 hover:underline"
                      >
                        {item.title}
                      </button>
                      {renderMilestoneText(item) !== "-" && (
                        <p className="v1-tabular mt-1 text-xs text-[var(--v1-text-muted)]">
                          {renderMilestoneText(item)}
                        </p>
                      )}
                      {!isReadOnly && (
                        <select
                          aria-label={`${messages.planner.moveStageLabel}: ${item.title}`}
                          value={item.status}
                          onChange={(e) =>
                            void handleStageMove(item, e.target.value)
                          }
                          className="v1-select mt-2 w-full"
                        >
                          {moveStages.map((st) => (
                            <option key={st} value={st}>
                              {statusMap[st] ?? st}
                            </option>
                          ))}
                        </select>
                      )}
                    </article>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <>
          {viewMode === "table" && (
            <div className="hidden overflow-x-auto rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)] md:block">
              <table className="w-full border-collapse text-left text-sm leading-5">
                <thead className="sticky top-0 z-10 border-b border-[var(--v1-border)] bg-[var(--v1-surface)] text-[var(--v1-text-muted)]">
                  <tr className="h-11">
                    <th scope="col" className="px-4 font-semibold">
                      {messages.planner.colCode}
                    </th>
                    <th scope="col" className="px-4 font-semibold">
                      {messages.planner.colTitle}
                    </th>
                    <th scope="col" className="px-4 font-semibold">
                      {messages.planner.colStatus}
                    </th>
                    <th scope="col" className="px-4 font-semibold">
                      {messages.planner.colPlatforms}
                    </th>
                    <th scope="col" className="px-4 font-semibold">
                      {messages.planner.colPillar}
                    </th>
                    <th scope="col" className="px-4 font-semibold">
                      {messages.planner.colNextDate}
                    </th>
                    <th scope="col" className="px-4 text-right font-semibold">
                      {messages.planner.colAction}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--v1-border)]">
                  {items.map((item) => (
                    <tr
                      key={item.id}
                      className="min-h-[44px] transition-colors hover:bg-[var(--v1-hover-surface)]"
                    >
                      <td className="v1-tabular px-4 py-3 font-mono text-xs text-[var(--v1-text-muted)]">
                        {item.code}
                      </td>
                      <td className="px-4 py-3 font-medium text-[var(--v1-text)]">
                        {item.title}
                      </td>
                      <td className="px-4 py-3">
                        <V1StatusBadge status={item.status} messages={messages} />
                      </td>
                      <td className="px-4 py-3 text-xs text-[var(--v1-text-muted)]">
                        {item.platforms
                          .map((p) => platformMap[p] ?? p)
                          .join(", ") || "-"}
                      </td>
                      <td className="px-4 py-3 text-xs text-[var(--v1-text-muted)]">
                        {(item.pillarId && pillarNameMap.get(item.pillarId)) || "-"}
                      </td>
                      <td className="v1-tabular px-4 py-3 whitespace-nowrap text-[var(--v1-text-muted)]">
                        {renderMilestoneText(item)}
                      </td>
                      <td className="px-4 py-2 text-right">
                        <button
                          type="button"
                          data-v1-row-open={item.id}
                          onClick={(e) => openDrawer(item.id, e.currentTarget)}
                          className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-active-pill)]"
                        >
                          {messages.planner.viewAction}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Card view (always on <768px mobile, and on desktop when Card mode selected) */}
          <div
            className={
              viewMode === "card"
                ? "grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
                : "space-y-3 md:hidden"
            }
          >
            {items.map((item) => (
              <article
                key={item.id}
                className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                      {item.code}
                    </p>
                    <h2 className="mt-0.5 text-base font-semibold text-[var(--v1-text)]">
                      {item.title}
                    </h2>
                  </div>
                  <V1StatusBadge status={item.status} messages={messages} />
                </div>
                <div className="mt-3 flex items-center justify-between gap-2">
                  <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
                    {renderMilestoneText(item)}
                  </span>
                  <button
                    type="button"
                    data-v1-card-open={item.id}
                    onClick={(e) => openDrawer(item.id, e.currentTarget)}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-4 text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.planner.viewAction}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      <V1PaginationBar
        page={page}
        totalPages={totalPages}
        pageSize={pageSize}
        totalCount={totalCount}
        loading={loading}
        messages={messages}
        onPageChange={(nextPage) => setPage(nextPage)}
        onPageSizeChange={(nextSize) => {
          setPageSize(nextSize);
          setPage(1);
        }}
      />

      <ContentDetailDrawer
        open={
          activeDetailKey !== null &&
          (activeDetailKey === "new" || activeItem !== null)
        }
        draftKey={activeDetailKey}
        item={activeItem}
        pillars={availablePillars}
        isFavourited={activeItem ? favContentIds.has(activeItem.id) : false}
        onToggleFavourite={handleToggleFavourite}
        onClose={closeDrawer}
        onAccessDenied={(code, requestId) => {
          handleAccessOrResourceLoss(403, code, requestId);
        }}
        onSaved={(saved, mode) => {
          invalidateWorkspaceCache("planner:");
          invalidateWorkspaceCache("calendar:");
          invalidateWorkspaceCache("ideas:");
          invalidateWorkspaceCache("summary:");
          if (mode === "archived") {
            setDeepLinkItem(null);
            setActiveDetailKey(null);
            void fetchItems({ silent: true });
          } else if (mode === "duplicated" || mode === "created") {
            setDeepLinkItem(saved);
            setActiveDetailKey(saved.id);
            void fetchItems({ targetPage: 1, silent: true });
          } else {
            setDeepLinkItem(null);
            setActiveDetailKey(null);
            void fetchItems({ silent: true });
          }
        }}
        returnFocusToRef={returnFocusElRef}
      />
    </div>
  );
}
