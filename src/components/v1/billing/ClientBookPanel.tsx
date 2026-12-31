"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  bpsToPercentString,
  formatBillingApiError,
  parsePercentToBps,
} from "@/components/v1/billing/billing-helpers";
import { V1PaginationBar } from "@/components/v1/ui/V1PaginationBar";
import { V1InlineTableSkeleton } from "@/components/v1/ui/V1Skeleton";
import type { BillingClientDto, BillingEntityType } from "@/lib/v1/dal/billing";
import type { V1Messages } from "@/lib/v1/i18n";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";
import {
  buildBillingSubTabUrl,
  parseUiPageSize,
  type UiPageSize,
} from "@/lib/v1/ui/pagination";

interface ClientBookPanelProps {
  workspaceId: string;
  messages: V1Messages;
  initialPageSize?: UiPageSize;
  onPageSizeChange?: (nextSize: UiPageSize) => void;
  onClientsChanged: () => void;
  onAccessDenied: () => void;
}

interface ClientFormState {
  entityType: BillingEntityType;
  legalName: string;
  taxId13: string;
  branchCode: string;
  addressText: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  defaultWhtPct: string;
}

function emptyClientForm(): ClientFormState {
  return {
    entityType: "juristic",
    legalName: "",
    taxId13: "",
    branchCode: "00000",
    addressText: "",
    contactName: "",
    contactEmail: "",
    contactPhone: "",
    defaultWhtPct: "3",
  };
}

function clientToForm(c: BillingClientDto): ClientFormState {
  return {
    entityType: c.entityType,
    legalName: c.legalName,
    taxId13: c.taxId13 ?? "",
    branchCode: c.branchCode,
    addressText: c.addressText ?? "",
    contactName: c.contactName ?? "",
    contactEmail: c.contactEmail ?? "",
    contactPhone: c.contactPhone ?? "",
    defaultWhtPct:
      c.defaultWhtBps !== null ? bpsToPercentString(c.defaultWhtBps) : "",
  };
}

