"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useOptionalV1Shell } from "@/components/v1/shell/V1ShellContext";
import { buildWorkspacePath, getV1Messages, type V1Locale } from "@/lib/v1/i18n";

export default function V1WorkspaceNotFound() {
  const shell = useOptionalV1Shell();
  const pathname = usePathname();

  const locale: V1Locale =
    shell?.locale ??
    (pathname?.startsWith("/en") || pathname?.startsWith("/v1/en") ? "en" : "th");
  const messages = shell?.messages ?? getV1Messages(locale);
  const isModuleDisabled = shell !== null;
  const backHref = shell
    ? buildWorkspacePath(locale, shell.workspace.id, "planner")
    : `/${locale}`;

  const card = (
    <section
      data-v1-module-state={isModuleDisabled ? "disabled" : undefined}
      data-v1-workspace-state={isModuleDisabled ? undefined : "not-found"}
      data-v1-not-found="true"
      className="max-w-xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]"
    >
      <h1 className="text-2xl leading-8 font-semibold text-[var(--v1-text)]">
        {isModuleDisabled
          ? messages.app.moduleDisabledTitle
          : messages.app.workspaceNotFoundTitle}
      </h1>
      <p className="mt-2 text-sm text-[var(--v1-text-muted)]">
        {isModuleDisabled
          ? messages.app.moduleDisabledBody
          : messages.app.workspaceNotFoundBody}
      </p>
      <div className="mt-5">
        <Link
          href={backHref}
          className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
        >
          {isModuleDisabled
            ? messages.app.backToPlanner
            : messages.app.backToHome}
        </Link>
      </div>
    </section>
  );

  if (isModuleDisabled) {
    return card;
  }

  return <div className="mx-auto my-10 w-full max-w-xl px-4">{card}</div>;
}
