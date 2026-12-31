"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ContentDetailDrawer } from "@/components/v1/planner/ContentDetailDrawer";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import type { ContentItemDto } from "@/lib/v1/dal/dto";
import { V1_PLATFORMS, type V1Platform } from "@/lib/v1/dal/constants";
import type { ReferenceAccountDto } from "@/lib/v1/dal/references";
import type { ContentPillarDto } from "@/lib/v1/dal/workspace-settings";

interface IdeasWorkspaceClientProps {
  initialIdeas: ContentItemDto[];
  initialReferences: ReferenceAccountDto[];
  pillars: ContentPillarDto[];
}

export function IdeasWorkspaceClient({
  initialIdeas,
  initialReferences,
  pillars,
}: IdeasWorkspaceClientProps) {
  const {
    messages,
    workspace,
    role,
    writeWorkspaceCache,
    invalidateWorkspaceCache,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();
  const isReadOnly = role === "viewer";
  const canWrite =
    role === "owner" || role === "manager" || role === "secretary";

  const [tab, setTab] = useState<"ideas" | "references">("ideas");
  const [ideas, setIdeas] = useState<ContentItemDto[]>(initialIdeas);
  const [references, setReferences] =
    useState<ReferenceAccountDto[]>(initialReferences);
  const [quickTitle, setQuickTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [activeIdeaId, setActiveIdeaId] = useState<string | null>(null);
  const [refDrawerOpen, setRefDrawerOpen] = useState(false);
  const [editingRef, setEditingRef] = useState<ReferenceAccountDto | null>(null);
  const [refPlatform, setRefPlatform] = useState<V1Platform>("tiktok");
  const [refLabel, setRefLabel] = useState("");
  const [refUrl, setRefUrl] = useState("");
  const [refNotes, setRefNotes] = useState("");

  const refLabelId = useId();
  const refUrlId = useId();
  const refPlatformId = useId();
  const refNotesId = useId();
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const clearedEpochRef = useRef(workspaceClearedEpoch);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    setIdeas([]);
    setReferences([]);
    setActiveIdeaId(null);
    setRefDrawerOpen(false);
    setEditingRef(null);
  }, [workspaceClearedEpoch]);

  const reloadIdeas = useCallback(async () => {
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content?unscheduled=1&limit=50`,
      { method: "GET", cache: "no-store", credentials: "same-origin" }
    );
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      items?: ContentItemDto[];
    } | null;
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      clearWorkspaceClientState();
      setIdeas([]);
      setReferences([]);
      setActiveIdeaId(null);
      setRefDrawerOpen(false);
      setEditingRef(null);
      return;
    }
    if (res.ok && data?.ok) {
      writeWorkspaceCache("ideas:default", data);
      setIdeas(data.items ?? []);
    }
  }, [workspace.id, clearWorkspaceClientState, writeWorkspaceCache]);

  useEffect(() => {
    writeWorkspaceCache("ideas:default", { ok: true, items: initialIdeas });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

  const reloadReferences = useCallback(async () => {
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/references?limit=50`,
      { method: "GET", cache: "no-store", credentials: "same-origin" }
    );
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      clearWorkspaceClientState();
      setIdeas([]);
      setReferences([]);
      setActiveIdeaId(null);
      setRefDrawerOpen(false);
      setEditingRef(null);
      return;
    }
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      items?: ReferenceAccountDto[];
    } | null;
    if (res.ok && data?.ok) {
      setReferences(data.items ?? []);
    }
  }, [workspace.id, clearWorkspaceClientState]);

  const handleQuickCapture = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickTitle.trim();
    if (!trimmed || !canWrite || submitting) {
      return;
    }
    setSubmitting(true);
    setErrorBanner(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({ title: trimmed, status: "idea" }),
        }
      );
      if (res.ok) {
        setQuickTitle("");
        invalidateWorkspaceCache("ideas:");
        invalidateWorkspaceCache("planner:");
        await reloadIdeas();
      } else {
        setErrorBanner(messages.app.genericError);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const openNewRef = (el?: HTMLElement | null) => {
    if (el) returnFocusRef.current = el;
    setEditingRef(null);
    setRefPlatform("tiktok");
    setRefLabel("");
    setRefUrl("");
    setRefNotes("");
    setErrorBanner(null);
    setRefDrawerOpen(true);
  };

  const openEditRef = (ref: ReferenceAccountDto, el?: HTMLElement | null) => {
    if (el) returnFocusRef.current = el;
    setEditingRef(ref);
    setRefPlatform(ref.platform);
    setRefLabel(ref.accountLabel);
    setRefUrl(ref.url);
    setRefNotes(ref.notes ?? "");
    setErrorBanner(null);
    setRefDrawerOpen(true);
  };

  const handleSaveRef = async () => {
    if (!canWrite || submitting) return;
    setSubmitting(true);
    setErrorBanner(null);
    try {
      const isCreate = editingRef === null;
      const url = isCreate
        ? `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/references`
        : `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/references/${encodeURIComponent(editingRef!.id)}`;
      const res = await fetch(url, {
        method: isCreate ? "POST" : "PATCH",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          ...(editingRef ? { expectedVersion: editingRef.version } : {}),
          platform: refPlatform,
          accountLabel: refLabel.trim(),
          url: refUrl.trim(),
          notes: refNotes.trim() || null,
        }),
      });
      if (!res.ok) {
        setErrorBanner(messages.app.genericError);
        return;
      }
      setRefDrawerOpen(false);
      await reloadReferences();
    } finally {
      setSubmitting(false);
    }
  };

  const handleArchiveRef = async () => {
    if (!editingRef || !canWrite || submitting) return;
    setSubmitting(true);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/references/${encodeURIComponent(editingRef.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: editingRef.version }),
        }
      );
      if (res.ok) {
        setRefDrawerOpen(false);
        await reloadReferences();
      } else {
        setErrorBanner(messages.app.genericError);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const activeIdea = activeIdeaId
    ? ideas.find((i) => i.id === activeIdeaId) ?? null
    : null;
  const platformMap = messages.platforms as Record<string, string>;

  return (
    <div className="space-y-4" data-v1-page="ideas">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
          {messages.ideas.title}
        </h1>

        <div
          role="tablist"
          className="inline-flex rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "ideas"}
            data-v1-ideas-tab="ideas"
            onClick={() => setTab("ideas")}
            className={`inline-flex min-h-[44px] items-center rounded-[6px] px-3 text-sm font-medium ${
              tab === "ideas"
                ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                : "text-[var(--v1-text-muted)]"
            }`}
          >
            {messages.ideas.tabIdeas} ({ideas.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "references"}
            data-v1-ideas-tab="references"
            onClick={() => setTab("references")}
            className={`inline-flex min-h-[44px] items-center rounded-[6px] px-3 text-sm font-medium ${
              tab === "references"
                ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                : "text-[var(--v1-text-muted)]"
            }`}
          >
            {messages.ideas.tabReferences} ({references.length})
          </button>
        </div>
      </div>

      {errorBanner && (
        <p
          role="alert"
          className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
        >
          {errorBanner}
        </p>
      )}

      {tab === "ideas" && (
        <div className="space-y-4">
          {canWrite && (
            <form
              onSubmit={handleQuickCapture}
              className="flex flex-wrap gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3"
            >
              <input
                type="text"
                value={quickTitle}
                onChange={(e) => setQuickTitle(e.target.value)}
                placeholder={messages.ideas.quickCapturePlaceholder}
                aria-label={messages.ideas.quickCapturePlaceholder}
                data-v1-idea-quick-input="true"
                className="v1-input min-w-[200px] flex-1"
              />
              <button
                type="submit"
                disabled={submitting || quickTitle.trim().length === 0}
                data-v1-idea-quick-submit="true"
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-60"
              >
                {messages.ideas.quickCaptureButton}
              </button>
            </form>
          )}

          {ideas.length === 0 ? (
            <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6">
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.ideas.emptyIdeas}
              </p>
            </section>
          ) : (
            <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
              {ideas.map((idea) => (
                <li
                  key={idea.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                      {idea.code}
                    </p>
                    <p className="font-medium text-[var(--v1-text)]">
                      {idea.title}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <V1StatusBadge status={idea.status} messages={messages} />
                    <button
                      type="button"
                      onClick={(e) => {
                        returnFocusRef.current = e.currentTarget;
                        setActiveIdeaId(idea.id);
                      }}
                      className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.ideas.promoteButton}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === "references" && (
        <div className="space-y-4">
          {canWrite && (
            <div>
              <button
                type="button"
                data-v1-new-ref-button="true"
                onClick={(e) => openNewRef(e.currentTarget)}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
              >
                {messages.ideas.newReferenceButton}
              </button>
            </div>
          )}

          {references.length === 0 ? (
            <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6">
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.ideas.emptyReferences}
              </p>
            </section>
          ) : (
            <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
              {references.map((ref) => (
                <li
                  key={ref.id}
                  data-v1-ref-row={ref.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-[var(--v1-text)]">
                      {ref.accountLabel}
                    </p>
                    <a
                      href={ref.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block truncate text-xs text-[var(--v1-accent)] underline"
                    >
                      {platformMap[ref.platform] ?? ref.platform} · {ref.url}
                    </a>
                    {ref.notes && (
                      <p className="mt-1 text-xs text-[var(--v1-text-muted)]">
                        {ref.notes}
                      </p>
                    )}
                  </div>
                  {canWrite && (
                    <button
                      type="button"
                      onClick={(e) => openEditRef(ref, e.currentTarget)}
                      className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)]"
                    >
                      {messages.app.edit}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <ContentDetailDrawer
        open={activeIdea !== null}
        draftKey={activeIdea ? `idea:${activeIdea.id}` : null}
        item={activeIdea}
        pillars={pillars}
        onClose={() => setActiveIdeaId(null)}
        onSaved={() => {
          setActiveIdeaId(null);
          void reloadIdeas();
        }}
        returnFocusToRef={returnFocusRef}
      />

      <V1DetailDrawer
        open={refDrawerOpen}
        title={
          editingRef
            ? messages.ideas.editReferenceTitle
            : messages.ideas.newReferenceButton
        }
        isDirty={false}
        onClose={() => setRefDrawerOpen(false)}
        onDiscardAndClose={() => setRefDrawerOpen(false)}
        returnFocusToRef={returnFocusRef}
        messages={messages}
        footer={
          <div className="flex items-center justify-between gap-2">
            {editingRef && canWrite ? (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleArchiveRef()}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-sm font-medium text-[var(--v1-danger)]"
              >
                {messages.app.archive}
              </button>
            ) : (
              <span />
            )}
            {!isReadOnly && (
              <button
                type="button"
                disabled={
                  submitting ||
                  refLabel.trim().length === 0 ||
                  refUrl.trim().length === 0
                }
                data-v1-ref-save="true"
                onClick={() => void handleSaveRef()}
                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-60"
              >
                {submitting ? messages.app.saving : messages.app.save}
              </button>
            )}
          </div>
        }
      >
        <div className="space-y-4">
          <div>
            <label
              htmlFor={refPlatformId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.ideas.refPlatformField}
            </label>
            <select
              id={refPlatformId}
              value={refPlatform}
              onChange={(e) => setRefPlatform(e.target.value as V1Platform)}
              className="v1-select mt-1 w-full"
            >
              {V1_PLATFORMS.map((pl) => (
                <option key={pl} value={pl}>
                  {platformMap[pl] ?? pl}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor={refLabelId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.ideas.refLabelField}
            </label>
            <input
              id={refLabelId}
              type="text"
              value={refLabel}
              onChange={(e) => setRefLabel(e.target.value)}
              className="v1-input mt-1 w-full"
            />
          </div>
          <div>
            <label
              htmlFor={refUrlId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.ideas.refUrlField}
            </label>
            <input
              id={refUrlId}
              type="url"
              value={refUrl}
              placeholder="https://..."
              onChange={(e) => setRefUrl(e.target.value)}
              className="v1-input mt-1 w-full"
            />
          </div>
          <div>
            <label
              htmlFor={refNotesId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.ideas.refNotesField}
            </label>
            <textarea
              id={refNotesId}
              rows={3}
              value={refNotes}
              onChange={(e) => setRefNotes(e.target.value)}
              className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)]"
            />
          </div>
        </div>
      </V1DetailDrawer>
    </div>
  );
}
