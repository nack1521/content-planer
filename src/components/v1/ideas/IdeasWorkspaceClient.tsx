"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ContentDetailDrawer } from "@/components/v1/planner/ContentDetailDrawer";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { isWorkspaceAccessLossStatus } from "@/lib/v1/shell/workspace-cache";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import { V1PaginationBar } from "@/components/v1/ui/V1PaginationBar";
import type { ContentItemDto } from "@/lib/v1/dal/dto";
import { V1_PLATFORMS, type V1Platform } from "@/lib/v1/dal/constants";
import type { ReferenceAccountDto } from "@/lib/v1/dal/references";
import type { ContentPillarDto } from "@/lib/v1/dal/workspace-settings";
import {
  DEFAULT_UI_PAGE_SIZE,
  parseUiPageSize,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";

interface IdeasWorkspaceClientProps {
  initialTab?: "ideas" | "references";
  initialIdeas: ContentItemDto[];
  initialIdeasTotalCount?: number;
  initialIdeasPage?: number;
  initialIdeasTotalPages?: number;
  initialReferences: ReferenceAccountDto[];
  initialReferencesTotalCount?: number;
  initialReferencesPage?: number;
  initialReferencesTotalPages?: number;
  initialPageSize?: UiPageSize;
  pillars: ContentPillarDto[];
}

export function IdeasWorkspaceClient({
  initialTab = "ideas",
  initialIdeas,
  initialIdeasTotalCount = initialIdeas.length,
  initialIdeasPage = 1,
  initialIdeasTotalPages = 1,
  initialReferences,
  initialReferencesTotalCount = initialReferences.length,
  initialReferencesPage = 1,
  initialReferencesTotalPages = 1,
  initialPageSize = DEFAULT_UI_PAGE_SIZE,
  pillars,
}: IdeasWorkspaceClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const {
    messages,
    workspace,
    role,
    readWorkspaceCache,
    writeWorkspaceCache,
    invalidateWorkspaceCache,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();
  const isReadOnly = role === "viewer";
  const canWrite =
    role === "owner" || role === "manager" || role === "secretary";

  const [tab, setTab] = useState<"ideas" | "references">(initialTab);
  const [pageSize, setPageSize] = useState<UiPageSize>(() =>
    parseUiPageSize(initialPageSize)
  );
  const [availablePillars, setAvailablePillars] = useState(pillars);
  const [ideas, setIdeas] = useState<ContentItemDto[]>(initialIdeas);
  const [ideasTotalCount, setIdeasTotalCount] = useState(
    initialIdeasTotalCount
  );
  const [ideasPage, setIdeasPage] = useState(initialIdeasPage);
  const [ideasTotalPages, setIdeasTotalPages] = useState(
    initialIdeasTotalPages
  );
  const [ideasLoading, setIdeasLoading] = useState(false);

  const [references, setReferences] =
    useState<ReferenceAccountDto[]>(initialReferences);
  const [referencesTotalCount, setReferencesTotalCount] = useState(
    initialReferencesTotalCount
  );
  const [referencesPage, setReferencesPage] = useState(initialReferencesPage);
  const [referencesTotalPages, setReferencesTotalPages] = useState(
    initialReferencesTotalPages
  );
  const [referencesLoading, setReferencesLoading] = useState(false);

  const [quickTitle, setQuickTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [activeIdeaId, setActiveIdeaId] = useState<string | null>(null);
  const [refDrawerOpen, setRefDrawerOpen] = useState(false);
  const [editingRef, setEditingRef] = useState<ReferenceAccountDto | null>(null);
  const [refPlatform, setRefPlatform] = useState<V1Platform>("tiktok");
  const [refLabel, setRefLabel] = useState("");
  const [refUrl, setRefUrl] = useState("");
  const [refNotes, setRefNotes] = useState("");

  const refLabelId = useId();
  const refUrlId = useId();
  const refPlatformId = useId();
  const refNotesId = useId();
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const clearedEpochRef = useRef(workspaceClearedEpoch);

  const buildIdeasUrl = useCallback(
    (
      nextTab: "ideas" | "references",
      nextPage: number,
      nextLimit: UiPageSize
    ) => {
      const qs = new URLSearchParams();
      if (nextTab === "references") qs.set("tab", "references");
      if (nextPage > 1) qs.set("page", String(nextPage));
      if (nextLimit !== DEFAULT_UI_PAGE_SIZE) {
        qs.set("limit", String(nextLimit));
      }
      const qStr = qs.toString();
      return qStr ? `${pathname}?${qStr}` : pathname;
    },
    [pathname]
  );

  const clearLocalLists = useCallback(() => {
    setIdeas([]);
    setIdeasTotalCount(0);
    setIdeasPage(1);
    setIdeasTotalPages(1);
    setReferences([]);
    setReferencesTotalCount(0);
    setReferencesPage(1);
    setReferencesTotalPages(1);
    setAvailablePillars([]);
    setQuickTitle("");
    setRefLabel("");
    setRefUrl("");
    setRefNotes("");
    setActiveIdeaId(null);
    setRefDrawerOpen(false);
    setEditingRef(null);
  }, []);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    clearLocalLists();
  }, [workspaceClearedEpoch, clearLocalLists]);

  const reloadIdeas = useCallback(
    async (opts?: { targetPage?: number; targetLimit?: UiPageSize }) => {
      const targetPage = opts?.targetPage ?? ideasPage;
      const targetLimit = opts?.targetLimit ?? pageSize;
      const qs = `unscheduled=1&page=${targetPage}&limit=${targetLimit}`;
      const cacheKey = `ideas:${qs}`;
      const cached = readWorkspaceCache<{
        items?: ContentItemDto[];
        totalCount?: number;
        page?: number;
        totalPages?: number;
      }>(cacheKey);
      if (cached?.items) {
        setIdeas(cached.items);
        setIdeasTotalCount(cached.totalCount ?? cached.items.length);
        setIdeasPage(cached.page ?? targetPage);
        setIdeasTotalPages(cached.totalPages ?? 1);
      } else {
        setIdeasLoading(true);
      }
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content?${qs}`,
          { method: "GET", cache: "no-store", credentials: "same-origin" }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: ContentItemDto[];
          totalCount?: number;
          page?: number;
          totalPages?: number;
        } | null;
        if (isWorkspaceAccessLossStatus(res.status)) {
          clearWorkspaceClientState();
          clearLocalLists();
          setErrorBanner(messages.app.genericError);
          return;
        }
        if (res.ok && data?.ok) {
          writeWorkspaceCache(cacheKey, data);
          setIdeas(data.items ?? []);
          setIdeasTotalCount(data.totalCount ?? 0);
          setIdeasPage(data.page ?? targetPage);
          setIdeasTotalPages(data.totalPages ?? 1);
        }
      } finally {
        setIdeasLoading(false);
      }
    },
    [
      workspace.id,
      ideasPage,
      pageSize,
      readWorkspaceCache,
      writeWorkspaceCache,
      clearWorkspaceClientState,
      clearLocalLists,
      messages.app.genericError,
    ]
  );

  useEffect(() => {
    writeWorkspaceCache(
      `ideas:unscheduled=1&page=${initialIdeasPage}&limit=${initialPageSize}`,
      {
        ok: true,
        items: initialIdeas,
        totalCount: initialIdeasTotalCount,
        page: initialIdeasPage,
        totalPages: initialIdeasTotalPages,
      }
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

  const reloadReferences = useCallback(
    async (opts?: { targetPage?: number; targetLimit?: UiPageSize }) => {
      const targetPage = opts?.targetPage ?? referencesPage;
      const targetLimit = opts?.targetLimit ?? pageSize;
      const qs = `page=${targetPage}&limit=${targetLimit}`;
      const cacheKey = `references:${qs}`;
      const cached = readWorkspaceCache<{
        items?: ReferenceAccountDto[];
        totalCount?: number;
        page?: number;
        totalPages?: number;
      }>(cacheKey);
      if (cached?.items) {
        setReferences(cached.items);
        setReferencesTotalCount(cached.totalCount ?? cached.items.length);
        setReferencesPage(cached.page ?? targetPage);
        setReferencesTotalPages(cached.totalPages ?? 1);
      } else {
        setReferencesLoading(true);
      }
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/references?${qs}`,
          { method: "GET", cache: "no-store", credentials: "same-origin" }
        );
        if (isWorkspaceAccessLossStatus(res.status)) {
          clearWorkspaceClientState();
          clearLocalLists();
          setErrorBanner(messages.app.genericError);
          return;
        }
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: ReferenceAccountDto[];
          totalCount?: number;
          page?: number;
          totalPages?: number;
        } | null;
        if (res.ok && data?.ok) {
          writeWorkspaceCache(cacheKey, data);
          setReferences(data.items ?? []);
          setReferencesTotalCount(data.totalCount ?? 0);
          setReferencesPage(data.page ?? targetPage);
          setReferencesTotalPages(data.totalPages ?? 1);
        }
      } finally {
        setReferencesLoading(false);
      }
    },
    [
      workspace.id,
      referencesPage,
      pageSize,
      readWorkspaceCache,
      writeWorkspaceCache,
      clearWorkspaceClientState,
      clearLocalLists,
      messages.app.genericError,
    ]
  );

  const handleTabChange = (nextTab: "ideas" | "references") => {
    setTab(nextTab);
    const nextPage = nextTab === "ideas" ? ideasPage : referencesPage;
    router.replace(buildIdeasUrl(nextTab, nextPage, pageSize), {
      scroll: false,
    });
  };

  const handleIdeasPageChange = (nextPage: number) => {
    setIdeasPage(nextPage);
    router.replace(buildIdeasUrl("ideas", nextPage, pageSize), {
      scroll: false,
    });
    void reloadIdeas({ targetPage: nextPage });
  };

  const handleReferencesPageChange = (nextPage: number) => {
    setReferencesPage(nextPage);
    router.replace(buildIdeasUrl("references", nextPage, pageSize), {
      scroll: false,
    });
    void reloadReferences({ targetPage: nextPage });
  };

  const handlePageSizeChange = (nextSize: UiPageSize) => {
    setPageSize(nextSize);
    setIdeasPage(1);
    setReferencesPage(1);
    router.replace(buildIdeasUrl(tab, 1, nextSize), { scroll: false });
    void reloadIdeas({ targetPage: 1, targetLimit: nextSize });
    void reloadReferences({ targetPage: 1, targetLimit: nextSize });
  };

  const handleQuickCapture = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickTitle.trim();
    if (!trimmed || !canWrite || submitting) {
      return;
    }
    setSubmitting(true);
    setErrorBanner(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({ title: trimmed, status: "idea" }),
        }
      );
      if (isWorkspaceAccessLossStatus(res.status)) {
        clearWorkspaceClientState();
        clearLocalLists();
        setErrorBanner(messages.app.genericError);
        return;
      }
      if (res.ok) {
        setQuickTitle("");
        invalidateWorkspaceCache("ideas:");
        invalidateWorkspaceCache("planner:");
        setIdeasPage(1);
        await reloadIdeas({ targetPage: 1 });
      } else {
        setErrorBanner(messages.app.genericError);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const openNewRef = (el?: HTMLElement | null) => {
    if (el) returnFocusRef.current = el;
    setEditingRef(null);
    setRefPlatform("tiktok");
    setRefLabel("");
    setRefUrl("");
    setRefNotes("");
    setErrorBanner(null);
    setRefDrawerOpen(true);
  };

  const openEditRef = (ref: ReferenceAccountDto, el?: HTMLElement | null) => {
    if (el) returnFocusRef.current = el;
    setEditingRef(ref);
    setRefPlatform(ref.platform);
    setRefLabel(ref.accountLabel);
    setRefUrl(ref.url);
    setRefNotes(ref.notes ?? "");
    setErrorBanner(null);
    setRefDrawerOpen(true);
  };

  const handleSaveRef = async () => {
    if (!canWrite || submitting) return;
    setSubmitting(true);
    setErrorBanner(null);
    try {
      const isCreate = editingRef === null;
      const url = isCreate
        ? `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/references`
        : `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/references/${encodeURIComponent(editingRef!.id)}`;
      const res = await fetch(url, {
        method: isCreate ? "POST" : "PATCH",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          ...(editingRef ? { expectedVersion: editingRef.version } : {}),
          platform: refPlatform,
          accountLabel: refLabel.trim(),
          url: refUrl.trim(),
          notes: refNotes.trim() || null,
        }),
      });
      if (isWorkspaceAccessLossStatus(res.status)) {
        clearWorkspaceClientState();
        clearLocalLists();
        setErrorBanner(messages.app.genericError);
        return;
      }
      if (!res.ok) {
        setErrorBanner(messages.app.genericError);
        return;
      }
      setRefDrawerOpen(false);
      invalidateWorkspaceCache("references:");
      await reloadReferences();
    } finally {
      setSubmitting(false);
    }
  };

  const handleArchiveRef = async () => {
    if (!editingRef || !canWrite || submitting) return;
    setSubmitting(true);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/references/${encodeURIComponent(editingRef.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: editingRef.version }),
        }
      );
      if (isWorkspaceAccessLossStatus(res.status)) {
        clearWorkspaceClientState();
        clearLocalLists();
        setErrorBanner(messages.app.genericError);
        return;
      }
      if (res.ok) {
        setRefDrawerOpen(false);
        invalidateWorkspaceCache("references:");
        await reloadReferences();
      } else {
        setErrorBanner(messages.app.genericError);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const activeIdea = activeIdeaId
    ? ideas.find((i) => i.id === activeIdeaId) ?? null
    : null;
  const platformMap = messages.platforms as Record<string, string>;

  return (
    <div className="space-y-4" data-v1-page="ideas">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
          {messages.ideas.title}
        </h1>

        <div
          role="tablist"
          className="inline-flex rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "ideas"}
            data-v1-ideas-tab="ideas"
            onClick={() => handleTabChange("ideas")}
            className={`inline-flex min-h-[44px] items-center rounded-[6px] px-3 text-sm font-medium ${
              tab === "ideas"
                ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                : "text-[var(--v1-text-muted)]"
            }`}
          >
            {messages.ideas.tabIdeas} ({ideasTotalCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "references"}
            data-v1-ideas-tab="references"
            onClick={() => handleTabChange("references")}
            className={`inline-flex min-h-[44px] items-center rounded-[6px] px-3 text-sm font-medium ${
              tab === "references"
                ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                : "text-[var(--v1-text-muted)]"
            }`}
          >
            {messages.ideas.tabReferences} ({referencesTotalCount})
          </button>
        </div>
      </div>

      {errorBanner && (
        <p
          role="alert"
          className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
        >
          {errorBanner}
        </p>
      )}

      {tab === "ideas" && (
        <div className="space-y-4">
          {canWrite && (
            <form
              onSubmit={handleQuickCapture}
              className="flex flex-wrap gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3"
            >
              <input
                type="text"
                value={quickTitle}
                onChange={(e) => setQuickTitle(e.target.value)}
                placeholder={messages.ideas.quickCapturePlaceholder}
                aria-label={messages.ideas.quickCapturePlaceholder}
                data-v1-idea-quick-input="true"
                className="v1-input min-w-[200px] flex-1"
              />
              <button
                type="submit"
                disabled={submitting || quickTitle.trim().length === 0}
                data-v1-idea-quick-submit="true"
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-60"
              >
                {messages.ideas.quickCaptureButton}
              </button>
            </form>
          )}

          {ideas.length === 0 ? (
            <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6">
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.ideas.emptyIdeas}
              </p>
            </section>
          ) : (
            <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
              {ideas.map((idea) => (
                <li
                  key={idea.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                      {idea.code}
                    </p>
                    <p className="font-medium text-[var(--v1-text)]">
                      {idea.title}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <V1StatusBadge status={idea.status} messages={messages} />
                    <button
                      type="button"
                      onClick={(e) => {
                        returnFocusRef.current = e.currentTarget;
                        setActiveIdeaId(idea.id);
                      }}
                      className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.ideas.promoteButton}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <V1PaginationBar
            dataPrefix="ideas"
            page={ideasPage}
            totalPages={ideasTotalPages}
            pageSize={pageSize}
            totalCount={ideasTotalCount}
            loading={ideasLoading}
            messages={messages}
            onPageChange={handleIdeasPageChange}
            onPageSizeChange={handlePageSizeChange}
          />
        </div>
      )}

      {tab === "references" && (
        <div className="space-y-4">
          {canWrite && (
            <div>
              <button
                type="button"
                data-v1-new-ref-button="true"
                onClick={(e) => openNewRef(e.currentTarget)}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
              >
                {messages.ideas.newReferenceButton}
              </button>
            </div>
          )}

          {references.length === 0 ? (
            <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6">
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.ideas.emptyReferences}
              </p>
            </section>
          ) : (
            <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
              {references.map((ref) => (
                <li
                  key={ref.id}
                  data-v1-ref-row={ref.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-[var(--v1-text)]">
                      {ref.accountLabel}
                    </p>
                    <a
                      href={ref.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block truncate text-xs text-[var(--v1-accent)] underline"
                    >
                      {platformMap[ref.platform] ?? ref.platform} · {ref.url}
                    </a>
                    {ref.notes && (
                      <p className="mt-1 text-xs text-[var(--v1-text-muted)]">
                        {ref.notes}
                      </p>
                    )}
                  </div>
                  {canWrite && (
                    <button
                      type="button"
                      onClick={(e) => openEditRef(ref, e.currentTarget)}
                      className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)]"
                    >
                      {messages.app.edit}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}

          <V1PaginationBar
            dataPrefix="references"
            page={referencesPage}
            totalPages={referencesTotalPages}
            pageSize={pageSize}
            totalCount={referencesTotalCount}
            loading={referencesLoading}
            messages={messages}
            onPageChange={handleReferencesPageChange}
            onPageSizeChange={handlePageSizeChange}
          />
        </div>
      )}

      <ContentDetailDrawer
        open={activeIdea !== null}
        draftKey={activeIdea ? `idea:${activeIdea.id}` : null}
        item={activeIdea}
        pillars={availablePillars}
        onClose={() => setActiveIdeaId(null)}
        onSaved={() => {
          setActiveIdeaId(null);
          invalidateWorkspaceCache("ideas:");
          invalidateWorkspaceCache("planner:");
          void reloadIdeas();
        }}
        returnFocusToRef={returnFocusRef}
      />

      <V1DetailDrawer
        open={refDrawerOpen}
        title={
          editingRef
            ? messages.ideas.editReferenceTitle
            : messages.ideas.newReferenceButton
        }
        isDirty={false}
        onClose={() => setRefDrawerOpen(false)}
        onDiscardAndClose={() => setRefDrawerOpen(false)}
        returnFocusToRef={returnFocusRef}
        messages={messages}
        footer={
          <div className="flex items-center justify-between gap-2">
            {editingRef && canWrite ? (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleArchiveRef()}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-sm font-medium text-[var(--v1-danger)]"
              >
                {messages.app.archive}
              </button>
            ) : (
              <span />
            )}
            {!isReadOnly && (
              <button
                type="button"
                disabled={
                  submitting ||
                  refLabel.trim().length === 0 ||
                  refUrl.trim().length === 0
                }
                data-v1-ref-save="true"
                onClick={() => void handleSaveRef()}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-60"
              >
                {submitting ? messages.app.saving : messages.app.save}
              </button>
            )}
          </div>
        }
      >
        <div className="space-y-4">
          <div>
            <label
              htmlFor={refPlatformId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.ideas.refPlatformField}
            </label>
            <select
              id={refPlatformId}
              value={refPlatform}
              onChange={(e) => setRefPlatform(e.target.value as V1Platform)}
              className="v1-select mt-1 w-full"
            >
              {V1_PLATFORMS.map((pl) => (
                <option key={pl} value={pl}>
                  {platformMap[pl] ?? pl}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor={refLabelId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.ideas.refLabelField}
            </label>
            <input
              id={refLabelId}
              type="text"
              value={refLabel}
              onChange={(e) => setRefLabel(e.target.value)}
              className="v1-input mt-1 w-full"
            />
          </div>
          <div>
            <label
              htmlFor={refUrlId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.ideas.refUrlField}
            </label>
            <input
              id={refUrlId}
              type="url"
              value={refUrl}
              placeholder="https://..."
              onChange={(e) => setRefUrl(e.target.value)}
              className="v1-input mt-1 w-full"
            />
          </div>
          <div>
            <label
              htmlFor={refNotesId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.ideas.refNotesField}
            </label>
            <textarea
              id={refNotesId}
              rows={3}
              value={refNotes}
              onChange={(e) => setRefNotes(e.target.value)}
              className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)]"
            />
          </div>
        </div>
      </V1DetailDrawer>
    </div>
  );
}
