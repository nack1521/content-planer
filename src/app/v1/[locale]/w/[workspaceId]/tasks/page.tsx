import type { Metadata } from "next";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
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

interface ScopedTaskRow {
  id: string;
  title: string;
  status: string;
  due_date: string | null;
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

  // Enforce workspace scope + KOL task visibility (§4.3 / SEC05).
  const sql =
    scope.role === "kol"
      ? `SELECT t.id, t.title, t.status, t.due_date
         FROM production_tasks t
         WHERE t.workspace_id = ?
           AND t.archived_at IS NULL
           AND t.assigned_to = ?
           AND (
             t.content_id IS NULL
             OR EXISTS (
               SELECT 1 FROM content_items c
               INNER JOIN job_assignments ja
                 ON ja.workspace_id = c.workspace_id
                AND ja.job_id = c.job_id
                AND ja.user_id = ?
                AND ja.state = 'active'
               WHERE c.workspace_id = t.workspace_id
                 AND c.id = t.content_id
                 AND c.archived_at IS NULL
                 AND c.assigned_to = ?
             )
           )
         ORDER BY (t.due_date IS NULL) ASC, t.due_date ASC, t.id ASC
         LIMIT 25`
      : `SELECT t.id, t.title, t.status, t.due_date
         FROM production_tasks t
         WHERE t.workspace_id = ?
           AND t.archived_at IS NULL
         ORDER BY (t.due_date IS NULL) ASC, t.due_date ASC, t.id ASC
         LIMIT 25`;

  const bindings =
    scope.role === "kol"
      ? [scope.workspaceId, scope.userId, scope.userId, scope.userId]
      : [scope.workspaceId];

  const rows =
    (await scope.bindings.db.prepare(sql).bind(...bindings).all<ScopedTaskRow>())
      .results ?? [];

  return (
    <div className="space-y-5" data-v1-page="tasks">
      <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
        {messages.pages.tasksTitle}
      </h1>

      {rows.length === 0 ? (
        <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.pages.tasksEmpty}
          </p>
        </section>
      ) : (
        <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)]">
          {rows.map((task) => (
            <li
              key={task.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0">
                <p className="font-medium text-[var(--v1-text)]">{task.title}</p>
                {task.due_date && (
                  <p className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                    {task.due_date}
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
