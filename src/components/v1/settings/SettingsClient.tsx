"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import type { V1Theme } from "@/lib/v1/dal/preferences";
import type { V1Locale } from "@/lib/v1/i18n";

export function SettingsClient() {
  const router = useRouter();
  const {
    locale,
    messages,
    theme,
    user,
    workspace,
    role,
    sidebarCollapsed,
    setTheme,
    switchLocale,
    setSidebarCollapsed,
    clearAllClientSessionState,
  } = useV1Shell();

  const localeSelectId = useId();
  const themeSelectId = useId();
  const sidebarCheckboxId = useId();

  const [selectedLocale, setSelectedLocale] = useState<V1Locale>(locale);
  const [selectedTheme, setSelectedTheme] = useState<V1Theme>(theme);
  const [selectedCollapsed, setSelectedCollapsed] =
    useState<boolean>(sidebarCollapsed);
  const [saving, setSaving] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  async function handleSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) {
      return;
    }
    setSaving(true);
    setFeedback(null);

    try {
      const themeOk = await setTheme(selectedTheme);
      const sidebarOk = await setSidebarCollapsed(selectedCollapsed);
      const localeOk =
        selectedLocale !== locale
          ? await switchLocale(selectedLocale)
          : true;

      if (themeOk && sidebarOk && localeOk) {
        setFeedback({ kind: "success", text: messages.settings.saveSuccess });
      } else {
        setFeedback({ kind: "error", text: messages.settings.saveError });
      }
    } catch {
      setFeedback({ kind: "error", text: messages.settings.saveError });
    } finally {
      setSaving(false);
    }
  }

  async function handleSignOut() {
    if (signingOut) {
      return;
    }
    setSigningOut(true);
    try {
      clearAllClientSessionState();
      const res = await fetch("/api/v1/auth/sign-out", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (res.ok) {
        clearAllClientSessionState();
        router.push("/v1/login");
        router.refresh();
        return;
      }
      setFeedback({ kind: "error", text: messages.settings.saveError });
    } catch {
      setFeedback({ kind: "error", text: messages.settings.saveError });
    } finally {
      setSigningOut(false);
    }
  }

  const roleLabel =
    (messages.roles as Record<string, string>)[role] ?? role;
  const kindLabel =
    workspace.kind === "personal"
      ? messages.nav.personalBadge
      : messages.nav.teamBadge;

  return (
    <div className="max-w-2xl space-y-6" data-v1-page="settings">
      <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
        {messages.settings.title}
      </h1>

      <form
        onSubmit={handleSave}
        className="space-y-6 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6"
      >
        <div className="space-y-4">
          <h2 className="text-base font-semibold text-[var(--v1-text)]">
            {messages.settings.preferencesSection}
          </h2>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor={localeSelectId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.settings.localeLabel}
              </label>
              <select
                id={localeSelectId}
                value={selectedLocale}
                onChange={(event) =>
                  setSelectedLocale(event.target.value as V1Locale)
                }
                className="mt-1.5 block min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)]"
              >
                <option value="th">ไทย (TH)</option>
                <option value="en">English (EN)</option>
              </select>
            </div>

            <div>
              <label
                htmlFor={themeSelectId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.settings.themeLabel}
              </label>
              <select
                id={themeSelectId}
                value={selectedTheme}
                onChange={(event) =>
                  setSelectedTheme(event.target.value as V1Theme)
                }
                className="mt-1.5 block min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)]"
              >
                <option value="light">{messages.nav.themeLight}</option>
                <option value="dark">{messages.nav.themeDark}</option>
                <option value="system">{messages.nav.themeSystem}</option>
              </select>
            </div>
          </div>
        </div>

        <div className="space-y-3 border-t border-[var(--v1-border)] pt-5">
          <h2 className="text-base font-semibold text-[var(--v1-text)]">
            {messages.settings.sidebarSection}
          </h2>
          <label
            htmlFor={sidebarCheckboxId}
            className="flex min-h-[44px] items-center gap-3 text-sm text-[var(--v1-text)]"
          >
            <input
              id={sidebarCheckboxId}
              type="checkbox"
              checked={selectedCollapsed}
              onChange={(event) => setSelectedCollapsed(event.target.checked)}
              className="h-5 w-5 rounded border border-[var(--v1-border-control)] accent-[var(--v1-accent)]"
            />
            <span>{messages.settings.sidebarCollapsedLabel}</span>
          </label>
        </div>

        {feedback && (
          <div
            role={feedback.kind === "error" ? "alert" : "status"}
            className={
              feedback.kind === "success"
                ? "rounded-[var(--v1-radius-control)] border border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] px-4 py-3 text-sm text-[var(--v1-success)]"
                : "rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-4 py-3 text-sm text-[var(--v1-danger)]"
            }
          >
            {feedback.text}
          </div>
        )}

        <div>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-5 text-sm font-semibold text-[var(--v1-on-accent)] transition-colors hover:bg-[var(--v1-accent-hover)] disabled:opacity-60"
          >
            {saving ? messages.app.saving : messages.app.save}
          </button>
        </div>
      </form>

      <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6">
        <h2 className="text-base font-semibold text-[var(--v1-text)]">
          {messages.settings.workspaceSection}
        </h2>
        <dl className="mt-4 divide-y divide-[var(--v1-border)] text-sm">
          <div className="flex items-center justify-between gap-4 py-2.5">
            <dt className="text-[var(--v1-text-muted)]">
              {messages.settings.workspaceName}
            </dt>
            <dd className="font-medium text-[var(--v1-text)]">
              {workspace.name}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-4 py-2.5">
            <dt className="text-[var(--v1-text-muted)]">
              {messages.settings.workspaceKind}
            </dt>
            <dd className="font-medium text-[var(--v1-text)]">{kindLabel}</dd>
          </div>
          <div className="flex items-center justify-between gap-4 py-2.5">
            <dt className="text-[var(--v1-text-muted)]">
              {messages.settings.workspaceRole}
            </dt>
            <dd className="font-medium text-[var(--v1-text)]">{roleLabel}</dd>
          </div>
          <div className="flex items-center justify-between gap-4 py-2.5">
            <dt className="text-[var(--v1-text-muted)]">
              {messages.settings.workspaceTimezone}
            </dt>
            <dd className="v1-tabular font-medium text-[var(--v1-text)]">
              {workspace.timezone}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-4 py-2.5">
            <dt className="text-[var(--v1-text-muted)]">
              {messages.settings.workspaceCurrency}
            </dt>
            <dd className="v1-tabular font-medium text-[var(--v1-text)]">
              {workspace.currency}
            </dd>
          </div>
        </dl>
      </section>

      <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6">
        <h2 className="text-base font-semibold text-[var(--v1-text)]">
          {messages.settings.accountSection}
        </h2>
        <p className="mt-2 break-all text-sm text-[var(--v1-text-muted)]">
          {user.displayName} ({user.email})
        </p>
        <div className="mt-4">
          <button
            type="button"
            disabled={signingOut}
            onClick={handleSignOut}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-4 text-sm font-semibold text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)] disabled:opacity-60"
          >
            {signingOut ? messages.nav.signingOut : messages.nav.signOut}
          </button>
        </div>
      </section>
    </div>
  );
}
