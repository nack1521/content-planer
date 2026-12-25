import type { Metadata } from "next";
import Link from "next/link";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import { listScopedContentItems } from "@/lib/v1/dal/query";
import { buildWorkspacePath, getV1Messages, isV1Locale } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const messages = getV1Messages(isV1Locale(locale) ? locale : "th");
  return { title: messages.pages.calendarTitle };
}

export default async function V1CalendarPage({
  params,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "calendar",
    moduleKey: "calendar",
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
        title={messages.pages.calendarTitle}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const messages = getV1Messages(guard.locale);
  const { items } = await listScopedContentItems(guard.scope, {
    sortField: "publish_date",
    sortDirection: "asc",
    limit: 25,
  });
  const scheduled = items.filter((item) => item.publishDate !== null);

  return (
    <div className="space-y-5" data-v1-page="calendar">
      <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
        {messages.pages.calendarTitle}
      </h1>

      {scheduled.length === 0 ? (
        <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.pages.calendarEmpty}
          </p>
        </section>
      ) : (
        <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)]">
          {scheduled.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0">
                <p className="v1-tabular text-xs font-medium text-[var(--v1-text-muted)]">
                  {item.publishDate}
                </p>
                <Link
                  href={`${buildWorkspacePath(guard.locale, guard.scope.workspaceId, "planner")}?detail=${encodeURIComponent(item.id)}`}
                  className="font-medium text-[var(--v1-text)] underline-offset-4 hover:underline"
                >
                  {item.title}
                </Link>
              </div>
              <V1StatusBadge status={item.status} messages={messages} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
