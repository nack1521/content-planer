"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  billingFileReadUrl,
  bpsToPercentString,
  doesProfileMatchPaymentSnapshot,
  formatBangkokTimestamp,
  formatBillingApiError,
  formatQtyX1000,
  formatSatangBaht,
  formatSignedSatangBaht,
  getTodayBangkokDate,
  isQuotationExpiredByDate,
  svgToSafeDataUri,
  uploadBillingFileFlow,
} from "@/components/v1/billing/billing-helpers";
import { V1DrawerSkeleton } from "@/components/v1/ui/V1Skeleton";
import { computeDocumentTotals } from "@/lib/v1/billing/money-tax";
import type {
  BillingDocumentDetailDto,
  BillingDocumentStatus,
  BillingInstallmentDto,
  BillingProfileDto,
  BillingWhtCertStatus,
  InstallmentPromptPayQrDto,
} from "@/lib/v1/dal/billing";
import type { FinanceReceiptDto } from "@/lib/v1/dal/finances";
import type { StakeholderDto } from "@/lib/v1/dal/stakeholders";
import {
  buildWorkspacePath,
  type V1Locale,
  type V1Messages,
} from "@/lib/v1/i18n";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";
import { parseThbToSatang, satangToThbInput } from "@/lib/v1/ui/money";

interface DocumentDetailPanelProps {
  workspaceId: string;
  locale: V1Locale;
  messages: V1Messages;
  uploadsEnabled: boolean;
  detail: BillingDocumentDetailDto;
  profile: BillingProfileDto | null;
  stakeholders: StakeholderDto[];
  mutating: boolean;
  notice: { kind: "ok" | "error" | "info"; text: string; requestId?: string | null } | null;
  activeQr: InstallmentPromptPayQrDto | null;
  selectedQrInstId: string;
  onSelectedQrInstIdChange: (instId: string) => void;
  onQrChange: (qr: InstallmentPromptPayQrDto | null) => void;
  onDetailUpdated: (detail: BillingDocumentDetailDto) => void;
  onSelectDocument: (docId: string) => void;
  onEditDraft: () => void;
  onOpenIssueDialog: () => void;
  onAcceptQuotation: () => void;
  onCreateReceivables: () => void;
  onReissueFromVoid: (voided: BillingDocumentDetailDto) => void;
  onClose: () => void;
  onRefreshList: () => Promise<void> | void;
  onRefreshProfile: () => Promise<BillingProfileDto | null>;
  onRefreshFinances?: () => Promise<void> | void;
  onAccessDenied: () => void;
  onPrintRequested: () => Promise<void>;
  printing: boolean;
  statusLabel: (status: BillingDocumentStatus) => string;
}

function getInstallmentStatusLabel(
  status: BillingInstallmentDto["status"],
  messages: V1Messages
): string {
  const b = messages.billing;
  switch (status) {
    case "planned":
      return b.installmentPlanned;
    case "receivable_created":
      return b.installmentReceivable;
    case "paid":
      return b.installmentPaid;
    case "void":
      return b.installmentVoid;
  }
}

function getWhtCertStatusLabel(
  status: BillingWhtCertStatus,
  messages: V1Messages
): string {
  const b = messages.billing;
  switch (status) {
    case "not_required":
      return b.whtNotRequired;
    case "pending":
      return b.whtPending;
    case "received":
      return b.whtReceived;
  }
}

