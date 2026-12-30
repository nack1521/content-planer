"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  bpsToPercentString,
  formatBillingApiError,
  formatQtyX1000,
  formatSatangBaht,
  formatSignedSatangBaht,
  getTodayBangkokDate,
  parsePercentToBps,
  parseQtyToX1000,
} from "@/components/v1/billing/billing-helpers";
import {
  computeDocumentTotals,
  splitTotalsByShareBps,
  type BillingPricingMode,
  type BillingVatMode,
} from "@/lib/v1/billing/money-tax";
import type {
  BillingClientDto,
  BillingDocType,
  BillingDocumentDetailDto,
  BillingItemSourceType,
  BillingProfileDto,
} from "@/lib/v1/dal/billing";
import type { FinanceItemDto } from "@/lib/v1/dal/finances";
import type { V1Locale, V1Messages } from "@/lib/v1/i18n";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";
import { parseThbToSatang, satangToThbInput } from "@/lib/v1/ui/money";

interface DraftItemRow {
  localId: string;
  sourceType: BillingItemSourceType;
  sourceId: string;
  description: string;
  qtyText: string;
  unitLabel: string;
  unitPriceThb: string;
  discountThb: string;
  whtApplicable: boolean;
}

interface DraftInstallmentRow {
  localId: string;
  label: string;
  dueDate: string;
  sharePct: string;
}

export interface DraftEditorSeed {
  mode: "create" | "edit";
  docType: BillingDocType;
  existing?: BillingDocumentDetailDto;
  reissueFrom?: BillingDocumentDetailDto;
}

interface DraftDocumentEditorProps {
  workspaceId: string;
  locale: V1Locale;
  messages: V1Messages;
  seed: DraftEditorSeed;
  profile: BillingProfileDto | null;
  clients: BillingClientDto[];
  finances: FinanceItemDto[];
  onSaved: (detail: BillingDocumentDetailDto) => void;
  onClose: () => void;
  onAccessDenied: () => void;
}

