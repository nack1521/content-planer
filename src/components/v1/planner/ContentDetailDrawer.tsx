"use client";

import { useEffect, useId, useMemo, useState } from "react";
import {
  useV1Shell,
  type V1ContentDraft,
} from "@/components/v1/shell/V1ShellContext";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import type { ContentDetailDto, ContentLinkDto } from "@/lib/v1/dal/content";
import type { ContentItemDto } from "@/lib/v1/dal/dto";
import { V1_PLATFORMS } from "@/lib/v1/dal/preferences";
import {
  CONTENT_FORMATS,
  CONTENT_GOALS,
  CONTENT_LINK_TYPES,
  CONTENT_STATUSES,
  CONTENT_TYPES,
  getBangkokTimeHHMM,
  KOL_EDITABLE_CONTENT_STATUSES,
  MEDIA_KINDS,
  parseBangkokDateTimeToUtcMs,
  type ContentLinkType,
} from "@/lib/v1/dal/validation";
import type { ContentPillarDto } from "@/lib/v1/dal/workspace-settings";

type DrawerTab = "overview" | "production" | "links" | "activity";

interface EditableLink {
  linkType: ContentLinkType;
  platform: string;
  url: string;
  label: string;
}

export interface ContentDetailDrawerProps {
  open: boolean;
  draftKey: string | null;
  item: ContentItemDto | null;
  defaultPublishDate?: string;
  defaultStatus?: string;
  pillars: ContentPillarDto[];
  isFavourited?: boolean;
  onToggleFavourite?: (contentId: string) => Promise<void>;
  onClose: () => void;
  onSaved: (saved: ContentItemDto, mode: "created" | "updated" | "duplicated" | "archived") => void;
  returnFocusToRef?: React.RefObject<HTMLElement | null>;
}

function buildBaseline(
  item: ContentItemDto | null,
  links: ContentLinkDto[],
  defaultPublishDate?: string,
  defaultStatus?: string
): V1ContentDraft {
  return {
    title: item?.title ?? "",
    objective: item?.objective ?? "",
    platforms: item?.platforms ?? [],
    format: item?.format ?? "",
    goal: item?.goal ?? "",
    contentType: item?.contentType ?? "other",
    mediaKind: item?.mediaKind ?? "video",
    pillarId: item?.pillarId ?? "",
    progress: item?.progress ?? 0,
    status: item?.status ?? defaultStatus ?? (defaultPublishDate ? "scheduled" : "idea"),
    publishDate: item?.publishDate ?? defaultPublishDate ?? "",
    publishTimeKnown: item?.publishTimeKnown ?? false,
    publishTime:
      item?.publishTimeKnown && item.publishAt !== null
        ? getBangkokTimeHHMM(item.publishAt)
        : "",
    productReceivedDate: item?.productReceivedDate ?? "",
    shootDate: item?.shootDate ?? "",
    editDate: item?.editDate ?? "",
    hook: item?.hook ?? "",
    productionDetail: item?.productionDetail ?? "",
    caption: item?.caption ?? "",
    cta: item?.cta ?? "",
    hashtagsText: (item?.hashtags ?? []).join(" "),
    notes: item?.notes ?? "",
    links: links.map((l) => ({
      linkType: l.linkType,
      platform: l.platform ?? "",
      url: l.url,
      label: l.label ?? "",
    })),
    updatedAt: 0,
  };
}

