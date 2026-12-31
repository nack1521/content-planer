"use client";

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
import { V1InlineTableSkeleton } from "@/components/v1/ui/V1Skeleton";
import {
  DEFAULT_UI_PAGE_SIZE,
  parseUiPageSize,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";
import { ITEM_STATUSES, type ItemStatus } from "@/lib/v1/dal/constants";
import type { ScopedItemDto } from "@/lib/v1/dal/items";
import type { WorkspaceMemberItemDto } from "@/lib/v1/dal/workspace-settings";

type ItemsViewMode = "table" | "card";

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

interface ItemsInitialFilters {
  view: ItemsViewMode;
  q: string;
  status: string;
  archived: "active" | "archived" | "all";
  sortKey: string;
  detail: string | null;
}

interface ItemsWorkspaceClientProps {
  initialItems: ScopedItemDto[];
  initialTotalCount: number;
  initialPage: number;
  initialTotalPages: number;
  initialPageSize?: UiPageSize;
  initialQuota: { usedBytes: number; limitBytes: number };
  initialFilters: ItemsInitialFilters;
  initialDeepLinkItem: ScopedItemDto | null;
  members: WorkspaceMemberItemDto[];
  loadError: { code: string; requestId: string } | null;
}

interface ItemFormState {
  name: string;
  brand: string;
  productUrl: string;
  status: ItemStatus;
  ownerUserId: string;
  hashtagsText: string;
}

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib < 0.01 && bytes > 0) {
    return "0.01 MiB";
  }
  return `${mib.toFixed(mib >= 10 ? 1 : 2)} MiB`;
}

function buildItemBaseline(item: ScopedItemDto | null): ItemFormState {
  if (!item) {
    return {
      name: "",
      brand: "",
      productUrl: "",
      status: "available",
      ownerUserId: "",
      hashtagsText: "",
    };
  }
  return {
    name: item.name,
    brand: item.brand ?? "",
    productUrl: item.productUrl ?? "",
    status: item.status,
    ownerUserId: item.ownerUserId ?? "",
    hashtagsText: item.hashtags.join(" "),
  };
}

