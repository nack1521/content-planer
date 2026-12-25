import type { Metadata } from "next";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import {
  DalError,
  listScopedTasks,
  type ScopedTaskSummaryDto,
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

  let tasks: ScopedTaskSummaryDto[];
  try {
    tasks = await listScopedTasks(scope, { limit: 25 });
  } catch (error) {
    const code = error instanceof DalError ? error.code : "SERVICE_UNAVAILABLE";
    const requestId =
      error instanceof DalError ? error.requestId : scope.requestId;
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.pages.tasksTitle}
        code={code}
        requestId={requestId}
      />
    );
  }

  return (
    <div className="space-y-5" data-v1-page="tasks">
      <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
        {messages.pages.tasksTitle}
      </h1>

      {tasks.length === 0 ? (
        <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.pages.tasksEmpty}
          </p>
        </section>
      ) : (
        <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)]">
          {tasks.map((task) => (
            <li
              key={task.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0">
                <p className="font-medium text-[var(--v1-text)]">{task.title}</p>
                {task.dueDate && (
                  <p className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                    {task.dueDate}
                  </p>
                )}
              </div>
              <V1StatusBadge status={task.status} messages={messages} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
