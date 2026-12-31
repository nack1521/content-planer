"use client";

import {
  billingFileReadUrl,
  bpsToPercentString,
  doesProfileMatchPaymentSnapshot,
  formatQtyX1000,
  formatSatangBaht,
  isQuotationExpiredByDate,
  svgToSafeDataUri,
} from "@/components/v1/billing/billing-helpers";
import type {
  BillingDocumentDetailDto,
  BillingProfileDto,
  InstallmentPromptPayQrDto,
} from "@/lib/v1/dal/billing";
import type { V1Locale, V1Messages } from "@/lib/v1/i18n";

interface PrintSheetProps {
  workspaceId: string;
  locale: V1Locale;
  messages: V1Messages;
  detail: BillingDocumentDetailDto | null;
  profile: BillingProfileDto | null;
  activeQr: InstallmentPromptPayQrDto | null;
}

function readSnapshotStr(
  snap: Record<string, unknown>,
  key: string
): string | null {
  const val = snap[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

export function PrintSheet({
  workspaceId,
  locale,
  messages,
  detail,
  profile,
  activeQr,
}: PrintSheetProps) {
  if (!detail) {
    return null;
  }

  const b = messages.billing;
  const { document: doc, items, installments } = detail;
  const isDraft = doc.status === "draft";

  // Use immutable snapshots once issued; fallback to current profile only for drafts
  const issuerName =
    readSnapshotStr(doc.issuerSnapshot, "legalName") ??
    (isDraft ? profile?.legalName : null) ??
    "";
  const issuerTaxId =
    readSnapshotStr(doc.issuerSnapshot, "taxId13") ??
    (isDraft ? profile?.taxId13 : null);
  const issuerBranch =
    readSnapshotStr(doc.issuerSnapshot, "branchCode") ??
    (isDraft ? profile?.branchCode : null) ??
    "00000";
  const issuerAddress =
    readSnapshotStr(doc.issuerSnapshot, "addressText") ??
    (isDraft ? profile?.addressText : null) ??
    "";
  const issuerPhone =
    readSnapshotStr(doc.issuerSnapshot, "phone") ??
    (isDraft ? profile?.phone : null);
  const issuerEmail =
    readSnapshotStr(doc.issuerSnapshot, "email") ??
    (isDraft ? profile?.email : null);
  const logoFileId =
    readSnapshotStr(doc.issuerSnapshot, "logoFileId") ??
    (isDraft ? profile?.logoFileId : null);
  const signatureFileId =
    readSnapshotStr(doc.issuerSnapshot, "signatureFileId") ??
    (isDraft ? profile?.signatureFileId : null);

  const clientName =
    readSnapshotStr(doc.clientSnapshot, "legalName") ?? doc.clientLegalName;
  const clientTaxId = readSnapshotStr(doc.clientSnapshot, "taxId13");
  const clientBranch =
    readSnapshotStr(doc.clientSnapshot, "branchCode") ?? "00000";
  const clientAddress = readSnapshotStr(doc.clientSnapshot, "addressText");
  const clientContact = readSnapshotStr(doc.clientSnapshot, "contactName");
  const clientPhone = readSnapshotStr(doc.clientSnapshot, "contactPhone");

  const bankName =
    readSnapshotStr(doc.paymentSnapshot, "bankName") ??
    (isDraft ? profile?.bankName : null);
  const bankAccountNo =
    readSnapshotStr(doc.paymentSnapshot, "bankAccountNo") ??
    (isDraft ? profile?.bankAccountNo : null);
  const bankAccountName =
    readSnapshotStr(doc.paymentSnapshot, "bankAccountName") ??
    (isDraft ? profile?.bankAccountName : null);

  const showQrOnPrint =
    activeQr !== null &&
    doc.docType === "QT" &&
    (doc.status === "issued" ||
      doc.status === "accepted" ||
      doc.status === "partially_paid") &&
    !isQuotationExpiredByDate(doc) &&
    doesProfileMatchPaymentSnapshot(profile, doc.paymentSnapshot) &&
    installments.some(
      (i) =>
        i.id === activeQr.installmentId &&
        i.status !== "paid" &&
        i.status !== "void" &&
        i.netTransferSatang === activeQr.amountSatang
    );

  return (
    <article
      className="bt-print-sheet bt-print-sheet-screen-hidden"
      data-v1-billing-print-sheet="true"
      aria-label={doc.docType === "QT" ? b.docTypeQT : b.docTypeRC}
    >
      {doc.status === "void" && (
        <div className="bt-print-void-banner">
          {b.statusVoid}
          {doc.voidReason ? ` (${doc.voidReason})` : ""}
        </div>
      )}

      {/* Top document header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "16px",
          borderBottom: "2px solid #111111",
          paddingBottom: "10px",
          marginBottom: "14px",
        }}
      >
        <div style={{ minWidth: 0, flex: 1 }}>
          {logoFileId && (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={billingFileReadUrl(workspaceId, logoFileId)}
              alt={b.logoLabel}
              width={120}
              height={48}
              style={{
                maxHeight: "48px",
                width: "auto",
                objectFit: "contain",
                marginBottom: "6px",
              }}
            />
          )}
          <div style={{ fontSize: "16px", fontWeight: 700 }}>{issuerName}</div>
          {issuerAddress && (
            <div style={{ whiteSpace: "pre-line", marginTop: "2px" }}>
              {issuerAddress}
            </div>
          )}
          <div style={{ marginTop: "4px", fontSize: "12.5px", color: "#333333" }}>
            {issuerTaxId && (
              <span>
                {b.taxIdLabel}: {issuerTaxId} ({issuerBranch})
              </span>
            )}
            {issuerPhone && <span> · {issuerPhone}</span>}
            {issuerEmail && <span> · {issuerEmail}</span>}
          </div>
        </div>

        <div style={{ textAlign: "right", flexShrink: 0 }}>
          <div style={{ fontSize: "20px", fontWeight: 700 }}>
            {doc.docType === "QT" ? b.docTypeQT : b.docTypeRC}
          </div>
          <div
            style={{
              fontFamily: "ui-monospace, monospace",
              fontSize: "14px",
              fontWeight: 700,
              marginTop: "4px",
            }}
          >
            {doc.docNo ?? b.statusDraft}
          </div>
          <div style={{ fontSize: "12.5px", marginTop: "4px" }}>
            {b.issueDateLabel}: {doc.issueDate}
          </div>
          {doc.validUntilDate && (
            <div style={{ fontSize: "12.5px" }}>
              {b.validUntilLabel}: {doc.validUntilDate}
            </div>
          )}
        </div>
      </div>

      {/* Client block */}
      <div
        style={{
          marginBottom: "14px",
          paddingBottom: "10px",
          borderBottom: "1px solid #d4d8df",
        }}
      >
        <div style={{ fontSize: "12px", fontWeight: 700, color: "#444444" }}>
          {b.clientLabel}
        </div>
        <div style={{ fontSize: "14.5px", fontWeight: 700, marginTop: "2px" }}>
          {clientName}
        </div>
        {clientAddress && (
          <div style={{ whiteSpace: "pre-line", marginTop: "2px" }}>
            {clientAddress}
          </div>
        )}
        <div style={{ fontSize: "12.5px", color: "#333333", marginTop: "3px" }}>
          {clientTaxId && (
            <span>
              {b.taxIdLabel}: {clientTaxId} ({clientBranch})
            </span>
          )}
          {clientContact && <span> · {clientContact}</span>}
          {clientPhone && <span> · {clientPhone}</span>}
        </div>
      </div>

      {/* Line items table (repeating thead across pages) */}
      <table>
        <thead>
          <tr>
            <th style={{ width: "36px" }}>#</th>
            <th>{b.itemDescription}</th>
            <th style={{ textAlign: "right", width: "90px" }}>{b.itemQty}</th>
            <th style={{ textAlign: "right", width: "110px" }}>
              {b.itemUnitPrice}
            </th>
            <th style={{ textAlign: "right", width: "95px" }}>
              {b.itemDiscount}
            </th>
            <th style={{ textAlign: "right", width: "120px" }}>
              {b.itemLineTotal}
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, idx) => (
            <tr key={item.id}>
              <td className="bt-print-money" style={{ textAlign: "left" }}>
                {idx + 1}
              </td>
              <td>{item.description}</td>
              <td className="bt-print-money">
                {formatQtyX1000(item.qtyX1000)} {item.unitLabel}
              </td>
              <td className="bt-print-money">
                {formatSatangBaht(item.unitPriceSatang, locale)}
              </td>
              <td className="bt-print-money">
                {item.discountSatang > 0
                  ? formatSatangBaht(item.discountSatang, locale)
                  : "-"}
              </td>
              <td className="bt-print-money">
                {formatSatangBaht(item.lineTotalSatang, locale)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* Totals block (avoid page break inside) */}
      <div
        className="bt-print-avoid-break"
        style={{
          display: "flex",
          justifyContent: "flex-end",
          marginTop: "14px",
        }}
      >
        <div style={{ width: "320px", maxWidth: "100%" }}>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}>
            <span>{b.totalsSubtotal}</span>
            <span className="bt-print-money">
              {formatSatangBaht(doc.subtotalSatang, locale)}
            </span>
          </div>
          {doc.discountSatang > 0 && (
            <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}>
              <span>{b.totalsDiscount}</span>
              <span className="bt-print-money">
                -{formatSatangBaht(doc.discountSatang, locale)}
              </span>
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}>
            <span>{b.totalsTaxableBase}</span>
            <span className="bt-print-money">
              {formatSatangBaht(doc.taxableBaseSatang, locale)}
            </span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}>
            <span>
              {b.totalsVat} ({bpsToPercentString(doc.vatBps)}%)
            </span>
            <span className="bt-print-money">
              {formatSatangBaht(doc.vatSatang, locale)}
            </span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0", fontWeight: 700 }}>
            <span>{b.totalsGross}</span>
            <span className="bt-print-money">
              {formatSatangBaht(doc.grossTotalSatang, locale)}
            </span>
          </div>
          {doc.whtSatang > 0 && (
            <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0" }}>
              <span>
                {b.totalsWht} ({bpsToPercentString(doc.whtBps)}%)
              </span>
              <span className="bt-print-money">
                -{formatSatangBaht(doc.whtSatang, locale)}
              </span>
            </div>
          )}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              padding: "6px 0",
              marginTop: "4px",
              borderTop: "1.5px solid #111111",
              borderBottom: "1.5px solid #111111",
              fontSize: "15px",
              fontWeight: 700,
            }}
          >
            <span>{b.totalsNetPayable}</span>
            <span className="bt-print-money">
              {formatSatangBaht(doc.netPayableSatang, locale)}
            </span>
          </div>
        </div>
      </div>

      {/* Installments schedule on QT */}
      {doc.docType === "QT" && installments.length > 0 && (
        <div className="bt-print-avoid-break" style={{ marginTop: "14px" }}>
          <div style={{ fontWeight: 700, marginBottom: "4px" }}>
            {b.installmentsSectionTitle}
          </div>
          <table>
            <thead>
              <tr>
                <th style={{ width: "36px" }}>#</th>
                <th>{b.installmentLabelField}</th>
                <th style={{ width: "110px" }}>{b.installmentDueDateField}</th>
                <th style={{ textAlign: "right", width: "130px" }}>
                  {b.totalsNetPayable}
                </th>
              </tr>
            </thead>
            <tbody>
              {installments.map((inst) => (
                <tr key={inst.id}>
                  <td>{inst.installmentNo}</td>
                  <td>{inst.label}</td>
                  <td className="bt-print-money" style={{ textAlign: "left" }}>
                    {inst.dueDate ?? "-"}
                  </td>
                  <td className="bt-print-money">
                    {formatSatangBaht(inst.netTransferSatang, locale)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Terms, media rights, bank transfer & verified PromptPay QR */}
      <div
        className="bt-print-avoid-break"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "16px",
          marginTop: "14px",
          paddingTop: "10px",
          borderTop: "1px solid #d4d8df",
        }}
      >
        <div style={{ flex: 1, minWidth: 0, fontSize: "12.5px" }}>
          {doc.termsSnapshot && (
            <div style={{ marginBottom: "6px", whiteSpace: "pre-line" }}>
              <strong>{b.termsLabel}: </strong>
              {doc.termsSnapshot}
            </div>
          )}
          {doc.mediaRightsSnapshot && (
            <div style={{ marginBottom: "4px" }}>
              <strong>{b.mediaRightsLabel}: </strong>
              {doc.mediaRightsSnapshot}
            </div>
          )}
          {doc.revisionLimitSnapshot && (
            <div style={{ marginBottom: "4px" }}>
              <strong>{b.revisionLimitLabel}: </strong>
              {doc.revisionLimitSnapshot}
            </div>
          )}
          {bankName && bankAccountNo && (
            <div style={{ marginTop: "6px" }}>
              <strong>{b.bankSectionTitle}: </strong>
              {bankName} {bankAccountNo}
              {bankAccountName ? ` (${bankAccountName})` : ""}
            </div>
          )}
        </div>

        {showQrOnPrint && activeQr && (
          <div
            style={{
              width: "210px",
              flexShrink: 0,
              border: "1px solid #111111",
              padding: "8px",
              textAlign: "center",
            }}
          >
            <div style={{ fontSize: "12px", fontWeight: 700 }}>
              {b.qrSectionTitle} ({activeQr.label})
            </div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={svgToSafeDataUri(activeQr.svg)}
              alt="PromptPay QR"
              width={140}
              height={140}
              style={{ margin: "6px auto", display: "block" }}
            />
            <div style={{ fontSize: "12px", fontWeight: 700 }}>
              {activeQr.verifiedRecipientName}
            </div>
            <div
              className="bt-print-money"
              style={{ textAlign: "center", fontSize: "14px", fontWeight: 700 }}
            >
              ฿{activeQr.amountBaht}
            </div>
            <div style={{ fontSize: "11px", color: "#333333", marginTop: "4px" }}>
              {b.qrDisclaimer}
            </div>
          </div>
        )}
      </div>

      {/* Thai Revenue Code mandatory notices on RC (always preserved in Thai) */}
      {doc.docType === "RC" && (
        <div
          className="bt-print-avoid-break"
          style={{
            marginTop: "12px",
            padding: "8px 10px",
            border: "1px solid #111111",
            fontSize: "12px",
          }}
        >
          <div>{b.legalNoticeM86}</div>
          <div style={{ marginTop: "4px" }}>{b.legalNoticeM105}</div>
        </div>
      )}

      {/* Signature block */}
      <div
        className="bt-print-avoid-break"
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: "24px",
          marginTop: "24px",
        }}
      >
        <div style={{ textAlign: "center" }}>
          <div
            style={{
              height: "52px",
              display: "flex",
              alignItems: "flex-end",
              justifyContent: "center",
              marginBottom: "6px",
            }}
          >
            {signatureFileId && (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                src={billingFileReadUrl(workspaceId, signatureFileId)}
                alt={b.signatureLabel}
                width={130}
                height={48}
                style={{ maxHeight: "48px", width: "auto", objectFit: "contain" }}
              />
            )}
          </div>
          <div style={{ borderTop: "1px solid #111111", paddingTop: "4px", fontSize: "12.5px" }}>
            {b.signatureIssuer}
          </div>
        </div>
        <div style={{ textAlign: "center" }}>
          <div style={{ height: "52px", marginBottom: "6px" }} />
          <div style={{ borderTop: "1px solid #111111", paddingTop: "4px", fontSize: "12.5px" }}>
            {b.signatureClient}
          </div>
        </div>
      </div>
    </article>
  );
}
