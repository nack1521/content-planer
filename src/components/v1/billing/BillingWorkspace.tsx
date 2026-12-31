"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import "@/components/v1/billing/billing.css";
import {
  doesProfileMatchPaymentSnapshot,
  formatBillingApiError,
  formatSatangBaht,
  isQuotationExpiredByDate,
} from "@/components/v1/billing/billing-helpers";
import { ClientBookPanel } from "@/components/v1/billing/ClientBookPanel";
import { DocumentDetailPanel } from "@/components/v1/billing/DocumentDetailPanel";
import {
  DraftDocumentEditor,
  type DraftEditorSeed,
} from "@/components/v1/billing/DraftDocumentEditor";
import { IssuerProfilePanel } from "@/components/v1/billing/IssuerProfilePanel";
import { PrintSheet } from "@/components/v1/billing/PrintSheet";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { V1PaginationBar } from "@/components/v1/ui/V1PaginationBar";
import {
  V1DrawerSkeleton,
  V1InlineTableSkeleton,
} from "@/components/v1/ui/V1Skeleton";
import type {
  BillingClientDto,
  BillingDocType,
  BillingDocumentDetailDto,
  BillingDocumentDto,
  BillingDocumentStatus,
  BillingProfileDto,
  InstallmentPromptPayQrDto,
} from "@/lib/v1/dal/billing";
import type { FinanceItemDto } from "@/lib/v1/dal/finances";
import type { StakeholderDto } from "@/lib/v1/dal/stakeholders";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";
import {
  buildBillingSubTabUrl,
  DEFAULT_UI_PAGE_SIZE,
  parseBillingSubTab,
  parseUiPageSize,
  type BillingSubTab,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";

interface BillingWorkspaceProps {
  finances: FinanceItemDto[];
  stakeholders: StakeholderDto[];
  onRefreshFinances?: () => Promise<void> | void;
}

export function getDocumentStatusLabel(
  status: BillingDocumentStatus,
  messages: ReturnType<typeof useV1Shell>["messages"]
): string {
  const b = messages.billing;
  switch (status) {
    case "draft":
      return b.statusDraft;
    case "issued":
      return b.statusIssued;
    case "accepted":
      return b.statusAccepted;
    case "partially_paid":
      return b.statusPartiallyPaid;
    case "paid":
      return b.statusPaid;
    case "void":
      return b.statusVoid;
    case "expired":
      return b.statusExpired;
  }
}

async function waitForPrintSheetAssets(): Promise<void> {
  if (typeof document === "undefined") return;
  if (document.fonts && document.fonts.ready) {
    await document.fonts.ready.catch(() => {});
  }
  const sheet = document.querySelector<HTMLElement>(
    '[data-v1-billing-print-sheet="true"]'
  );
  if (!sheet) return;
  const imgs = Array.from(sheet.querySelectorAll("img"));
  await Promise.all(
    imgs.map((img) => {
      if (img.complete) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => resolve();
        img.addEventListener("load", done, { once: true });
        img.addEventListener("error", done, { once: true });
        window.setTimeout(done, 2500);
      });
    })
  );
}

function resolveSelectedQrInstId(
  detail: BillingDocumentDetailDto | null,
  currentInstId: string
): string {
  if (!detail) return "";
  const open = detail.installments.filter(
    (i) =>
      (i.status === "planned" || i.status === "receivable_created") &&
      i.netTransferSatang > 0
  );
  if (currentInstId && open.some((i) => i.id === currentInstId)) {
    return currentInstId;
  }
  return open[0]?.id ?? "";
}

export function BillingWorkspace(props: BillingWorkspaceProps) {
  const { workspace, role } = useV1Shell();
  // Keying by workspace + role immediately unmounts, aborts, and purges all sensitive billing state on switch
  return (
    <BillingWorkspaceInner
      key={`${workspace.id}:${role}`}
      {...props}
    />
  );
}

