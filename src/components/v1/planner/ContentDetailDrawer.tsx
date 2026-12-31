"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  useV1Shell,
  type V1ContentDraft,
} from "@/components/v1/shell/V1ShellContext";
import { isWorkspaceAccessLossStatus } from "@/lib/v1/shell/workspace-cache";
import { V1DetailDrawer } from "@/components/v1/ui/DetailDrawer";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import { V1DrawerSkeleton } from "@/components/v1/ui/V1Skeleton";
import type { ContentDetailDto, ContentLinkDto } from "@/lib/v1/dal/content";
import type { ContentItemDto } from "@/lib/v1/dal/dto";
import type { ContentLinkedItemDto, ScopedItemDto } from "@/lib/v1/dal/items";
import type { ContentReviewStateDto } from "@/lib/v1/dal/reviews";
import { V1_PLATFORMS } from "@/lib/v1/dal/constants";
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
import { getTimelineSequenceWarnings } from "@/lib/v1/ui/dates";

type DrawerTab =
  | "overview"
  | "production"
  | "links"
  | "reviews"
  | "items"
  | "activity";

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
  onAccessDenied?: (code?: string, requestId?: string | null) => void;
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
    acceptedDate: item?.acceptedDate ?? "",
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
    acceptedDate: draft.acceptedDate ?? "",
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
  onAccessDenied,
  returnFocusToRef,
}: ContentDetailDrawerProps) {
  const {
    locale,
    messages,
    workspace,
    role,
    modules,
    flags,
    getDraft,
    setDraft,
    clearDraft,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();

  const titleId = useId();
  const statusId = useId();
  const pillarId = useId();
  const formatId = useId();
  const goalId = useId();
  const contentTypeId = useId();
  const mediaKindId = useId();
  const progressId = useId();
  const acceptedDateId = useId();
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
  const reviewUrlInputId = useId();
  const reviewNoteInputId = useId();
  const reviewCommentInputId = useId();
  const itemSearchInputId = useId();
  const itemQtyInputId = useId();

  const isCreate = item === null;
  const isReadOnly = role === "viewer";
  const isKol = role === "kol";
  const canStaffWrite =
    role === "owner" || role === "manager" || role === "secretary";
  const canSubmitReview = canStaffWrite || isKol;
  const canDecideReview = role === "owner" || role === "manager";
  const itemsModuleEnabled =
    modules.items !== false && flags.items !== false;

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

  // U04: Submissions & append-only review state (SEC25)
  const [reviewState, setReviewState] = useState<ContentReviewStateDto | null>(
    null
  );
  const [loadingReviews, setLoadingReviews] = useState(false);
  const [reviewUrl, setReviewUrl] = useState("");
  const [reviewNote, setReviewNote] = useState("");
  const [reviewSubmitKey, setReviewSubmitKey] = useState(() =>
    crypto.randomUUID()
  );
  const [reviewComment, setReviewComment] = useState("");
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewMessage, setReviewMessage] = useState<{
    kind: "error" | "info";
    text: string;
  } | null>(null);

  // U04: Linked items (content_items_items) scoped by contentId
  const [linkedItemsState, setLinkedItemsState] = useState<{
    contentId: string;
    items: ContentLinkedItemDto[];
  } | null>(null);
  const [itemSearchQuery, setItemSearchQuery] = useState("");
  const [itemCandidates, setItemCandidates] = useState<ScopedItemDto[]>([]);
  const [selectedAttachItemId, setSelectedAttachItemId] = useState("");
  const [attachQuantity, setAttachQuantity] = useState("1");
  const [itemsBusy, setItemsBusy] = useState(false);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const onCloseRef = useRef(onClose);
  const onAccessDeniedRef = useRef(onAccessDenied);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    onAccessDeniedRef.current = onAccessDenied;
  }, [onAccessDenied]);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    setDetailData(null);
    setReviewState(null);
    setLinkedItemsState(null);
    setItemCandidates([]);
    if (open) {
      onCloseRef.current();
    }
  }, [workspaceClearedEpoch, open]);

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
        if (
          !cancelled &&
          (res.status === 401 || res.status === 403 || res.status === 404)
        ) {
          clearWorkspaceClientState();
          setDetailData(null);
          setReviewState(null);
          onCloseRef.current();
          return;
        }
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
  }, [open, item, workspace.id, clearWorkspaceClientState]);

  const loadReviews = useCallback(
    async (contentId: string) => {
      setLoadingReviews(true);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(contentId)}/reviews`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
          }
        );
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          clearWorkspaceClientState();
          setDetailData(null);
          setReviewState(null);
          onCloseRef.current();
          return;
        }
        if (res.ok) {
          const data = (await res.json()) as ContentReviewStateDto & {
            ok?: boolean;
          };
          setReviewState({
            contentId: data.contentId,
            currentContentVersion: data.currentContentVersion,
            latestRevision: data.latestRevision,
            isApprovedForCurrentVersion: Boolean(
              data.isApprovedForCurrentVersion
            ),
            hasStaleApproval: Boolean(data.hasStaleApproval),
            submissions: data.submissions ?? [],
          });
        }
      } catch {
        // Ignore transient errors
      } finally {
        setLoadingReviews(false);
      }
    },
    [workspace.id, clearWorkspaceClientState]
  );

  useEffect(() => {
    if (!open || !item) {
      return;
    }
    const contentId = item.id;
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(contentId)}/reviews`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        if (!cancelled) {
          if (isWorkspaceAccessLossStatus(res.status)) {
            const errData = (await res.json().catch(() => null)) as {
              code?: string;
              requestId?: string;
            } | null;
            clearWorkspaceClientState();
            setDetailData(null);
            setReviewState(null);
            setLinkedItemsState(null);
            onAccessDeniedRef.current?.(errData?.code, errData?.requestId);
            onCloseRef.current();
            return;
          }
          if (res.ok) {
            const data = (await res.json()) as ContentReviewStateDto & {
              ok?: boolean;
            };
            setReviewState({
              contentId: data.contentId,
              currentContentVersion: data.currentContentVersion,
              latestRevision: data.latestRevision,
              isApprovedForCurrentVersion: Boolean(
                data.isApprovedForCurrentVersion
              ),
              hasStaleApproval: Boolean(data.hasStaleApproval),
              submissions: data.submissions ?? [],
            });
          }
        }
      } catch {
        // Ignore abort/network errors
      }
      if (!itemsModuleEnabled || cancelled) {
        return;
      }
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(contentId)}/items`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        if (!cancelled) {
          if (isWorkspaceAccessLossStatus(res.status)) {
            const errData = (await res.json().catch(() => null)) as {
              code?: string;
              requestId?: string;
            } | null;
            clearWorkspaceClientState();
            setDetailData(null);
            setReviewState(null);
            setLinkedItemsState(null);
            onAccessDeniedRef.current?.(errData?.code, errData?.requestId);
            onCloseRef.current();
            return;
          }
          if (res.ok) {
            const data = (await res.json()) as {
              items?: ContentLinkedItemDto[];
            };
            setLinkedItemsState({ contentId, items: data.items ?? [] });
          }
        }
      } catch {
        // Ignore abort/network errors
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, item, itemsModuleEnabled, workspace.id, clearWorkspaceClientState]);

  // Search available items when staff uses Linked Items tab.
  useEffect(() => {
    if (!open || !item || !canStaffWrite || !itemsModuleEnabled || tab !== "items") {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const qs = new URLSearchParams({ limit: "20" });
        if (itemSearchQuery.trim()) {
          qs.set("q", itemSearchQuery.trim());
        }
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/items?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        if (isWorkspaceAccessLossStatus(res.status)) {
          const errData = (await res.json().catch(() => null)) as {
            code?: string;
            requestId?: string;
          } | null;
          clearWorkspaceClientState();
          setItemCandidates([]);
          setDetailData(null);
          setReviewState(null);
          setLinkedItemsState(null);
          onAccessDeniedRef.current?.(errData?.code, errData?.requestId);
          onCloseRef.current();
          return;
        }
        if (res.ok) {
          const data = (await res.json()) as { items?: ScopedItemDto[] };
          setItemCandidates(data.items ?? []);
        }
      } catch {
        // Ignore abort
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    open,
    item,
    canStaffWrite,
    itemsModuleEnabled,
    tab,
    itemSearchQuery,
    workspace.id,
    clearWorkspaceClientState,
  ]);

  const effectiveItem =
    detailData && item && detailData.item.id === item.id ? detailData.item : item;
  const effectiveReviewState =
    reviewState && item && reviewState.contentId === item.id ? reviewState : null;
  const linkedItems =
    linkedItemsState && item && linkedItemsState.contentId === item.id
      ? linkedItemsState.items
      : [];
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
    const hasUnsentReviewDraft =
      reviewUrl.trim().length > 0 ||
      reviewNote.trim().length > 0 ||
      reviewComment.trim().length > 0;
    return (
      hasUnsentReviewDraft ||
      normalizeDraftForDiff(form) !== normalizeDraftForDiff(baseline)
    );
  }, [draftKey, isReadOnly, form, baseline, reviewUrl, reviewNote, reviewComment]);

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
            acceptedDate: form.acceptedDate || null,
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
        message?: string;
        requestId?: string;
      } | null;

      const isKolFieldForbidden =
        res.status === 403 &&
        role === "kol" &&
        typeof data?.message === "string" &&
        data.message.includes("KOL cannot");
      if (isWorkspaceAccessLossStatus(res.status) && !isKolFieldForbidden) {
        clearWorkspaceClientState();
        setDetailData(null);
        setReviewState(null);
        setLinkedItemsState(null);
        onAccessDeniedRef.current?.(data?.code, data?.requestId);
        onCloseRef.current();
        return;
      }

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
      if (!isCreate) {
        void loadReviews(data.item.id);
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
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        clearWorkspaceClientState();
        setDetailData(null);
        setReviewState(null);
        setLinkedItemsState(null);
        onAccessDeniedRef.current?.(data?.code, data?.requestId);
        onCloseRef.current();
        return;
      }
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
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        clearWorkspaceClientState();
        setDetailData(null);
        setReviewState(null);
        setLinkedItemsState(null);
        onAccessDeniedRef.current?.(data?.code, data?.requestId);
        onCloseRef.current();
        return;
      }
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

  const handleSubmitRevision = async () => {
    if (!effectiveItem || !canSubmitReview || reviewBusy) return;
    const trimmedUrl = reviewUrl.trim();
    if (!trimmedUrl) return;

    setReviewBusy(true);
    setReviewMessage(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(effectiveItem.id)}/submissions`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": reviewSubmitKey,
          },
          body: JSON.stringify({
            url: trimmedUrl,
            note: reviewNote.trim() || null,
          }),
        }
      );
      if (isWorkspaceAccessLossStatus(res.status)) {
        const errData = (await res.json().catch(() => null)) as {
          code?: string;
          requestId?: string;
        } | null;
        clearWorkspaceClientState();
        setDetailData(null);
        setReviewState(null);
        setLinkedItemsState(null);
        onAccessDeniedRef.current?.(errData?.code, errData?.requestId);
        onCloseRef.current();
        return;
      }
      if (!res.ok) {
        setReviewMessage({
          kind: "error",
          text:
            res.status === 409
              ? messages.drawer.reviewConflictRefresh
              : messages.app.genericError,
        });
        await loadReviews(effectiveItem.id);
        return;
      }
      setReviewUrl("");
      setReviewNote("");
      setReviewSubmitKey(crypto.randomUUID());
      await loadReviews(effectiveItem.id);
    } catch {
      setReviewMessage({ kind: "error", text: messages.app.genericError });
    } finally {
      setReviewBusy(false);
    }
  };

  const handleDecideSubmission = async (
    submissionId: string,
    decision: "approved" | "changes_requested"
  ) => {
    if (!effectiveItem || !canDecideReview || reviewBusy) return;
    const trimmedComment = reviewComment.trim();
    if (decision === "changes_requested" && !trimmedComment) {
      setReviewMessage({
        kind: "error",
        text: messages.drawer.reviewCommentRequired,
      });
      return;
    }

    setReviewBusy(true);
    setReviewMessage(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(effectiveItem.id)}/reviews`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            submissionId,
            decision,
            comment: trimmedComment || null,
          }),
        }
      );
      if (isWorkspaceAccessLossStatus(res.status)) {
        const errData = (await res.json().catch(() => null)) as {
          code?: string;
          requestId?: string;
        } | null;
        clearWorkspaceClientState();
        setDetailData(null);
        setReviewState(null);
        setLinkedItemsState(null);
        onAccessDeniedRef.current?.(errData?.code, errData?.requestId);
        onCloseRef.current();
        return;
      }
      if (!res.ok) {
        setReviewMessage({
          kind: res.status === 409 ? "info" : "error",
          text:
            res.status === 409
              ? messages.drawer.reviewConflictRefresh
              : messages.app.genericError,
        });
        await loadReviews(effectiveItem.id);
        return;
      }
      setReviewComment("");
      await loadReviews(effectiveItem.id);
    } catch {
      setReviewMessage({ kind: "error", text: messages.app.genericError });
    } finally {
      setReviewBusy(false);
    }
  };

  const handleAttachLinkedItem = async () => {
    if (
      !effectiveItem ||
      !canStaffWrite ||
      !itemsModuleEnabled ||
      !selectedAttachItemId ||
      itemsBusy
    ) {
      return;
    }
    const qty = Math.max(1, Math.min(10000, Number(attachQuantity) || 1));
    setItemsBusy(true);
    setItemsError(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(effectiveItem.id)}/items`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemId: selectedAttachItemId,
            quantity: qty,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        items?: ContentLinkedItemDto[];
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        clearWorkspaceClientState();
        setDetailData(null);
        setReviewState(null);
        setLinkedItemsState(null);
        onAccessDeniedRef.current?.(data?.code, data?.requestId);
        onCloseRef.current();
        return;
      }
      if (!res.ok || !data?.items) {
        setItemsError(messages.app.genericError);
        return;
      }
      setLinkedItemsState({ contentId: effectiveItem.id, items: data.items });
      setSelectedAttachItemId("");
      setAttachQuantity("1");
    } catch {
      setItemsError(messages.app.genericError);
    } finally {
      setItemsBusy(false);
    }
  };

  const handleDetachLinkedItem = async (itemId: string) => {
    if (!effectiveItem || !canStaffWrite || !itemsModuleEnabled || itemsBusy) {
      return;
    }
    setItemsBusy(true);
    setItemsError(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/content/${encodeURIComponent(effectiveItem.id)}/items/${encodeURIComponent(itemId)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        items?: ContentLinkedItemDto[];
        code?: string;
        requestId?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        clearWorkspaceClientState();
        setDetailData(null);
        setReviewState(null);
        setLinkedItemsState(null);
        onAccessDeniedRef.current?.(data?.code, data?.requestId);
        onCloseRef.current();
        return;
      }
      if (!res.ok || !data?.items) {
        setItemsError(messages.app.genericError);
        return;
      }
      setLinkedItemsState({ contentId: effectiveItem.id, items: data.items });
    } catch {
      setItemsError(messages.app.genericError);
    } finally {
      setItemsBusy(false);
    }
  };

  const timelineWarnings = useMemo(
    () =>
      getTimelineSequenceWarnings({
        acceptedDate: form.acceptedDate,
        shootDate: form.shootDate,
        editDate: form.editDate,
        publishDate: form.publishDate,
      }),
    [form.acceptedDate, form.shootDate, form.editDate, form.publishDate]
  );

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
        setReviewUrl("");
        setReviewNote("");
        setReviewComment("");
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
                ["overview", messages.drawer.tabOverview, true],
                ["production", messages.drawer.tabProduction, true],
                ["links", messages.drawer.tabLinks, true],
                ["reviews", messages.drawer.tabReviews, !isCreate],
                ["items", messages.drawer.tabItems, !isCreate && itemsModuleEnabled],
                ["activity", messages.drawer.tabActivity, true],
              ] as const
            )
              .filter(([, , visible]) => visible)
              .map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  data-v1-content-tab={key}
                  onClick={() => setTab(key)}
                  className={`inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] px-3 text-sm font-medium transition-colors ${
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
              className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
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
                className="v1-input mt-1 block w-full"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <label
                  htmlFor={statusId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
                >
                  {messages.drawer.statusLabel}
                </label>
                <select
                  id={statusId}
                  disabled={isReadOnly}
                  value={form.status}
                  onChange={(e) => patchForm({ status: e.target.value })}
                  className="v1-select mt-1 w-full min-w-0"
                >
                  {statusChoices.map((st) => (
                    <option key={st} value={st}>
                      {statusMap[st] ?? st}
                    </option>
                  ))}
                </select>
              </div>

              <div className="min-w-0">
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
                  className="v1-select mt-1 w-full min-w-0"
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
                      className={`inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-[var(--v1-radius-control)] border px-3 text-xs font-medium transition-colors ${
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

            {/* 4-Step Timeline Block */}
            <section
              data-v1-content-timeline="true"
              className="space-y-3 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                  {messages.drawer.timelineTitle}
                </h3>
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
                    className="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-2.5 text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                  >
                    {messages.drawer.clearPublishDate}
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="min-w-0">
                  <label
                    htmlFor={acceptedDateId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.drawer.acceptedDateLabel}
                  </label>
                  <input
                    id={acceptedDateId}
                    type="date"
                    disabled={isReadOnly || isKol}
                    value={form.acceptedDate ?? ""}
                    onChange={(e) => patchForm({ acceptedDate: e.target.value })}
                    className="v1-input mt-1 w-full min-w-0"
                  />
                </div>
                <div className="min-w-0">
                  <label
                    htmlFor={shootDateId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.drawer.shootDateLabel}
                  </label>
                  <input
                    id={shootDateId}
                    type="date"
                    disabled={isReadOnly || isKol}
                    value={form.shootDate ?? ""}
                    onChange={(e) => patchForm({ shootDate: e.target.value })}
                    className="v1-input mt-1 w-full min-w-0"
                  />
                </div>
                <div className="min-w-0">
                  <label
                    htmlFor={editDateId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.drawer.editDateLabel}
                  </label>
                  <input
                    id={editDateId}
                    type="date"
                    disabled={isReadOnly || isKol}
                    value={form.editDate ?? ""}
                    onChange={(e) => patchForm({ editDate: e.target.value })}
                    className="v1-input mt-1 w-full min-w-0"
                  />
                </div>
                <div className="min-w-0">
                  <label
                    htmlFor={publishDateId}
                    className="block text-sm font-medium text-[var(--v1-text)]"
                  >
                    {messages.drawer.publishShortLabel}
                  </label>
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
                    className="v1-input mt-1 w-full min-w-0"
                  />
                </div>
              </div>

              {timelineWarnings.length > 0 && (
                <div
                  role="status"
                  data-v1-timeline-warning="true"
                  className="flex items-start gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] px-3 py-2 text-xs text-[var(--v1-warning)]"
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 20 20"
                    fill="currentColor"
                    className="mt-0.5 h-4 w-4 shrink-0"
                  >
                    <path
                      fillRule="evenodd"
                      d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z"
                      clipRule="evenodd"
                    />
                  </svg>
                  <span>{messages.drawer.timelineOrderWarning}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm font-medium text-[var(--v1-text)]">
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
                    className="v1-input w-40"
                  />
                )}
              </div>
            </section>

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
                  className="v1-select mt-1 w-full"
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
                  className="v1-select mt-1 w-full"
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
                  className="v1-select mt-1 w-full"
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
                  className="v1-select mt-1 w-full"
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
                className="v1-input mt-1 block w-full"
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
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <label
                  htmlFor={prodReceivedId}
                  className="block text-sm font-medium text-[var(--v1-text)]"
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
                  className="v1-input mt-1 w-full min-w-0"
                />
              </div>

              <div className="min-w-0">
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
                  className="v1-input v1-tabular mt-1 w-full min-w-0"
                />
              </div>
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
                className="v1-input mt-1 w-full"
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
                className="v1-input mt-1 w-full"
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
                        className="inline-flex min-h-[44px] shrink-0 items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-xs text-[var(--v1-danger)]"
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
                    className="v1-select w-full"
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
                    className="v1-select w-full"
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
                  className="v1-input w-full"
                />
                <input
                  type="text"
                  value={newLinkLabel}
                  onChange={(e) => setNewLinkLabel(e.target.value)}
                  placeholder={messages.drawer.linkLabelField}
                  aria-label={messages.drawer.linkLabelField}
                  className="v1-input w-full"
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

        {tab === "reviews" && (
          <div className="space-y-4" data-v1-content-reviews="true">
            {isCreate || !effectiveItem ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.drawer.reviewSaveContentFirst}
              </p>
            ) : (
              <>
                {effectiveReviewState?.isApprovedForCurrentVersion && (
                  <p
                    role="status"
                    data-v1-review-status="approved"
                    className="rounded-[var(--v1-radius-control)] border border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] px-3 py-2 text-sm text-[var(--v1-success)]"
                  >
                    {messages.drawer.reviewApprovedCurrent}
                  </p>
                )}

                {effectiveReviewState?.hasStaleApproval && (
                  <p
                    role="status"
                    data-v1-review-status="stale"
                    className="rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] px-3 py-2 text-sm text-[var(--v1-warning)]"
                  >
                    {messages.drawer.reviewStaleNotice}
                  </p>
                )}

                {reviewMessage && (
                  <p
                    role="alert"
                    data-v1-review-alert="true"
                    className={`rounded-[var(--v1-radius-control)] border px-3 py-2 text-sm ${
                      reviewMessage.kind === "error"
                        ? "border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] text-[var(--v1-danger)]"
                        : "border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] text-[var(--v1-warning)]"
                    }`}
                  >
                    {reviewMessage.text}
                  </p>
                )}

                {canSubmitReview && (
                  <div className="space-y-3 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3">
                    <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                      {messages.drawer.reviewSubmitHeading}
                    </h3>
                    <div>
                      <label
                        htmlFor={reviewUrlInputId}
                        className="block text-xs font-medium text-[var(--v1-text)]"
                      >
                        {messages.drawer.reviewUrlLabel}
                      </label>
                      <input
                        id={reviewUrlInputId}
                        type="url"
                        disabled={reviewBusy}
                        value={reviewUrl}
                        onChange={(e) => {
                          setReviewUrl(e.target.value);
                          setReviewSubmitKey(crypto.randomUUID());
                        }}
                        placeholder="https://..."
                        data-v1-submission-url="true"
                        className="v1-input mt-1 w-full"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={reviewNoteInputId}
                        className="block text-xs font-medium text-[var(--v1-text)]"
                      >
                        {messages.drawer.reviewNoteLabel}
                      </label>
                      <textarea
                        id={reviewNoteInputId}
                        rows={2}
                        disabled={reviewBusy}
                        value={reviewNote}
                        onChange={(e) => {
                          setReviewNote(e.target.value);
                          setReviewSubmitKey(crypto.randomUUID());
                        }}
                        placeholder={messages.drawer.reviewNotePlaceholder}
                        data-v1-submission-note="true"
                        className="mt-1 block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)]"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={reviewBusy || reviewUrl.trim().length === 0}
                      data-v1-submission-submit="true"
                      onClick={() => void handleSubmitRevision()}
                      className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)] disabled:opacity-50"
                    >
                      {reviewBusy
                        ? messages.drawer.reviewSubmitting
                        : messages.drawer.reviewSubmitButton}
                    </button>
                  </div>
                )}

                <div className="space-y-2">
                  <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                    {messages.drawer.reviewHistoryTitle}
                  </h3>
                  {loadingReviews && (
                    <V1DrawerSkeleton label={messages.app.loading} />
                  )}
                  {!loadingReviews &&
                    (!effectiveReviewState ||
                      effectiveReviewState.submissions.length === 0) && (
                      <p className="text-sm text-[var(--v1-text-muted)]">
                        {messages.drawer.reviewEmpty}
                      </p>
                    )}
                  {effectiveReviewState &&
                    effectiveReviewState.submissions.length > 0 && (
                    <ul className="space-y-3">
                      {effectiveReviewState.submissions.map((sub) => {
                        const canDecideThis =
                          canDecideReview &&
                          !sub.decision &&
                          sub.isLatest &&
                          sub.isCurrentVersion;
                        return (
                          <li
                            key={sub.id}
                            data-v1-submission-item={sub.id}
                            className="space-y-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3 text-sm"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="v1-tabular font-semibold text-[var(--v1-text)]">
                                  {messages.drawer.reviewRevisionLabel} #
                                  {sub.revision}
                                </span>
                                <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                                  ({messages.drawer.reviewVersionLabel} v
                                  {sub.contentVersion})
                                </span>
                                {sub.isLatest && sub.isCurrentVersion && (
                                  <span className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-active-pill)] px-2 py-0.5 text-xs font-medium text-[var(--v1-text)]">
                                    {messages.drawer.reviewLatestBadge}
                                  </span>
                                )}
                                {!sub.isCurrentVersion && (
                                  <span className="rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] px-2 py-0.5 text-xs font-medium text-[var(--v1-warning)]">
                                    {messages.drawer.reviewOutdatedBadge}
                                  </span>
                                )}
                              </div>
                              {sub.decision && (
                                <V1StatusBadge
                                  status={sub.decision.decision}
                                  messages={messages}
                                />
                              )}
                            </div>

                            <a
                              href={sub.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="block truncate text-xs text-[var(--v1-accent)] underline"
                            >
                              {sub.url}
                            </a>

                            {sub.note && (
                              <p className="text-xs text-[var(--v1-text)]">
                                {sub.note}
                              </p>
                            )}

                            <p className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                              {sub.submittedByName} ·{" "}
                              {new Date(sub.submittedAt).toLocaleString(
                                locale === "th" ? "th-TH" : "en-US",
                                { timeZone: "Asia/Bangkok" }
                              )}
                            </p>

                            {sub.decision && (
                              <div className="rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-2.5 py-2 text-xs">
                                <p className="text-[var(--v1-text-muted)]">
                                  {messages.drawer.reviewDecidedBy}:{" "}
                                  <span className="font-medium text-[var(--v1-text)]">
                                    {sub.decision.reviewerName}
                                  </span>
                                </p>
                                {sub.decision.comment && (
                                  <p className="mt-1 text-[var(--v1-text)]">
                                    {sub.decision.comment}
                                  </p>
                                )}
                              </div>
                            )}

                            {canDecideThis && (
                              <div className="space-y-2 border-t border-[var(--v1-border)] pt-2">
                                <label
                                  htmlFor={reviewCommentInputId}
                                  className="block text-xs font-medium text-[var(--v1-text)]"
                                >
                                  {messages.drawer.reviewCommentLabel}
                                </label>
                                <textarea
                                  id={reviewCommentInputId}
                                  rows={2}
                                  disabled={reviewBusy}
                                  value={reviewComment}
                                  onChange={(e) =>
                                    setReviewComment(e.target.value)
                                  }
                                  data-v1-review-comment="true"
                                  className="block w-full rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 py-2 text-sm text-[var(--v1-text)]"
                                />
                                <div className="flex flex-wrap gap-2">
                                  <button
                                    type="button"
                                    disabled={reviewBusy}
                                    data-v1-review-approve={sub.id}
                                    onClick={() =>
                                      void handleDecideSubmission(
                                        sub.id,
                                        "approved"
                                      )
                                    }
                                    className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-3 text-xs font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)] disabled:opacity-50"
                                  >
                                    {messages.drawer.reviewApproveButton}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={reviewBusy}
                                    data-v1-review-request-changes={sub.id}
                                    onClick={() =>
                                      void handleDecideSubmission(
                                        sub.id,
                                        "changes_requested"
                                      )
                                    }
                                    className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 text-xs font-semibold text-[var(--v1-danger)] disabled:opacity-50"
                                  >
                                    {messages.drawer.reviewRequestChangesButton}
                                  </button>
                                </div>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {tab === "items" && (
          <div className="space-y-4" data-v1-content-items="true">
            {!itemsModuleEnabled ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.drawer.linkedItemsDisabled}
              </p>
            ) : isCreate || !effectiveItem ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.drawer.linkedItemsSaveContentFirst}
              </p>
            ) : (
              <>
                {itemsError && (
                  <p
                    role="alert"
                    className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
                  >
                    {itemsError}
                  </p>
                )}

                {linkedItems.length === 0 && (
                  <p className="text-sm text-[var(--v1-text-muted)]">
                    {messages.drawer.linkedItemsEmpty}
                  </p>
                )}

                {linkedItems.length > 0 && (
                  <ul className="divide-y divide-[var(--v1-border)] rounded-[var(--v1-radius-control)] border border-[var(--v1-border)]">
                    {linkedItems.map(({ item: linked, quantity }) => (
                      <li
                        key={linked.id}
                        data-v1-linked-item={linked.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm"
                      >
                        <div className="min-w-0">
                          <p className="v1-tabular font-mono text-xs text-[var(--v1-text-muted)]">
                            {linked.code} · ×{quantity}
                          </p>
                          <p className="truncate font-medium text-[var(--v1-text)]">
                            {linked.name}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <V1StatusBadge
                            status={linked.status}
                            messages={messages}
                          />
                          {canStaffWrite && (
                            <button
                              type="button"
                              disabled={itemsBusy}
                              data-v1-detach-item={linked.id}
                              onClick={() =>
                                void handleDetachLinkedItem(linked.id)
                              }
                              className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-2.5 text-xs font-medium text-[var(--v1-danger)] disabled:opacity-50"
                            >
                              {messages.drawer.linkedItemsDetachButton}
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {canStaffWrite && (
                  <div className="space-y-3 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3">
                    <h3 className="text-sm font-semibold text-[var(--v1-text)]">
                      {messages.drawer.linkedItemsTitle}
                    </h3>
                    <div>
                      <label
                        htmlFor={itemSearchInputId}
                        className="sr-only"
                      >
                        {messages.drawer.linkedItemsSearchPlaceholder}
                      </label>
                      <input
                        id={itemSearchInputId}
                        type="search"
                        value={itemSearchQuery}
                        onChange={(e) => setItemSearchQuery(e.target.value)}
                        placeholder={
                          messages.drawer.linkedItemsSearchPlaceholder
                        }
                        className="v1-input w-full"
                      />
                    </div>

                    <div className="grid gap-2 sm:grid-cols-[1fr_100px]">
                      <select
                        aria-label={messages.drawer.linkedItemsTitle}
                        value={selectedAttachItemId}
                        onChange={(e) =>
                          setSelectedAttachItemId(e.target.value)
                        }
                        data-v1-attach-item-select="true"
                        className="v1-select w-full"
                      >
                        <option value="">{messages.app.none}</option>
                        {itemCandidates.map((cand) => (
                          <option key={cand.id} value={cand.id}>
                            {cand.code} · {cand.name}
                          </option>
                        ))}
                      </select>

                      <div>
                        <label
                          htmlFor={itemQtyInputId}
                          className="sr-only"
                        >
                          {messages.drawer.linkedItemsQuantityLabel}
                        </label>
                        <input
                          id={itemQtyInputId}
                          type="number"
                          min={1}
                          max={10000}
                          value={attachQuantity}
                          onChange={(e) => setAttachQuantity(e.target.value)}
                          className="v1-input v1-tabular w-full"
                        />
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={itemsBusy || !selectedAttachItemId}
                      data-v1-attach-item-submit="true"
                      onClick={() => void handleAttachLinkedItem()}
                      className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] hover:bg-[var(--v1-accent-hover)] disabled:opacity-50"
                    >
                      {messages.drawer.linkedItemsAttachButton}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {tab === "activity" && (
          <div className="space-y-4">
            {loadingDetail && (
              <V1DrawerSkeleton label={messages.app.loading} />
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
