import Link from "next/link";
import { buildWorkspacePath, getV1Messages, type V1Locale } from "@/lib/v1/i18n";

export function V1ModuleDisabledCard({
  locale,
  workspaceId,
}: {
  locale: V1Locale;
  workspaceId: string;
}) {
  const messages = getV1Messages(locale);
  return (
    <section
      data-v1-module-state="disabled"
      className="max-w-xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]"
    >
      <h1 className="text-2xl leading-8 font-semibold text-[var(--v1-text)]">
        {messages.app.moduleDisabledTitle}
      </h1>
      <p className="mt-2 text-sm text-[var(--v1-text-muted)]">
        {messages.app.moduleDisabledBody}
      </p>
      <div className="mt-5">
        <Link
          href={buildWorkspacePath(locale, workspaceId, "planner")}
          className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
        >
          {messages.app.backToPlanner}
        </Link>
      </div>
    </section>
  );
}

export function V1PageErrorCard({
  locale,
  title,
  code,
  requestId,
}: {
  locale: V1Locale;
  title: string;
  code: string;
  requestId: string;
}) {
  const messages = getV1Messages(locale);
  return (
    <section
      role="alert"
      data-v1-page-error={code}
      className="max-w-xl rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-6 text-[var(--v1-danger)]"
    >
      <h1 className="text-xl leading-7 font-semibold">{title}</h1>
      <p className="mt-2 text-sm">
        {messages.app.requestRef}: <span className="font-mono">{requestId}</span> ({code})
      </p>
    </section>
  );
}
