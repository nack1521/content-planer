"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import type { ContentItemDto } from "@/lib/v1/dal/dto";

const CONTENT_STATUS_OPTIONS = [
  "idea",
  "researching",
  "scripting",
  "recording",
  "editing",
  "reviewing",
  "scheduled",
  "published",
] as const;

interface PlannerShellClientProps {
  items: ContentItemDto[];
  loadError: { code: string; requestId: string } | null;
}

export function PlannerShellClient({
  items,
  loadError,
}: PlannerShellClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { messages, role, getDraft, setDraft, clearDraft } = useV1Shell();

  const titleInputId = useId();
  const statusSelectId = useId();
  const publishDateInputId = useId();
  const notesTextareaId = useId();

  const isReadOnly = role === "viewer";
  const canCreateDraft = role !== "viewer" && role !== "kol";

  const detailParam = searchParams?.get("detail") ?? null;
  const [keyOverride, setKeyOverride] = useState<{
    base: string | null;
    value: string | null;
  } | null>(null);
  const activeKey =
    keyOverride && keyOverride.base === detailParam
      ? keyOverride.value
      : detailParam;
  const returnFocusElRef = useRef<HTMLElement | null>(null);

  const activeItem = useMemo(
    () =>
      activeKey && activeKey !== "new"
        ? items.find((item) => item.id === activeKey) ?? null
        : null,
    [activeKey, items]
  );

  const baseline = useMemo(
    () => ({
      title: activeItem?.title ?? "",
      status: activeItem?.status ?? "idea",
      publishDate: activeItem?.publishDate ?? "",
      notes: activeItem?.notes ?? "",
    }),
    [activeItem]
  );

  const storedDraft = activeKey ? getDraft(activeKey) : null;
  const formValues = storedDraft ?? baseline;

  const isDirty = useMemo(() => {
    if (!activeKey || isReadOnly) {
      return false;
    }
    return (
      formValues.title !== baseline.title ||
      formValues.status !== baseline.status ||
      formValues.publishDate !== baseline.publishDate ||
      formValues.notes !== baseline.notes
    );
  }, [activeKey, baseline, formValues, isReadOnly]);

  const syncDetailQuery = useCallback(
    (nextKey: string | null) => {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (nextKey) {
        params.set("detail", nextKey);
      } else {
        params.delete("detail");
      }
      const queryStr = params.toString();
      router.replace(queryStr ? `${pathname}?${queryStr}` : pathname, {
        scroll: false,
      });
    },
    [pathname, router, searchParams]
  );

  const openDrawer = useCallback(
    (key: string, triggerEl?: HTMLElement | null) => {
      if (triggerEl) {
        returnFocusElRef.current = triggerEl;
      }
      setKeyOverride({ base: detailParam, value: key });
      syncDetailQuery(key);
    },
    [detailParam, syncDetailQuery]
  );

  const closeDrawer = useCallback(() => {
    setKeyOverride({ base: detailParam, value: null });
    syncDetailQuery(null);
  }, [detailParam, syncDetailQuery]);

  const discardAndCloseDrawer = useCallback(() => {
    if (activeKey) {
      clearDraft(activeKey);
    }
    setKeyOverride({ base: detailParam, value: null });
    syncDetailQuery(null);
  }, [activeKey, clearDraft, detailParam, syncDetailQuery]);

  const updateField = (
    field: "title" | "status" | "publishDate" | "notes",
    value: string
  ) => {
    if (!activeKey || isReadOnly) {
      return;
    }
    setDraft(activeKey, {
      title: field === "title" ? value : formValues.title,
      status: field === "status" ? value : formValues.status,
      publishDate: field === "publishDate" ? value : formValues.publishDate,
      notes: field === "notes" ? value : formValues.notes,
      updatedAt: Date.now(),
    });
  };

  const drawerOpen = activeKey !== null && (activeKey === "new" || activeItem !== null);
  const drawerTitle =
    activeKey === "new"
      ? messages.drawer.newDraftTitle
      : activeItem?.title ?? messages.drawer.detailTitle;

  return (
    <div className="space-y-5" data-v1-page="planner">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
            {messages.planner.title}
          </h1>
          <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
            {items.length} {messages.planner.countLabel}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isReadOnly && (
            <span className="inline-flex min-h-[36px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text-muted)]">
              {messages.app.readOnly}
            </span>
          )}
          {canCreateDraft && (
            <button
              type="button"
              data-v1-open-draft-button="true"
              onClick={(event) => openDrawer("new", event.currentTarget)}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] transition-colors hover:bg-[var(--v1-accent-hover)] active:bg-[var(--v1-accent-active)]"
            >
              {messages.planner.openDraftButton}
            </button>
          )}
        </div>
      </div>

      {loadError ? (
        <section
          role="alert"
          className="rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-5 text-[var(--v1-danger)]"
        >
          <p className="text-sm font-semibold">{messages.planner.loadError}</p>
          <p className="mt-1 text-xs">
            {messages.app.requestRef}:{" "}
            <span className="font-mono">{loadError.requestId}</span> (
            {loadError.code})
          </p>
          <button
            type="button"
            onClick={() => router.refresh()}
            className="mt-3 inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-surface)] px-4 text-sm font-semibold text-[var(--v1-text)]"
          >
            {messages.app.retry}
          </button>
        </section>
      ) : items.length === 0 ? (
        <section
          data-v1-planner-empty="true"
          className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]"
        >
          <p className="text-base font-medium text-[var(--v1-text)]">
            {messages.planner.emptyTitle}
          </p>
          <p className="mt-1 text-sm text-[var(--v1-text-muted)]">
            {isReadOnly
              ? messages.planner.emptyReadOnly
              : messages.drawer.draftSavedNote}
          </p>
          {canCreateDraft && (
            <button
              type="button"
              onClick={(event) => openDrawer("new", event.currentTarget)}
              className="mt-4 inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-4 text-sm font-semibold text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)]"
            >
              {messages.planner.emptyAction}
            </button>
          )}
        </section>
      ) : (
        <>
          {/* Desktop / Tablet A2 list table */}
          <div className="hidden overflow-x-auto rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)] md:block">
            <table className="w-full border-collapse text-left text-sm leading-5">
              <thead className="sticky top-0 z-10 border-b border-[var(--v1-border)] bg-[var(--v1-surface)] text-[var(--v1-text-muted)]">
                <tr className="h-11">
                  <th scope="col" className="px-4 font-semibold">
                    {messages.planner.colCode}
                  </th>
                  <th scope="col" className="px-4 font-semibold">
                    {messages.planner.colTitle}
                  </th>
                  <th scope="col" className="px-4 font-semibold">
                    {messages.planner.colStatus}
                  </th>
                  <th scope="col" className="px-4 font-semibold">
                    {messages.planner.colPublishDate}
                  </th>
                  <th scope="col" className="px-4 text-right font-semibold">
                    {messages.planner.colAction}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--v1-border)]">
                {items.map((item) => (
                  <tr
                    key={item.id}
                    className="min-h-[44px] transition-colors hover:bg-[var(--v1-hover-surface)]"
                  >
                    <td className="v1-tabular px-4 py-3 font-mono text-xs text-[var(--v1-text-muted)]">
                      {item.code}
                    </td>
                    <td className="px-4 py-3 font-medium text-[var(--v1-text)]">
                      {item.title}
                    </td>
                    <td className="px-4 py-3">
                      <V1StatusBadge status={item.status} messages={messages} />
                    </td>
                    <td className="v1-tabular px-4 py-3 text-[var(--v1-text-muted)]">
                      {item.publishDate ?? "-"}
                    </td>
                    <td className="px-4 py-2 text-right">
                      <button
                        type="button"
                        data-v1-row-open={item.id}
                        onClick={(event) =>
                          openDrawer(item.id, event.currentTarget)
                        }
                        className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-active-pill)]"
                      >
                        {messages.planner.viewAction}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile cards (<768px) */}
          <div className="space-y-3 md:hidden">
            {items.map((item) => (
              <article
                key={item.id}
                className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                      {item.code}
                    </p>
                    <h2 className="mt-0.5 text-base font-semibold text-[var(--v1-text)]">
                      {item.title}
                    </h2>
                  </div>
                  <V1StatusBadge status={item.status} messages={messages} />
                </div>
                <div className="mt-3 flex items-center justify-between gap-2">
                  <span className="v1-tabular text-sm text-[var(--v1-text-muted)]">
                    {item.publishDate ?? "-"}
                  </span>
                  <button
                    type="button"
                    data-v1-card-open={item.id}
                    onClick={(event) =>
                      openDrawer(item.id, event.currentTarget)
                    }
                    className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-4 text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.planner.viewAction}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      <V1DetailDrawer
        open={drawerOpen}
        title={drawerTitle}
        subtitle={activeItem?.code ?? undefined}
        isDirty={isDirty}
        onClose={closeDrawer}
        onDiscardAndClose={discardAndCloseDrawer}
        returnFocusToRef={returnFocusElRef}
        messages={messages}
        footer={
          <div className="flex flex-wrap items-center justify-between gap-2">
            {isDirty ? (
              <button
                type="button"
                onClick={() => {
                  if (activeKey) {
                    clearDraft(activeKey);
                  }
                }}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-4 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
              >
                {messages.drawer.clearDraft}
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              onClick={closeDrawer}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)]"
            >
              {messages.drawer.done}
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          {isReadOnly && (
            <p className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] px-3 py-2 text-sm text-[var(--v1-text-muted)]">
              {messages.drawer.readOnlyHint}
            </p>
          )}

          {isDirty && (
            <p
              role="status"
              data-v1-draft-status="dirty"
              className="rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] px-3 py-2 text-sm text-[var(--v1-warning)]"
            >
              {messages.drawer.draftBadge}
            </p>
          )}

          <div>
            <label
              htmlFor={titleInputId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.drawer.titleLabel}
            </label>
            <input
              id={titleInputId}
              type="text"
              disabled={isReadOnly}
              value={formValues.title}
              onChange={(event) => updateField("title", event.target.value)}
              placeholder={messages.drawer.titlePlaceholder}
              className="mt-1.5 block min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 py-2 text-base text-[var(--v1-text)] placeholder:text-[var(--v1-text-muted)] disabled:opacity-60"
            />
          </div>

          <div>
            <label
              htmlFor={statusSelectId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.drawer.statusLabel}
            </label>
            <div className="mt-1.5 flex flex-wrap items-center gap-3">
              <select
                id={statusSelectId}
                disabled={isReadOnly}
                value={formValues.status}
                onChange={(event) => updateField("status", event.target.value)}
                className="min-h-[44px] min-w-[180px] flex-1 rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
              >
                {CONTENT_STATUS_OPTIONS.map((statusOpt) => (
                  <option key={statusOpt} value={statusOpt}>
                    {(messages.status as Record<string, string>)[statusOpt] ??
                      statusOpt}
                  </option>
                ))}
              </select>
              <V1StatusBadge status={formValues.status} messages={messages} />
            </div>
          </div>

          <div>
            <label
              htmlFor={publishDateInputId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.drawer.publishDateLabel}
            </label>
            <input
              id={publishDateInputId}
              type="date"
              disabled={isReadOnly}
              value={formValues.publishDate}
              onChange={(event) =>
                updateField("publishDate", event.target.value)
              }
              className="mt-1.5 block min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
            />
          </div>

          <div>
            <label
              htmlFor={notesTextareaId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.drawer.notesLabel}
            </label>
            <textarea
              id={notesTextareaId}
              rows={4}
              disabled={isReadOnly}
              value={formValues.notes}
              onChange={(event) => updateField("notes", event.target.value)}
              placeholder={messages.drawer.notesPlaceholder}
              className="mt-1.5 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3.5 py-2.5 text-base text-[var(--v1-text)] placeholder:text-[var(--v1-text-muted)] disabled:opacity-60"
            />
          </div>

          {!isReadOnly && (
            <p className="text-sm text-[var(--v1-text-muted)]">
              {messages.drawer.draftSavedNote}
            </p>
          )}
        </div>
      </V1DetailDrawer>
    </div>
  );
}