function normalizeDraftForDiff(draft: V1ContentDraft): string {
  return JSON.stringify({
    title: draft.title,
    objective: draft.objective ?? "",
    platforms: draft.platforms ?? [],
    format: draft.format ?? "",
    goal: draft.goal ?? "",
    contentType: draft.contentType ?? "other",
    mediaKind: draft.mediaKind ?? "video",
    pillarId: draft.pillarId ?? "",
    progress: draft.progress ?? 0,
    status: draft.status,
    publishDate: draft.publishDate,
    publishTimeKnown: Boolean(draft.publishTimeKnown),
    publishTime: draft.publishTime ?? "",
    productReceivedDate: draft.productReceivedDate ?? "",
    shootDate: draft.shootDate ?? "",
    editDate: draft.editDate ?? "",
    hook: draft.hook ?? "",
    productionDetail: draft.productionDetail ?? "",
    caption: draft.caption ?? "",
    cta: draft.cta ?? "",
    hashtagsText: draft.hashtagsText ?? "",
    notes: draft.notes,
    links: draft.links ?? [],
  });
}

export function ContentDetailDrawer({
  open,
  draftKey,
  item,
  defaultPublishDate,
  defaultStatus,
  pillars,
  isFavourited = false,
  onToggleFavourite,
  onClose,
  onSaved,
  returnFocusToRef,
}: ContentDetailDrawerProps) {
  const { locale, messages, workspace, role, getDraft, setDraft, clearDraft } =
    useV1Shell();

  const titleId = useId();
  const statusId = useId();
  const pillarId = useId();
  const formatId = useId();
  const goalId = useId();
  const contentTypeId = useId();
  const mediaKindId = useId();
  const progressId = useId();
  const publishDateId = useId();
  const publishTimeId = useId();
  const shootDateId = useId();
  const editDateId = useId();
  const prodReceivedId = useId();
  const objectiveId = useId();
  const hookId = useId();
  const prodDetailId = useId();
  const captionId = useId();
  const ctaId = useId();
  const hashtagsId = useId();
  const notesId = useId();

  const isCreate = item === null;
  const isReadOnly = role === "viewer";
  const isKol = role === "kol";
  const canStaffWrite =
    role === "owner" || role === "manager" || role === "secretary";

  const [tab, setTab] = useState<DrawerTab>("overview");
  const [detailData, setDetailData] = useState<ContentDetailDto | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);

  const [newLinkType, setNewLinkType] = useState<ContentLinkType>("asset");
  const [newLinkPlatform, setNewLinkPlatform] = useState<string>("");
  const [newLinkUrl, setNewLinkUrl] = useState("");
  const [newLinkLabel, setNewLinkLabel] = useState("");

  useEffect(() => {
    if (!open || !item) {
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    (async () => {
      setLoadingDetail(true);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(item.id)}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        if (!cancelled && res.ok) {
          const data = (await res.json()) as {
            item: ContentItemDto;
            links: ContentLinkDto[];
            tasks: ContentDetailDto["tasks"];
            activity: ContentDetailDto["activity"];
          };
          setDetailData({
            item: data.item,
            links: data.links ?? [],
            tasks: data.tasks ?? [],
            activity: data.activity ?? [],
          });
        }
      } catch {
        // Ignore abort/network errors; fallback to list item DTO.
      } finally {
        if (!cancelled) {
          setLoadingDetail(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, item, workspace.id]);

  const effectiveItem =
    detailData && item && detailData.item.id === item.id ? detailData.item : item;
  const effectiveLinks = useMemo(
    () =>
      detailData && item && detailData.item.id === item.id ? detailData.links : [],
    [detailData, item]
  );

  const baseline = useMemo(
    () =>
      buildBaseline(
        effectiveItem,
        effectiveLinks,
        defaultPublishDate,
        defaultStatus
      ),
    [effectiveItem, effectiveLinks, defaultPublishDate, defaultStatus]
  );

  const storedDraft = draftKey ? getDraft(draftKey) : null;
  const form: V1ContentDraft = useMemo(
    () => ({
      ...baseline,
      ...(storedDraft ?? {}),
      platforms: storedDraft?.platforms ?? baseline.platforms ?? [],
      links: storedDraft?.links ?? baseline.links ?? [],
    }),
    [baseline, storedDraft]
  );

  const isDirty = useMemo(() => {
    if (!draftKey || isReadOnly) {
      return false;
    }
    return normalizeDraftForDiff(form) !== normalizeDraftForDiff(baseline);
  }, [draftKey, isReadOnly, form, baseline]);

  const patchForm = (patch: Partial<V1ContentDraft>) => {
    if (!draftKey || isReadOnly) {
      return;
    }
    setErrorBanner(null);
    setDraft(draftKey, {
      ...form,
      ...patch,
      updatedAt: (form.updatedAt ?? 0) + 1,
    });
  };

  const togglePlatform = (platform: string) => {
    const current = form.platforms ?? [];
    const next = current.includes(platform)
      ? current.filter((p) => p !== platform)
      : [...current, platform];
    patchForm({ platforms: next });
  };

  const handleAddLink = () => {
    const trimmedUrl = newLinkUrl.trim();
    if (!trimmedUrl) {
      return;
    }
    const nextLinks: EditableLink[] = [
      ...(form.links ?? []),
      {
        linkType: newLinkType,
        platform: newLinkPlatform,
        url: trimmedUrl,
        label: newLinkLabel.trim(),
      },
    ];
    patchForm({ links: nextLinks });
    setNewLinkUrl("");
    setNewLinkLabel("");
    setNewLinkPlatform("");
  };

  const handleRemoveLink = (index: number) => {
    const nextLinks = (form.links ?? []).filter((_, i) => i !== index);
    patchForm({ links: nextLinks });
  };

  const handleSave = async () => {
    if (submitting || isReadOnly) {
      return;
    }
    setSubmitting(true);
    setErrorBanner(null);

    try {
      const hashtags = (form.hashtagsText ?? "")
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean);

      const linksPayload = (form.links ?? []).map((l) => ({
        linkType: l.linkType,
        platform: l.platform || null,
        url: l.url,
        label: l.label || null,
      }));

      let publishAt: number | null = null;
      const publishTimeKnown = Boolean(form.publishTimeKnown && form.publishDate);
      if (publishTimeKnown && form.publishDate) {
        const hhmm = (form.publishTime || "09:00").trim();
        publishAt = parseBangkokDateTimeToUtcMs(form.publishDate, hhmm);
      }

      const payload: Record<string, unknown> = isKol
        ? {
            expectedVersion: effectiveItem?.version,
            status: form.status,
            progress: Number(form.progress ?? 0),
            hook: form.hook || null,
            productionDetail: form.productionDetail || null,
            caption: form.caption || null,
            cta: form.cta || null,
            hashtags,
            links: linksPayload,
          }
        : {
            ...(effectiveItem ? { expectedVersion: effectiveItem.version } : {}),
            title: form.title,
            objective: form.objective || null,
            platforms: form.platforms ?? [],
            format: form.format || null,
            goal: form.goal || null,
            contentType: form.contentType || "other",
            mediaKind: form.mediaKind || "video",
            pillarId: form.pillarId || null,
            status: form.status,
            progress: Number(form.progress ?? 0),
            publishDate: form.publishDate || null,
            publishTimeKnown,
            publishAt: publishTimeKnown ? publishAt : null,
            productReceivedDate: form.productReceivedDate || null,
            shootDate: form.shootDate || null,
            editDate: form.editDate || null,
            hook: form.hook || null,
            productionDetail: form.productionDetail || null,
            caption: form.caption || null,
            cta: form.cta || null,
            hashtags,
            notes: form.notes || null,
            links: linksPayload,
          };

      const url = isCreate
        ? `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content`
        : `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(effectiveItem!.id)}`;

      const res = await fetch(url, {
        method: isCreate ? "POST" : "PATCH",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
      });

      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        item?: ContentItemDto;
        code?: string;
        requestId?: string;
      } | null;

      if (!res.ok || !data?.item) {
        const msg =
          res.status === 409
            ? messages.app.conflictError
            : messages.app.genericError;
        setErrorBanner({
          text: msg,
          requestId: data?.requestId ?? null,
        });
        return;
      }

      if (draftKey) {
        clearDraft(draftKey);
      }
      onSaved(data.item, isCreate ? "created" : "updated");
    } catch {
      setErrorBanner({ text: messages.app.genericError, requestId: null });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDuplicate = async () => {
    if (!effectiveItem || submitting || !canStaffWrite) {
      return;
    }
    setSubmitting(true);
    setErrorBanner(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(effectiveItem.id)}/duplicate`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: "{}",
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        item?: ContentItemDto;
        requestId?: string;
      } | null;
      if (!res.ok || !data?.item) {
        setErrorBanner({
          text: messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      if (draftKey) {
        clearDraft(draftKey);
      }
      onSaved(data.item, "duplicated");
    } catch {
      setErrorBanner({ text: messages.app.genericError, requestId: null });
    } finally {
      setSubmitting(false);
    }
  };

  const handleArchive = async () => {
    if (!effectiveItem || submitting || !canStaffWrite) {
      return;
    }
    setSubmitting(true);
    setErrorBanner(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(effectiveItem.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({ expectedVersion: effectiveItem.version }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        requestId?: string;
      } | null;
      if (!res.ok) {
        setErrorBanner({
          text:
            res.status === 409
              ? messages.app.conflictError
              : messages.app.genericError,
          requestId: data?.requestId ?? null,
        });
        return;
      }
      if (draftKey) {
        clearDraft(draftKey);
      }
      onSaved(effectiveItem, "archived");
    } catch {
      setErrorBanner({ text: messages.app.genericError, requestId: null });
    } finally {
      setSubmitting(false);
    }
  };

  const statusChoices = isKol ? KOL_EDITABLE_CONTENT_STATUSES : CONTENT_STATUSES;
  const drawerTitle = isCreate
    ? messages.drawer.newDraftTitle
    : effectiveItem?.title || messages.drawer.detailTitle;

  const statusMap = messages.status as Record<string, string>;
  const platformMap = messages.platforms as Record<string, string>;
  const formatMap = messages.formats as Record<string, string>;
  const goalMap = messages.goals as Record<string, string>;
  const contentTypeMap = messages.contentTypes as Record<string, string>;
  const mediaKindMap = messages.mediaKinds as Record<string, string>;
  const linkTypeMap = messages.linkTypes as Record<string, string>;

  return (
    <V1DetailDrawer
      open={open}
      title={drawerTitle}
      subtitle={effectiveItem?.code}
      isDirty={isDirty}
      onClose={onClose}
      onDiscardAndClose={() => {
        if (draftKey) {
          clearDraft(draftKey);
        }
        onClose();
      }}
      returnFocusToRef={returnFocusToRef}
      messages={messages}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {!isCreate && canStaffWrite && (
              <>
                <button
                  type="button"
                  disabled={submitting}
                  data-v1-content-duplicate="true"
                  onClick={() => void handleDuplicate()}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)] disabled:opacity-60"
                >
                  {messages.app.duplicate}
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  data-v1-content-archive="true"
                  onClick={() => void handleArchive()}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-sm font-medium text-[var(--v1-danger)] hover:opacity-90 disabled:opacity-60"
                >
                  {messages.app.archive}
                </button>
              </>
            )}
            {isDirty && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  if (draftKey) {
                    clearDraft(draftKey);
                  }
                }}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
              >
                {messages.drawer.clearDraft}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {!isReadOnly && (
              <button
                type="button"
                disabled={submitting || form.title.trim().length === 0}
                data-v1-content-save="true"
                onClick={() => void handleSave()}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)] disabled:opacity-60"
              >
                {submitting ? messages.app.saving : messages.app.save}
              </button>
            )}
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {isReadOnly && (
          <p className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] px-3 py-2 text-sm text-[var(--v1-text-muted)]">
            {messages.drawer.readOnlyHint}
          </p>
        )}

        {errorBanner && (
          <div
            role="alert"
            data-v1-drawer-error="true"
            className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
          >
            <p>{errorBanner.text}</p>
            {errorBanner.requestId && (
              <p className="mt-1 font-mono text-xs">
                {messages.app.requestRef}: {errorBanner.requestId}
              </p>
            )}
          </div>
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

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--v1-border)] pb-2">
          <div role="tablist" className="flex flex-wrap gap-1">
            {(
              [
                ["overview", messages.drawer.tabOverview],
                ["production", messages.drawer.tabProduction],
                ["links", messages.drawer.tabLinks],
                ["activity", messages.drawer.tabActivity],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                className={`inline-flex min-h-[40px] items-center rounded-[var(--v1-radius-control)] px-3 text-sm font-medium transition-colors ${
                  tab === key
                    ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                    : "text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {!isCreate && effectiveItem && onToggleFavourite && (
            <button
              type="button"
              onClick={() => void onToggleFavourite(effectiveItem.id)}
              className="inline-flex min-h-[40px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
            >
              {isFavourited
                ? messages.favourites.unpin
                : messages.favourites.pin}
            </button>
          )}
        </div>

        {tab === "overview" && (
          <div className="space-y-4">
            <div>
              <label
                htmlFor={titleId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.drawer.titleLabel}
              </label>
              <input
                id={titleId}
                type="text"
                disabled={isReadOnly || isKol}
                value={form.title}
                onChange={(e) => patchForm({ title: e.target.value })}
                placeholder={messages.drawer.titlePlaceholder}
                className="mt-1 block min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-base text-[var(--v1-text)] disabled:opacity-60"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor={statusId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.statusLabel}
                </label>
                <div className="mt-1 flex items-center gap-2">
                  <select
                    id={statusId}
                    disabled={isReadOnly}
                    value={form.status}
                    onChange={(e) => patchForm({ status: e.target.value })}
                    className="min-h-[44px] min-w-0 flex-1 rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
                  >
                    {statusChoices.map((st) => (
                      <option key={st} value={st}>
                        {statusMap[st] ?? st}
                      </option>
                    ))}
                  </select>
                  <V1StatusBadge status={form.status} messages={messages} />
                </div>
              </div>

              <div>
                <label
                  htmlFor={pillarId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.pillarLabel}
                </label>
                <select
                  id={pillarId}
                  disabled={isReadOnly || isKol}
                  value={form.pillarId ?? ""}
                  onChange={(e) => patchForm({ pillarId: e.target.value })}
                  className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
                >
                  <option value="">{messages.app.none}</option>
                  {pillars.map((p) => (
                    <option key={p.id} value={p.id}>
                      {locale === "th" ? p.nameTh : p.nameEn}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <span className="block text-sm font-medium text-[var(--v1-text)]">
                {messages.drawer.platformsLabel}
              </span>
              <div className="mt-1.5 flex flex-wrap gap-2">
                {V1_PLATFORMS.map((pl) => {
                  const checked = (form.platforms ?? []).includes(pl);
                  return (
                    <button
                      key={pl}
                      type="button"
                      disabled={isReadOnly || isKol}
                      aria-pressed={checked}
                      onClick={() => togglePlatform(pl)}
                      className={`inline-flex min-h-[40px] items-center rounded-[var(--v1-radius-control)] border px-3 text-xs font-medium transition-colors ${
                        checked
                          ? "border-[var(--v1-accent)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]"
                          : "border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-[var(--v1-text-muted)]"
                      }`}
                    >
                      {platformMap[pl] ?? pl}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor={publishDateId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.publishDateLabel}
                </label>
                <div className="mt-1 flex items-center gap-2">
                  <input
                    id={publishDateId}
                    type="date"
                    disabled={isReadOnly || isKol}
                    value={form.publishDate}
                    onChange={(e) =>
                      patchForm({
                        publishDate: e.target.value,
                        ...(e.target.value === ""
                          ? { publishTimeKnown: false, publishTime: "" }
                          : {}),
                      })
                    }
                    className="min-h-[44px] min-w-0 flex-1 rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
                  />
                  {form.publishDate && !isReadOnly && !isKol && (
                    <button
                      type="button"
                      data-v1-clear-publish-date="true"
                      onClick={() =>
                        patchForm({
                          publishDate: "",
                          publishTimeKnown: false,
                          publishTime: "",
                          ...(form.status === "scheduled"
                            ? { status: "editing" }
                            : {}),
                        })
                      }
                      className="inline-flex min-h-[44px] shrink-0 items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    >
                      {messages.drawer.clearPublishDate}
                    </button>
                  )}
                </div>
              </div>

              <div>
                <label className="flex min-h-[24px] items-center gap-2 text-sm font-medium text-[var(--v1-text)]">
                  <input
                    type="checkbox"
                    disabled={isReadOnly || isKol || !form.publishDate}
                    checked={Boolean(form.publishTimeKnown && form.publishDate)}
                    onChange={(e) =>
                      patchForm({
                        publishTimeKnown: e.target.checked,
                        publishTime: e.target.checked
                          ? form.publishTime || "09:00"
                          : "",
                      })
                    }
                    className="h-4 w-4 accent-[var(--v1-accent)]"
                  />
                  <span>{messages.drawer.publishTimeKnownLabel}</span>
                </label>
                {form.publishTimeKnown && form.publishDate && (
                  <input
                    id={publishTimeId}
                    type="time"
                    disabled={isReadOnly || isKol}
                    aria-label={messages.drawer.publishTimeLabel}
                    value={form.publishTime || "09:00"}
                    onChange={(e) => patchForm({ publishTime: e.target.value })}
                    className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)]"
                  />
                )}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor={formatId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.formatLabel}
                </label>
                <select
                  id={formatId}
                  disabled={isReadOnly || isKol}
                  value={form.format ?? ""}
                  onChange={(e) => patchForm({ format: e.target.value })}
                  className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
                >
                  <option value="">{messages.app.none}</option>
                  {CONTENT_FORMATS.map((f) => (
                    <option key={f} value={f}>
                      {formatMap[f] ?? f}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor={goalId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.goalLabel}
                </label>
                <select
                  id={goalId}
                  disabled={isReadOnly || isKol}
                  value={form.goal ?? ""}
                  onChange={(e) => patchForm({ goal: e.target.value })}
                  className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
                >
                  <option value="">{messages.app.none}</option>
                  {CONTENT_GOALS.map((g) => (
                    <option key={g} value={g}>
                      {goalMap[g] ?? g}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor={contentTypeId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.contentTypeLabel}
                </label>
                <select
                  id={contentTypeId}
                  disabled={isReadOnly || isKol}
                  value={form.contentType ?? "other"}
                  onChange={(e) => patchForm({ contentType: e.target.value })}
                  className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
                >
                  {CONTENT_TYPES.map((ct) => (
                    <option key={ct} value={ct}>
                      {contentTypeMap[ct] ?? ct}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor={mediaKindId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.mediaKindLabel}
                </label>
                <select
                  id={mediaKindId}
                  disabled={isReadOnly || isKol}
                  value={form.mediaKind ?? "video"}
                  onChange={(e) => patchForm({ mediaKind: e.target.value })}
                  className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
                >
                  {MEDIA_KINDS.map((mk) => (
                    <option key={mk} value={mk}>
                      {mediaKindMap[mk] ?? mk}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label
                htmlFor={objectiveId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.drawer.objectiveLabel}
              </label>
              <input
                id={objectiveId}
                type="text"
                disabled={isReadOnly || isKol}
                value={form.objective ?? ""}
                onChange={(e) => patchForm({ objective: e.target.value })}
                className="mt-1 block min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
              />
            </div>

            {canStaffWrite && (
              <div>
                <label
                  htmlFor={notesId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.notesLabel}
                </label>
                <textarea
                  id={notesId}
                  rows={3}
                  disabled={isReadOnly}
                  value={form.notes}
                  onChange={(e) => patchForm({ notes: e.target.value })}
                  placeholder={messages.drawer.notesPlaceholder}
                  className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
                />
              </div>
            )}
          </div>
        )}

        {tab === "production" && (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label
                  htmlFor={prodReceivedId}
                  className="block text-xs font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.productReceivedDateLabel}
                </label>
                <input
                  id={prodReceivedId}
                  type="date"
                  disabled={isReadOnly || isKol}
                  value={form.productReceivedDate ?? ""}
                  onChange={(e) =>
                    patchForm({ productReceivedDate: e.target.value })
                  }
                  className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-2.5 text-sm text-[var(--v1-text)] disabled:opacity-60"
                />
              </div>
              <div>
                <label
                  htmlFor={shootDateId}
                  className="block text-xs font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.shootDateLabel}
                </label>
                <input
                  id={shootDateId}
                  type="date"
                  disabled={isReadOnly || isKol}
                  value={form.shootDate ?? ""}
                  onChange={(e) => patchForm({ shootDate: e.target.value })}
                  className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-2.5 text-sm text-[var(--v1-text)] disabled:opacity-60"
                />
              </div>
              <div>
                <label
                  htmlFor={editDateId}
                  className="block text-xs font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.editDateLabel}
                </label>
                <input
                  id={editDateId}
                  type="date"
                  disabled={isReadOnly || isKol}
                  value={form.editDate ?? ""}
                  onChange={(e) => patchForm({ editDate: e.target.value })}
                  className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-2.5 text-sm text-[var(--v1-text)] disabled:opacity-60"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor={progressId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.drawer.progressLabel}
              </label>
              <input
                id={progressId}
                type="number"
                min={0}
                max={100}
                disabled={isReadOnly}
                value={form.progress ?? 0}
                onChange={(e) =>
                  patchForm({
                    progress: Math.min(
                      100,
                      Math.max(0, Number(e.target.value) || 0)
                    ),
                  })
                }
                className="mt-1 min-h-[44px] w-32 rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor={hookId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.drawer.hookLabel}
              </label>
              <textarea
                id={hookId}
                rows={2}
                disabled={isReadOnly}
                value={form.hook ?? ""}
                onChange={(e) => patchForm({ hook: e.target.value })}
                className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor={prodDetailId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.drawer.productionDetailLabel}
              </label>
              <textarea
                id={prodDetailId}
                rows={3}
                disabled={isReadOnly}
                value={form.productionDetail ?? ""}
                onChange={(e) =>
                  patchForm({ productionDetail: e.target.value })
                }
                className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor={captionId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.drawer.captionLabel}
              </label>
              <textarea
                id={captionId}
                rows={3}
                disabled={isReadOnly}
                value={form.caption ?? ""}
                onChange={(e) => patchForm({ caption: e.target.value })}
                className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)] disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor={ctaId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.drawer.ctaLabel}
              </label>
              <input
                id={ctaId}
                type="text"
                disabled={isReadOnly}
                value={form.cta ?? ""}
                onChange={(e) => patchForm({ cta: e.target.value })}
                className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor={hashtagsId}
                className="block text-sm font-medium text-[var(--v1-text)]"
              >
                {messages.drawer.hashtagsLabel}
              </label>
              <input
                id={hashtagsId}
                type="text"
                disabled={isReadOnly}
                value={form.hashtagsText ?? ""}
                onChange={(e) => patchForm({ hashtagsText: e.target.value })}
                className="mt-1 min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)] disabled:opacity-60"
              />
            </div>
          </div>
        )}

        {tab === "links" && (
          <div className="space-y-4">
            {(form.links ?? []).length === 0 ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.drawer.linksEmpty}
              </p>
            ) : (
              <ul className="space-y-2">
                {(form.links ?? []).map((link, idx) => (
                  <li
                    key={`${link.url}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] px-3 py-2 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-[var(--v1-text)]">
                        {link.label || link.url}
                      </p>
                      <a
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="block truncate text-xs text-[var(--v1-accent)] underline"
                      >
                        {linkTypeMap[link.linkType] ?? link.linkType} · {link.url}
                      </a>
                    </div>
                    {!isReadOnly && (
                      <button
                        type="button"
                        onClick={() => handleRemoveLink(idx)}
                        className="inline-flex min-h-[40px] shrink-0 items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs text-[var(--v1-danger)]"
                      >
                        {messages.app.remove}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {!isReadOnly && (
              <div className="space-y-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] p-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <select
                    aria-label={messages.drawer.linkTypeLabel}
                    value={newLinkType}
                    onChange={(e) =>
                      setNewLinkType(e.target.value as ContentLinkType)
                    }
                    className="min-h-[44px] rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-2.5 text-sm text-[var(--v1-text)]"
                  >
                    {CONTENT_LINK_TYPES.map((lt) => (
                      <option key={lt} value={lt}>
                        {linkTypeMap[lt] ?? lt}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={messages.drawer.platformsLabel}
                    value={newLinkPlatform}
                    onChange={(e) => setNewLinkPlatform(e.target.value)}
                    className="min-h-[44px] rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-2.5 text-sm text-[var(--v1-text)]"
                  >
                    <option value="">{messages.app.none}</option>
                    {V1_PLATFORMS.map((pl) => (
                      <option key={pl} value={pl}>
                        {platformMap[pl] ?? pl}
                      </option>
                    ))}
                  </select>
                </div>
                <input
                  type="url"
                  value={newLinkUrl}
                  onChange={(e) => setNewLinkUrl(e.target.value)}
                  placeholder="https://..."
                  aria-label={messages.drawer.linkUrlLabel}
                  className="min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)]"
                />
                <input
                  type="text"
                  value={newLinkLabel}
                  onChange={(e) => setNewLinkLabel(e.target.value)}
                  placeholder={messages.drawer.linkLabelField}
                  aria-label={messages.drawer.linkLabelField}
                  className="min-h-[44px] w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm text-[var(--v1-text)]"
                />
                <button
                  type="button"
                  onClick={handleAddLink}
                  className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                >
                  {messages.drawer.addLink}
                </button>
              </div>
            )}
          </div>
        )}

        {tab === "activity" && (
          <div className="space-y-4">
            {loadingDetail && (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.app.loading}
              </p>
            )}
            {detailData && detailData.tasks.length > 0 && (
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                  {messages.drawer.linkedTasksTitle}
                </h3>
                <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-control)] border border-[var(--v1-border)]">
                  {detailData.tasks.map((t) => (
                    <li
                      key={t.id}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
                    >
                      <span className="truncate text-[var(--v1-text)]">
                        {t.title}
                      </span>
                      <V1StatusBadge status={t.status} messages={messages} />
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {!detailData || detailData.activity.length === 0 ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.drawer.activityEmpty}
              </p>
            ) : (
              <ul className="space-y-2">
                {detailData.activity.map((ev) => (
                  <li
                    key={ev.id}
                    className="flex items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 py-2 text-xs text-[var(--v1-text-muted)]"
                  >
                    <span className="font-mono text-[var(--v1-text)]">
                      {ev.action}
                    </span>
                    <span className="v1-tabular">
                      {new Date(ev.occurredAt).toLocaleString(
                        locale === "th" ? "th-TH" : "en-US",
                        { timeZone: "Asia/Bangkok" }
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </V1DetailDrawer>
  );
}
