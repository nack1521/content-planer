"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { isWorkspaceAccessLossStatus } from "@/lib/v1/shell/workspace-cache";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import { V1PaginationBar } from "@/components/v1/ui/V1PaginationBar";
import { V1InlineTableSkeleton } from "@/components/v1/ui/V1Skeleton";
import {
  DEFAULT_UI_PAGE_SIZE,
  parseUiPageSize,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";
import type {
  ScopedTaskDto,
  TaskContentOptionDto,
} from "@/lib/v1/dal/tasks";
import {
  getBangkokMonthBounds,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TASK_TYPES,
  type TaskPriority,
  type TaskStatus,
  type TaskType,
} from "@/lib/v1/dal/validation";
import type { TemplateDto } from "@/lib/v1/dal/views-templates";
import type { WorkspaceMemberItemDto } from "@/lib/v1/dal/workspace-settings";

type TaskViewMode = "table" | "card" | "kanban" | "calendar";

interface TasksInitialFilters {
  view: TaskViewMode;
  q: string;
  status: string;
  priority: string;
  sortKey: string;
}

interface TasksWorkspaceClientProps {
  initialTasks: ScopedTaskDto[];
  initialTotalCount: number;
  initialPage: number;
  initialTotalPages: number;
  initialPageSize?: UiPageSize;
  initialFilters?: TasksInitialFilters;
  initialContentOptions: TaskContentOptionDto[];
  members: WorkspaceMemberItemDto[];
  templates: TemplateDto[];
  todayBangkok: string;
}

export function TasksWorkspaceClient({
  initialTasks,
  initialTotalCount,
  initialPage,
  initialTotalPages,
  initialPageSize = DEFAULT_UI_PAGE_SIZE,
  initialFilters,
  initialContentOptions,
  members,
  templates,
  todayBangkok,
}: TasksWorkspaceClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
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
  const isKol = role === "kol";
  const canCreate = role === "owner" || role === "manager" || role === "secretary";

  const [availableMembers, setAvailableMembers] = useState(members);
  const [availableTemplates, setAvailableTemplates] = useState(templates);
  const [tasks, setTasks] = useState<ScopedTaskDto[]>(initialTasks);
  const [totalCount, setTotalCount] = useState(initialTotalCount);
  const [page, setPage] = useState(initialPage);
  const [totalPages, setTotalPages] = useState(initialTotalPages);
  const [pageSize, setPageSize] = useState<UiPageSize>(() =>
    parseUiPageSize(initialPageSize)
  );
  const [viewMode, setViewMode] = useState<TaskViewMode>(
    initialFilters?.view ?? "table"
  );
  const [search, setSearch] = useState(initialFilters?.q ?? "");
  const [statusFilter, setStatusFilter] = useState(
    initialFilters?.status ?? ""
  );
  const [priorityFilter, setPriorityFilter] = useState(
    initialFilters?.priority ?? ""
  );
  const [sortKey] = useState(initialFilters?.sortKey ?? "due_date:asc");
  const [loading, setLoading] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<ScopedTaskDto | null>(null);
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState<TaskStatus>("not_started");
  const [priority, setPriority] = useState<string>("");
  const [taskType, setTaskType] = useState<string>("");
  const [dueDate, setDueDate] = useState("");
  const [assignedTo, setAssignedTo] = useState("");
  const [contentId, setContentId] = useState("");
  const [contentSearch, setContentSearch] = useState("");
  const [contentOptions, setContentOptions] = useState<TaskContentOptionDto[]>(
    initialContentOptions
  );
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);

  const titleId = useId();
  const statusId = useId();
  const priorityId = useId();
  const taskTypeId = useId();
  const dueDateId = useId();
  const assigneeId = useId();
  const contentSearchId = useId();
  const descriptionId = useId();
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const accessLostRef = useRef(false);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const didMountFiltersRef = useRef(false);
  const didMountViewRef = useRef(false);

  const resetLocalTasksState = useCallback(() => {
    accessLostRef.current = true;
    abortRef.current?.abort();
    setTasks([]);
    setTotalCount(0);
    setPage(1);
    setTotalPages(1);
    setAvailableMembers([]);
    setAvailableTemplates([]);
    setSearch("");
    setStatusFilter("");
    setPriorityFilter("");
    setDrawerOpen(false);
    setEditingTask(null);
    setTitle("");
    setDescription("");
    setAssignedTo("");
    setContentId("");
    setContentSearch("");
    setContentOptions([]);
  }, []);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    resetLocalTasksState();
  }, [workspaceClearedEpoch, resetLocalTasksState]);

  const buildTasksUrl = useCallback(
    (targetPage: number, targetLimit: UiPageSize = pageSize) => {
      const nextParams = new URLSearchParams();
      if (viewMode !== "table") nextParams.set("view", viewMode);
      if (search.trim()) nextParams.set("q", search.trim());
      if (statusFilter) nextParams.set("status", statusFilter);
      if (priorityFilter) nextParams.set("priority", priorityFilter);
      if (sortKey !== "due_date:asc") nextParams.set("sort", sortKey);
      if (targetPage > 1) nextParams.set("page", String(targetPage));
      if (targetLimit !== DEFAULT_UI_PAGE_SIZE) {
        nextParams.set("limit", String(targetLimit));
      }
      const qStr = nextParams.toString();
      return qStr ? `${pathname}?${qStr}` : pathname;
    },
    [pathname, viewMode, search, statusFilter, priorityFilter, sortKey, pageSize]
  );

  const fetchTasks = useCallback(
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
      setErrorBanner(null);
      const qs = new URLSearchParams();
      if (search.trim()) qs.set("q", search.trim());
      if (statusFilter) qs.set("status", statusFilter);
      if (priorityFilter) qs.set("priority", priorityFilter);
      if (sortField) qs.set("sortField", sortField);
      if (sortDirection) qs.set("sortDirection", sortDirection);
      qs.set("page", String(targetPage));
      qs.set("limit", String(targetLimit));

      const cacheKey = `tasks:${qs.toString()}`;
      const cached = !opts?.silent
        ? readWorkspaceCache<{
            items?: ScopedTaskDto[];
            totalCount?: number;
            page?: number;
            totalPages?: number;
          }>(cacheKey)
        : null;
      if (cached?.items) {
        setTasks(cached.items);
        setTotalCount(cached.totalCount ?? cached.items.length);
        setTotalPages(cached.totalPages ?? 1);
      } else if (!opts?.silent) {
        setLoading(true);
      }

      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/tasks?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: ScopedTaskDto[];
          totalCount?: number;
          page?: number;
          totalPages?: number;
        } | null;
        if (isWorkspaceAccessLossStatus(res.status)) {
          resetLocalTasksState();
          clearWorkspaceClientState();
          setErrorBanner(messages.app.genericError);
          return;
        }
        if (res.ok && data?.ok) {
          accessLostRef.current = false;
          writeWorkspaceCache(cacheKey, data);
          const resolvedPage = data.page ?? 1;
          setTasks(data.items ?? []);
          setTotalCount(data.totalCount ?? 0);
          setTotalPages(data.totalPages ?? 1);
          if (resolvedPage !== page) {
            setPage(resolvedPage);
          }
          router.replace(buildTasksUrl(resolvedPage, targetLimit), {
            scroll: false,
          });
        } else {
          setErrorBanner(messages.app.genericError);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setErrorBanner(messages.app.genericError);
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
      priorityFilter,
      buildTasksUrl,
      router,
      messages.app.genericError,
      readWorkspaceCache,
      writeWorkspaceCache,
      clearWorkspaceClientState,
      resetLocalTasksState,
    ]
  );

  // If SSR clamped an out-of-range ?page=99 to initialPage, normalize the URL once on mount.
  useEffect(() => {
    const rawPageParam = searchParams?.get("page");
    const parsedUrlPage = rawPageParam ? Number(rawPageParam) : 1;
    if (
      rawPageParam &&
      (!Number.isInteger(parsedUrlPage) || parsedUrlPage !== initialPage)
    ) {
      router.replace(buildTasksUrl(initialPage), { scroll: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      router.replace(buildTasksUrl(page), { scroll: false });
      void fetchTasks();
    }, 150);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, statusFilter, priorityFilter, sortKey, page, pageSize]);

  useEffect(() => {
    if (!didMountViewRef.current) {
      didMountViewRef.current = true;
      return;
    }
    if (accessLostRef.current) {
      return;
    }
    router.replace(buildTasksUrl(page), { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode]);

  // Scoped TaskContentCombobox server search
  useEffect(() => {
    if (!drawerOpen || !canCreate) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/tasks?mode=content-options&q=${encodeURIComponent(contentSearch.trim())}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        if (isWorkspaceAccessLossStatus(res.status)) {
          resetLocalTasksState();
          clearWorkspaceClientState();
          setErrorBanner(messages.app.genericError);
          return;
        }
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          options?: TaskContentOptionDto[];
        } | null;
        if (res.ok && data?.ok) {
          setContentOptions(data.options ?? []);
        }
      } catch {
        // Ignore abort
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    drawerOpen,
    canCreate,
    contentSearch,
    workspace.id,
    resetLocalTasksState,
    clearWorkspaceClientState,
    messages.app.genericError,
  ]);

  const openCreateDrawer = (triggerEl?: HTMLElement | null) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    setEditingTask(null);
    setTitle("");
    setStatus("not_started");
    setPriority("");
    setTaskType("");
    setDueDate("");
    setAssignedTo("");
    setContentId("");
    setContentSearch("");
    setDescription("");
    setErrorBanner(null);
    setDrawerOpen(true);
  };

  const openEditDrawer = (task: ScopedTaskDto, triggerEl?: HTMLElement | null) => {
    if (triggerEl) returnFocusRef.current = triggerEl;
    setEditingTask(task);
    setTitle(task.title);
    setStatus(task.status);
    setPriority(task.priority ?? "");
    setTaskType(task.taskType ?? "");
    setDueDate(task.dueDate ?? "");
    setAssignedTo(task.assignedTo ?? "");
    setContentId(task.contentId ?? "");
    setContentSearch("");
    setDescription(task.description ?? "");
    setErrorBanner(null);
    setDrawerOpen(true);
  };

  // Optimistic toggle 'done' with rollback/refetch on 409/403 (§3.3 / §7.2).
  const handleToggleDone = async (task: ScopedTaskDto) => {
    if (isReadOnly) {
      return;
    }
    const nextStatus: TaskStatus =
      task.status === "done" ? "not_started" : "done";
    const snapshot = tasks;
    setTasks((prev) =>
      prev.map((t) => (t.id === task.id ? { ...t, status: nextStatus } : t))
    );
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/tasks/${encodeURIComponent(task.id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            expectedVersion: task.version,
            status: nextStatus,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        task?: ScopedTaskDto;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        resetLocalTasksState();
        clearWorkspaceClientState();
        setErrorBanner(messages.app.genericError);
        return;
      }
      if (!res.ok || !data?.task) {
        setTasks(snapshot);
        setErrorBanner(
          res.status === 409
            ? messages.app.conflictError
            : messages.app.genericError
        );
        void fetchTasks();
        return;
      }
      setTasks((prev) =>
        prev.map((t) => (t.id === task.id ? data.task! : t))
      );
      invalidateWorkspaceCache("tasks:");
      invalidateWorkspaceCache("summary:");
    } catch {
      setTasks(snapshot);
      void fetchTasks();
    }
  };

  const handleSaveTask = async () => {
    if (saving || isReadOnly || title.trim().length === 0) {
      return;
    }
    setSaving(true);
    setErrorBanner(null);
    try {
      const isCreate = editingTask === null;
      const payload = isKol
        ? { expectedVersion: editingTask?.version, status }
        : {
            ...(editingTask ? { expectedVersion: editingTask.version } : {}),
            title: title.trim(),
            status,
            priority: (priority || null) as TaskPriority | null,
            taskType: (taskType || null) as TaskType | null,
            dueDate: dueDate || null,
            assignedTo: assignedTo || null,
            contentId: contentId || null,
            description: description.trim() || null,
          };

      const url = isCreate
        ? `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/tasks`
        : `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/tasks/${encodeURIComponent(editingTask!.id)}`;

      const res = await fetch(url, {
        method: isCreate ? "POST" : "PATCH",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        const isKolStatusForbidden =
          res.status === 403 &&
          isKol &&
          typeof errData?.message === "string" &&
          errData.message.includes("KOL may only");
        if (isWorkspaceAccessLossStatus(res.status) && !isKolStatusForbidden) {
          resetLocalTasksState();
          clearWorkspaceClientState();
          setErrorBanner(messages.app.genericError);
          return;
        }
        setErrorBanner(
          res.status === 409
            ? messages.app.conflictError
            : messages.app.genericError
        );
        return;
      }
      setDrawerOpen(false);
      invalidateWorkspaceCache("tasks:");
      invalidateWorkspaceCache("summary:");
      await fetchTasks({ silent: true });
    } catch {
      setErrorBanner(messages.app.genericError);
    } finally {
      setSaving(false);
    }
  };

  const handleArchiveTask = async () => {
    if (!editingTask || saving || !canCreate) {
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/tasks/${encodeURIComponent(editingTask.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: editingTask.version }),
        }
      );
      if (isWorkspaceAccessLossStatus(res.status)) {
        resetLocalTasksState();
        clearWorkspaceClientState();
        setErrorBanner(messages.app.genericError);
        return;
      }
      if (res.ok) {
        setDrawerOpen(false);
        invalidateWorkspaceCache("tasks:");
        invalidateWorkspaceCache("summary:");
        await fetchTasks({ silent: true });
      } else {
        setErrorBanner(messages.app.genericError);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleApplyTemplate = async (templateId: string) => {
    if (!templateId || !canCreate) return;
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
    if (isWorkspaceAccessLossStatus(res.status)) {
      resetLocalTasksState();
      clearWorkspaceClientState();
      setErrorBanner(messages.app.genericError);
      return;
    }
    if (res.ok) {
      await fetchTasks();
    }
  };

  const [calYear, calMonth] = todayBangkok.split("-").map(Number);
  const calBounds = useMemo(
    () => getBangkokMonthBounds(calYear, calMonth),
    [calYear, calMonth]
  );

  const statusMap = messages.status as Record<string, string>;
  const priorityMap = messages.priorities as Record<string, string>;
  const taskTypeMap = messages.taskTypes as Record<string, string>;

  return (
    <div className="space-y-4" data-v1-page="tasks">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
            {messages.tasks.title}
          </h1>
          <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
            {totalCount} {messages.planner.countLabel}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] p-0.5">
            {(["table", "card", "kanban", "calendar"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={viewMode === m}
                onClick={() => setViewMode(m)}
                className={`inline-flex min-h-[44px] items-center rounded-[6px] px-2.5 text-xs font-medium ${
                  viewMode === m
                    ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                    : "text-[var(--v1-text-muted)]"
                }`}
              >
                {messages.views[m]}
              </button>
            ))}
          </div>

          {canCreate && availableTemplates.length > 0 && (
            <select
              aria-label={messages.views.applyTemplate}
              value=""
              onChange={(e) => void handleApplyTemplate(e.target.value)}
              className="v1-select"
            >
              <option value="">{messages.views.applyTemplate}</option>
              {availableTemplates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          )}

          {canCreate && (
            <button
              type="button"
              data-v1-new-task-button="true"
              onClick={(e) => openCreateDrawer(e.currentTarget)}
              className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
            >
              {messages.tasks.newTaskButton}
            </button>
          )}
        </div>
      </div>

      {/* Filters */}
      <div className="grid gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3 sm:grid-cols-3">
        <input
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          placeholder={messages.app.search}
          aria-label={messages.app.search}
          className="v1-input w-full"
        />
        <select
          aria-label={messages.tasks.statusLabel}
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          className="v1-select w-full"
        >
          <option value="">
            {messages.tasks.statusLabel}: {messages.app.all}
          </option>
          {TASK_STATUSES.map((st) => (
            <option key={st} value={st}>
              {statusMap[st] ?? st}
            </option>
          ))}
        </select>
        <select
          aria-label={messages.tasks.priorityLabel}
          value={priorityFilter}
          onChange={(e) => {
            setPriorityFilter(e.target.value);
            setPage(1);
          }}
          className="v1-select w-full"
        >
          <option value="">
            {messages.tasks.priorityLabel}: {messages.app.all}
          </option>
          {TASK_PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {priorityMap[p] ?? p}
            </option>
          ))}
        </select>
      </div>

      {errorBanner && (
        <p
          role="alert"
          className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
        >
          {errorBanner}
        </p>
      )}

      {loading && (
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
          <V1InlineTableSkeleton label={messages.app.loading} rows={5} />
        </div>
      )}

      {!loading && tasks.length === 0 ? (
        <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.tasks.emptyTitle}
          </p>
        </section>
      ) : viewMode === "kanban" ? (
        <div className="grid gap-3 md:grid-cols-3">
          {TASK_STATUSES.map((colStatus) => {
            const colTasks = tasks.filter((t) => t.status === colStatus);
            return (
              <section
                key={colStatus}
                className="space-y-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3"
              >
                <div className="flex items-center justify-between">
                  <V1StatusBadge status={colStatus} messages={messages} />
                  <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                    {colTasks.length}
                  </span>
                </div>
                {colTasks.map((t) => (
                  <article
                    key={t.id}
                    className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3"
                  >
                    <button
                      type="button"
                      onClick={(e) => openEditDrawer(t, e.currentTarget)}
                      className="block w-full text-left text-sm font-semibold text-[var(--v1-text)]"
                    >
                      {t.title}
                    </button>
                    {t.contentCode && (
                      <p className="mt-1 font-mono text-xs text-[var(--v1-text-muted)]">
                        {t.contentCode} · {t.contentTitle}
                      </p>
                    )}
                    {t.dueDate && (
                      <p className="v1-tabular mt-1 text-xs text-[var(--v1-text-muted)]">
                        {t.dueDate}
                      </p>
                    )}
                  </article>
                ))}
              </section>
            );
          })}
        </div>
      ) : viewMode === "calendar" ? (
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4">
          <p className="v1-tabular mb-3 text-sm font-semibold text-[var(--v1-text)]">
            {calBounds.startDate} – {calBounds.endDate}
          </p>
          <ul className="divide-y divide-[var(--v1-border)]">
            {tasks
              .filter((t) => t.dueDate !== null)
              .map((t) => (
                <li
                  key={t.id}
                  className="flex items-center justify-between gap-3 py-2.5"
                >
                  <button
                    type="button"
                    onClick={(e) => openEditDrawer(t, e.currentTarget)}
                    className="min-w-0 text-left"
                  >
                    <p className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                      {t.dueDate}
                    </p>
                    <p className="truncate text-sm font-medium text-[var(--v1-text)]">
                      {t.title}
                    </p>
                  </button>
                  <V1StatusBadge status={t.status} messages={messages} />
                </li>
              ))}
          </ul>
        </div>
      ) : (
        <div
          className={
            viewMode === "card"
              ? "grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
              : "divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)]"
          }
        >
          {tasks.map((task) => (
            <div
              key={task.id}
              data-v1-task-row={task.id}
              className={
                viewMode === "card"
                  ? "flex flex-col justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4"
                  : "flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              }
            >
              <div className="flex min-w-0 items-center gap-3">
                <button
                  type="button"
                  disabled={isReadOnly}
                  aria-pressed={task.status === "done"}
                  aria-label={`${messages.tasks.toggleDone}: ${task.title}`}
                  data-v1-task-toggle={task.id}
                  onClick={() => void handleToggleDone(task)}
                  className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--v1-radius-control)] border text-sm font-semibold ${
                    task.status === "done"
                      ? "border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] text-[var(--v1-success)]"
                      : "border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-[var(--v1-text-muted)]"
                  }`}
                >
                  {task.status === "done" ? "✓" : "○"}
                </button>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={(e) => openEditDrawer(task, e.currentTarget)}
                    className={`inline-flex min-h-[44px] w-full items-center text-left text-sm font-medium ${
                      task.status === "done"
                        ? "text-[var(--v1-text-muted)] line-through"
                        : "text-[var(--v1-text)]"
                    }`}
                  >
                    <span className="truncate">{task.title}</span>
                  </button>
                  <p className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                    {[
                      task.dueDate,
                      task.priority ? priorityMap[task.priority] : null,
                      task.contentCode
                        ? `${task.contentCode} ${task.contentTitle ?? ""}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || messages.tasks.standaloneOption}
                  </p>
                </div>
              </div>
              <V1StatusBadge status={task.status} messages={messages} />
            </div>
          ))}
        </div>
      )}

      <V1PaginationBar
        dataPrefix="tasks"
        page={page}
        totalPages={totalPages}
        pageSize={pageSize}
        totalCount={totalCount}
        countLabel={messages.planner.countLabel}
        loading={loading}
        messages={messages}
        onPageChange={(nextPage) => setPage(nextPage)}
        onPageSizeChange={(nextSize) => {
          setPageSize(nextSize);
          setPage(1);
        }}
      />

      <V1DetailDrawer
        open={drawerOpen}
        title={
          editingTask
            ? messages.tasks.editTaskTitle
            : messages.tasks.newTaskButton
        }
        isDirty={false}
        onClose={() => setDrawerOpen(false)}
        onDiscardAndClose={() => setDrawerOpen(false)}
        returnFocusToRef={returnFocusRef}
        messages={messages}
        footer={
          <div className="flex items-center justify-between gap-2">
            {editingTask && canCreate ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleArchiveTask()}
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
                disabled={saving || title.trim().length === 0}
                data-v1-task-save="true"
                onClick={() => void handleSaveTask()}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-60"
              >
                {saving ? messages.app.saving : messages.app.save}
              </button>
            )}
          </div>
        }
      >
        <div className="space-y-4">
          <div>
            <label
              htmlFor={titleId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.tasks.titleLabel}
            </label>
            <input
              id={titleId}
              type="text"
              disabled={isReadOnly || isKol}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={messages.tasks.titlePlaceholder}
              className="v1-input mt-1 w-full"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor={statusId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.tasks.statusLabel}
              </label>
              <select
                id={statusId}
                disabled={isReadOnly}
                value={status}
                onChange={(e) => setStatus(e.target.value as TaskStatus)}
                className="v1-select mt-1 w-full"
              >
                {TASK_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {statusMap[st] ?? st}
                  </option>
                ))}
              </select>
            </div>

            <div className="min-w-0">
              <label
                htmlFor={dueDateId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.tasks.dueDateLabel}
              </label>
              <input
                id={dueDateId}
                type="date"
                disabled={isReadOnly || isKol}
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="v1-input mt-1 w-full min-w-0"
              />
            </div>

            <div>
              <label
                htmlFor={priorityId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.tasks.priorityLabel}
              </label>
              <select
                id={priorityId}
                disabled={isReadOnly || isKol}
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                className="v1-select mt-1 w-full"
              >
                <option value="">{messages.app.none}</option>
                {TASK_PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {priorityMap[p] ?? p}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor={taskTypeId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.tasks.taskTypeLabel}
              </label>
              <select
                id={taskTypeId}
                disabled={isReadOnly || isKol}
                value={taskType}
                onChange={(e) => setTaskType(e.target.value)}
                className="v1-select mt-1 w-full"
              >
                <option value="">{messages.app.none}</option>
                {TASK_TYPES.map((tt) => (
                  <option key={tt} value={tt}>
                    {taskTypeMap[tt] ?? tt}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Scoped TaskContentCombobox */}
          {canCreate && (
            <div className="space-y-2">
              <label
                htmlFor={contentSearchId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.tasks.contentLabel}
              </label>
              <input
                id={contentSearchId}
                type="search"
                value={contentSearch}
                onChange={(e) => setContentSearch(e.target.value)}
                placeholder={messages.tasks.contentSearchPlaceholder}
                className="v1-input w-full"
              />
              <select
                aria-label={messages.tasks.contentLabel}
                data-v1-task-content-select="true"
                value={contentId}
                onChange={(e) => setContentId(e.target.value)}
                className="v1-select w-full"
              >
                <option value="">{messages.tasks.standaloneOption}</option>
                {contentOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.code} · {opt.title}
                  </option>
                ))}
              </select>
            </div>
          )}

          {canCreate && availableMembers.length > 0 && (
            <div>
              <label
                htmlFor={assigneeId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.tasks.assigneeLabel}
              </label>
              <select
                id={assigneeId}
                value={assignedTo}
                onChange={(e) => setAssignedTo(e.target.value)}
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
              htmlFor={descriptionId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.tasks.descriptionLabel}
            </label>
            <textarea
              id={descriptionId}
              rows={3}
              disabled={isReadOnly || isKol}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
            />
          </div>
        </div>
      </V1DetailDrawer>
    </div>
  );
}