function BillingWorkspaceInner({
  finances,
  stakeholders,
  onRefreshFinances,
}: BillingWorkspaceProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const {
    locale,
    messages,
    workspace,
    role,
    flags,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();
  const b = messages.billing;
  const workspaceId = workspace.id;
  const canAccess =
    role === "owner" || role === "manager" || role === "secretary";
  const canEditProfile = role === "owner" || role === "manager";
  const uploadsEnabled = flags.uploads !== false;

  const initialSubTab = parseBillingSubTab(searchParams?.get("subtab"));
  const [subTab, setSubTab] = useState<BillingSubTab>(initialSubTab);
  const [accessDenied, setAccessDenied] = useState(!canAccess);

  const [profile, setProfile] = useState<BillingProfileDto | null>(null);
  const [profileLoading, setProfileLoading] = useState(canAccess);
  const [clients, setClients] = useState<BillingClientDto[]>([]);
  const [activeFinances, setActiveFinances] = useState<FinanceItemDto[]>([]);

  const [documents, setDocuments] = useState<BillingDocumentDto[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loadedDocsKey, setLoadedDocsKey] = useState<string | null>(null);
  const [docsRefreshSeq, setDocsRefreshSeq] = useState(0);
  const [docTypeFilter, setDocTypeFilter] = useState<"" | BillingDocType>("");
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<UiPageSize>(() =>
    initialSubTab === "documents"
      ? parseUiPageSize(searchParams?.get("limit"))
      : DEFAULT_UI_PAGE_SIZE
  );
  const [clientsPageSize, setClientsPageSize] = useState<UiPageSize>(() =>
    initialSubTab === "clients"
      ? parseUiPageSize(searchParams?.get("limit"))
      : DEFAULT_UI_PAGE_SIZE
  );
  const [totalPages, setTotalPages] = useState(1);

  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] =
    useState<BillingDocumentDetailDto | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeQr, setActiveQr] = useState<InstallmentPromptPayQrDto | null>(
    null
  );
  const [selectedQrInstId, setSelectedQrInstId] = useState<string>("");
  const [printing, setPrinting] = useState(false);

  const [editorSeed, setEditorSeed] = useState<DraftEditorSeed | null>(null);
  const [showIssueConfirm, setShowIssueConfirm] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [notice, setNotice] = useState<{
    kind: "ok" | "error" | "info";
    text: string;
    requestId?: string | null;
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const printQrAbortRef = useRef<AbortController | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const idemRef = useRef(createIdempotencyKeyManager());
  const clearedEpochRef = useRef(workspaceClearedEpoch);

  // Purge all sensitive billing state, QR, and previews immediately on workspace/role change
  const purgeAllState = useCallback(() => {
    abortRef.current?.abort();
    detailAbortRef.current?.abort();
    printQrAbortRef.current?.abort();
    idemRef.current.clearAll();
    setProfile(null);
    setClients([]);
    setActiveFinances([]);
    setDocuments([]);
    setTotalCount(0);
    setSelectedDocId(null);
    setSelectedDetail(null);
    setActiveQr(null);
    setSelectedQrInstId("");
    setEditorSeed(null);
    setShowIssueConfirm(false);
    setNotice(null);
  }, []);

  const handleAccessDenied = useCallback(() => {
    purgeAllState();
    setAccessDenied(true);
    clearWorkspaceClientState();
  }, [clearWorkspaceClientState, purgeAllState]);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    purgeAllState();
    setAccessDenied(true);
  }, [purgeAllState, workspaceClearedEpoch]);

  const loadProfileAndClients = useCallback(
    async (signal?: AbortSignal) => {
      setProfileLoading(true);
      try {
        const [profRes, clientRes, finRes] = await Promise.all([
          fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/profile`,
            { credentials: "same-origin", signal }
          ),
          fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/clients?archived=active&limit=100`,
            { credentials: "same-origin", signal }
          ),
          fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/finances?archived=active&limit=100`,
            { credentials: "same-origin", signal }
          ),
        ]);
        if (
          profRes.status === 401 ||
          profRes.status === 403 ||
          profRes.status === 404 ||
          clientRes.status === 401 ||
          clientRes.status === 403 ||
          clientRes.status === 404 ||
          finRes.status === 401 ||
          finRes.status === 403 ||
          finRes.status === 404
        ) {
          handleAccessDenied();
          return;
        }
        if (profRes.ok) {
          const pData = (await profRes.json().catch(() => null)) as {
            profile?: BillingProfileDto | null;
          } | null;
          setProfile(pData?.profile ?? null);
        }
        if (clientRes.ok) {
          const cData = (await clientRes.json().catch(() => null)) as {
            items?: BillingClientDto[];
          } | null;
          setClients(cData?.items ?? []);
        }
        if (finRes.ok) {
          const fData = (await finRes.json().catch(() => null)) as {
            items?: FinanceItemDto[];
          } | null;
          setActiveFinances(fData?.items ?? []);
        }
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
      } finally {
        setProfileLoading(false);
      }
    },
    [handleAccessDenied, workspaceId]
  );

  const docsRequestKey = `${workspaceId}|${docTypeFilter}|${statusFilter}|${search}|${page}|${pageSize}|${docsRefreshSeq}`;
  const docsLoading =
    canAccess && !accessDenied && loadedDocsKey !== docsRequestKey;

  const syncDocumentsLimitUrl = useCallback(
    (nextLimit: UiPageSize) => {
      router.replace(
        buildBillingSubTabUrl(pathname, {
          subTab: "documents",
          limit: nextLimit,
        }),
        { scroll: false }
      );
    },
    [pathname, router]
  );

  const handleSubTabChange = useCallback(
    (nextSubTab: BillingSubTab) => {
      setSubTab(nextSubTab);
      setEditorSeed(null);
      setActiveQr(null);
      router.replace(
        buildBillingSubTabUrl(pathname, {
          subTab: nextSubTab,
          limit:
            nextSubTab === "documents"
              ? pageSize
              : nextSubTab === "clients"
                ? clientsPageSize
                : undefined,
        }),
        { scroll: false }
      );
    },
    [clientsPageSize, pageSize, pathname, router]
  );

  const loadDocuments = useCallback(async (targetPage?: number) => {
    if (typeof targetPage === "number") {
      setPage(targetPage);
    }
    setDocsRefreshSeq((s) => s + 1);
  }, []);

  const refreshProfile = useCallback(async (): Promise<BillingProfileDto | null> => {
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/profile`,
        { credentials: "same-origin" }
      );
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        handleAccessDenied();
        return null;
      }
      if (!res.ok) return profile;
      const pData = (await res.json().catch(() => null)) as {
        profile?: BillingProfileDto | null;
      } | null;
      const next = pData?.profile ?? null;
      setProfile(next);
      return next;
    } catch {
      return profile;
    }
  }, [handleAccessDenied, profile, workspaceId]);

  const loadDocumentDetail = useCallback(
    async (
      docId: string,
      opts?: { silent?: boolean }
    ): Promise<BillingDocumentDetailDto | null> => {
      const silent = opts?.silent === true;
      detailAbortRef.current?.abort();
      const ctrl = new AbortController();
      detailAbortRef.current = ctrl;

      if (!silent) {
        const isSwitchingDoc = docId !== selectedDocId;
        setSelectedDocId(docId);
        if (isSwitchingDoc) {
          setActiveQr(null);
          setSelectedQrInstId("");
        }
        setDetailLoading(true);
        setNotice(null);
      }
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents/${encodeURIComponent(docId)}`,
          { credentials: "same-origin", signal: ctrl.signal }
        );
        const data = (await res.json().catch(() => null)) as
          | ({
              ok?: boolean;
              code?: string;
              requestId?: string;
            } & Partial<BillingDocumentDetailDto>)
          | null;

        if (!res.ok || !data?.document || !data.items || !data.installments) {
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            handleAccessDenied();
            return null;
          }
          const err = formatBillingApiError(res.status, data, messages);
          setNotice({ kind: "error", text: err.text, requestId: err.requestId });
          if (!silent) {
            setSelectedDetail(null);
          }
          return null;
        }
        const loaded: BillingDocumentDetailDto = {
          document: data.document,
          items: data.items,
          installments: data.installments,
        };
        setSelectedDetail(loaded);
        setSelectedQrInstId((prev) =>
          resolveSelectedQrInstId(
            loaded,
            silent || docId === selectedDocId ? prev : ""
          )
        );
        return loaded;
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return null;
        setNotice({ kind: "error", text: b.errorServiceUnavailable });
        return null;
      } finally {
        if (!silent) {
          setDetailLoading(false);
        }
      }
    },
    [
      b.errorServiceUnavailable,
      handleAccessDenied,
      messages,
      selectedDocId,
      workspaceId,
    ]
  );

  useEffect(() => {
    if (!canAccess) return;
    const ctrl = new AbortController();
    const run = async () => {
      try {
        const [profRes, clientRes, finRes] = await Promise.all([
          fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/profile`,
            { credentials: "same-origin", signal: ctrl.signal }
          ),
          fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/clients?archived=active&limit=100`,
            { credentials: "same-origin", signal: ctrl.signal }
          ),
          fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/finances?archived=active&limit=100`,
            { credentials: "same-origin", signal: ctrl.signal }
          ),
        ]);
        if (ctrl.signal.aborted) return;
        if (
          profRes.status === 401 ||
          profRes.status === 403 ||
          profRes.status === 404 ||
          clientRes.status === 401 ||
          clientRes.status === 403 ||
          clientRes.status === 404 ||
          finRes.status === 401 ||
          finRes.status === 403 ||
          finRes.status === 404
        ) {
          handleAccessDenied();
          return;
        }
        if (profRes.ok) {
          const pData = (await profRes.json().catch(() => null)) as {
            profile?: BillingProfileDto | null;
          } | null;
          setProfile(pData?.profile ?? null);
        }
        if (clientRes.ok) {
          const cData = (await clientRes.json().catch(() => null)) as {
            items?: BillingClientDto[];
          } | null;
          setClients(cData?.items ?? []);
        }
        if (finRes.ok) {
          const fData = (await finRes.json().catch(() => null)) as {
            items?: FinanceItemDto[];
          } | null;
          setActiveFinances(fData?.items ?? []);
        }
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
      } finally {
        if (!ctrl.signal.aborted) {
          setProfileLoading(false);
        }
      }
    };
    void run();
    return () => {
      ctrl.abort();
      abortRef.current?.abort();
      detailAbortRef.current?.abort();
      printQrAbortRef.current?.abort();
    };
  }, [canAccess, handleAccessDenied, workspaceId]);

  useEffect(() => {
    if (!canAccess || accessDenied) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    const run = async () => {
      try {
        const qs = new URLSearchParams();
        if (docTypeFilter) qs.set("docType", docTypeFilter);
        if (statusFilter) qs.set("status", statusFilter);
        if (search.trim()) qs.set("q", search.trim());
        qs.set("page", String(page));
        qs.set("limit", String(pageSize));

        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents?${qs.toString()}`,
          { credentials: "same-origin", signal: ctrl.signal }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: BillingDocumentDto[];
          total?: number;
          page?: number;
          totalPages?: number;
          code?: string;
          requestId?: string;
        } | null;

        if (ctrl.signal.aborted) return;
        if (!res.ok || !data?.items) {
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            handleAccessDenied();
            return;
          }
          const err = formatBillingApiError(res.status, data, messages);
          setNotice({ kind: "error", text: err.text, requestId: err.requestId });
          setDocuments([]);
          setTotalCount(0);
          setLoadedDocsKey(docsRequestKey);
          return;
        }

        setDocuments(data.items);
        setTotalCount(data.total ?? data.items.length);
        setTotalPages(data.totalPages ?? 1);
        setLoadedDocsKey(docsRequestKey);
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
        setNotice({ kind: "error", text: b.errorServiceUnavailable });
        setLoadedDocsKey(docsRequestKey);
      }
    };

    void run();
    return () => {
      ctrl.abort();
    };
  }, [
    accessDenied,
    b.errorServiceUnavailable,
    canAccess,
    docTypeFilter,
    docsRefreshSeq,
    docsRequestKey,
    handleAccessDenied,
    messages,
    page,
    pageSize,
    search,
    statusFilter,
    workspaceId,
  ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (showIssueConfirm) {
        setShowIssueConfirm(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showIssueConfirm]);

  const handleIssueDocument = async () => {
    if (!selectedDetail || mutating) return;
    const doc = selectedDetail.document;
    const payload = { expectedVersion: doc.version };
    const idemScope = `billing:doc:issue:${workspaceId}:${doc.id}`;
    const idempotencyKey = idemRef.current.getOrCreateKey(idemScope, payload);

    setMutating(true);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents/${encodeURIComponent(doc.id)}/issue`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(payload),
        }
      );
      const data = (await res.json().catch(() => null)) as
        | ({
            ok?: boolean;
            code?: string;
            requestId?: string;
          } & Partial<BillingDocumentDetailDto>)
        | null;

      if (!res.ok || !data?.document || !data.items || !data.installments) {
        if (res.status === 401 || res.status === 403 || res.status === 404) handleAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setNotice({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }

      idemRef.current.clear(idemScope);
      setShowIssueConfirm(false);
      setSelectedDetail({
        document: data.document,
        items: data.items,
        installments: data.installments,
      });
      await loadDocuments(page);
    } catch {
      setNotice({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setMutating(false);
    }
  };

  const handleAcceptQuotation = async () => {
    if (!selectedDetail || mutating) return;
    const doc = selectedDetail.document;
    const payload = { expectedVersion: doc.version };
    const idemScope = `billing:qt:accept:${workspaceId}:${doc.id}`;
    const idempotencyKey = idemRef.current.getOrCreateKey(idemScope, payload);

    setMutating(true);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents/${encodeURIComponent(doc.id)}/accept`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(payload),
        }
      );
      const data = (await res.json().catch(() => null)) as
        | ({
            ok?: boolean;
            code?: string;
            requestId?: string;
          } & Partial<BillingDocumentDetailDto>)
        | null;

      if (!res.ok || !data?.document || !data.items || !data.installments) {
        if (res.status === 401 || res.status === 403 || res.status === 404) handleAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setNotice({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }
      idemRef.current.clear(idemScope);
      setSelectedDetail({
        document: data.document,
        items: data.items,
        installments: data.installments,
      });
      await loadDocuments(page);
    } catch {
      setNotice({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setMutating(false);
    }
  };

  const handleCreateReceivables = async () => {
    if (!selectedDetail || mutating) return;
    const doc = selectedDetail.document;
    const idemScope = `billing:qt:receivables:${workspaceId}:${doc.id}`;
    const idempotencyKey = idemRef.current.getOrCreateKey(idemScope, {
      documentId: doc.id,
    });

    setMutating(true);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents/${encodeURIComponent(doc.id)}/create-receivables`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({}),
        }
      );
      const data = (await res.json().catch(() => null)) as
        | ({
            ok?: boolean;
            createdFinanceIds?: string[];
            code?: string;
            requestId?: string;
          } & Partial<BillingDocumentDetailDto>)
        | null;

      if (!res.ok || !data?.document || !data.items || !data.installments) {
        if (res.status === 401 || res.status === 403 || res.status === 404) handleAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setNotice({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }
      idemRef.current.clear(idemScope);
      setSelectedDetail({
        document: data.document,
        items: data.items,
        installments: data.installments,
      });
      const createdCount = data.createdFinanceIds?.length ?? 0;
      setNotice({
        kind: "ok",
        text: b.receivablesCreatedNotice.replace("{count}", String(createdCount)),
      });
      await loadDocuments(page);
      await onRefreshFinances?.();
    } catch {
      setNotice({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setMutating(false);
    }
  };

  // Silently reload latest document + profile, await fresh QR for selected installment, then invoke browser A4 print (T-047)
  const handlePrintRequested = useCallback(async () => {
    if (!selectedDocId || printing) return;
    setPrinting(true);
    try {
      const [freshDetail, freshProfile] = await Promise.all([
        loadDocumentDetail(selectedDocId, { silent: true }),
        refreshProfile(),
      ]);
      if (!freshDetail) return;

      const targetInstId = resolveSelectedQrInstId(
        freshDetail,
        selectedQrInstId
      );
      setSelectedQrInstId(targetInstId);

      const doc = freshDetail.document;
      const targetInst =
        freshDetail.installments.find(
          (i) =>
            i.id === targetInstId &&
            (i.status === "planned" || i.status === "receivable_created") &&
            i.netTransferSatang > 0
        ) ?? null;

      const qrEligible =
        targetInst !== null &&
        doc.docType === "QT" &&
        (doc.status === "issued" ||
          doc.status === "accepted" ||
          doc.status === "partially_paid") &&
        !isQuotationExpiredByDate(doc) &&
        doesProfileMatchPaymentSnapshot(freshProfile, doc.paymentSnapshot);

      if (qrEligible && targetInst) {
        printQrAbortRef.current?.abort();
        const ctrl = new AbortController();
        printQrAbortRef.current = ctrl;
        try {
          const res = await fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/installments/${encodeURIComponent(targetInst.id)}/promptpay-qr`,
            { credentials: "same-origin", signal: ctrl.signal }
          );
          if (ctrl.signal.aborted) return;
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            handleAccessDenied();
            return;
          }
          const data = (await res.json().catch(() => null)) as {
            ok?: boolean;
            qr?: InstallmentPromptPayQrDto;
          } | null;
          if (
            res.ok &&
            data?.qr &&
            data.qr.installmentId === targetInst.id &&
            data.qr.amountSatang === targetInst.netTransferSatang
          ) {
            setActiveQr(data.qr);
          } else {
            setActiveQr(null);
          }
        } catch (e) {
          if ((e as Error)?.name === "AbortError") return;
          setActiveQr(null);
        }
      } else {
        setActiveQr(null);
      }

      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() => resolve())
        )
      );
      await waitForPrintSheetAssets();
      window.print();
    } finally {
      setPrinting(false);
    }
  }, [
    handleAccessDenied,
    loadDocumentDetail,
    printing,
    refreshProfile,
    selectedDocId,
    selectedQrInstId,
    workspaceId,
  ]);

  if (accessDenied || !canAccess) {
    return (
      <div data-v1-billing="true" className="p-4">
        <div role="alert" className="bt-notice bt-notice-error">
          {b.errorForbidden}
        </div>
      </div>
    );
  }

  const activeDoc = selectedDetail?.document ?? null;

  return (
    <>
      <section
        data-v1-billing="true"
        data-print-hide="true"
        aria-label={b.subtabDocuments}
      >
        {/* Sub-tabs bar */}
        <div className="bt-subtabs">
          <div
            role="tablist"
            aria-label={b.subtabDocuments}
            className="bt-subtab-list"
          >
            {(
              [
                ["documents", b.subtabDocuments],
                ["clients", b.subtabClients],
                ["issuer", b.subtabIssuer],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={subTab === key}
                data-v1-billing-subtab={key}
                className="bt-subtab"
                onClick={() => handleSubTabChange(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {subTab === "documents" && !editorSeed && (
            <div className="flex flex-wrap gap-2 py-2">
              <button
                type="button"
                data-v1-billing-new-qt="true"
                className="bt-btn bt-btn-primary"
                onClick={(e) => {
                  returnFocusRef.current = e.currentTarget;
                  setEditorSeed({ mode: "create", docType: "QT" });
                  setActiveQr(null);
                  setNotice(null);
                }}
              >
                {b.newQuotation}
              </button>
              <button
                type="button"
                data-v1-billing-new-rc="true"
                className="bt-btn"
                onClick={(e) => {
                  returnFocusRef.current = e.currentTarget;
                  setEditorSeed({ mode: "create", docType: "RC" });
                  setActiveQr(null);
                  setNotice(null);
                }}
              >
                {b.newReceipt}
              </button>
            </div>
          )}
        </div>

        {/* Sub-tab content */}
        {subTab === "issuer" ? (
          <IssuerProfilePanel
            key={`${workspaceId}:${profile?.updatedAt ?? "none"}`}
            workspaceId={workspaceId}
            canEdit={canEditProfile}
            uploadsEnabled={uploadsEnabled}
            locale={locale}
            messages={messages}
            profile={profile}
            loading={profileLoading}
            onProfileSaved={(saved) => {
              setProfile(saved);
              setActiveQr(null);
            }}
            onAccessDenied={handleAccessDenied}
          />
        ) : subTab === "clients" ? (
          <ClientBookPanel
            key={workspaceId}
            workspaceId={workspaceId}
            messages={messages}
            initialPageSize={clientsPageSize}
            onPageSizeChange={setClientsPageSize}
            onClientsChanged={() => void loadProfileAndClients()}
            onAccessDenied={handleAccessDenied}
          />
        ) : editorSeed ? (
          <DraftDocumentEditor
            workspaceId={workspaceId}
            locale={locale}
            messages={messages}
            seed={editorSeed}
            profile={profile}
            clients={clients}
            finances={activeFinances.length > 0 ? activeFinances : finances}
            onSaved={(savedDetail) => {
              setEditorSeed(null);
              setSelectedDocId(savedDetail.document.id);
              setSelectedDetail(savedDetail);
              setActiveQr(null);
              void loadDocuments(1);
            }}
            onClose={() => {
              setEditorSeed(null);
              returnFocusRef.current?.focus();
            }}
            onAccessDenied={handleAccessDenied}
          />
        ) : (
          <div
            className={`bt-split ${selectedDocId ? "bt-split-has-detail" : ""}`}
          >
            {/* Left: Document filters & list */}
            <div>
              {!profile && !profileLoading && (
                <div className="bt-notice bt-notice-warn flex flex-wrap items-center justify-between gap-2">
                  <span>{b.issuerEmptyNotice}</span>
                  {canEditProfile && (
                    <button
                      type="button"
                      className="bt-btn"
                      onClick={() => handleSubTabChange("issuer")}
                    >
                      {b.subtabIssuer}
                    </button>
                  )}
                </div>
              )}

              <div className="bt-rail flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  aria-label={b.searchDocsPlaceholder}
                  placeholder={b.searchDocsPlaceholder}
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                  className="bt-input min-w-0 flex-1 basis-48"
                />
                <select
                  aria-label={b.docTypeAll}
                  value={docTypeFilter}
                  onChange={(e) => {
                    setDocTypeFilter(e.target.value as "" | BillingDocType);
                    setPage(1);
                  }}
                  className="bt-select w-auto min-w-[130px]"
                >
                  <option value="">{b.docTypeAll}</option>
                  <option value="QT">{b.docTypeQT}</option>
                  <option value="RC">{b.docTypeRC}</option>
                </select>
                <select
                  aria-label={b.colStatus}
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value);
                    setPage(1);
                  }}
                  className="bt-select w-auto min-w-[150px]"
                >
                  <option value="">{b.statusAll}</option>
                  <option value="draft">{b.statusDraft}</option>
                  <option value="issued">{b.statusIssued}</option>
                  <option value="accepted">{b.statusAccepted}</option>
                  <option value="partially_paid">{b.statusPartiallyPaid}</option>
                  <option value="paid">{b.statusPaid}</option>
                  <option value="void">{b.statusVoid}</option>
                  <option value="expired">{b.statusExpired}</option>
                </select>
              </div>

              {notice && !selectedDocId && (
                <div
                  role={notice.kind === "error" ? "alert" : "status"}
                  className={`bt-notice ${
                    notice.kind === "error"
                      ? "bt-notice-error"
                      : notice.kind === "ok"
                        ? "bt-notice-ok"
                        : ""
                  }`}
                >
                  {notice.text}
                  {notice.requestId && (
                    <span className="bt-mono ml-2">({notice.requestId})</span>
                  )}
                </div>
              )}

              {docsLoading ? (
                <V1InlineTableSkeleton label={messages.app.loading} rows={5} />
              ) : documents.length === 0 ? (
                <div className="p-6 text-sm text-[var(--bt-muted)]">
                  <p>
                    {search.trim() || docTypeFilter || statusFilter
                      ? b.emptyDocsFiltered
                      : b.emptyDocsTitle}
                  </p>
                  {(search.trim() || docTypeFilter || statusFilter) && (
                    <button
                      type="button"
                      className="bt-btn mt-3"
                      onClick={() => {
                        setSearch("");
                        setDocTypeFilter("");
                        setStatusFilter("");
                      }}
                    >
                      {messages.app.clearFilters}
                    </button>
                  )}
                </div>
              ) : (
                <div>
                  {documents.map((doc) => {
                    const selected = selectedDocId === doc.id;
                    return (
                      <button
                        key={doc.id}
                        type="button"
                        data-selected={selected ? "true" : "false"}
                        data-v1-billing-doc-row={doc.id}
                        className="bt-row-btn"
                        onClick={(e) => {
                          returnFocusRef.current = e.currentTarget;
                          void loadDocumentDetail(doc.id);
                        }}
                      >
                        <div className="flex items-baseline justify-between gap-3">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="bt-mono font-bold text-[var(--bt-ink)]">
                              {doc.docNo ?? b.statusDraft}
                            </span>
                            <span className="text-[13px] font-semibold text-[var(--bt-muted)]">
                              {doc.docType}
                            </span>
                            <span className={`bt-status bt-status-${doc.status}`}>
                              <span
                                className="bt-status-dot"
                                aria-hidden="true"
                              />
                              {getDocumentStatusLabel(doc.status, messages)}
                            </span>
                          </div>
                          <span className="bt-tabular shrink-0 text-[15px] font-bold text-[var(--bt-ink)]">
                            {formatSatangBaht(doc.netPayableSatang, locale)}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[14px] text-[var(--bt-muted)]">
                          <span className="bt-wrap">{doc.clientLegalName}</span>
                          <span className="bt-tabular text-[13px]">
                            {doc.issueDate}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              <V1PaginationBar
                variant="billing"
                page={page}
                totalPages={totalPages}
                pageSize={pageSize}
                totalCount={totalCount}
                loading={docsLoading}
                messages={messages}
                onPageChange={(nextPage) => void loadDocuments(nextPage)}
                onPageSizeChange={(nextSize) => {
                  setPageSize(nextSize);
                  setPage(1);
                  syncDocumentsLimitUrl(nextSize);
                }}
              />
            </div>

            {/* Right: Full Lifecycle Detail Workbench */}
            {selectedDocId && (
              <div className="bt-detail-pane">
                {detailLoading || !selectedDetail ? (
                  <V1DrawerSkeleton label={messages.app.loading} />
                ) : (
                  <DocumentDetailPanel
                    key={`${workspaceId}:${selectedDetail.document.id}:${selectedDetail.document.version}`}
                    workspaceId={workspaceId}
                    locale={locale}
                    messages={messages}
                    uploadsEnabled={uploadsEnabled}
                    detail={selectedDetail}
                    profile={profile}
                    stakeholders={stakeholders}
                    mutating={mutating}
                    notice={notice}
                    activeQr={activeQr}
                    selectedQrInstId={selectedQrInstId}
                    onSelectedQrInstIdChange={setSelectedQrInstId}
                    onQrChange={setActiveQr}
                    onDetailUpdated={(next) => {
                      const sameDoc = next.document.id === selectedDocId;
                      setSelectedDocId(next.document.id);
                      setSelectedDetail(next);
                      setSelectedQrInstId((prev) =>
                        resolveSelectedQrInstId(next, sameDoc ? prev : "")
                      );
                      setActiveQr(null);
                    }}
                    onSelectDocument={(docId) => void loadDocumentDetail(docId)}
                    onEditDraft={() =>
                      setEditorSeed({
                        mode: "edit",
                        docType: selectedDetail.document.docType,
                        existing: selectedDetail,
                      })
                    }
                    onOpenIssueDialog={() => setShowIssueConfirm(true)}
                    onAcceptQuotation={() => void handleAcceptQuotation()}
                    onCreateReceivables={() => void handleCreateReceivables()}
                    onReissueFromVoid={(voided) => {
                      setActiveQr(null);
                      setEditorSeed({
                        mode: "create",
                        docType: voided.document.docType,
                        reissueFrom: voided,
                      });
                    }}
                    onClose={() => {
                      setSelectedDocId(null);
                      setSelectedDetail(null);
                      setActiveQr(null);
                      setSelectedQrInstId("");
                      returnFocusRef.current?.focus();
                    }}
                    onRefreshList={() => loadDocuments(page)}
                    onRefreshProfile={refreshProfile}
                    onRefreshFinances={onRefreshFinances}
                    onAccessDenied={handleAccessDenied}
                    onPrintRequested={handlePrintRequested}
                    printing={printing}
                    statusLabel={(s) => getDocumentStatusLabel(s, messages)}
                  />
                )}
              </div>
            )}
          </div>
        )}

        {/* Issue confirmation dialog */}
        {showIssueConfirm && activeDoc && (
          <div
            className="bt-dialog-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={b.issueDialogTitle}
          >
            <div className="bt-dialog space-y-3 p-4">
              <h3 className="text-[16px] font-bold text-[var(--bt-ink)]">
                {b.issueDialogTitle}
              </h3>
              <div className="bt-rail space-y-1 border border-[var(--bt-rule)] text-[14px]">
                <div className="flex justify-between gap-2">
                  <span className="text-[var(--bt-muted)]">
                    {b.clientLabel}
                  </span>
                  <strong className="bt-wrap text-right">
                    {activeDoc.clientLegalName}
                  </strong>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-[var(--bt-muted)]">
                    {b.issueDateLabel}
                  </span>
                  <span className="bt-tabular">{activeDoc.issueDate}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-[var(--bt-muted)]">
                    {b.totalsNetPayable}
                  </span>
                  <strong className="bt-tabular">
                    {formatSatangBaht(activeDoc.netPayableSatang, locale)}
                  </strong>
                </div>
              </div>
              <p className="text-[14px] leading-[1.5] text-[var(--bt-muted)]">
                {b.issueImmutableWarning}
              </p>
              {activeDoc.docType === "RC" && (
                <div className="bt-notice bt-notice-warn space-y-1 text-[13.5px]">
                  <p>{b.legalNoticeM86}</p>
                  <p>{b.legalNoticeM105}</p>
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  className="bt-btn"
                  onClick={() => setShowIssueConfirm(false)}
                >
                  {messages.app.cancel}
                </button>
                <button
                  type="button"
                  data-v1-billing-confirm-issue="true"
                  disabled={mutating}
                  className="bt-btn bt-btn-primary"
                  onClick={() => void handleIssueDocument()}
                >
                  {mutating ? messages.app.saving : b.confirmIssueButton}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Printable A4 Sheet rendered outside any hidden/clipped screen containers */}
      <PrintSheet
        workspaceId={workspaceId}
        locale={locale}
        messages={messages}
        detail={selectedDetail}
        profile={profile}
        activeQr={activeQr}
      />
    </>
  );
}
