"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import "@/components/v1/billing/billing.css";
import {
  formatBillingApiError,
  formatSatangBaht,
} from "@/components/v1/billing/billing-helpers";
import { ClientBookPanel } from "@/components/v1/billing/ClientBookPanel";
import {
  DraftDocumentEditor,
  type DraftEditorSeed,
} from "@/components/v1/billing/DraftDocumentEditor";
import { IssuerProfilePanel } from "@/components/v1/billing/IssuerProfilePanel";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import type {
  BillingClientDto,
  BillingDocType,
  BillingDocumentDetailDto,
  BillingDocumentDto,
  BillingDocumentStatus,
  BillingProfileDto,
} from "@/lib/v1/dal/billing";
import type { FinanceItemDto } from "@/lib/v1/dal/finances";
import type { StakeholderDto } from "@/lib/v1/dal/stakeholders";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";

type BillingSubTab = "documents" | "clients" | "issuer";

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

export function BillingWorkspace({
  finances,
  stakeholders: _stakeholders,
  onRefreshFinances,
}: BillingWorkspaceProps) {
  const { locale, messages, workspace, role, flags } = useV1Shell();
  const b = messages.billing;
  const workspaceId = workspace.id;
  const canAccess =
    role === "owner" || role === "manager" || role === "secretary";
  const canEditProfile = role === "owner" || role === "manager";
  const uploadsEnabled = flags.uploads !== false;

  const [subTab, setSubTab] = useState<BillingSubTab>("documents");
  const [accessDenied, setAccessDenied] = useState(!canAccess);

  const [profile, setProfile] = useState<BillingProfileDto | null>(null);
  const [profileLoading, setProfileLoading] = useState(true);
  const [clients, setClients] = useState<BillingClientDto[]>([]);

  const [documents, setDocuments] = useState<BillingDocumentDto[]>([]);
  const [docsLoading, setDocsLoading] = useState(true);
  const [docTypeFilter, setDocTypeFilter] = useState<"" | BillingDocType>("");
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);

  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] =
    useState<BillingDocumentDetailDto | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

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
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const idemRef = useRef(createIdempotencyKeyManager());

  // Purge all billing state & abort in-flight requests on workspace/role change
  const purgeAllState = useCallback(() => {
    abortRef.current?.abort();
    detailAbortRef.current?.abort();
    idemRef.current.clearAll();
    setProfile(null);
    setClients([]);
    setDocuments([]);
    setSelectedDocId(null);
    setSelectedDetail(null);
    setEditorSeed(null);
    setShowIssueConfirm(false);
    setNotice(null);
  }, []);

  const handleAccessDenied = useCallback(() => {
    purgeAllState();
    setAccessDenied(true);
  }, [purgeAllState]);

  const loadProfileAndClients = useCallback(
    async (signal?: AbortSignal) => {
      setProfileLoading(true);
      try {
        const [profRes, clientRes] = await Promise.all([
          fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/profile`,
            { credentials: "same-origin", signal }
          ),
          fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/clients?archived=active&limit=100`,
            { credentials: "same-origin", signal }
          ),
        ]);
        if (profRes.status === 403 || clientRes.status === 403) {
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
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
      } finally {
        setProfileLoading(false);
      }
    },
    [handleAccessDenied, workspaceId]
  );

  const loadDocuments = useCallback(
    async (targetPage = page) => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setDocsLoading(true);
      try {
        const qs = new URLSearchParams();
        if (docTypeFilter) qs.set("docType", docTypeFilter);
        if (statusFilter) qs.set("status", statusFilter);
        if (search.trim()) qs.set("q", search.trim());
        qs.set("page", String(targetPage));
        qs.set("limit", "25");

        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents?${qs.toString()}`,
          { credentials: "same-origin", signal: ctrl.signal }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: BillingDocumentDto[];
          page?: number;
          totalPages?: number;
          code?: string;
          requestId?: string;
        } | null;

        if (!res.ok || !data?.items) {
          if (res.status === 403) {
            handleAccessDenied();
            return;
          }
          const err = formatBillingApiError(res.status, data, messages);
          setNotice({ kind: "error", text: err.text, requestId: err.requestId });
          setDocuments([]);
          return;
        }

        setDocuments(data.items);
        setPage(data.page ?? 1);
        setTotalPages(data.totalPages ?? 1);
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
        setNotice({ kind: "error", text: b.errorServiceUnavailable });
      } finally {
        setDocsLoading(false);
      }
    },
    [
      b.errorServiceUnavailable,
      docTypeFilter,
      handleAccessDenied,
      messages,
      page,
      search,
      statusFilter,
      workspaceId,
    ]
  );

  const loadDocumentDetail = useCallback(
    async (docId: string) => {
      detailAbortRef.current?.abort();
      const ctrl = new AbortController();
      detailAbortRef.current = ctrl;

      setSelectedDocId(docId);
      setDetailLoading(true);
      setNotice(null);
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
          if (res.status === 403) {
            handleAccessDenied();
            return;
          }
          const err = formatBillingApiError(res.status, data, messages);
          setNotice({ kind: "error", text: err.text, requestId: err.requestId });
          setSelectedDetail(null);
          return;
        }
        setSelectedDetail({
          document: data.document,
          items: data.items,
          installments: data.installments,
        });
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
        setNotice({ kind: "error", text: b.errorServiceUnavailable });
      } finally {
        setDetailLoading(false);
      }
    },
    [b.errorServiceUnavailable, handleAccessDenied, messages, workspaceId]
  );

  useEffect(() => {
    purgeAllState();
    setAccessDenied(!canAccess);
    if (!canAccess) return;
    const ctrl = new AbortController();
    void loadProfileAndClients(ctrl.signal);
    return () => {
      ctrl.abort();
      purgeAllState();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, role]);

  useEffect(() => {
    if (!canAccess || accessDenied) return;
    void loadDocuments(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, role, docTypeFilter, statusFilter, search]);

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
        if (res.status === 403) handleAccessDenied();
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
        if (res.status === 403) handleAccessDenied();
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
        if (res.status === 403) handleAccessDenied();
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
  const hasPlannedInstallments =
    selectedDetail?.installments.some(
      (i) => i.status === "planned" && i.financeId === null
    ) ?? false;

  return (
    <section
      data-v1-billing="true"
      aria-label={b.subtabDocuments}
    >
      {/* Sub-tabs bar */}
      <div className="bt-subtabs" data-print-hide="true">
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
              onClick={() => {
                setSubTab(key);
                setEditorSeed(null);
              }}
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
          workspaceId={workspaceId}
          canEdit={canEditProfile}
          uploadsEnabled={uploadsEnabled}
          locale={locale}
          messages={messages}
          profile={profile}
          loading={profileLoading}
          onProfileSaved={(saved) => setProfile(saved)}
          onAccessDenied={handleAccessDenied}
        />
      ) : subTab === "clients" ? (
        <ClientBookPanel
          workspaceId={workspaceId}
          messages={messages}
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
          finances={finances}
          onSaved={(savedDetail) => {
            setEditorSeed(null);
            setSelectedDocId(savedDetail.document.id);
            setSelectedDetail(savedDetail);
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
          data-print-hide="true"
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
                    onClick={() => setSubTab("issuer")}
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
              <div className="p-4 text-sm text-[var(--bt-muted)]">
                {messages.app.loading}
              </div>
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

            {totalPages > 1 && (
              <div className="bt-section-bar">
                <span className="bt-tabular text-[13.5px] text-[var(--bt-muted)]">
                  {messages.app.pageOf} {page} / {totalPages}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="bt-btn"
                    disabled={page <= 1}
                    onClick={() => void loadDocuments(page - 1)}
                  >
                    {messages.app.prev}
                  </button>
                  <button
                    type="button"
                    className="bt-btn"
                    disabled={page >= totalPages}
                    onClick={() => void loadDocuments(page + 1)}
                  >
                    {messages.app.next}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Right: Detail pane (Commit 1: header, draft actions, issue, accept, receivables) */}
          {selectedDocId && (
            <div className="bt-detail-pane" data-v1-billing-detail="true">
              {detailLoading || !selectedDetail || !activeDoc ? (
                <div className="p-4 text-sm text-[var(--bt-muted)]">
                  {messages.app.loading}
                </div>
              ) : (
                <div className="divide-y divide-[var(--bt-rule)]">
                  <div className="bt-section-bar">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="bt-mono text-[15px] font-bold">
                          {activeDoc.docNo ?? b.statusDraft}
                        </span>
                        <span
                          className={`bt-status bt-status-${activeDoc.status}`}
                        >
                          <span className="bt-status-dot" aria-hidden="true" />
                          {getDocumentStatusLabel(activeDoc.status, messages)}
                        </span>
                      </div>
                      <p className="bt-wrap text-[14px] text-[var(--bt-muted)]">
                        {activeDoc.clientLegalName} · {activeDoc.issueDate}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="bt-btn"
                      onClick={() => {
                        setSelectedDocId(null);
                        setSelectedDetail(null);
                        returnFocusRef.current?.focus();
                      }}
                    >
                      {messages.app.close}
                    </button>
                  </div>

                  {notice && (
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

                  {/* Primary workflow actions */}
                  <div className="flex flex-wrap gap-2 p-4">
                    {activeDoc.status === "draft" && (
                      <>
                        <button
                          type="button"
                          className="bt-btn"
                          onClick={() =>
                            setEditorSeed({
                              mode: "edit",
                              docType: activeDoc.docType,
                              existing: selectedDetail,
                            })
                          }
                        >
                          {b.editDraftButton}
                        </button>
                        <button
                          type="button"
                          data-v1-billing-open-issue="true"
                          className="bt-btn bt-btn-primary"
                          onClick={() => setShowIssueConfirm(true)}
                        >
                          {b.issueButton}
                        </button>
                      </>
                    )}

                    {activeDoc.docType === "QT" &&
                      activeDoc.status === "issued" && (
                        <button
                          type="button"
                          data-v1-billing-accept="true"
                          disabled={mutating}
                          className="bt-btn bt-btn-primary"
                          onClick={() => void handleAcceptQuotation()}
                        >
                          {b.acceptButton}
                        </button>
                      )}

                    {activeDoc.docType === "QT" &&
                      (activeDoc.status === "accepted" ||
                        activeDoc.status === "partially_paid") &&
                      hasPlannedInstallments && (
                        <button
                          type="button"
                          data-v1-billing-create-receivables="true"
                          disabled={mutating}
                          className="bt-btn bt-btn-primary"
                          onClick={() => void handleCreateReceivables()}
                        >
                          {b.createReceivablesButton}
                        </button>
                      )}
                  </div>

                  {/* Summary totals */}
                  <div className="bt-rail space-y-1 text-[14px]">
                    <div className="flex justify-between">
                      <span className="text-[var(--bt-muted)]">
                        {b.totalsTaxableBase}
                      </span>
                      <span className="bt-tabular">
                        {formatSatangBaht(activeDoc.taxableBaseSatang, locale)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--bt-muted)]">
                        {b.totalsVat}
                      </span>
                      <span className="bt-tabular">
                        {formatSatangBaht(activeDoc.vatSatang, locale)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--bt-muted)]">
                        {b.totalsWht}
                      </span>
                      <span className="bt-tabular">
                        -{formatSatangBaht(activeDoc.whtSatang, locale)}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-[var(--bt-rule)] pt-1.5 text-[15px] font-bold">
                      <span>{b.totalsNetPayable}</span>
                      <span className="bt-tabular">
                        {formatSatangBaht(activeDoc.netPayableSatang, locale)}
                      </span>
                    </div>
                  </div>
                </div>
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
                <span className="text-[var(--bt-muted)]">{b.clientLabel}</span>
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
  );
}
