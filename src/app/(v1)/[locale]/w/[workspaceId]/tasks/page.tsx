import type { Metadata } from "next";
import { Suspense } from "react";
import { TasksWorkspaceClient } from "@/components/v1/tasks/TasksWorkspaceClient";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import {
  DalError,
  getTodayBangkokDateOnly,
  listScopedTasksFiltered,
  listScopedTemplates,
  listWorkspaceMembersAndInvites,
  searchScopedTaskContentOptions,
  TASK_PRIORITIES,
  TASK_SORT_ALLOWLIST,
  TASK_STATUSES,
  TASK_TYPES,
  type ScopedTaskDto,
  type TaskContentOptionDto,
  type TemplateDto,
  type WorkspaceMemberItemDto,
} from "@/lib/v1/dal";
import { getV1Messages, isV1Locale } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";
import { parseUiPageSize } from "@/lib/v1/ui/pagination";

export const dynamic = "force-dynamic";

type RawSearchParams = Record<string, string | string[] | undefined>;

function pickSearchParam(
  sp: RawSearchParams,
  key: string
): string | undefined {
  const raw = sp[key];
  if (Array.isArray(raw)) {
    return typeof raw[0] === "string" ? raw[0] : undefined;
  }
  return typeof raw === "string" ? raw : undefined;
}

function parseTaskSearchParams(sp: RawSearchParams) {
  const rawView = pickSearchParam(sp, "view");
  const view: "table" | "card" | "kanban" | "calendar" =
    rawView === "card" ||
    rawView === "kanban" ||
    rawView === "calendar" ||
    rawView === "table"
      ? rawView
      : "table";

  const qRaw = pickSearchParam(sp, "q")?.trim() ?? "";
  const q = qRaw.length > 0 ? qRaw.slice(0, 100) : "";

  const statusRaw = pickSearchParam(sp, "status")?.trim() ?? "";
  const status = (TASK_STATUSES as readonly string[]).includes(statusRaw)
    ? statusRaw
    : "";

  const priorityRaw = pickSearchParam(sp, "priority")?.trim() ?? "";
  const priority = (TASK_PRIORITIES as readonly string[]).includes(priorityRaw)
    ? priorityRaw
    : "";

  const taskTypeRaw = pickSearchParam(sp, "taskType")?.trim() ?? "";
  const taskType = (TASK_TYPES as readonly string[]).includes(taskTypeRaw)
    ? taskTypeRaw
    : "";

  const archivedRaw = pickSearchParam(sp, "archived")?.trim() ?? "active";
  const archived: "active" | "archived" | "all" =
    archivedRaw === "archived" || archivedRaw === "all"
      ? archivedRaw
      : "active";

  const rawSort =
    pickSearchParam(sp, "sort")?.trim() ||
    pickSearchParam(sp, "sortField")?.trim() ||
    "";
  const rawDir =
    pickSearchParam(sp, "dir")?.trim() ||
    pickSearchParam(sp, "sortDirection")?.trim() ||
    "";

  let sortField = "due_date";
  let sortDirection: "asc" | "desc" = "asc";
  if (rawSort) {
    const [fPart, dPart] = rawSort.includes(":")
      ? rawSort.split(":", 2)
      : [rawSort, rawDir];
    if (
      fPart &&
      Object.prototype.hasOwnProperty.call(TASK_SORT_ALLOWLIST, fPart)
    ) {
      sortField = fPart;
    }
    const dirNorm = (dPart || rawDir || "").toLowerCase();
    if (dirNorm === "asc" || dirNorm === "desc") {
      sortDirection = dirNorm;
    }
  } else if (rawDir.toLowerCase() === "desc") {
    sortDirection = "desc";
  }

  const pageRaw = pickSearchParam(sp, "page")?.trim();
  const parsedPage = pageRaw ? Number(pageRaw) : 1;
  const page =
    Number.isInteger(parsedPage) && parsedPage >= 1 && parsedPage <= 10000
      ? parsedPage
      : 1;

  const limit = parseUiPageSize(pickSearchParam(sp, "limit"));

  return {
    view,
    q,
    status,
    priority,
    taskType,
    archived,
    sortField,
    sortDirection,
    sortKey: `${sortField}:${sortDirection}`,
    page,
    limit,
  };
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const messages = getV1Messages(isV1Locale(locale) ? locale : "th");
  return { title: messages.pages.tasksTitle };
}

export default async function V1TasksPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
  searchParams: Promise<RawSearchParams>;
}) {
  const [{ locale, workspaceId }, resolvedSearchParams] = await Promise.all([
    params,
    searchParams,
  ]);
  const parsed = parseTaskSearchParams(resolvedSearchParams);

  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "tasks",
    moduleKey: "tasks",
    searchParams: resolvedSearchParams,
  });

  if (guard.kind === "module-disabled") {
    return (
      <V1ModuleDisabledCard
        locale={guard.locale}
        workspaceId={guard.workspaceId}
      />
    );
  }
  if (guard.kind === "error") {
    const messages = getV1Messages(guard.locale);
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.pages.tasksTitle}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const messages = getV1Messages(guard.locale);
  const { scope } = guard;

  let tasks: ScopedTaskDto[] = [];
  let totalCount = 0;
  let page = parsed.page;
  let totalPages = 1;
  let contentOptions: TaskContentOptionDto[] = [];
  let members: WorkspaceMemberItemDto[] = [];
  let templates: TemplateDto[] = [];
  let loadError: { code: string; requestId: string } | null = null;

  try {
    const [taskRes, optionsRes, membership, templatesRes] = await Promise.all([
      listScopedTasksFiltered(scope, {
        search: parsed.q || undefined,
        status: parsed.status || undefined,
        priority: parsed.priority || undefined,
        taskType: parsed.taskType || undefined,
        archived: parsed.archived,
        sortField: parsed.sortField,
        sortDirection: parsed.sortDirection,
        page: parsed.page,
        limit: parsed.limit,
      }),
      searchScopedTaskContentOptions(scope, ""),
      listWorkspaceMembersAndInvites(scope),
      listScopedTemplates(scope, { moduleKey: "task" }),
    ]);
    tasks = taskRes.items;
    totalCount = taskRes.totalCount;
    page = taskRes.page;
    totalPages = taskRes.totalPages;
    contentOptions = optionsRes;
    members = membership.members;
    templates = templatesRes;
  } catch (error) {
    loadError = {
      code: error instanceof DalError ? error.code : "SERVICE_UNAVAILABLE",
      requestId: error instanceof DalError ? error.requestId : scope.requestId,
    };
  }

  if (loadError) {
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.pages.tasksTitle}
        code={loadError.code}
        requestId={loadError.requestId}
      />
    );
  }

  return (
    <Suspense fallback={null}>
      <TasksWorkspaceClient
        initialTasks={tasks}
        initialTotalCount={totalCount}
        initialPage={page}
        initialTotalPages={totalPages}
        initialPageSize={parsed.limit}
        initialFilters={{
          view: parsed.view,
          q: parsed.q,
          status: parsed.status,
          priority: parsed.priority,
          sortKey: parsed.sortKey,
        }}
        initialContentOptions={contentOptions}
        members={members}
        templates={templates}
        todayBangkok={getTodayBangkokDateOnly()}
      />
    </Suspense>
  );
}
