import type { Metadata } from "next";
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
  type ScopedTaskDto,
  type TaskContentOptionDto,
  type TemplateDto,
  type WorkspaceMemberItemDto,
} from "@/lib/v1/dal";
import { getV1Messages, isV1Locale } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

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
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "tasks",
    moduleKey: "tasks",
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
  let contentOptions: TaskContentOptionDto[] = [];
  let members: WorkspaceMemberItemDto[] = [];
  let templates: TemplateDto[] = [];
  let loadError: { code: string; requestId: string } | null = null;

  try {
    const [taskRes, optionsRes, membership, templatesRes] = await Promise.all([
      listScopedTasksFiltered(scope, { limit: 50, page: 1 }),
      searchScopedTaskContentOptions(scope, ""),
      listWorkspaceMembersAndInvites(scope),
      listScopedTemplates(scope, { moduleKey: "task" }),
    ]);
    tasks = taskRes.items;
    totalCount = taskRes.totalCount;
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
    <TasksWorkspaceClient
      initialTasks={tasks}
      initialTotalCount={totalCount}
      initialContentOptions={contentOptions}
      members={members}
      templates={templates}
      todayBangkok={getTodayBangkokDateOnly()}
    />
  );
}