export function DocumentDetailPanel({
  workspaceId,
  locale,
  messages,
  uploadsEnabled,
  detail,
  profile,
  stakeholders,
  mutating,
  notice,
  activeQr,
  selectedQrInstId,
  onSelectedQrInstIdChange,
  onQrChange,
  onDetailUpdated,
  onSelectDocument,
  onEditDraft,
  onOpenIssueDialog,
  onAcceptQuotation,
  onCreateReceivables,
  onReissueFromVoid,
  onClose,
  onRefreshList,
  onRefreshProfile,
  onRefreshFinances,
  onAccessDenied,
  onPrintRequested,
  printing,
  statusLabel,
}: DocumentDetailPanelProps) {
  const b = messages.billing;
  const { document: doc, items, installments } = detail;
  const fieldIdPrefix = useId();

  const [localBusy, setLocalBusy] = useState(false);
  const [localNotice, setLocalNotice] = useState<{
    kind: "ok" | "error";
    text: string;
    requestId?: string | null;
  } | null>(null);

  // Match payment inline state (T-042 & T-043)
  const [matchingInstId, setMatchingInstId] = useState<string | null>(null);
  const [matchReceivedThb, setMatchReceivedThb] = useState("");
  const [matchWhtThb, setMatchWhtThb] = useState("");
  const [matchDate, setMatchDate] = useState(getTodayBangkokDate);
  const [matchPayerId, setMatchPayerId] = useState("");
  const [availableReceipts, setAvailableReceipts] = useState<
    FinanceReceiptDto[]
  >([]);
  const [receiptsLoading, setReceiptsLoading] = useState(false);
  const [selectedReceiptId, setSelectedReceiptId] = useState<string>("");

  // 50 Tawi inline state per installment (initialized from current detail; parent keys component by doc.id:version)
  const [whtDrafts, setWhtDrafts] = useState<
    Record<
      string,
      {
        status: BillingWhtCertStatus;
        date: string;
        fileId: string | null;
      }
    >
  >(() => {
    const initialWht: Record<
      string,
      { status: BillingWhtCertStatus; date: string; fileId: string | null }
    > = {};
    for (const inst of installments) {
      initialWht[inst.id] = {
        status: inst.whtCertStatus,
        date: inst.whtCertReceivedDate ?? "",
        fileId: inst.whtCertFileId,
      };
    }
    return initialWht;
  });
  const [uploadingWhtInstId, setUploadingWhtInstId] = useState<string | null>(
    null
  );

  // Issue / Reissue RC dialog target (works from QT installment row or voided installment RC)
  const [issueRcTarget, setIssueRcTarget] = useState<{
    id: string;
    label: string;
    actualReceivedSatang: number;
  } | null>(null);

  // Void dialog
  const [showVoidDialog, setShowVoidDialog] = useState(false);
  const [voidReason, setVoidReason] = useState("");

  // PromptPay QR selected installment + fetch guard
  const openInstallments = useMemo(
    () =>
      installments.filter(
        (i) =>
          (i.status === "planned" || i.status === "receivable_created") &&
          i.netTransferSatang > 0
      ),
    [installments]
  );
  const [qrRefreshSeq, setQrRefreshSeq] = useState(0);
  const [loadedQrKey, setLoadedQrKey] = useState<string | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);

  const qrAbortRef = useRef<AbortController | null>(null);
  const receiptsAbortRef = useRef<AbortController | null>(null);
  const qrReqSeqRef = useRef(0);
  const idemRef = useRef(createIdempotencyKeyManager());
  const whtFileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    return () => {
      receiptsAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (showVoidDialog) {
        setShowVoidDialog(false);
      } else if (issueRcTarget) {
        setIssueRcTarget(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [issueRcTarget, showVoidDialog]);

  const isExpiredByDate = isQuotationExpiredByDate(doc);
  const isDocActiveQtForQr =
    doc.docType === "QT" &&
    (doc.status === "issued" ||
      doc.status === "accepted" ||
      doc.status === "partially_paid");
  const isDocEligibleForQr = isDocActiveQtForQr && !isExpiredByDate;

  const profileVerified = profile !== null && profile.promptpayVerifiedAt !== null;
  const snapshotMatchesProfile = useMemo(
    () => doesProfileMatchPaymentSnapshot(profile, doc.paymentSnapshot),
    [doc.paymentSnapshot, profile]
  );

  const effectiveQrInstId = useMemo(() => {
    if (openInstallments.some((x) => x.id === selectedQrInstId)) {
      return selectedQrInstId;
    }
    return openInstallments[0]?.id ?? "";
  }, [openInstallments, selectedQrInstId]);

  const selectedQrInst = useMemo(
    () => openInstallments.find((x) => x.id === effectiveQrInstId) ?? null,
    [effectiveQrInstId, openInstallments]
  );

  const canFetchQr = Boolean(
    selectedQrInst &&
      isDocEligibleForQr &&
      profileVerified &&
      snapshotMatchesProfile
  );
  const qrRequestKey = canFetchQr
    ? `${workspaceId}|${doc.id}|${selectedQrInst?.id ?? ""}|${selectedQrInst?.netTransferSatang ?? 0}|${profile?.promptpayVerifiedAt ?? ""}|${qrRefreshSeq}`
    : null;
  const qrLoading = qrRequestKey !== null && loadedQrKey !== qrRequestKey;

  useEffect(() => {
    qrAbortRef.current?.abort();
    if (!canFetchQr || !selectedQrInst || !qrRequestKey) {
      return;
    }

    const ctrl = new AbortController();
    qrAbortRef.current = ctrl;
    const reqSeq = ++qrReqSeqRef.current;

    const run = async () => {
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/installments/${encodeURIComponent(selectedQrInst.id)}/promptpay-qr`,
          { credentials: "same-origin", signal: ctrl.signal }
        );
        if (ctrl.signal.aborted || reqSeq !== qrReqSeqRef.current) return;

        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          qr?: InstallmentPromptPayQrDto;
          code?: string;
          requestId?: string;
        } | null;

        if (!res.ok || !data?.qr) {
          if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
          onQrChange(null);
          if (res.status === 409) {
            setQrError(b.qrUnavailableConflict);
            void onRefreshProfile();
          } else {
            setQrError(formatBillingApiError(res.status, data, messages).text);
          }
          setLoadedQrKey(qrRequestKey);
          return;
        }

        // Guard exact installmentId and amountSatang match before showing QR
        if (
          data.qr.installmentId !== selectedQrInst.id ||
          data.qr.amountSatang !== selectedQrInst.netTransferSatang
        ) {
          onQrChange(null);
          setQrError(null);
          setLoadedQrKey(qrRequestKey);
          return;
        }
        setQrError(null);
        onQrChange(data.qr);
        setLoadedQrKey(qrRequestKey);
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
        onQrChange(null);
        setQrError(b.errorServiceUnavailable);
        setLoadedQrKey(qrRequestKey);
      }
    };

    void run();
    return () => {
      ctrl.abort();
    };
  }, [
    b.errorServiceUnavailable,
    b.qrUnavailableConflict,
    canFetchQr,
    messages,
    onAccessDenied,
    onQrChange,
    onRefreshProfile,
    qrRequestKey,
    selectedQrInst,
    workspaceId,
  ]);

  // Re-check profile & QR eligibility when returning to tab (T-044)
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && isDocActiveQtForQr) {
        onQrChange(null);
        void onRefreshProfile().then(() => {
          setQrRefreshSeq((s) => s + 1);
        });
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [isDocActiveQtForQr, onQrChange, onRefreshProfile]);

  // Reverse check computation for net_after_wht documents
  const reverseCheck = useMemo(() => {
    if (doc.pricingMode !== "net_after_wht" || items.length === 0) return null;
    try {
      return computeDocumentTotals({
        items: items.map((it) => ({
          qtyX1000: it.qtyX1000,
          unitPriceSatang: it.unitPriceSatang,
          discountSatang: it.discountSatang,
          whtApplicable: it.whtApplicable,
        })),
        documentDiscountSatang: doc.discountSatang,
        vatMode: doc.vatMode,
        vatBps: doc.vatBps,
        pricingMode: doc.pricingMode,
        whtBps: doc.whtBps,
      });
    } catch {
      return null;
    }
  }, [doc, items]);

  const openMatchForm = (inst: BillingInstallmentDto) => {
    receiptsAbortRef.current?.abort();
    setMatchingInstId(inst.id);
    setMatchReceivedThb(satangToThbInput(inst.netTransferSatang));
    setMatchWhtThb(satangToThbInput(inst.whtSatang));
    setMatchDate(getTodayBangkokDate());
    setMatchPayerId("");
    setAvailableReceipts([]);
    setSelectedReceiptId("");
    setLocalNotice(null);

    if (!inst.financeId) {
      setReceiptsLoading(false);
      return;
    }

    const ctrl = new AbortController();
    receiptsAbortRef.current = ctrl;
    setReceiptsLoading(true);

    const linkedOnOtherInst = new Set(
      installments
        .filter(
          (other) =>
            other.id !== inst.id &&
            other.status !== "void" &&
            other.financeReceiptId !== null
        )
        .map((other) => other.financeReceiptId as string)
    );

    void (async () => {
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/finances/${encodeURIComponent(inst.financeId!)}`,
          { credentials: "same-origin", signal: ctrl.signal }
        );
        if (ctrl.signal.aborted) return;
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          onAccessDenied();
          return;
        }
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          receipts?: FinanceReceiptDto[];
        } | null;
        if (!res.ok || !Array.isArray(data?.receipts)) {
          return;
        }
        const unlinked = data.receipts
          .filter((r) => r.voidedAt === null && !linkedOnOtherInst.has(r.id))
          .sort((a, c) => c.createdAt - a.createdAt);

        setAvailableReceipts(unlinked);
        if (unlinked.length > 0) {
          const preferred =
            unlinked.find((r) => r.amountSatang === inst.netTransferSatang) ??
            unlinked[0];
          setSelectedReceiptId(preferred.id);
          setMatchReceivedThb(satangToThbInput(preferred.amountSatang));
          setMatchDate(preferred.receivedDate);
          setMatchPayerId("");
        }
      } catch (e) {
        if ((e as Error)?.name === "AbortError") return;
      } finally {
        if (!ctrl.signal.aborted) {
          setReceiptsLoading(false);
        }
      }
    })();
  };

  const handleSelectMatchReceipt = (
    inst: BillingInstallmentDto,
    receiptId: string
  ) => {
    setSelectedReceiptId(receiptId);
    if (!receiptId) {
      setMatchReceivedThb(satangToThbInput(inst.netTransferSatang));
      setMatchDate(getTodayBangkokDate());
      return;
    }
    const found = availableReceipts.find((r) => r.id === receiptId);
    if (found) {
      setMatchReceivedThb(satangToThbInput(found.amountSatang));
      setMatchDate(found.receivedDate);
      setMatchPayerId("");
    }
  };

  const handleConfirmMatchPayment = async (inst: BillingInstallmentDto) => {
    if (localBusy || receiptsLoading) return;
    const actualReceivedSatang = parseThbToSatang(matchReceivedThb);
    const actualWhtSatang = parseThbToSatang(matchWhtThb, { allowZero: true });
    if (
      actualReceivedSatang === null ||
      actualWhtSatang === null ||
      !matchDate.trim()
    ) {
      setLocalNotice({ kind: "error", text: b.errorInvalidInput });
      return;
    }
    if (actualWhtSatang > inst.grossAmountSatang) {
      setLocalNotice({ kind: "error", text: b.paymentExcessWhtError });
      return;
    }
    if (actualReceivedSatang + actualWhtSatang < inst.grossAmountSatang) {
      setLocalNotice({ kind: "error", text: b.paymentUnderpayError });
      return;
    }

    const payload: Record<string, unknown> = {
      actualReceivedSatang,
      actualWhtSatang,
      receivedDate: matchDate.trim(),
      financeReceiptId: selectedReceiptId || null,
      payerStakeholderId: selectedReceiptId ? null : matchPayerId || null,
      expectedVersion: inst.version,
    };
    const idemScope = `billing:inst:match:${workspaceId}:${inst.id}`;
    const idempotencyKey = idemRef.current.getOrCreateKey(idemScope, payload);

    setLocalBusy(true);
    setLocalNotice(null);
    onQrChange(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/installments/${encodeURIComponent(inst.id)}/match-payment`,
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
        if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setLocalNotice({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }

      idemRef.current.clear(idemScope);
      setMatchingInstId(null);
      onDetailUpdated({
        document: data.document,
        items: data.items,
        installments: data.installments,
      });
      setLocalNotice({ kind: "ok", text: messages.app.saved });
      await onRefreshList();
      await onRefreshFinances?.();
    } catch {
      setLocalNotice({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setLocalBusy(false);
    }
  };

  const handleUploadWhtPdf = async (
    inst: BillingInstallmentDto,
    file: File | undefined
  ) => {
    if (!file) return;
    setUploadingWhtInstId(inst.id);
    setLocalNotice(null);
    try {
      const res = await uploadBillingFileFlow({
        workspaceId,
        purpose: "wht_cert_50tawi",
        file,
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
        const err = formatBillingApiError(
          res.status,
          { code: res.code, requestId: res.requestId ?? undefined },
          messages
        );
        setLocalNotice({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }
      setWhtDrafts((prev) => ({
        ...prev,
        [inst.id]: {
          status: "received",
          date: prev[inst.id]?.date || getTodayBangkokDate(),
          fileId: res.file.id,
        },
      }));
    } catch {
      setLocalNotice({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setUploadingWhtInstId(null);
    }
  };

  const handleSaveWhtCert = async (inst: BillingInstallmentDto) => {
    if (localBusy) return;
    const draft = whtDrafts[inst.id];
    if (!draft) return;

    setLocalBusy(true);
    setLocalNotice(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/installments/${encodeURIComponent(inst.id)}/wht-cert`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            whtCertStatus: draft.status,
            whtCertFileId: draft.fileId,
            whtCertReceivedDate: draft.date.trim() || null,
            expectedVersion: inst.version,
          }),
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
        if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setLocalNotice({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }
      onDetailUpdated({
        document: data.document,
        items: data.items,
        installments: data.installments,
      });
      setLocalNotice({ kind: "ok", text: messages.app.saved });
    } catch {
      setLocalNotice({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setLocalBusy(false);
    }
  };

  const handleOpenReissueFromVoid = async () => {
    // T-045: Voided installment RC must reissue via POST .../installments/:instId/issue-rc, not standalone draft
    if (doc.docType === "RC" && doc.status === "void" && doc.parentQtId) {
      let targetInstId = doc.parentInstallmentId;
      let targetLabel = doc.docNo ?? b.docTypeRC;
      let targetAmount = doc.netPayableSatang;

      if (!targetInstId) {
        setLocalBusy(true);
        setLocalNotice(null);
        try {
          const res = await fetch(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents/${encodeURIComponent(doc.parentQtId)}`,
            { credentials: "same-origin" }
          );
          const data = (await res.json().catch(() => null)) as
            | ({ ok?: boolean; code?: string; requestId?: string } & Partial<BillingDocumentDetailDto>)
            | null;
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            onAccessDenied();
            return;
          }
          if (res.ok && data?.installments) {
            const matched =
              data.installments.find((i) => i.rcDocumentId === doc.id) ??
              (doc.financeId
                ? data.installments.find((i) => i.financeId === doc.financeId)
                : undefined);
            if (matched) {
              targetInstId = matched.id;
              targetLabel = matched.label;
              targetAmount =
                matched.actualReceivedSatang ?? matched.netTransferSatang;
            }
          }
        } catch {
          setLocalNotice({ kind: "error", text: b.errorServiceUnavailable });
          return;
        } finally {
          setLocalBusy(false);
        }
      }

      if (!targetInstId) {
        setLocalNotice({ kind: "error", text: b.errorNotFound });
        return;
      }

      setIssueRcTarget({
        id: targetInstId,
        label: targetLabel,
        actualReceivedSatang: targetAmount,
      });
      return;
    }

    onReissueFromVoid(detail);
  };

  const handleConfirmIssueRc = async () => {
    if (!issueRcTarget || localBusy) return;
    const payload = { issueDate: getTodayBangkokDate() };
    const idemScope = `billing:inst:issue_rc:${workspaceId}:${issueRcTarget.id}`;
    const idempotencyKey = idemRef.current.getOrCreateKey(idemScope, payload);

    setLocalBusy(true);
    setLocalNotice(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/installments/${encodeURIComponent(issueRcTarget.id)}/issue-rc`,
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
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        receiptDocument?: BillingDocumentDetailDto;
        quotationDetail?: BillingDocumentDetailDto;
        code?: string;
        requestId?: string;
      } | null;

      if (!res.ok || !data?.receiptDocument) {
        if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setLocalNotice({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }

      idemRef.current.clear(idemScope);
      setIssueRcTarget(null);
      onQrChange(null);
      onDetailUpdated(data.receiptDocument);
      await onRefreshList();
    } catch {
      setLocalNotice({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setLocalBusy(false);
    }
  };

  const handleConfirmVoid = async () => {
    if (localBusy) return;
    const trimmed = voidReason.trim();
    if (!trimmed) {
      setLocalNotice({ kind: "error", text: b.voidReasonPlaceholder });
      return;
    }
    const payload = { voidReason: trimmed, expectedVersion: doc.version };
    const idemScope = `billing:doc:void:${workspaceId}:${doc.id}`;
    const idempotencyKey = idemRef.current.getOrCreateKey(idemScope, payload);

    setLocalBusy(true);
    setLocalNotice(null);
    onQrChange(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/documents/${encodeURIComponent(doc.id)}/void`,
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
        if (res.status === 401 || res.status === 403 || res.status === 404) onAccessDenied();
        const err = formatBillingApiError(res.status, data, messages);
        setLocalNotice({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }
      idemRef.current.clear(idemScope);
      setShowVoidDialog(false);
      setVoidReason("");
      onDetailUpdated({
        document: data.document,
        items: data.items,
        installments: data.installments,
      });
      await onRefreshList();
    } catch {
      setLocalNotice({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setLocalBusy(false);
    }
  };

  const hasPlannedInstallments = installments.some(
    (i) => i.status === "planned" && i.financeId === null
  );
  const activeNotice = localNotice ?? notice;

  return (
    <div className="divide-y divide-[var(--bt-rule)]" data-v1-billing-detail="true">
      {/* Detail header */}
      <div className="bt-section-bar">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="bt-mono text-[15px] font-bold">
              {doc.docNo ?? b.statusDraft}
            </span>
            <span className="text-[13px] font-semibold text-[var(--bt-muted)]">
              {doc.docType === "QT" ? b.docTypeQT : b.docTypeRC}
            </span>
            <span className={`bt-status bt-status-${doc.status}`}>
              <span className="bt-status-dot" aria-hidden="true" />
              {statusLabel(doc.status)}
            </span>
          </div>
          <p className="bt-wrap text-[14px] text-[var(--bt-muted)]">
            {doc.clientLegalName} · {doc.issueDate}
            {doc.validUntilDate ? ` (${b.validUntilLabel} ${doc.validUntilDate})` : ""}
          </p>
          {doc.voidOfId && (
            <button
              type="button"
              className="mt-1 text-[13px] font-semibold text-[var(--bt-accent)] underline"
              onClick={() => onSelectDocument(doc.voidOfId!)}
            >
              {b.voidOfLinkLabel}
            </button>
          )}
        </div>
        <button type="button" className="bt-btn" onClick={onClose}>
          {messages.app.close}
        </button>
      </div>

      {/* Void banner */}
      {doc.status === "void" && (
        <div className="bt-notice bt-notice-error" role="status">
          <strong>{b.statusVoid}</strong>
          {doc.voidedAt && (
            <span>
              {" "}
              · {b.voidedInfoLabel}{" "}
              {formatBangkokTimestamp(doc.voidedAt, locale)}
            </span>
          )}
          {doc.voidReason && <p className="mt-1">{doc.voidReason}</p>}
        </div>
      )}

      {activeNotice && (
        <div
          role={activeNotice.kind === "error" ? "alert" : "status"}
          className={`bt-notice ${
            activeNotice.kind === "error"
              ? "bt-notice-error"
              : activeNotice.kind === "ok"
                ? "bt-notice-ok"
                : ""
          }`}
        >
          {activeNotice.text}
          {activeNotice.requestId && (
            <span className="bt-mono ml-2">({activeNotice.requestId})</span>
          )}
        </div>
      )}

      {/* Action bar */}
      <div className="flex flex-wrap gap-2 p-4">
        {doc.status === "draft" && (
          <>
            <button type="button" className="bt-btn" onClick={onEditDraft}>
              {b.editDraftButton}
            </button>
            <button
              type="button"
              data-v1-billing-open-issue="true"
              className="bt-btn bt-btn-primary"
              onClick={onOpenIssueDialog}
            >
              {b.issueButton}
            </button>
          </>
        )}

        {doc.docType === "QT" && doc.status === "issued" && (
          <button
            type="button"
            data-v1-billing-accept="true"
            disabled={mutating || localBusy}
            className="bt-btn bt-btn-primary"
            onClick={onAcceptQuotation}
          >
            {b.acceptButton}
          </button>
        )}

        {doc.docType === "QT" &&
          (doc.status === "accepted" || doc.status === "partially_paid") &&
          hasPlannedInstallments && (
            <button
              type="button"
              data-v1-billing-create-receivables="true"
              disabled={mutating || localBusy}
              className="bt-btn bt-btn-primary"
              onClick={onCreateReceivables}
            >
              {b.createReceivablesButton}
            </button>
          )}

        <button
          type="button"
          data-v1-billing-print="true"
          disabled={printing}
          className="bt-btn"
          onClick={() => void onPrintRequested()}
        >
          {printing ? b.printingLabel : b.printButton}
        </button>

        {doc.status !== "draft" && doc.status !== "void" && (
          <button
            type="button"
            data-v1-billing-open-void="true"
            disabled={mutating || localBusy}
            className="bt-btn bt-btn-danger"
            onClick={() => {
              setVoidReason("");
              setShowVoidDialog(true);
            }}
          >
            {b.voidButton}
          </button>
        )}

        {doc.status === "void" && (
          <button
            type="button"
            data-v1-billing-reissue="true"
            disabled={mutating || localBusy}
            className="bt-btn bt-btn-primary"
            onClick={() => void handleOpenReissueFromVoid()}
          >
            {b.reissueButton}
          </button>
        )}
      </div>

      {/* Line items summary */}
      <div className="p-4">
        <h3 className="mb-2 text-[14px] font-bold text-[var(--bt-ink)]">
          {b.itemsSectionTitle}
        </h3>
        <div className="divide-y divide-[var(--bt-rule)] border-t border-[var(--bt-rule)]">
          {items.map((item, idx) => (
            <div
              key={item.id}
              className="flex items-start justify-between gap-3 py-2 text-[14px]"
            >
              <div className="min-w-0 flex-1">
                <span className="bt-wrap font-medium text-[var(--bt-ink)]">
                  {idx + 1}. {item.description}
                </span>
                <div className="bt-tabular text-[13px] text-[var(--bt-muted)]">
                  {formatQtyX1000(item.qtyX1000)} {item.unitLabel} ×{" "}
                  {formatSatangBaht(item.unitPriceSatang, locale)}
                  {item.discountSatang > 0
                    ? ` (-${formatSatangBaht(item.discountSatang, locale)})`
                    : ""}
                </div>
              </div>
              <span className="bt-tabular shrink-0 font-bold">
                {formatSatangBaht(item.lineTotalSatang, locale)}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* Totals strip */}
      <div className="bt-rail space-y-1 text-[14px]">
        <div className="flex justify-between">
          <span className="text-[var(--bt-muted)]">{b.totalsTaxableBase}</span>
          <span className="bt-tabular">
            {formatSatangBaht(doc.taxableBaseSatang, locale)}
          </span>
        </div>
        <div className="flex justify-between">
          <span className="text-[var(--bt-muted)]">
            {b.totalsVat} ({bpsToPercentString(doc.vatBps)}%)
          </span>
          <span className="bt-tabular">
            {formatSatangBaht(doc.vatSatang, locale)}
          </span>
        </div>
        <div className="flex justify-between">
          <span className="text-[var(--bt-muted)]">
            {b.totalsWht} ({bpsToPercentString(doc.whtBps)}%)
          </span>
          <span className="bt-tabular">
            -{formatSatangBaht(doc.whtSatang, locale)}
          </span>
        </div>
        <div className="flex justify-between border-t border-[var(--bt-rule)] pt-1.5 text-[15px] font-bold">
          <span>{b.totalsNetPayable}</span>
          <span className="bt-tabular">
            {formatSatangBaht(doc.netPayableSatang, locale)}
          </span>
        </div>
        {reverseCheck && reverseCheck.verifiedNetSatang !== null && (
          <div className="pt-1 text-[13px] text-[var(--bt-muted)]">
            {b.reverseCheckLabel}:{" "}
            <strong className="bt-tabular">
              {formatSatangBaht(reverseCheck.verifiedNetSatang, locale)}
            </strong>{" "}
            ({b.reverseDeltaLabel}{" "}
            <span className="bt-tabular">
              {formatSignedSatangBaht(reverseCheck.roundingDeltaSatang, locale)}
            </span>
            )
          </div>
        )}
      </div>

      {/* RC legal notices */}
      {doc.docType === "RC" && (
        <div className="bt-notice bt-notice-warn space-y-1 text-[13.5px]">
          <p>{b.legalNoticeM86}</p>
          <p>{b.legalNoticeM105}</p>
        </div>
      )}

      {/* Installments, Match Payment, 50 Tawi & Issue RC (QT only) */}
      {doc.docType === "QT" && installments.length > 0 && (
        <div className="divide-y divide-[var(--bt-rule)]" data-v1-billing-installments="true">
          <div className="px-4 py-3">
            <h3 className="text-[15px] font-bold text-[var(--bt-ink)]">
              {b.installmentsSectionTitle}
            </h3>
          </div>

          {installments.map((inst) => {
            const whtDraft = whtDrafts[inst.id] ?? {
              status: inst.whtCertStatus,
              date: inst.whtCertReceivedDate ?? "",
              fileId: inst.whtCertFileId,
            };
            const canMatch =
              (doc.status === "accepted" || doc.status === "partially_paid") &&
              (inst.status === "planned" || inst.status === "receivable_created");
            const canIssueRc =
              inst.status === "paid" &&
              (inst.rcDocumentId === null || inst.rcDocumentStatus === "void");
            const parsedMatchAmt = parseThbToSatang(matchReceivedThb);
            const parsedMatchWht = parseThbToSatang(matchWhtThb, {
              allowZero: true,
            });
            const isMatchingThis = matchingInstId === inst.id;
            const isExcessWht =
              isMatchingThis &&
              parsedMatchWht !== null &&
              parsedMatchWht > inst.grossAmountSatang;
            const isUnderpaid =
              isMatchingThis &&
              !isExcessWht &&
              parsedMatchAmt !== null &&
              parsedMatchWht !== null &&
              parsedMatchAmt + parsedMatchWht < inst.grossAmountSatang;
            const isMatchConfirmDisabled =
              localBusy ||
              receiptsLoading ||
              parsedMatchAmt === null ||
              parsedMatchWht === null ||
              !matchDate.trim() ||
              isExcessWht ||
              isUnderpaid;
            const showDiffWarning =
              isMatchingThis &&
              !isExcessWht &&
              !isUnderpaid &&
              parsedMatchAmt !== null &&
              parsedMatchWht !== null &&
              (parsedMatchAmt !== inst.netTransferSatang ||
                parsedMatchWht !== inst.whtSatang);

            return (
              <div
                key={inst.id}
                className="space-y-3 p-4"
                data-v1-billing-installment={inst.id}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[15px] font-bold text-[var(--bt-ink)]">
                        {inst.installmentNo}. {inst.label}
                      </span>
                      {inst.status === "paid" ? (
                        <span className="bt-stamp-ok">
                          {getInstallmentStatusLabel(inst.status, messages)}
                        </span>
                      ) : (
                        <span className={`bt-status bt-status-${inst.status}`}>
                          <span className="bt-status-dot" aria-hidden="true" />
                          {getInstallmentStatusLabel(inst.status, messages)}
                        </span>
                      )}
                    </div>
                    <div className="bt-tabular mt-0.5 flex flex-wrap gap-x-3 text-[13.5px] text-[var(--bt-muted)]">
                      {inst.dueDate && (
                        <span>
                          {b.installmentDueDateField}: {inst.dueDate}
                        </span>
                      )}
                      <span>
                        {b.totalsWht}: {formatSatangBaht(inst.whtSatang, locale)}
                      </span>
                      {inst.financeId && (
                        <Link
                          href={`${buildWorkspacePath(locale, workspaceId, "finance")}?detail=${encodeURIComponent(inst.financeId)}`}
                          className="font-semibold text-[var(--bt-accent)] underline"
                        >
                          {b.openFinanceLink}
                        </Link>
                      )}
                    </div>
                    {inst.status === "paid" && (
                      <div className="bt-tabular mt-1 text-[13.5px] text-[var(--bt-ok)]">
                        {b.actualReceivedLabel}:{" "}
                        {formatSatangBaht(
                          inst.actualReceivedSatang ?? inst.netTransferSatang,
                          locale
                        )}
                        {inst.receivedDate ? ` · ${inst.receivedDate}` : ""}
                        {inst.financeReceiptId && (
                          <span className="bt-mono ml-2 text-[var(--bt-muted)]">
                            ({b.receiptRefLabel}: {inst.financeReceiptId.slice(0, 8)})
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="bt-tabular text-right text-[15px] font-bold">
                    {formatSatangBaht(inst.netTransferSatang, locale)}
                  </div>
                </div>

                {/* Action buttons for installment */}
                <div className="flex flex-wrap gap-2">
                  {canMatch && matchingInstId !== inst.id && (
                    <button
                      type="button"
                      data-v1-billing-open-match={inst.id}
                      className="bt-btn bt-btn-primary"
                      onClick={() => openMatchForm(inst)}
                    >
                      {b.matchPaymentButton}
                    </button>
                  )}

                  {canIssueRc && (
                    <button
                      type="button"
                      data-v1-billing-open-issue-rc={inst.id}
                      className="bt-btn bt-btn-ok"
                      onClick={() =>
                        setIssueRcTarget({
                          id: inst.id,
                          label: inst.label,
                          actualReceivedSatang:
                            inst.actualReceivedSatang ?? inst.netTransferSatang,
                        })
                      }
                    >
                      {inst.rcDocumentStatus === "void"
                        ? b.reissueRcButton
                        : b.issueRcButton}
                    </button>
                  )}

                  {inst.rcDocumentId && (
                    <button
                      type="button"
                      className="bt-btn"
                      onClick={() => onSelectDocument(inst.rcDocumentId!)}
                    >
                      {inst.rcDocumentStatus === "void"
                        ? `${b.openVoidedRcButton}${inst.rcDocNo ? ` (${inst.rcDocNo})` : ""}`
                        : b.openRcButton}
                    </button>
                  )}
                </div>

                {/* Inline Match Payment form */}
                {matchingInstId === inst.id && (
                  <div className="bt-rail space-y-3 border border-[var(--bt-rule)] border-l-[3px] border-l-[var(--bt-accent)]">
                    {inst.financeId && (
                      <div className="min-w-0 space-y-1.5">
                        <label
                          htmlFor={`${fieldIdPrefix}-${inst.id}-receipt`}
                          className="bt-label"
                        >
                          {b.receiptSourceLabel}
                        </label>
                        {receiptsLoading ? (
                          <p className="text-[13.5px] text-[var(--bt-muted)]">
                            {b.receiptSourceLoading}
                          </p>
                        ) : (
                          <>
                            <select
                              id={`${fieldIdPrefix}-${inst.id}-receipt`}
                              data-v1-billing-match-receipt-select={inst.id}
                              aria-label={b.receiptSourceLabel}
                              className="bt-select"
                              value={selectedReceiptId}
                              onChange={(e) =>
                                handleSelectMatchReceipt(inst, e.target.value)
                              }
                            >
                              {availableReceipts.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.receivedDate} ·{" "}
                                  {formatSatangBaht(r.amountSatang, locale)} (
                                  {r.id.slice(0, 8)})
                                </option>
                              ))}
                              <option value="">{b.receiptSourceCreateNew}</option>
                            </select>
                            {availableReceipts.length > 0 && (
                              <p className="text-[13px] text-[var(--bt-muted)]">
                                {b.receiptSourceExistingHint}
                              </p>
                            )}
                          </>
                        )}
                      </div>
                    )}

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div className="min-w-0">
                        <label
                          htmlFor={`${fieldIdPrefix}-${inst.id}-received`}
                          className="bt-label"
                        >
                          {b.actualReceivedLabel}
                        </label>
                        <input
                          id={`${fieldIdPrefix}-${inst.id}-received`}
                          type="text"
                          inputMode="decimal"
                          readOnly={selectedReceiptId !== ""}
                          disabled={selectedReceiptId !== ""}
                          className="bt-input bt-tabular"
                          value={matchReceivedThb}
                          onChange={(e) => setMatchReceivedThb(e.target.value)}
                        />
                      </div>
                      <div className="min-w-0">
                        <label
                          htmlFor={`${fieldIdPrefix}-${inst.id}-wht`}
                          className="bt-label"
                        >
                          {b.actualWhtLabel}
                        </label>
                        <input
                          id={`${fieldIdPrefix}-${inst.id}-wht`}
                          type="text"
                          inputMode="decimal"
                          className="bt-input bt-tabular"
                          value={matchWhtThb}
                          onChange={(e) => setMatchWhtThb(e.target.value)}
                        />
                      </div>
                      <div className="min-w-0">
                        <label
                          htmlFor={`${fieldIdPrefix}-${inst.id}-date`}
                          className="bt-label"
                        >
                          {b.receivedDateLabel}
                        </label>
                        <input
                          id={`${fieldIdPrefix}-${inst.id}-date`}
                          type="date"
                          readOnly={selectedReceiptId !== ""}
                          disabled={selectedReceiptId !== ""}
                          className="bt-input bt-tabular"
                          value={matchDate}
                          onChange={(e) => setMatchDate(e.target.value)}
                        />
                      </div>
                      {selectedReceiptId === "" && (
                        <div className="min-w-0">
                          <label
                            htmlFor={`${fieldIdPrefix}-${inst.id}-payer`}
                            className="bt-label"
                          >
                            {b.payerLabel}
                          </label>
                          <select
                            id={`${fieldIdPrefix}-${inst.id}-payer`}
                            className="bt-select"
                            value={matchPayerId}
                            onChange={(e) => setMatchPayerId(e.target.value)}
                          >
                            <option value="">{messages.app.none}</option>
                            {stakeholders.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                    {isExcessWht && (
                      <div
                        role="alert"
                        className="bt-notice bt-notice-error text-[13.5px]"
                      >
                        {b.paymentExcessWhtError}
                      </div>
                    )}
                    {isUnderpaid && (
                      <div
                        role="alert"
                        className="bt-notice bt-notice-error text-[13.5px]"
                      >
                        {b.paymentUnderpayError}
                      </div>
                    )}
                    {showDiffWarning && (
                      <div className="bt-notice bt-notice-warn text-[13.5px]">
                        {b.paymentDiffWarning}
                      </div>
                    )}
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        className="bt-btn"
                        onClick={() => {
                          receiptsAbortRef.current?.abort();
                          setMatchingInstId(null);
                        }}
                      >
                        {messages.app.cancel}
                      </button>
                      <button
                        type="button"
                        data-v1-billing-confirm-match={inst.id}
                        disabled={isMatchConfirmDisabled}
                        className="bt-btn bt-btn-primary"
                        onClick={() => void handleConfirmMatchPayment(inst)}
                      >
                        {localBusy ? messages.app.saving : b.confirmMatchPayment}
                      </button>
                    </div>
                  </div>
                )}

                {/* 50 Tawi WHT Certificate tracker */}
                {inst.status !== "void" && (
                  <div className="space-y-2 border-t border-[var(--bt-rule)] pt-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13.5px] font-semibold text-[var(--bt-muted)]">
                        {b.whtCertSectionTitle}
                      </span>
                      <span
                        className={`bt-status bt-status-${inst.whtCertStatus}`}
                      >
                        <span className="bt-status-dot" aria-hidden="true" />
                        {getWhtCertStatusLabel(inst.whtCertStatus, messages)}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <select
                        aria-label={b.whtCertSectionTitle}
                        className="bt-select"
                        value={whtDraft.status}
                        onChange={(e) =>
                          setWhtDrafts((prev) => ({
                            ...prev,
                            [inst.id]: {
                              ...whtDraft,
                              status: e.target.value as BillingWhtCertStatus,
                            },
                          }))
                        }
                      >
                        <option value="not_required">{b.whtNotRequired}</option>
                        <option value="pending">{b.whtPending}</option>
                        <option value="received">{b.whtReceived}</option>
                      </select>
                      <input
                        type="date"
                        aria-label={b.whtCertDateLabel}
                        className="bt-input bt-tabular"
                        value={whtDraft.date}
                        onChange={(e) =>
                          setWhtDrafts((prev) => ({
                            ...prev,
                            [inst.id]: { ...whtDraft, date: e.target.value },
                          }))
                        }
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {uploadsEnabled && (
                        <>
                          <input
                            ref={(el) => {
                              whtFileInputRefs.current[inst.id] = el;
                            }}
                            type="file"
                            accept="application/pdf"
                            className="sr-only"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              e.target.value = "";
                              void handleUploadWhtPdf(inst, f);
                            }}
                          />
                          <button
                            type="button"
                            className="bt-btn"
                            disabled={uploadingWhtInstId === inst.id}
                            onClick={() =>
                              whtFileInputRefs.current[inst.id]?.click()
                            }
                          >
                            {uploadingWhtInstId === inst.id
                              ? b.uploadingLabel
                              : b.whtCertUploadPdf}
                          </button>
                        </>
                      )}

                      {whtDraft.fileId && (
                        <a
                          href={billingFileReadUrl(workspaceId, whtDraft.fileId)}
                          target="_blank"
                          rel="noreferrer"
                          className="bt-btn"
                        >
                          {b.whtCertDownload}
                        </a>
                      )}

                      <button
                        type="button"
                        disabled={localBusy || uploadingWhtInstId === inst.id}
                        className="bt-btn"
                        onClick={() => void handleSaveWhtCert(inst)}
                      >
                        {b.whtCertSaveStatus}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* PromptPay QR Panel (only for active issued/accepted/partially_paid QT) */}
      {isDocActiveQtForQr && openInstallments.length > 0 && (
        <div className="space-y-3 p-4" data-v1-billing-qr-panel="true">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[15px] font-bold text-[var(--bt-ink)]">
              {b.qrSectionTitle}
            </h3>
            {!isExpiredByDate && openInstallments.length > 1 && (
              <select
                aria-label={b.installmentsSectionTitle}
                className="bt-select w-auto min-w-[160px]"
                value={effectiveQrInstId}
                onChange={(e) => {
                  onQrChange(null);
                  onSelectedQrInstIdChange(e.target.value);
                }}
              >
                {openInstallments.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.installmentNo}. {inst.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          {isExpiredByDate ? (
            <div className="bt-notice bt-notice-warn" role="status">
              {b.qrHiddenExpired}
            </div>
          ) : !profileVerified ? (
            <div className="bt-notice bt-notice-warn" role="status">
              {b.qrHiddenUnverified}
            </div>
          ) : !snapshotMatchesProfile ? (
            <div className="bt-notice bt-notice-error" role="alert">
              {b.qrSnapshotMismatch}
            </div>
          ) : qrLoading ? (
            <V1DrawerSkeleton label={messages.app.loading} />
          ) : qrError ? (
            <div className="bt-notice bt-notice-error" role="alert">
              {qrError}
            </div>
          ) : activeQr &&
            selectedQrInst &&
            activeQr.installmentId === selectedQrInst.id &&
            activeQr.amountSatang === selectedQrInst.netTransferSatang ? (
            <div className="bt-rail flex flex-col items-start gap-4 border border-[var(--bt-rule)] sm:flex-row sm:items-center">
              {/* Safe non-script SVG rendering via data URI img */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={svgToSafeDataUri(activeQr.svg)}
                alt={b.qrSectionTitle}
                width={176}
                height={176}
                className="h-44 w-44 shrink-0 border border-[var(--bt-rule)] bg-white p-1.5"
              />
              <div className="min-w-0 flex-1 space-y-1.5 text-[14px]">
                <div>
                  <span className="text-[var(--bt-muted)]">
                    {b.qrRecipientLabel}:{" "}
                  </span>
                  <strong className="bt-wrap text-[var(--bt-ink)]">
                    {activeQr.verifiedRecipientName}
                  </strong>
                  <span className="bt-mono ml-2 text-[var(--bt-muted)]">
                    ({activeQr.maskedProxy})
                  </span>
                </div>
                <div>
                  <span className="text-[var(--bt-muted)]">
                    {b.qrAmountLabel}:{" "}
                  </span>
                  <strong className="bt-tabular text-[16px] text-[var(--bt-ink)]">
                    ฿{activeQr.amountBaht}
                  </strong>
                </div>
                <p className="text-[13.5px] font-semibold text-[var(--bt-warn)]">
                  {b.qrDisclaimer}
                </p>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {/* Issue / Reissue RC Confirmation Dialog */}
      {issueRcTarget && (
        <div
          className="bt-dialog-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={b.issueRcDialogTitle}
        >
          <div className="bt-dialog space-y-3 p-4">
            <h3 className="text-[16px] font-bold text-[var(--bt-ink)]">
              {b.issueRcDialogTitle}
            </h3>
            <div className="bt-rail space-y-1 border border-[var(--bt-rule)] text-[14px]">
              <div className="flex justify-between gap-2">
                <span className="text-[var(--bt-muted)]">
                  {b.installmentLabelField}
                </span>
                <strong>{issueRcTarget.label}</strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[var(--bt-muted)]">
                  {b.actualReceivedLabel}
                </span>
                <strong className="bt-tabular">
                  {formatSatangBaht(
                    issueRcTarget.actualReceivedSatang,
                    locale
                  )}
                </strong>
              </div>
            </div>
            <div className="bt-notice bt-notice-warn space-y-1 text-[13.5px]">
              <p>{b.legalNoticeM86}</p>
              <p>{b.legalNoticeM105}</p>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="bt-btn"
                onClick={() => setIssueRcTarget(null)}
              >
                {messages.app.cancel}
              </button>
              <button
                type="button"
                data-v1-billing-confirm-issue-rc="true"
                disabled={localBusy}
                className="bt-btn bt-btn-primary"
                onClick={() => void handleConfirmIssueRc()}
              >
                {localBusy ? messages.app.saving : b.confirmIssueRcButton}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Void Document Dialog */}
      {showVoidDialog && (
        <div
          className="bt-dialog-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={b.voidDialogTitle}
        >
          <div className="bt-dialog space-y-3 p-4">
            <h3 className="text-[16px] font-bold text-[var(--bt-ink)]">
              {b.voidDialogTitle} ({doc.docNo})
            </h3>
            <p className="text-[14px] leading-[1.5] text-[var(--bt-muted)]">
              {b.voidWarning}
            </p>
            <div>
              <label className="bt-label">{b.voidReasonLabel}</label>
              <textarea
                required
                maxLength={500}
                placeholder={b.voidReasonPlaceholder}
                className="bt-textarea"
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="bt-btn"
                onClick={() => setShowVoidDialog(false)}
              >
                {messages.app.cancel}
              </button>
              <button
                type="button"
                data-v1-billing-confirm-void="true"
                disabled={localBusy || !voidReason.trim()}
                className="bt-btn bt-btn-danger"
                onClick={() => void handleConfirmVoid()}
              >
                {localBusy ? messages.app.saving : b.confirmVoidButton}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
