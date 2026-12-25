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
  return { title: messages.pages.ideasTitle };
}

export default async function V1IdeasPage({
  params,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "ideas",
    moduleKey: "ideas",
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
        title={messages.pages.ideasTitle}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const messages = getV1Messages(guard.locale);

  // KOL does not access general team idea bank (§2 / SEC05).
  if (guard.scope.role === "kol") {
    return (
      <div className="space-y-5" data-v1-page="ideas">
        <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
          {messages.pages.ideasTitle}
        </h1>
        <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.pages.ideasKolRestricted}
          </p>
        </section>
      </div>
    );
  }

  const { items } = await listScopedContentItems(guard.scope, {
    status: "idea",
    limit: 25,
  });
  const unscheduledIdeas = items.filter((item) => item.publishDate === null);

  return (
    <div className="space-y-5" data-v1-page="ideas">
      <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
        {messages.pages.ideasTitle}
      </h1>

      {unscheduledIdeas.length === 0 ? (
        <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.pages.ideasEmpty}
          </p>
        </section>
      ) : (
        <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)]">
          {unscheduledIdeas.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <Link
                href={`${buildWorkspacePath(guard.locale, guard.scope.workspaceId, "planner")}?detail=${encodeURIComponent(item.id)}`}
                className="font-medium text-[var(--v1-text)] underline-offset-4 hover:underline"
              >
                {item.title}
              </Link>
              <V1StatusBadge status={item.status} messages={messages} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