export function ClientBookPanel({
  workspaceId,
  messages,
  initialPageSize,
  onPageSizeChange,
  onClientsChanged,
  onAccessDenied,
}: ClientBookPanelProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const b = messages.billing;
  const idPrefix = useId();
  const [clients, setClients] = useState<BillingClientDto[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [search, setSearch] = useState("");
  const [archivedFilter, setArchivedFilter] = useState<
    "active" | "archived" | "all"
  >("active");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<UiPageSize>(() =>
    initialPageSize ?? parseUiPageSize(searchParams?.get("limit"))
  );
  const [totalPages, setTotalPages] = useState(1);
  const [errorBanner, setErrorBanner] = useState<{
    text: string;
    requestId?: string | null;
  } | null>(null);

  const [editingClient, setEditingClient] = useState<
    BillingClientDto | "new" | null
  >(null);
  const [form, setForm] = useState<ClientFormState>(emptyClientForm);
  const [saving, setSaving] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState<BillingClientDto | null>(
    null
  );

  const triggerRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const idemRef = useRef(createIdempotencyKeyManager());

  const requestKey = `${workspaceId}|${archivedFilter}|${search}|${page}|${pageSize}|${refreshSeq}`;
  const loading = loadedKey !== requestKey;

  const syncClientsLimitUrl = useCallback(
    (nextLimit: UiPageSize) => {
      router.replace(
        buildBillingSubTabUrl(pathname, {
          subTab: "clients",
          limit: nextLimit,
        }),
        { scroll: false }
      );
    },
    [pathname, router]
  );

  const fetchClients = useCallback((targetPage?: number) => {
    if (typeof targetPage === "number") {
      setPage(targetPage);
    }
    setRefreshSeq((s) => s + 1);
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    const run = async () => {
      try {
        const qs = new URLSearchParams();
        if (search.trim()) qs.set("q", search.trim());
        qs.set("archived", archivedFilter);
        qs.set("page", String(page));
        qs.set("limit", String(pageSize));

        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/clients?${qs.toString()}`,
          { credentials: "same-origin", signal: ctrl.signal }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: BillingClientDto[];
          total?: number;
          page?: number;
          totalPages?: number;
          code?: string;
          requestId?: string;
        } | null;

        if (ctrl.signal.aborted) return;
        if (!res.ok || !data?.items) {
          if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
          const err = formatBillingApiError(res.status, data, messages);
          setErrorBanner({ text: err.text, requestId: err.requestId });
          setClients([]);
          setTotalCount(0);
          setLoadedKey(requestKey);
          return;
        }
        setErrorBanner(null);
        setClients(data.items);
        setTotalCount(data.total ?? data.items.length);
        setTotalPages(data.totalPages ?? 1);
        setLoadedKey(requestKey);
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
        setErrorBanner({ text: b.errorServiceUnavailable });
        setLoadedKey(requestKey);
      }
    };

    void run();
    return () => {
      ctrl.abort();
    };
  }, [
    archivedFilter,
    b.errorServiceUnavailable,
    messages,
    onAccessDenied,
    page,
    pageSize,
    refreshSeq,
    requestKey,
    search,
    workspaceId,
  ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (confirmArchive) {
        setConfirmArchive(null);
        triggerRef.current?.focus();
      } else if (editingClient) {
        setEditingClient(null);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmArchive, editingClient]);

  const openNew = (el: HTMLElement) => {
    triggerRef.current = el;
    setForm(emptyClientForm());
    setEditingClient("new");
    setErrorBanner(null);
  };

  const openEdit = (client: BillingClientDto, el: HTMLElement) => {
    triggerRef.current = el;
    setForm(clientToForm(client));
    setEditingClient(client);
    setErrorBanner(null);
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editingClient || saving) return;

    const legalName = form.legalName.trim();
    const parsedWht = form.defaultWhtPct.trim()
      ? parsePercentToBps(form.defaultWhtPct, 1500)
      : null;
    if (!legalName || (form.defaultWhtPct.trim() && parsedWht === null)) {
      setErrorBanner({ text: b.errorInvalidInput });
      return;
    }

    const body: Record<string, unknown> = {
      entityType: form.entityType,
      legalName,
      taxId13: form.taxId13.trim() || null,
      branchCode: form.branchCode.trim() || "00000",
      addressText: form.addressText.trim() || null,
      contactName: form.contactName.trim() || null,
      contactEmail: form.contactEmail.trim() || null,
      contactPhone: form.contactPhone.trim() || null,
      defaultWhtBps: parsedWht,
    };

    const isCreate = editingClient === "new";
    if (!isCreate) {
      body.expectedVersion = editingClient.version;
    }

    setSaving(true);
    setErrorBanner(null);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      const idemScope = `billing:client:create:${workspaceId}`;
      if (isCreate) {
        headers["Idempotency-Key"] = idemRef.current.getOrCreateKey(
          idemScope,
          body
        );
      }

      const url = isCreate
        ? `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/clients`
        : `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/clients/${encodeURIComponent(editingClient.id)}`;

      const res = await fetch(url, {
        method: isCreate ? "POST" : "PATCH",
        credentials: "same-origin",
        headers,
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        client?: BillingClientDto;
        code?: string;
        requestId?: string;
      } | null;

      if (!res.ok || !data?.client) {
        if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setErrorBanner({ text: err.text, requestId: err.requestId });
        return;
      }

      if (isCreate) idemRef.current.clear(idemScope);
      setEditingClient(null);
      onClientsChanged();
      await fetchClients(1);
      triggerRef.current?.focus();
    } catch {
      setErrorBanner({ text: b.errorServiceUnavailable });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmArchive = async () => {
    if (!confirmArchive || saving) return;
    setSaving(true);
    setErrorBanner(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/clients/${encodeURIComponent(confirmArchive.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: confirmArchive.version }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        code?: string;
        requestId?: string;
      } | null;
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setErrorBanner({ text: err.text, requestId: err.requestId });
        return;
      }
      setConfirmArchive(null);
      onClientsChanged();
      await fetchClients(page);
      triggerRef.current?.focus();
    } catch {
      setErrorBanner({ text: b.errorServiceUnavailable });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-v1-billing-clients="true">
      {/* Toolbar */}
      <div className="bt-rail flex flex-wrap items-center gap-2.5">
        <input
          type="search"
          aria-label={b.searchClientsPlaceholder}
          placeholder={b.searchClientsPlaceholder}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          className="bt-input min-w-0 flex-1 basis-52"
        />
        <select
          aria-label={messages.finance.filterArchived}
          value={archivedFilter}
          onChange={(e) => {
            setArchivedFilter(e.target.value as "active" | "archived" | "all");
            setPage(1);
          }}
          className="bt-select w-auto min-w-[140px]"
        >
          <option value="active">{b.filterActive}</option>
          <option value="archived">{b.filterArchived}</option>
          <option value="all">{b.filterAll}</option>
        </select>
        <button
          type="button"
          data-v1-billing-new-client="true"
          className="bt-btn bt-btn-primary"
          onClick={(e) => openNew(e.currentTarget)}
        >
          {b.newClient}
        </button>
      </div>

      {errorBanner && (
        <div role="alert" className="bt-notice bt-notice-error">
          {errorBanner.text}
          {errorBanner.requestId && (
            <span className="bt-mono ml-2">({errorBanner.requestId})</span>
          )}
        </div>
      )}

      {/* Inline create/edit sheet */}
      {editingClient && (
        <form
          onSubmit={handleSave}
          className="border-b border-[var(--bt-rule)] border-l-[3px] border-l-[var(--bt-accent)] bg-[var(--bt-rail)] p-4"
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-[15px] font-bold text-[var(--bt-ink)]">
              {editingClient === "new" ? b.newClient : messages.app.edit}
            </h2>
            <button
              type="button"
              className="bt-btn"
              onClick={() => {
                setEditingClient(null);
                triggerRef.current?.focus();
              }}
            >
              {messages.app.close}
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={`${idPrefix}-ce`} className="bt-label">
                {b.entityTypeLabel}
              </label>
              <select
                id={`${idPrefix}-ce`}
                className="bt-select"
                value={form.entityType}
                onChange={(e) =>
                  setForm((p) => ({
                    ...p,
                    entityType: e.target.value as BillingEntityType,
                  }))
                }
              >
                <option value="juristic">{b.entityJuristic}</option>
                <option value="individual">{b.entityIndividual}</option>
              </select>
            </div>
            <div>
              <label htmlFor={`${idPrefix}-cn`} className="bt-label">
                {b.legalNameLabel}
              </label>
              <input
                id={`${idPrefix}-cn`}
                type="text"
                required
                maxLength={200}
                className="bt-input"
                value={form.legalName}
                onChange={(e) =>
                  setForm((p) => ({ ...p, legalName: e.target.value }))
                }
              />
            </div>
            <div>
              <label htmlFor={`${idPrefix}-ct`} className="bt-label">
                {b.taxIdLabel}
              </label>
              <input
                id={`${idPrefix}-ct`}
                type="text"
                inputMode="numeric"
                maxLength={17}
                className="bt-input bt-tabular"
                value={form.taxId13}
                onChange={(e) =>
                  setForm((p) => ({ ...p, taxId13: e.target.value }))
                }
              />
            </div>
            <div>
              <label htmlFor={`${idPrefix}-cb`} className="bt-label">
                {b.branchCodeLabel}
              </label>
              <input
                id={`${idPrefix}-cb`}
                type="text"
                inputMode="numeric"
                maxLength={5}
                className="bt-input bt-tabular"
                value={form.branchCode}
                onChange={(e) =>
                  setForm((p) => ({ ...p, branchCode: e.target.value }))
                }
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor={`${idPrefix}-ca`} className="bt-label">
                {b.addressLabel}
              </label>
              <textarea
                id={`${idPrefix}-ca`}
                maxLength={1000}
                className="bt-textarea"
                value={form.addressText}
                onChange={(e) =>
                  setForm((p) => ({ ...p, addressText: e.target.value }))
                }
              />
            </div>
            <div>
              <label htmlFor={`${idPrefix}-cc`} className="bt-label">
                {b.contactNameLabel}
              </label>
              <input
                id={`${idPrefix}-cc`}
                type="text"
                maxLength={160}
                className="bt-input"
                value={form.contactName}
                onChange={(e) =>
                  setForm((p) => ({ ...p, contactName: e.target.value }))
                }
              />
            </div>
            <div>
              <label htmlFor={`${idPrefix}-cw`} className="bt-label">
                {b.defaultWhtLabel}
              </label>
              <input
                id={`${idPrefix}-cw`}
                type="text"
                inputMode="decimal"
                className="bt-input bt-tabular"
                value={form.defaultWhtPct}
                onChange={(e) =>
                  setForm((p) => ({ ...p, defaultWhtPct: e.target.value }))
                }
              />
            </div>
            <div>
              <label htmlFor={`${idPrefix}-cp`} className="bt-label">
                {b.phoneLabel}
              </label>
              <input
                id={`${idPrefix}-cp`}
                type="text"
                maxLength={40}
                className="bt-input"
                value={form.contactPhone}
                onChange={(e) =>
                  setForm((p) => ({ ...p, contactPhone: e.target.value }))
                }
              />
            </div>
            <div>
              <label htmlFor={`${idPrefix}-cm`} className="bt-label">
                {b.emailLabel}
              </label>
              <input
                id={`${idPrefix}-cm`}
                type="email"
                maxLength={160}
                className="bt-input"
                value={form.contactEmail}
                onChange={(e) =>
                  setForm((p) => ({ ...p, contactEmail: e.target.value }))
                }
              />
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              className="bt-btn"
              onClick={() => {
                setEditingClient(null);
                triggerRef.current?.focus();
              }}
            >
              {messages.app.cancel}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="bt-btn bt-btn-primary"
            >
              {saving ? messages.app.saving : messages.app.save}
            </button>
          </div>
        </form>
      )}

      {/* Client list */}
      {loading ? (
        <V1InlineTableSkeleton label={messages.app.loading} rows={4} />
      ) : clients.length === 0 ? (
        <div className="p-6 text-sm text-[var(--bt-muted)]">
          <p>{search.trim() ? b.emptyClientsFiltered : b.emptyClientsTitle}</p>
          {search.trim() && (
            <button
              type="button"
              className="bt-btn mt-3"
              onClick={() => {
                setSearch("");
                setArchivedFilter("active");
              }}
            >
              {messages.app.clearFilters}
            </button>
          )}
        </div>
      ) : (
        <div className="divide-y divide-[var(--bt-rule)]">
          {clients.map((client) => (
            <div
              key={client.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-[var(--bt-row-hover)]"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="bt-wrap text-[15px] font-bold text-[var(--bt-ink)]">
                    {client.legalName}
                  </span>
                  {client.archivedAt !== null && (
                    <span className="bt-status bt-status-draft">
                      <span className="bt-status-dot" aria-hidden="true" />
                      {b.filterArchived}
                    </span>
                  )}
                </div>
                <div className="bt-wrap flex flex-wrap gap-x-3 gap-y-0.5 text-[14px] text-[var(--bt-muted)]">
                  <span>
                    {client.entityType === "juristic"
                      ? b.entityJuristic
                      : b.entityIndividual}
                  </span>
                  {client.taxId13 && (
                    <span className="bt-mono">
                      {client.taxId13} ({client.branchCode})
                    </span>
                  )}
                  {client.contactName && <span>{client.contactName}</span>}
                  {client.defaultWhtBps !== null && (
                    <span className="bt-tabular">
                      WHT {bpsToPercentString(client.defaultWhtBps)}%
                    </span>
                  )}
                </div>
              </div>
              {client.archivedAt === null && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="bt-btn"
                    onClick={(e) => openEdit(client, e.currentTarget)}
                  >
                    {messages.app.edit}
                  </button>
                  <button
                    type="button"
                    className="bt-btn bt-btn-danger"
                    onClick={(e) => {
                      triggerRef.current = e.currentTarget;
                      setConfirmArchive(client);
                    }}
                  >
                    {messages.app.archive}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <V1PaginationBar
        variant="billing"
        page={page}
        totalPages={totalPages}
        pageSize={pageSize}
        totalCount={totalCount}
        loading={loading}
        messages={messages}
        onPageChange={(nextPage) => void fetchClients(nextPage)}
        onPageSizeChange={(nextSize) => {
          setPageSize(nextSize);
          setPage(1);
          onPageSizeChange?.(nextSize);
          syncClientsLimitUrl(nextSize);
        }}
      />

      {/* Confirm archive dialog */}
      {confirmArchive && (
        <div
          className="bt-dialog-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={messages.app.archive}
        >
          <div className="bt-dialog p-4">
            <h3 className="text-[16px] font-bold text-[var(--bt-ink)]">
              {confirmArchive.legalName}
            </h3>
            <p className="mt-2 text-[14px] leading-[1.5] text-[var(--bt-muted)]">
              {b.confirmArchiveClient}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className="bt-btn"
                onClick={() => {
                  setConfirmArchive(null);
                  triggerRef.current?.focus();
                }}
              >
                {messages.app.cancel}
              </button>
              <button
                type="button"
                disabled={saving}
                className="bt-btn bt-btn-danger"
                onClick={() => void handleConfirmArchive()}
              >
                {saving ? messages.app.saving : messages.app.archive}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