function makeRowId(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random()}`;
}

export function DraftDocumentEditor({
  workspaceId,
  locale,
  messages,
  seed,
  profile,
  clients,
  finances,
  onSaved,
  onClose,
  onAccessDenied,
}: DraftDocumentEditorProps) {
  const b = messages.billing;
  const idPrefix = useId();
  const sourceDetail = seed.existing ?? seed.reissueFrom ?? null;
  const sourceDoc = sourceDetail?.document ?? null;
  const isEdit = seed.mode === "edit" && Boolean(seed.existing);
  const docType: BillingDocType = sourceDoc?.docType ?? seed.docType;
  const voidOfId = seed.reissueFrom ? seed.reissueFrom.document.id : null;

  const defaultVatMode: BillingVatMode = sourceDoc
    ? sourceDoc.vatMode
    : profile?.vatStatus === "registered"
      ? "exclusive"
      : profile?.vatStatus === "exempt"
        ? "exempt"
        : "none";
  const defaultVatPct = sourceDoc
    ? bpsToPercentString(sourceDoc.vatBps)
    : bpsToPercentString(profile?.defaultVatBps ?? 700);

  const [clientId, setClientId] = useState(sourceDoc?.clientId ?? "");
  const [issueDate, setIssueDate] = useState(
    isEdit && sourceDoc ? sourceDoc.issueDate : getTodayBangkokDate()
  );
  const [validUntilDate, setValidUntilDate] = useState(
    sourceDoc?.validUntilDate ?? ""
  );
  const [seriesCode, setSeriesCode] = useState(sourceDoc?.seriesCode ?? "MAIN");
  const [financeId, setFinanceId] = useState(sourceDoc?.financeId ?? "");
  const [vatMode, setVatMode] = useState<BillingVatMode>(defaultVatMode);
  const [vatPct, setVatPct] = useState(defaultVatPct);
  const [pricingMode, setPricingMode] = useState<BillingPricingMode>(
    sourceDoc?.pricingMode ?? "gross"
  );
  const [whtPct, setWhtPct] = useState(
    sourceDoc ? bpsToPercentString(sourceDoc.whtBps) : "3"
  );
  const [whtIncomeLabel, setWhtIncomeLabel] = useState(
    sourceDoc?.whtIncomeLabel ?? ""
  );
  const [discountThb, setDiscountThb] = useState(
    sourceDoc ? satangToThbInput(sourceDoc.discountSatang) : "0"
  );
  const [termsSnapshot, setTermsSnapshot] = useState(
    sourceDoc?.termsSnapshot ?? ""
  );
  const [mediaRightsSnapshot, setMediaRightsSnapshot] = useState(
    sourceDoc?.mediaRightsSnapshot ?? ""
  );
  const [revisionLimitSnapshot, setRevisionLimitSnapshot] = useState(
    sourceDoc?.revisionLimitSnapshot ?? ""
  );

  const [items, setItems] = useState<DraftItemRow[]>(() => {
    if (sourceDetail && sourceDetail.items.length > 0) {
      return sourceDetail.items.map((it) => ({
        localId: makeRowId(),
        sourceType: it.sourceType,
        sourceId: it.sourceId ?? "",
        description: it.description,
        qtyText: formatQtyX1000(it.qtyX1000),
        unitLabel: it.unitLabel,
        unitPriceThb: satangToThbInput(it.unitPriceSatang),
        discountThb: satangToThbInput(it.discountSatang),
        whtApplicable: it.whtApplicable,
      }));
    }
    return [
      {
        localId: makeRowId(),
        sourceType: "manual",
        sourceId: "",
        description: "",
        qtyText: "1",
        unitLabel: locale === "th" ? "รายการ" : "Item",
        unitPriceThb: "",
        discountThb: "0",
        whtApplicable: true,
      },
    ];
  });

  const [installments, setInstallments] = useState<DraftInstallmentRow[]>(() => {
    if (docType !== "QT") return [];
    if (sourceDetail && sourceDetail.installments.length > 0) {
      const totalNet = sourceDetail.installments.reduce(
        (acc, x) => acc + x.netTransferSatang,
        0
      );
      let remaining = 10000;
      return sourceDetail.installments.map((inst, idx, arr) => {
        const bps =
          idx === arr.length - 1
            ? remaining
            : totalNet > 0
              ? Math.round((inst.netTransferSatang / totalNet) * 10000)
              : Math.floor(10000 / arr.length);
        remaining -= bps;
        return {
          localId: makeRowId(),
          label: inst.label,
          dueDate: inst.dueDate ?? "",
          sharePct: bpsToPercentString(Math.max(1, bps)),
        };
      });
    }
    return [
      {
        localId: makeRowId(),
        label: locale === "th" ? "งวดเดียว (100%)" : "Single payment (100%)",
        dueDate: "",
        sharePct: "100",
      },
    ];
  });

  const [dirty, setDirty] = useState(false);
  const [showUnsavedPrompt, setShowUnsavedPrompt] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorBanner, setErrorBanner] = useState<{
    text: string;
    requestId?: string | null;
  } | null>(null);

  const idemRef = useRef(createIdempotencyKeyManager());

  // Apply client's default WHT on new drafts when choosing a client
  const handleSelectClient = (nextClientId: string) => {
    setClientId(nextClientId);
    setDirty(true);
    if (!isEdit) {
      const found = clients.find((c) => c.id === nextClientId);
      if (found && found.defaultWhtBps !== null) {
        setWhtPct(bpsToPercentString(found.defaultWhtBps));
      }
    }
  };

  // Live exact integer satang calculation via Phase 1A engine
  const preview = useMemo(() => {
    const vatBps = parsePercentToBps(vatPct, 1500);
    const whtBps = parsePercentToBps(whtPct, 1500);
    const docDiscount = parseThbToSatang(discountThb, { allowZero: true });
    if (vatBps === null || whtBps === null || docDiscount === null) {
      return { ok: false as const, reason: b.errorInvalidInput };
    }

    const parsedItems = [];
    for (const row of items) {
      const qtyX1000 = parseQtyToX1000(row.qtyText);
      const unitPriceSatang = parseThbToSatang(row.unitPriceThb, {
        allowZero: true,
      });
      const discountSatang = parseThbToSatang(row.discountThb, {
        allowZero: true,
      });
      if (
        qtyX1000 === null ||
        unitPriceSatang === null ||
        discountSatang === null
      ) {
        return { ok: false as const, reason: b.errorInvalidInput };
      }
      parsedItems.push({
        qtyX1000,
        unitPriceSatang,
        discountSatang,
        whtApplicable: row.whtApplicable,
      });
    }

    try {
      const totals = computeDocumentTotals({
        items: parsedItems,
        documentDiscountSatang: docDiscount,
        vatMode,
        vatBps,
        pricingMode,
        whtBps,
      });

      let computedInstallments = null;
      let shareSumBps = 0;
      if (docType === "QT") {
        const splits = [];
        for (const inst of installments) {
          const shareBps = parsePercentToBps(inst.sharePct, 10000);
          if (shareBps === null || shareBps <= 0) {
            return {
              ok: false as const,
              reason: b.installmentSumMismatch,
              totals,
              shareSumBps: 0,
            };
          }
          shareSumBps += shareBps;
          splits.push({
            label: inst.label.trim() || "Installment",
            dueDate: inst.dueDate.trim() || null,
            shareBps,
          });
        }
        if (shareSumBps !== 10000) {
          return {
            ok: false as const,
            reason: b.installmentSumMismatch,
            totals,
            shareSumBps,
          };
        }
        computedInstallments = splitTotalsByShareBps(totals, splits);
      }

      return {
        ok: true as const,
        totals,
        vatBps,
        whtBps,
        docDiscount,
        parsedItems,
        computedInstallments,
        shareSumBps,
      };
    } catch {
      return { ok: false as const, reason: b.errorInvalidInput };
    }
  }, [
    b.errorInvalidInput,
    b.installmentSumMismatch,
    discountThb,
    docType,
    installments,
    items,
    pricingMode,
    vatMode,
    vatPct,
    whtPct,
  ]);

  const requestClose = () => {
    if (dirty) {
      setShowUnsavedPrompt(true);
    } else {
      onClose();
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (showUnsavedPrompt) {
        setShowUnsavedPrompt(false);
      } else {
        requestClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, showUnsavedPrompt]);

  const moveItem = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    setItems((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
    setDirty(true);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;

    if (!clientId || !issueDate || !preview.ok) {
      setErrorBanner({
        text: !preview.ok ? preview.reason : b.errorInvalidInput,
      });
      return;
    }

    for (const it of items) {
      if (!it.description.trim()) {
        setErrorBanner({ text: b.errorInvalidInput });
        return;
      }
    }

    const payloadItems = items.map((row, idx) => ({
      sourceType: row.sourceType,
      sourceId: row.sourceId.trim() || null,
      description: row.description.trim(),
      qtyX1000: preview.parsedItems[idx].qtyX1000,
      unitLabel: row.unitLabel.trim() || (locale === "th" ? "รายการ" : "Item"),
      unitPriceSatang: preview.parsedItems[idx].unitPriceSatang,
      discountSatang: preview.parsedItems[idx].discountSatang,
      whtApplicable: row.whtApplicable,
    }));

    const body: Record<string, unknown> = {
      seriesCode: seriesCode.trim().toUpperCase() || "MAIN",
      clientId,
      financeId: financeId.trim() || null,
      issueDate,
      validUntilDate: docType === "QT" ? validUntilDate.trim() || null : null,
      vatMode,
      vatBps: preview.vatBps,
      pricingMode,
      whtBps: preview.whtBps,
      whtIncomeLabel: whtIncomeLabel.trim() || null,
      discountSatang: preview.docDiscount,
      termsSnapshot: termsSnapshot.trim() || null,
      mediaRightsSnapshot: mediaRightsSnapshot.trim() || null,
      revisionLimitSnapshot: revisionLimitSnapshot.trim() || null,
      items: payloadItems,
    };

    if (docType === "QT") {
      body.installments = installments.map((inst) => ({
        label: inst.label.trim() || (locale === "th" ? "งวดชำระ" : "Installment"),
        dueDate: inst.dueDate.trim() || null,
        shareBps: parsePercentToBps(inst.sharePct, 10000) ?? 0,
      }));
    }

    if (isEdit && seed.existing) {
      body.expectedVersion = seed.existing.document.version;
    } else {
      body.docType = docType;
      if (voidOfId) {
        body.voidOfId = voidOfId;
      }
    }

    setSaving(true);
    setErrorBanner(null);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      const idemScope = `billing:doc:create:${workspaceId}:${docType}`;
      if (!isEdit) {
        headers["Idempotency-Key"] = idemRef.current.getOrCreateKey(
          idemScope,
          body
        );
      }

      const url =
        isEdit && seed.existing
          ? `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents/${encodeURIComponent(seed.existing.document.id)}`
          : `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents`;

      const res = await fetch(url, {
        method: isEdit ? "PATCH" : "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => null)) as
        | ({
            ok?: boolean;
            code?: string;
            requestId?: string;
          } & Partial<BillingDocumentDetailDto>)
        | null;

      if (!res.ok || !data?.document || !data.items || !data.installments) {
        if (res.status === 403) onAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setErrorBanner({ text: err.text, requestId: err.requestId });
        return;
      }

      if (!isEdit) idemRef.current.clear(idemScope);
      setDirty(false);
      onSaved({
        document: data.document,
        items: data.items,
        installments: data.installments,
      });
    } catch {
      setErrorBanner({ text: b.errorServiceUnavailable });
    } finally {
      setSaving(false);
    }
  };

  const activeClients = useMemo(
    () => clients.filter((c) => c.archivedAt === null || c.id === clientId),
    [clients, clientId]
  );

  return (
    <form
      onSubmit={handleSubmit}
      className="divide-y divide-[var(--bt-rule)]"
      data-v1-billing-draft-editor="true"
    >
      <div className="bt-section-bar">
        <h2 className="text-[16px] font-bold text-[var(--bt-ink)]">
          {isEdit
            ? b.draftTitleEdit
            : docType === "QT"
              ? b.draftTitleNewQT
              : b.draftTitleNewRC}
        </h2>
        <button type="button" className="bt-btn" onClick={requestClose}>
          {messages.app.close}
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

      {docType === "RC" && (
        <div className="bt-notice bt-notice-warn">{b.standaloneRcGuardNote}</div>
      )}

      {/* Header fields */}
      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3">
        <div className="sm:col-span-2 lg:col-span-1">
          <label htmlFor={`${idPrefix}-client`} className="bt-label">
            {b.clientLabel}
          </label>
          <select
            id={`${idPrefix}-client`}
            required
            className="bt-select"
            value={clientId}
            onChange={(e) => handleSelectClient(e.target.value)}
          >
            <option value="">{b.selectClientPlaceholder}</option>
            {activeClients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.legalName}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor={`${idPrefix}-date`} className="bt-label">
            {b.issueDateLabel}
          </label>
          <input
            id={`${idPrefix}-date`}
            type="date"
            required
            className="bt-input bt-tabular"
            value={issueDate}
            onChange={(e) => {
              setIssueDate(e.target.value);
              setDirty(true);
            }}
          />
        </div>

        {docType === "QT" ? (
          <div>
            <label htmlFor={`${idPrefix}-valid`} className="bt-label">
              {b.validUntilLabel}
            </label>
            <input
              id={`${idPrefix}-valid`}
              type="date"
              className="bt-input bt-tabular"
              value={validUntilDate}
              onChange={(e) => {
                setValidUntilDate(e.target.value);
                setDirty(true);
              }}
            />
          </div>
        ) : (
          <div>
            <label htmlFor={`${idPrefix}-fin`} className="bt-label">
              {b.financeLinkLabel}
            </label>
            <select
              id={`${idPrefix}-fin`}
              className="bt-select"
              value={financeId}
              onChange={(e) => {
                setFinanceId(e.target.value);
                setDirty(true);
              }}
            >
              <option value="">{b.selectFinancePlaceholder}</option>
              {finances
                .filter((f) => f.archivedAt === null)
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.contentCode} {f.contentTitle} (
                    {formatSatangBaht(f.receivedSatang, locale)})
                  </option>
                ))}
            </select>
          </div>
        )}

        <div>
          <label htmlFor={`${idPrefix}-series`} className="bt-label">
            {b.seriesCodeLabel}
          </label>
          <input
            id={`${idPrefix}-series`}
            type="text"
            maxLength={16}
            className="bt-input bt-mono"
            value={seriesCode}
            onChange={(e) => {
              setSeriesCode(e.target.value.toUpperCase());
              setDirty(true);
            }}
          />
        </div>

        <div>
          <label htmlFor={`${idPrefix}-vatmode`} className="bt-label">
            {b.vatModeLabel}
          </label>
          <select
            id={`${idPrefix}-vatmode`}
            className="bt-select"
            value={vatMode}
            onChange={(e) => {
              setVatMode(e.target.value as BillingVatMode);
              setDirty(true);
            }}
          >
            <option value="none">{b.vatModeNone}</option>
            <option value="exempt">{b.vatModeExempt}</option>
            <option value="zero_rated">{b.vatModeZeroRated}</option>
            <option value="exclusive">{b.vatModeExclusive}</option>
            <option value="inclusive">{b.vatModeInclusive}</option>
          </select>
        </div>

        {(vatMode === "exclusive" || vatMode === "inclusive") && (
          <div>
            <label htmlFor={`${idPrefix}-vatpct`} className="bt-label">
              {b.vatRateLabel}
            </label>
            <input
              id={`${idPrefix}-vatpct`}
              type="text"
              inputMode="decimal"
              className="bt-input bt-tabular"
              value={vatPct}
              onChange={(e) => {
                setVatPct(e.target.value);
                setDirty(true);
              }}
            />
          </div>
        )}

        <div>
          <label htmlFor={`${idPrefix}-pmode`} className="bt-label">
            {b.pricingModeLabel}
          </label>
          <select
            id={`${idPrefix}-pmode`}
            className="bt-select"
            value={pricingMode}
            onChange={(e) => {
              setPricingMode(e.target.value as BillingPricingMode);
              setDirty(true);
            }}
          >
            <option value="gross">{b.pricingGross}</option>
            <option value="net_after_wht">{b.pricingNetAfterWht}</option>
          </select>
        </div>

        <div>
          <label htmlFor={`${idPrefix}-wht`} className="bt-label">
            {b.whtRateLabel}
          </label>
          <div className="flex flex-wrap gap-1.5">
            {["0", "2", "3", "5"].map((preset) => (
              <button
                key={preset}
                type="button"
                className={`bt-btn px-2.5 ${
                  whtPct === preset ? "bt-btn-primary" : ""
                }`}
                onClick={() => {
                  setWhtPct(preset);
                  setDirty(true);
                }}
              >
                {preset}%
              </button>
            ))}
            <input
              id={`${idPrefix}-wht`}
              type="text"
              inputMode="decimal"
              aria-label={b.whtRateLabel}
              className="bt-input bt-tabular w-20 flex-1"
              value={whtPct}
              onChange={(e) => {
                setWhtPct(e.target.value);
                setDirty(true);
              }}
            />
          </div>
        </div>

        <div>
          <label htmlFor={`${idPrefix}-whtlbl`} className="bt-label">
            {b.whtIncomeLabelField}
          </label>
          <input
            id={`${idPrefix}-whtlbl`}
            type="text"
            maxLength={160}
            placeholder={b.whtIncomePlaceholder}
            className="bt-input"
            value={whtIncomeLabel}
            onChange={(e) => {
              setWhtIncomeLabel(e.target.value);
              setDirty(true);
            }}
          />
        </div>

        <p className="text-[13px] text-[var(--bt-muted)] sm:col-span-2 lg:col-span-3">
          {b.whtRateNote}
        </p>
      </div>

      {/* Line items */}
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[15px] font-bold text-[var(--bt-ink)]">
            {b.itemsSectionTitle}
          </h3>
          <button
            type="button"
            className="bt-btn"
            onClick={() => {
              setItems((prev) => [
                ...prev,
                {
                  localId: makeRowId(),
                  sourceType: "manual",
                  sourceId: "",
                  description: "",
                  qtyText: "1",
                  unitLabel: locale === "th" ? "รายการ" : "Item",
                  unitPriceThb: "",
                  discountThb: "0",
                  whtApplicable: true,
                },
              ]);
              setDirty(true);
            }}
          >
            {b.addItemButton}
          </button>
        </div>

        <div className="divide-y divide-[var(--bt-rule)] border-t border-[var(--bt-rule)]">
          {items.map((row, idx) => {
            const lineSatang =
              preview.ok && preview.totals.lines[idx]
                ? preview.totals.lines[idx].lineTotalSatang
                : null;
            return (
              <div key={row.localId} className="space-y-2.5 py-3">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
                  <div className="sm:col-span-5">
                    <label className="bt-label">{b.itemDescription}</label>
                    <input
                      type="text"
                      required
                      maxLength={500}
                      className="bt-input"
                      value={row.description}
                      onChange={(e) => {
                        const val = e.target.value;
                        setItems((prev) =>
                          prev.map((x, i) =>
                            i === idx ? { ...x, description: val } : x
                          )
                        );
                        setDirty(true);
                      }}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:col-span-3">
                    <div>
                      <label className="bt-label">{b.itemQty}</label>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="bt-input bt-tabular"
                        value={row.qtyText}
                        onChange={(e) => {
                          const val = e.target.value;
                          setItems((prev) =>
                            prev.map((x, i) =>
                              i === idx ? { ...x, qtyText: val } : x
                            )
                          );
                          setDirty(true);
                        }}
                      />
                    </div>
                    <div>
                      <label className="bt-label">{b.itemUnit}</label>
                      <input
                        type="text"
                        maxLength={40}
                        className="bt-input"
                        value={row.unitLabel}
                        onChange={(e) => {
                          const val = e.target.value;
                          setItems((prev) =>
                            prev.map((x, i) =>
                              i === idx ? { ...x, unitLabel: val } : x
                            )
                          );
                          setDirty(true);
                        }}
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:col-span-4">
                    <div>
                      <label className="bt-label">{b.itemUnitPrice}</label>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="bt-input bt-tabular"
                        value={row.unitPriceThb}
                        onChange={(e) => {
                          const val = e.target.value;
                          setItems((prev) =>
                            prev.map((x, i) =>
                              i === idx ? { ...x, unitPriceThb: val } : x
                            )
                          );
                          setDirty(true);
                        }}
                      />
                    </div>
                    <div>
                      <label className="bt-label">{b.itemDiscount}</label>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="bt-input bt-tabular"
                        value={row.discountThb}
                        onChange={(e) => {
                          const val = e.target.value;
                          setItems((prev) =>
                            prev.map((x, i) =>
                              i === idx ? { ...x, discountThb: val } : x
                            )
                          );
                          setDirty(true);
                        }}
                      />
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex min-h-[44px] items-center gap-2 text-[14px] text-[var(--bt-ink)]">
                    <input
                      type="checkbox"
                      checked={row.whtApplicable}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setItems((prev) =>
                          prev.map((x, i) =>
                            i === idx ? { ...x, whtApplicable: checked } : x
                          )
                        );
                        setDirty(true);
                      }}
                      className="h-4 w-4"
                    />
                    <span>{b.itemWhtApplicable}</span>
                  </label>

                  <div className="flex flex-wrap items-center gap-2">
                    {lineSatang !== null && (
                      <span className="bt-tabular text-[15px] font-bold text-[var(--bt-ink)]">
                        {formatSatangBaht(lineSatang, locale)}
                      </span>
                    )}
                    <button
                      type="button"
                      className="bt-btn px-2.5"
                      disabled={idx === 0}
                      aria-label={b.moveUp}
                      onClick={() => moveItem(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="bt-btn px-2.5"
                      disabled={idx === items.length - 1}
                      aria-label={b.moveDown}
                      onClick={() => moveItem(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="bt-btn bt-btn-danger"
                      disabled={items.length <= 1}
                      onClick={() => {
                        setItems((prev) => prev.filter((_, i) => i !== idx));
                        setDirty(true);
                      }}
                    >
                      {messages.app.remove}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="max-w-xs">
          <label htmlFor={`${idPrefix}-docdisc`} className="bt-label">
            {b.docDiscountLabel}
          </label>
          <input
            id={`${idPrefix}-docdisc`}
            type="text"
            inputMode="decimal"
            className="bt-input bt-tabular"
            value={discountThb}
            onChange={(e) => {
              setDiscountThb(e.target.value);
              setDirty(true);
            }}
          />
        </div>
      </div>

      {/* Live Integer Satang Totals + Reverse Net-After-WHT Check */}
      {"totals" in preview && preview.totals && (
        <div
          className="bt-rail space-y-1.5 text-[14px]"
          data-v1-billing-totals-preview="true"
        >
          <div className="flex justify-between gap-4">
            <span className="text-[var(--bt-muted)]">{b.totalsSubtotal}</span>
            <span className="bt-tabular font-semibold">
              {formatSatangBaht(preview.totals.subtotalSatang, locale)}
            </span>
          </div>
          {preview.totals.discountSatang > 0 && (
            <div className="flex justify-between gap-4">
              <span className="text-[var(--bt-muted)]">{b.totalsDiscount}</span>
              <span className="bt-tabular">
                -{formatSatangBaht(preview.totals.discountSatang, locale)}
              </span>
            </div>
          )}
          <div className="flex justify-between gap-4">
            <span className="text-[var(--bt-muted)]">{b.totalsTaxableBase}</span>
            <span className="bt-tabular">
              {formatSatangBaht(preview.totals.taxableBaseSatang, locale)}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-[var(--bt-muted)]">
              {b.totalsVat} ({bpsToPercentString(preview.totals.effectiveVatBps)}%)
            </span>
            <span className="bt-tabular">
              {formatSatangBaht(preview.totals.vatSatang, locale)}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-[var(--bt-muted)]">{b.totalsGross}</span>
            <span className="bt-tabular font-semibold">
              {formatSatangBaht(preview.totals.grossTotalSatang, locale)}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-[var(--bt-muted)]">
              {b.totalsWht} ({bpsToPercentString(preview.totals.whtBps)}% ·{" "}
              {b.totalsWhtBase}{" "}
              {formatSatangBaht(preview.totals.whtBaseSatang, locale)})
            </span>
            <span className="bt-tabular">
              -{formatSatangBaht(preview.totals.whtSatang, locale)}
            </span>
          </div>
          <div className="flex justify-between gap-4 border-t border-[var(--bt-rule)] pt-2 text-[15px] font-bold text-[var(--bt-ink)]">
            <span>{b.totalsNetPayable}</span>
            <span className="bt-tabular">
              {formatSatangBaht(preview.totals.netPayableSatang, locale)}
            </span>
          </div>

          {pricingMode === "net_after_wht" &&
            preview.totals.verifiedNetSatang !== null && (
              <div
                className={`mt-2 border-l-[3px] px-3 py-2 text-[14px] ${
                  preview.totals.roundingDeltaSatang !== 0
                    ? "border-l-[var(--bt-warn)] bg-[var(--bt-warn-soft)] text-[var(--bt-warn)]"
                    : "border-l-[var(--bt-ok)] bg-[var(--bt-ok-soft)] text-[var(--bt-ok-soft-ink)]"
                }`}
              >
                <div className="flex flex-wrap justify-between gap-2">
                  <span>{b.reverseCheckLabel}</span>
                  <strong className="bt-tabular">
                    {formatSatangBaht(preview.totals.verifiedNetSatang, locale)}
                  </strong>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <span>{b.reverseDeltaLabel}</span>
                  <strong className="bt-tabular">
                    {formatSignedSatangBaht(
                      preview.totals.roundingDeltaSatang,
                      locale
                    )}
                  </strong>
                </div>
              </div>
            )}
        </div>
      )}

      {/* Installments editor (QT only) */}
      {docType === "QT" && (
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[15px] font-bold text-[var(--bt-ink)]">
              {b.installmentsSectionTitle}
            </h3>
            <button
              type="button"
              className="bt-btn"
              onClick={() => {
                setInstallments((prev) => [
                  ...prev,
                  {
                    localId: makeRowId(),
                    label:
                      locale === "th"
                        ? `งวดที่ ${prev.length + 1}`
                        : `Installment ${prev.length + 1}`,
                    dueDate: "",
                    sharePct: "0",
                  },
                ]);
                setDirty(true);
              }}
            >
              {b.addInstallmentButton}
            </button>
          </div>

          <div className="divide-y divide-[var(--bt-rule)] border-t border-[var(--bt-rule)]">
            {installments.map((inst, idx) => {
              const splitRow =
                preview.ok && preview.computedInstallments?.[idx]
                  ? preview.computedInstallments[idx]
                  : null;
              return (
                <div
                  key={inst.localId}
                  className="grid grid-cols-1 gap-2.5 py-3 sm:grid-cols-12 sm:items-end"
                >
                  <div className="sm:col-span-5">
                    <label className="bt-label">{b.installmentLabelField}</label>
                    <input
                      type="text"
                      required
                      maxLength={160}
                      className="bt-input"
                      value={inst.label}
                      onChange={(e) => {
                        const val = e.target.value;
                        setInstallments((prev) =>
                          prev.map((x, i) =>
                            i === idx ? { ...x, label: val } : x
                          )
                        );
                        setDirty(true);
                      }}
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label className="bt-label">
                      {b.installmentDueDateField}
                    </label>
                    <input
                      type="date"
                      className="bt-input bt-tabular"
                      value={inst.dueDate}
                      onChange={(e) => {
                        const val = e.target.value;
                        setInstallments((prev) =>
                          prev.map((x, i) =>
                            i === idx ? { ...x, dueDate: val } : x
                          )
                        );
                        setDirty(true);
                      }}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="bt-label">{b.installmentShareField}</label>
                    <input
                      type="text"
                      inputMode="decimal"
                      className="bt-input bt-tabular"
                      value={inst.sharePct}
                      onChange={(e) => {
                        const val = e.target.value;
                        setInstallments((prev) =>
                          prev.map((x, i) =>
                            i === idx ? { ...x, sharePct: val } : x
                          )
                        );
                        setDirty(true);
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 sm:col-span-2 sm:justify-end">
                    {splitRow && (
                      <span className="bt-tabular text-[14px] font-bold">
                        {formatSatangBaht(splitRow.netTransferSatang, locale)}
                      </span>
                    )}
                    <button
                      type="button"
                      className="bt-btn bt-btn-danger"
                      disabled={installments.length <= 1}
                      onClick={() => {
                        setInstallments((prev) =>
                          prev.filter((_, i) => i !== idx)
                        );
                        setDirty(true);
                      }}
                    >
                      {messages.app.remove}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          {!preview.ok && preview.reason === b.installmentSumMismatch && (
            <p role="alert" className="text-[14px] text-[var(--bt-tally-ink)]">
              {b.installmentSumMismatch}
            </p>
          )}
        </div>
      )}

      {/* Terms & rights */}
      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label htmlFor={`${idPrefix}-terms`} className="bt-label">
            {b.termsLabel}
          </label>
          <textarea
            id={`${idPrefix}-terms`}
            maxLength={4000}
            className="bt-textarea"
            value={termsSnapshot}
            onChange={(e) => {
              setTermsSnapshot(e.target.value);
              setDirty(true);
            }}
          />
        </div>
        <div>
          <label htmlFor={`${idPrefix}-rights`} className="bt-label">
            {b.mediaRightsLabel}
          </label>
          <input
            id={`${idPrefix}-rights`}
            type="text"
            maxLength={2000}
            className="bt-input"
            value={mediaRightsSnapshot}
            onChange={(e) => {
              setMediaRightsSnapshot(e.target.value);
              setDirty(true);
            }}
          />
        </div>
        <div>
          <label htmlFor={`${idPrefix}-rev`} className="bt-label">
            {b.revisionLimitLabel}
          </label>
          <input
            id={`${idPrefix}-rev`}
            type="text"
            maxLength={500}
            className="bt-input"
            value={revisionLimitSnapshot}
            onChange={(e) => {
              setRevisionLimitSnapshot(e.target.value);
              setDirty(true);
            }}
          />
        </div>
      </div>

      {/* Actions */}
      <div className="bt-sticky-actions flex flex-wrap justify-end gap-2 p-4">
        <button type="button" className="bt-btn" onClick={requestClose}>
          {messages.app.cancel}
        </button>
        <button
          type="submit"
          data-v1-billing-save-draft="true"
          disabled={saving || !preview.ok}
          className="bt-btn bt-btn-primary"
        >
          {saving ? messages.app.saving : messages.app.save}
        </button>
      </div>

      {showUnsavedPrompt && (
        <div
          className="bt-dialog-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={b.unsavedConfirm}
        >
          <div className="bt-dialog p-4">
            <p className="text-[14px] leading-[1.5] text-[var(--bt-ink)]">
              {b.unsavedConfirm}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className="bt-btn"
                onClick={() => setShowUnsavedPrompt(false)}
              >
                {b.keepEditing}
              </button>
              <button
                type="button"
                className="bt-btn bt-btn-danger"
                onClick={() => {
                  setShowUnsavedPrompt(false);
                  onClose();
                }}
              >
                {b.discardChanges}
              </button>
            </div>
          </div>
        </div>
      )}
    </form>
  );
}