export function ItemsWorkspaceClient({
  initialItems,
  initialTotalCount,
  initialPage,
  initialTotalPages,
  initialPageSize = DEFAULT_UI_PAGE_SIZE,
  initialQuota,
  initialFilters,
  initialDeepLinkItem,
  members,
  loadError,
}: ItemsWorkspaceClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const {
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

  const canWrite =
    role === "owner" || role === "manager" || role === "secretary";
  const isKol = role === "kol";
  const uploadsEnabled = flags.uploads !== false;

  const [availableMembers, setAvailableMembers] = useState(members);
  const [accessLost, setAccessLost] = useState(false);
  const [items, setItems] = useState<ScopedItemDto[]>(initialItems);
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

  const [viewMode, setViewMode] = useState<ItemsViewMode>(initialFilters.view);
  const [search, setSearch] = useState(initialFilters.q);
  const [statusFilter, setStatusFilter] = useState(initialFilters.status);
  const [archivedFilter, setArchivedFilter] = useState<
    "active" | "archived" | "all"
  >(initialFilters.archived);
  const [sortKey, setSortKey] = useState(initialFilters.sortKey);

  const urlDetailParam = searchParams?.get("detail") ?? null;
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(
    initialFilters.detail
  );
  const [activeItem, setActiveItem] = useState<ScopedItemDto | null>(
    initialDeepLinkItem
  );
  const [form, setForm] = useState<ItemFormState>(() =>
    buildItemBaseline(initialDeepLinkItem)
  );
  const [baseline, setBaseline] = useState<ItemFormState>(() =>
    buildItemBaseline(initialDeepLinkItem)
  );
  const [mutating, setMutating] = useState(false);
  const [drawerError, setDrawerError] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);

  // Private R2 image upload & signed GET preview state
  const [signedImageUrl, setSignedImageUrl] = useState<string | null>(null);
  const [loadingImage, setLoadingImage] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgressPct, setUploadProgressPct] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [lastSelectedFile, setLastSelectedFile] = useState<File | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const accessLostRef = useRef(false);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const didMountFiltersRef = useRef(false);
  const lastSyncedDetailRef = useRef<string | null>(urlDetailParam);

  const resetLocalItemsState = useCallback(() => {
    accessLostRef.current = true;
    abortRef.current?.abort();
    const blank = buildItemBaseline(null);
    setAccessLost(true);
    setItems([]);
    setTotalCount(0);
    setPage(1);
    setTotalPages(1);
    setAvailableMembers([]);
    setQuota({ usedBytes: 0, limitBytes: 100 * 1024 * 1024 });
    setSearch("");
    setStatusFilter("");
    setArchivedFilter("active");
    setActiveDetailKey(null);
    setActiveItem(null);
    setSignedImageUrl(null);
    setBaseline(blank);
    setForm(blank);
    setDrawerError(null);
    setUploadError(null);
  }, []);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    resetLocalItemsState();
  }, [workspaceClearedEpoch, resetLocalItemsState]);

  const nameInputId = useId();
  const brandInputId = useId();
  const urlInputId = useId();
  const statusInputId = useId();
  const ownerInputId = useId();
  const hashtagsInputId = useId();
  const fileUploadId = useId();

  const statusMap = messages.status as Record<string, string>;

  const isDirty = useMemo(() => {
    if (!activeDetailKey || !canWrite) return false;
    return JSON.stringify(form) !== JSON.stringify(baseline);
  }, [activeDetailKey, canWrite, form, baseline]);

  const buildItemsUrl = useCallback(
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
      archivedFilter,
      sortKey,
      page,
      pageSize,
      activeDetailKey,
    ]
  );

  const handleAccessOrResourceLoss = useCallback(
    (status: number, code?: string, requestId?: string | null) => {
      resetLocalItemsState();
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
    [resetLocalItemsState, clearWorkspaceClientState]
  );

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
      if (archivedFilter !== "active") qs.set("archived", archivedFilter);
      if (sortField) qs.set("sortField", sortField);
      if (sortDirection) qs.set("sortDirection", sortDirection);
      qs.set("page", String(targetPage));
      qs.set("limit", String(targetLimit));

      const cacheKey = `items:${qs.toString()}`;
      if (opts?.silent) {
        invalidateWorkspaceCache("items:");
      } else {
        const cached = readWorkspaceCache<{
          items?: ScopedItemDto[];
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
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/items?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: ScopedItemDto[];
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
        setAccessLost(false);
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
      archivedFilter,
      readWorkspaceCache,
      writeWorkspaceCache,
      invalidateWorkspaceCache,
      handleAccessOrResourceLoss,
    ]
  );

  const loadSignedImageUrl = useCallback(
    async (fileId: string) => {
      setLoadingImage(true);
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
          setSignedImageUrl(data.url);
        } else {
          setSignedImageUrl(null);
        }
      } catch {
        setSignedImageUrl(null);
      } finally {
        setLoadingImage(false);
      }
    },
    [workspace.id, handleAccessOrResourceLoss]
  );

  const loadItemDetail = useCallback(
    async (itemId: string) => {
      setDrawerError(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/items/${encodeURIComponent(itemId)}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          item?: ScopedItemDto;
          code?: string;
          requestId?: string;
        } | null;
        if (isWorkspaceAccessLossStatus(res.status)) {
          handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
          return;
        }
        if (!res.ok || !data?.item) {
          setDrawerError({
            text: messages.items.loadError,
            requestId: data?.requestId ?? null,
          });
          return;
        }
        setActiveItem(data.item);
        const nextBaseline = buildItemBaseline(data.item);
        setBaseline(nextBaseline);
        setForm(nextBaseline);
        if (data.item.imageFileId) {
          void loadSignedImageUrl(data.item.imageFileId);
        } else {
          setSignedImageUrl(null);
        }
      } catch {
        setDrawerError({ text: messages.items.loadError, requestId: null });
      }
    },
    [
      workspace.id,
      messages.items.loadError,
      loadSignedImageUrl,
      handleAccessOrResourceLoss,
    ]
  );

  // Load initial deep-linked item image asynchronously.
  useEffect(() => {
    const fileId = initialDeepLinkItem?.imageFileId;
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
          setSignedImageUrl(data.url);
        }
      } catch {
        // Ignore transient errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialDeepLinkItem, workspace.id, handleAccessOrResourceLoss]);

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

  // Refetch on filter/sort changes.
  useEffect(() => {
    if (!didMountFiltersRef.current) {
      didMountFiltersRef.current = true;
      return;
    }
    if (accessLostRef.current) {
      return;
    }
    const timer = window.setTimeout(() => {
      router.replace(buildItemsUrl({ targetPage: 1 }), { scroll: false });
      void fetchItems({ targetPage: 1 });
    }, 220);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, statusFilter, archivedFilter, sortKey]);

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
        setSignedImageUrl(null);
        return;
      }
      if (urlDetailParam === "new") {
        if (!canWrite) return;
        const blank = buildItemBaseline(null);
        setActiveItem(null);
        setBaseline(blank);
        setForm(blank);
        setSignedImageUrl(null);
        setUploadError(null);
        setActiveDetailKey("new");
        return;
      }
      setActiveDetailKey(urlDetailParam);
      setUploadError(null);
      void loadItemDetail(urlDetailParam);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [urlDetailParam, canWrite, loadItemDetail]);

  const openCreateDrawer = (triggerEl?: HTMLElement | null) => {
    if (!canWrite) return;
    if (triggerEl) returnFocusRef.current = triggerEl;
    const blank = buildItemBaseline(null);
    setActiveItem(null);
    setBaseline(blank);
    setForm(blank);
    setSignedImageUrl(null);
    setDrawerError(null);
    setUploadError(null);
    setLastSelectedFile(null);
    setActiveDetailKey("new");
    lastSyncedDetailRef.current = "new";
    router.replace(buildItemsUrl({ detailKey: "new" }), { scroll: false });
  };

  const openItemDrawer = (
    item: ScopedItemDto,
    triggerEl?: HTMLElement | null
  ) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    const snap = buildItemBaseline(item);
    setActiveItem(item);
    setBaseline(snap);
    setForm(snap);
    setDrawerError(null);
    setUploadError(null);
    setLastSelectedFile(null);
    setSignedImageUrl(null);
    setActiveDetailKey(item.id);
    lastSyncedDetailRef.current = item.id;
    router.replace(buildItemsUrl({ detailKey: item.id }), { scroll: false });
    if (item.imageFileId) {
      void loadSignedImageUrl(item.imageFileId);
    }
  };

  const closeDrawer = () => {
    setActiveDetailKey(null);
    setDrawerError(null);
    setUploadError(null);
    setSignedImageUrl(null);
    lastSyncedDetailRef.current = null;
    router.replace(buildItemsUrl({ detailKey: null }), { scroll: false });
  };

  const handleViewChange = (nextView: ItemsViewMode) => {
    setViewMode(nextView);
    const next = new URLSearchParams(searchParams?.toString() ?? "");
    if (nextView === "table") next.delete("view");
    else next.set("view", nextView);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const handlePageChange = (nextPage: number) => {
    setPage(nextPage);
    router.replace(buildItemsUrl({ targetPage: nextPage }), { scroll: false });
    void fetchItems({ targetPage: nextPage });
  };

  const handlePageSizeChange = (nextSize: UiPageSize) => {
    setPageSize(nextSize);
    setPage(1);
    router.replace(buildItemsUrl({ targetPage: 1, targetLimit: nextSize }), {
      scroll: false,
    });
    void fetchItems({ targetPage: 1, targetLimit: nextSize });
  };

  const handleClearFilters = () => {
    setSearch("");
    setStatusFilter("");
    setArchivedFilter("active");
    setSortKey("created_at:desc");
  };

  const handleSaveItem = async () => {
    if (mutating || !canWrite) return;
    setMutating(true);
    setDrawerError(null);
    try {
      const isCreate = activeDetailKey === "new" || !activeItem;
      const hashtags = form.hashtagsText
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean);

      const payload: Record<string, unknown> = {
        ...(isCreate ? {} : { expectedVersion: activeItem.version }),
        name: form.name.trim(),
        brand: form.brand.trim() || null,
        productUrl: form.productUrl.trim() || null,
        status: form.status,
        ownerUserId: form.ownerUserId || null,
        hashtags,
      };

      const url = isCreate
        ? `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/items`
        : `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/items/${encodeURIComponent(activeItem.id)}`;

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
        item?: ScopedItemDto;
        code?: string;
        requestId?: string;
      } | null;

      if (isWorkspaceAccessLossStatus(res.status)) {
        handleAccessOrResourceLoss(res.status, data?.code, data?.requestId);
        return;
      }

      if (!res.ok || !data?.item) {
        setDrawerError({
          text:
            res.status === 409
              ? messages.app.conflictError
              : messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }

      const saved = data.item;
      setActiveItem(saved);
      const nextBaseline = buildItemBaseline(saved);
      setBaseline(nextBaseline);
      setForm(nextBaseline);
      setActiveDetailKey(saved.id);
      lastSyncedDetailRef.current = saved.id;
      router.replace(buildItemsUrl({ detailKey: saved.id }), { scroll: false });
      await fetchItems({ silent: true });
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const handleArchiveItem = async () => {
    if (!activeItem || mutating || !canWrite) return;
    setMutating(true);
    setDrawerError(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/items/${encodeURIComponent(activeItem.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: activeItem.version }),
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
      await fetchItems({ silent: true });
    } catch {
      setDrawerError({ text: messages.app.genericError, requestId: null });
    } finally {
      setMutating(false);
    }
  };

  const runImageUpload = useCallback(
    async (file: File) => {
      if (!activeItem || !canWrite || !uploadsEnabled || uploading) return;
      setLastSelectedFile(file);
      setUploadError(null);

      if (file.size <= 0 || file.size > MAX_FILE_SIZE_BYTES) {
        setUploadError(messages.items.uploadErrorOversize);
        return;
      }

      setUploading(true);
      setUploadProgressPct(15);
      try {
        // Step 1: Reserve workspace quota and obtain short-lived signed PUT URL (<=120s).
        const initRes = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/files/upload-url`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              purpose: "item_image",
              targetId: activeItem.id,
              originalName: file.name || "item-photo.jpg",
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
          if (initData?.code === "QUOTA_EXCEEDED") {
            setUploadError(messages.items.uploadErrorQuota);
          } else if (initData?.code === "MODULE_DISABLED") {
            setUploadError(messages.items.uploadsDisabled);
          } else if (initRes.status === 413) {
            setUploadError(messages.items.uploadErrorOversize);
          } else if (initRes.status === 422) {
            setUploadError(messages.items.uploadErrorInvalid);
          } else {
            setUploadError(messages.app.genericError);
          }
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

        // Step 2: Upload raw bytes directly to private R2 quarantine via signed PUT.
        setUploadProgressPct(50);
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
          setUploadError(
            putRes.status === 413
              ? messages.items.uploadErrorOversize
              : messages.app.genericError
          );
          return;
        }

        // Step 3: Server-side decode, EXIF strip, <=2048px resize, WebP re-encode & attach.
        setUploadProgressPct(80);
        const finRes = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/files/${encodeURIComponent(initData.file.id)}/finalize`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              targetId: activeItem.id,
              attachToTarget: true,
            }),
          }
        );
        const finData = (await finRes.json().catch(() => null)) as {
          ok?: boolean;
          file?: { id: string; sizeBytes: number };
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
          if (finData?.code === "QUOTA_EXCEEDED") {
            setUploadError(messages.items.uploadErrorQuota);
          } else if (finRes.status === 422) {
            setUploadError(messages.items.uploadErrorInvalid);
          } else if (finRes.status === 409) {
            setUploadError(messages.app.conflictError);
          } else {
            setUploadError(messages.app.genericError);
          }
          return;
        }

        setUploadProgressPct(100);
        setLastSelectedFile(null);
        await loadItemDetail(activeItem.id);
        await fetchItems({ silent: true });
      } catch {
        setUploadError(messages.app.genericError);
      } finally {
        setUploading(false);
        setUploadProgressPct(0);
        if (fileInputRef.current) {
          fileInputRef.current.value = "";
        }
      }
    },
    [
      activeItem,
      canWrite,
      uploadsEnabled,
      uploading,
      workspace.id,
      messages,
      loadItemDetail,
      fetchItems,
      handleAccessOrResourceLoss,
    ]
  );

  const quotaPct = useMemo(() => {
    if (quota.limitBytes <= 0) return 0;
    return Math.min(100, Math.round((quota.usedBytes / quota.limitBytes) * 100));
  }, [quota]);

  const hasActiveFilters =
    search.trim().length > 0 ||
    statusFilter !== "" ||
    archivedFilter !== "active";

  const isCreateMode = activeDetailKey === "new" || !activeItem;

  return (
    <section className="space-y-4" data-v1-items-workspace="true">
      {/* Header + Quota */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-2xl leading-8 font-semibold text-[var(--v1-text)]">
            {messages.items.title}
          </h1>
          <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
            {totalCount} {messages.items.countLabel}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={messages.views.table}
            className="inline-flex rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] p-0.5"
          >
            {(["table", "card"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={viewMode === mode}
                data-v1-items-view={mode}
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

          {canWrite && (
            <button
              type="button"
              data-v1-new-item-button="true"
              onClick={(e) => openCreateDrawer(e.currentTarget)}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
            >
              {messages.items.newItemButton}
            </button>
          )}
        </div>
      </div>

      {/* Private storage quota indicator */}
      {!isKol && !accessLost && (
        <div
          data-v1-quota-bar="true"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-3.5 py-2.5 text-sm"
        >
          <div className="flex items-center gap-2">
            <span className="font-medium text-[var(--v1-text)]">
              {messages.items.quotaLabel}
            </span>
            <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
              {messages.items.quotaUsedOf} {formatMiB(quota.usedBytes)} /{" "}
              {formatMiB(quota.limitBytes)}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label={messages.items.quotaLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={quotaPct}
            className="h-2 w-full max-w-[200px] overflow-hidden rounded-full bg-[var(--v1-active-pill)]"
          >
            <div
              className="h-full bg-[var(--v1-accent)]"
              style={{ width: `${quotaPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Filter & sort bar */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:flex lg:flex-wrap lg:items-center">
        <input
          type="search"
          aria-label={messages.app.search}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={messages.items.searchPlaceholder}
          className="v1-input w-full min-w-0 sm:col-span-2 lg:flex-1 lg:basis-[220px]"
        />

        <select
          aria-label={messages.items.filterStatus}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="">
            {messages.items.filterStatus}: {messages.app.all}
          </option>
          {ITEM_STATUSES.map((st) => (
            <option key={st} value={st}>
              {statusMap[st] ?? st}
            </option>
          ))}
        </select>

        {!isKol && (
          <select
            aria-label={messages.items.filterArchived}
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
          aria-label={messages.items.sortBy}
          value={sortKey}
          onChange={(e) => setSortKey(e.target.value)}
          className="v1-select w-full min-w-0 lg:w-auto"
        >
          <option value="created_at:desc">{messages.items.sortCreatedDesc}</option>
          <option value="name:asc">{messages.items.sortNameAsc}</option>
          <option value="code:desc">{messages.items.sortCodeDesc}</option>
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

      {!canWrite && (
        <p className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text-muted)]">
          {messages.app.readOnly}
        </p>
      )}

      {fetchError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-4 text-sm text-[var(--v1-danger)]"
        >
          <div>
            <p className="font-semibold">{messages.items.loadError}</p>
            <p className="mt-0.5 font-mono text-xs">
              {messages.app.requestRef}: {fetchError.requestId} ({fetchError.code})
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchItems()}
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
              ? messages.items.emptyFiltered
              : canWrite
                ? messages.items.emptyTitle
                : messages.items.emptyReadOnly}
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
              canWrite && (
                <button
                  type="button"
                  onClick={(e) => openCreateDrawer(e.currentTarget)}
                  className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
                >
                  {messages.items.emptyAction}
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
                <th className="px-3 py-3">{messages.items.colCode}</th>
                <th className="px-3 py-3">{messages.items.colName}</th>
                <th className="hidden px-3 py-3 sm:table-cell">
                  {messages.items.colBrand}
                </th>
                <th className="px-3 py-3">{messages.items.colStatus}</th>
                <th className="px-3 py-3 text-right">{messages.items.colAction}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--v1-border)]">
              {items.map((item) => (
                <tr
                  key={item.id}
                  data-v1-item-row={item.id}
                  className="transition-colors hover:bg-[var(--v1-hover-surface)]"
                >
                  <td className="v1-tabular px-3 py-2.5 font-mono text-xs text-[var(--v1-text-muted)]">
                    {item.code}
                  </td>
                  <td className="max-w-[260px] px-3 py-2.5 font-medium text-[var(--v1-text)]">
                    <span className="block truncate">{item.name}</span>
                  </td>
                  <td className="hidden px-3 py-2.5 text-[var(--v1-text-muted)] sm:table-cell">
                    {item.brand ?? ""}
                  </td>
                  <td className="px-3 py-2.5">
                    <V1StatusBadge status={item.status} messages={messages} />
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    <button
                      type="button"
                      data-v1-open-item={item.id}
                      onClick={(e) => openItemDrawer(item, e.currentTarget)}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.items.viewAction}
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
          {items.map((item) => (
            <article
              key={item.id}
              data-v1-item-card={item.id}
              className="flex flex-col justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)]"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                    {item.code}
                  </span>
                  <V1StatusBadge status={item.status} messages={messages} />
                </div>
                <h2 className="text-base font-semibold text-[var(--v1-text)]">
                  {item.name}
                </h2>
                {item.brand && (
                  <p className="text-xs text-[var(--v1-text-muted)]">
                    {item.brand}
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-[var(--v1-border)] pt-3">
                <span className="text-xs text-[var(--v1-text-muted)]">
                  {item.imageFileId ? messages.items.colImage : messages.items.imageNoPhoto}
                </span>
                <button
                  type="button"
                  data-v1-open-item={item.id}
                  onClick={(e) => openItemDrawer(item, e.currentTarget)}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                >
                  {messages.items.viewAction}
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

      {/* Item Detail Drawer */}
      <V1DetailDrawer
        open={activeDetailKey !== null}
        title={
          isCreateMode
            ? messages.items.newItemTitle
            : activeItem?.name || messages.items.detailTitle
        }
        subtitle={activeItem?.code}
        isDirty={isDirty}
        onClose={closeDrawer}
        onDiscardAndClose={() => {
          setForm(baseline);
          closeDrawer();
        }}
        returnFocusToRef={returnFocusRef}
        messages={messages}
        footer={
          canWrite ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                {!isCreateMode && (
                  <button
                    type="button"
                    disabled={mutating}
                    data-v1-item-archive="true"
                    onClick={() => void handleArchiveItem()}
                    className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-sm font-medium text-[var(--v1-danger)] disabled:opacity-50"
                  >
                    {messages.app.archive}
                  </button>
                )}
              </div>

              <button
                type="button"
                disabled={mutating || form.name.trim().length === 0}
                data-v1-item-save="true"
                onClick={() => void handleSaveItem()}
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
              data-v1-item-drawer-error="true"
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

          {/* Private R2 Image Section */}
          <div className="space-y-3 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3">
            <h3 className="text-sm font-semibold text-[var(--v1-text)]">
              {messages.items.imageSectionTitle}
            </h3>

            {isCreateMode ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.items.imageSaveFirst}
              </p>
            ) : (
              <>
                {activeItem?.imageFileId ? (
                  <div className="space-y-2">
                    {loadingImage ? (
                      <p className="text-xs text-[var(--v1-text-muted)]">
                        {messages.app.loading}
                      </p>
                    ) : signedImageUrl ? (
                      // Private short-lived signed R2 URL must bypass public Next image optimization cache.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={signedImageUrl}
                        alt={`${messages.items.imageAltPrefix} ${activeItem.name}`}
                        width={400}
                        height={300}
                        data-v1-item-photo="true"
                        className="aspect-[4/3] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface)] object-contain"
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          activeItem.imageFileId &&
                          void loadSignedImageUrl(activeItem.imageFileId)
                        }
                        className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)]"
                      >
                        {messages.items.imageReloadButton}
                      </button>
                    )}
                  </div>
                ) : (
                  <p className="text-sm text-[var(--v1-text-muted)]">
                    {messages.items.imageNoPhoto}
                  </p>
                )}

                {canWrite &&
                  (uploadsEnabled ? (
                    <div className="space-y-2">
                      <input
                        ref={fileInputRef}
                        id={fileUploadId}
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        disabled={uploading}
                        data-v1-item-file-input="true"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) {
                            void runImageUpload(file);
                          }
                        }}
                        className="sr-only"
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <label
                          htmlFor={fileUploadId}
                          className={`inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)] ${
                            uploading ? "pointer-events-none opacity-60" : ""
                          }`}
                        >
                          {uploading
                            ? messages.items.imageUploading
                            : messages.items.imageUploadButton}
                        </label>
                        {uploadError && lastSelectedFile && (
                          <button
                            type="button"
                            disabled={uploading}
                            onClick={() => void runImageUpload(lastSelectedFile)}
                            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-sm font-medium text-[var(--v1-danger)]"
                          >
                            {messages.items.uploadRetry}
                          </button>
                        )}
                      </div>
                      <p className="text-xs text-[var(--v1-text-muted)]">
                        {messages.items.imageHint}
                      </p>
                      {uploading && (
                        <div
                          role="progressbar"
                          aria-label={messages.items.imageUploading}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={uploadProgressPct}
                          className="h-2 w-full overflow-hidden rounded-full bg-[var(--v1-active-pill)]"
                        >
                          <div
                            className="h-full bg-[var(--v1-accent)]"
                            style={{ width: `${uploadProgressPct}%` }}
                          />
                        </div>
                      )}
                      {uploadError && (
                        <p
                          role="alert"
                          data-v1-upload-error="true"
                          className="text-sm text-[var(--v1-danger)]"
                        >
                          {uploadError}
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="text-sm text-[var(--v1-text-muted)]">
                      {messages.items.uploadsDisabled}
                    </p>
                  ))}
              </>
            )}
          </div>

          <div>
            <label
              htmlFor={nameInputId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.items.nameLabel}
            </label>
            <input
              id={nameInputId}
              type="text"
              disabled={!canWrite}
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              placeholder={messages.items.namePlaceholder}
              className="v1-input mt-1 w-full"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor={brandInputId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.items.brandLabel}
              </label>
              <input
                id={brandInputId}
                type="text"
                disabled={!canWrite}
                value={form.brand}
                onChange={(e) =>
                  setForm((f) => ({ ...f, brand: e.target.value }))
                }
                placeholder={messages.items.brandPlaceholder}
                className="v1-input mt-1 w-full"
              />
            </div>

            <div>
              <label
                htmlFor={statusInputId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.items.statusLabel}
              </label>
              <select
                id={statusInputId}
                disabled={!canWrite}
                value={form.status}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    status: e.target.value as ItemStatus,
                  }))
                }
                className="v1-select mt-1 w-full"
              >
                {ITEM_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {statusMap[st] ?? st}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor={urlInputId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.items.productUrlLabel}
            </label>
            <input
              id={urlInputId}
              type="url"
              disabled={!canWrite}
              value={form.productUrl}
              onChange={(e) =>
                setForm((f) => ({ ...f, productUrl: e.target.value }))
              }
              placeholder="https://..."
              className="v1-input mt-1 w-full"
            />
          </div>

          {!isKol && (
            <div>
              <label
                htmlFor={ownerInputId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.items.ownerLabel}
              </label>
              <select
                id={ownerInputId}
                disabled={!canWrite}
                value={form.ownerUserId}
                onChange={(e) =>
                  setForm((f) => ({ ...f, ownerUserId: e.target.value }))
                }
                className="v1-select mt-1 w-full"
              >
                <option value="">{messages.app.none}</option>
                {availableMembers.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.displayName}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label
              htmlFor={hashtagsInputId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.items.hashtagsLabel}
            </label>
            <input
              id={hashtagsInputId}
              type="text"
              disabled={!canWrite}
              value={form.hashtagsText}
              onChange={(e) =>
                setForm((f) => ({ ...f, hashtagsText: e.target.value }))
              }
              className="v1-input mt-1 w-full"
            />
          </div>
        </div>
      </V1DetailDrawer>
    </section>
  );
}
