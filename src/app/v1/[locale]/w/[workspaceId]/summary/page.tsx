import type { Metadata } from "next";
import Link from "next/link";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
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
  return { title: messages.pages.summaryTitle };
}

export default async function V1SummaryPage({
  params,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "summary",
    moduleKey: "summary",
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
        title={messages.pages.summaryTitle}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const messages = getV1Messages(guard.locale);
  const scopedContent = await listScopedContentItems(guard.scope, { limit: 25 });

  // Role-aware copy without invented KPI numbers or irrelevant team approval placeholders.
  const scopeNote =
    guard.scope.workspaceKind === "personal"
      ? messages.pages.summaryPersonalNote
      : guard.scope.role === "kol"
        ? messages.pages.summaryKolNote
        : messages.pages.summaryTeamNote;

  return (
    <div className="space-y-5" data-v1-page="summary">
      <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
        {messages.pages.summaryTitle}
      </h1>

      <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
        <p className="text-sm leading-6 text-[var(--v1-text-muted)]">
          {scopeNote}
        </p>
        <div className="mt-4 flex flex-wrap items-baseline gap-2">
          <span className="v1-kpi text-[var(--v1-text)]">
            {scopedContent.items.length}
          </span>
          <span className="text-sm text-[var(--v1-text-muted)]">
            {messages.planner.countLabel}
          </span>
        </div>
        <div className="mt-5">
          <Link
            href={buildWorkspacePath(
              guard.locale,
              guard.scope.workspaceId,
              "planner"
            )}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-4 text-sm font-semibold text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            {messages.nav.planner}
          </Link>
        </div>
      </section>
    </div>
  );
}
