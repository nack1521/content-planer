"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  billingFileReadUrl,
  bpsToPercentString,
  formatBangkokTimestamp,
  formatBillingApiError,
  maskProxyDisplay,
  parsePercentToBps,
  uploadBillingFileFlow,
  type ApiErrorInfo,
} from "@/components/v1/billing/billing-helpers";
import type {
  BillingEntityType,
  BillingProfileDto,
  BillingVatStatus,
} from "@/lib/v1/dal/billing";
import type { PromptPayProxyType } from "@/lib/v1/billing/promptpay-qr";
import type { V1Locale, V1Messages } from "@/lib/v1/i18n";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";

interface IssuerProfilePanelProps {
  workspaceId: string;
  canEdit: boolean;
  uploadsEnabled: boolean;
  locale: V1Locale;
  messages: V1Messages;
  profile: BillingProfileDto | null;
  loading: boolean;
  onProfileSaved: (profile: BillingProfileDto) => void;
  onAccessDenied: () => void;
}

interface ProfileFormState {
  entityType: BillingEntityType;
  legalName: string;
  taxId13: string;
  branchCode: string;
  addressText: string;
  phone: string;
  email: string;
  vatStatus: BillingVatStatus;
  defaultVatPct: string;
  vatRateEffectiveUntil: string;
  promptpayProxyType: "" | PromptPayProxyType;
  promptpayProxyValue: string;
  promptpayDisplayName: string;
  promptpayVerified: boolean;
  bankName: string;
  bankAccountNo: string;
  bankAccountName: string;
  logoFileId: string | null;
  signatureFileId: string | null;
}

function buildFormFromProfile(p: BillingProfileDto | null): ProfileFormState {
  if (!p) {
    return {
      entityType: "individual",
      legalName: "",
      taxId13: "",
      branchCode: "00000",
      addressText: "",
      phone: "",
      email: "",
      vatStatus: "not_registered",
      defaultVatPct: "7",
      vatRateEffectiveUntil: "2027-09-30",
      promptpayProxyType: "",
      promptpayProxyValue: "",
      promptpayDisplayName: "",
      promptpayVerified: false,
      bankName: "",
      bankAccountNo: "",
      bankAccountName: "",
      logoFileId: null,
      signatureFileId: null,
    };
  }
  return {
    entityType: p.entityType,
    legalName: p.legalName,
    taxId13: p.taxId13 ?? "",
    branchCode: p.branchCode,
    addressText: p.addressText,
    phone: p.phone ?? "",
    email: p.email ?? "",
    vatStatus: p.vatStatus,
    defaultVatPct: bpsToPercentString(p.defaultVatBps),
    vatRateEffectiveUntil: p.vatRateEffectiveUntil ?? "",
    promptpayProxyType: p.promptpayProxyType ?? "",
    promptpayProxyValue: p.promptpayProxyValue ?? "",
    promptpayDisplayName: p.promptpayDisplayName ?? "",
    promptpayVerified: p.promptpayVerifiedAt !== null,
    bankName: p.bankName ?? "",
    bankAccountNo: p.bankAccountNo ?? "",
    bankAccountName: p.bankAccountName ?? "",
    logoFileId: p.logoFileId,
    signatureFileId: p.signatureFileId,
  };
}

export function IssuerProfilePanel({
  workspaceId,
  canEdit,
  uploadsEnabled,
  locale,
  messages,
  profile,
  loading,
  onProfileSaved,
  onAccessDenied,
}: IssuerProfilePanelProps) {
  const b = messages.billing;
  const idPrefix = useId();
  const [form, setForm] = useState<ProfileFormState>(() =>
    buildFormFromProfile(profile)
  );
  const [saving, setSaving] = useState(false);
  const [uploadingPurpose, setUploadingPurpose] = useState<
    "billing_logo" | "billing_signature" | null
  >(null);
  const [feedback, setFeedback] = useState<{
    kind: "ok" | "error";
    text: string;
    requestId?: string | null;
  } | null>(null);

  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const sigInputRef = useRef<HTMLInputElement | null>(null);
  const idemRef = useRef(createIdempotencyKeyManager());

  useEffect(() => {
    setForm(buildFormFromProfile(profile));
    setFeedback(null);
    idemRef.current.clearAll();
  }, [profile, workspaceId]);

  const canTickPromptPay =
    form.promptpayProxyType !== "" &&
    form.promptpayProxyValue.trim().length > 0 &&
    form.promptpayDisplayName.trim().length > 0;

  const updatePromptPayField = <
    K extends "promptpayProxyType" | "promptpayProxyValue" | "promptpayDisplayName",
  >(
    key: K,
    value: ProfileFormState[K]
  ) => {
    setForm((prev) => ({
      ...prev,
      [key]: value,
      // Always clear verification immediately whenever any PromptPay detail changes
      promptpayVerified: false,
    }));
  };

  const handleUploadBranding = async (
    purpose: "billing_logo" | "billing_signature",
    file: File | undefined
  ) => {
    if (!file || !canEdit) return;
    setUploadingPurpose(purpose);
    setFeedback(null);
    try {
      const result = await uploadBillingFileFlow({
        workspaceId,
        purpose,
        file,
      });
      if (!result.ok) {
        if (result.status === 403) {
          onAccessDenied();
        }
        const err: ApiErrorInfo = formatBillingApiError(
          result.status,
          { code: result.code, requestId: result.requestId ?? undefined },
          messages
        );
        setFeedback({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }
      setForm((prev) => ({
        ...prev,
        logoFileId: purpose === "billing_logo" ? result.file.id : prev.logoFileId,
        signatureFileId:
          purpose === "billing_signature" ? result.file.id : prev.signatureFileId,
      }));
    } catch {
      setFeedback({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setUploadingPurpose(null);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canEdit || saving) return;

    const legalName = form.legalName.trim();
    const addressText = form.addressText.trim();
    const defaultVatBps = parsePercentToBps(form.defaultVatPct, 1500);
    if (!legalName || !addressText || defaultVatBps === null) {
      setFeedback({ kind: "error", text: b.errorInvalidInput });
      return;
    }

    const payload: Record<string, unknown> = {
      entityType: form.entityType,
      legalName,
      taxId13: form.taxId13.trim() || null,
      branchCode: form.branchCode.trim() || "00000",
      addressText,
      phone: form.phone.trim() || null,
      email: form.email.trim() || null,
      vatStatus: form.vatStatus,
      defaultVatBps,
      vatRateEffectiveUntil: form.vatRateEffectiveUntil.trim() || null,
      promptpayProxyType: form.promptpayProxyType || null,
      promptpayProxyValue: form.promptpayProxyType
        ? form.promptpayProxyValue.trim() || null
        : null,
      promptpayDisplayName: form.promptpayDisplayName.trim() || null,
      promptpayVerified: canTickPromptPay ? form.promptpayVerified : false,
      bankName: form.bankName.trim() || null,
      bankAccountNo: form.bankAccountNo.trim() || null,
      bankAccountName: form.bankAccountName.trim() || null,
      logoFileId: form.logoFileId,
      signatureFileId: form.signatureFileId,
    };
    if (profile) {
      payload.expectedVersion = profile.version;
    }

    const scopeKey = `billing:profile:${workspaceId}`;
    const idempotencyKey = idemRef.current.getOrCreateKey(scopeKey, payload);

    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/profile`,
        {
          method: "PUT",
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
        profile?: BillingProfileDto;
        code?: string;
        requestId?: string;
      } | null;

      if (!res.ok || !data?.profile) {
        if (res.status === 403) {
          onAccessDenied();
        }
        const err = formatBillingApiError(res.status, data, messages);
        setFeedback({ kind: "error", text: err.text, requestId: err.requestId });
        return;
      }

      idemRef.current.clear(scopeKey);
      onProfileSaved(data.profile);
      setFeedback({ kind: "ok", text: messages.app.saved });
    } catch {
      setFeedback({ kind: "error", text: b.errorServiceUnavailable });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="p-4 text-sm text-[var(--bt-muted)]">
        {messages.app.loading}
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="max-w-3xl divide-y divide-[var(--bt-rule)]"
      data-v1-billing-issuer="true"
    >
      {!canEdit && (
        <div className="bt-notice" role="status">
          {b.issuerReadOnlyNotice}
        </div>
      )}

      {!profile && canEdit && (
        <div className="bt-notice-warn bt-notice" role="status">
          {b.issuerEmptyNotice}
        </div>
      )}

      {feedback && (
        <div
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`bt-notice ${
            feedback.kind === "error" ? "bt-notice-error" : "bt-notice-ok"
          }`}
        >
          <span>{feedback.text}</span>
          {feedback.requestId && (
            <span className="bt-mono ml-2">({feedback.requestId})</span>
          )}
        </div>
      )}

      {/* Issuer legal & tax info */}
      <div className="grid grid-cols-1 gap-3.5 p-4 sm:grid-cols-2">
        <div>
          <label htmlFor={`${idPrefix}-entity`} className="bt-label">
            {b.entityTypeLabel}
          </label>
          <select
            id={`${idPrefix}-entity`}
            className="bt-select"
            disabled={!canEdit}
            value={form.entityType}
            onChange={(e) =>
              setForm((prev) => ({
                ...prev,
                entityType: e.target.value as BillingEntityType,
              }))
            }
          >
            <option value="individual">{b.entityIndividual}</option>
            <option value="juristic">{b.entityJuristic}</option>
          </select>
        </div>

        <div>
          <label htmlFor={`${idPrefix}-legal`} className="bt-label">
            {b.legalNameLabel}
          </label>
          <input
            id={`${idPrefix}-legal`}
            type="text"
            required
            maxLength={200}
            disabled={!canEdit}
            className="bt-input"
            value={form.legalName}
            onChange={(e) =>
              setForm((prev) => ({ ...prev, legalName: e.target.value }))
            }
          />
        </div>

        <div>
          <label htmlFor={`${idPrefix}-tax`} className="bt-label">
            {b.taxIdLabel}
          </label>
          <input
            id={`${idPrefix}-tax`}
            type="text"
            inputMode="numeric"
            maxLength={17}
            disabled={!canEdit}
            className="bt-input bt-tabular"
            value={form.taxId13}
            onChange={(e) =>
              setForm((prev) => ({ ...prev, taxId13: e.target.value }))
            }
          />
        </div>

        <div>
          <label htmlFor={`${idPrefix}-branch`} className="bt-label">
            {b.branchCodeLabel}
          </label>
          <input
            id={`${idPrefix}-branch`}
            type="text"
            inputMode="numeric"
            maxLength={5}
            disabled={!canEdit}
            className="bt-input bt-tabular"
            value={form.branchCode}
            onChange={(e) =>
              setForm((prev) => ({ ...prev, branchCode: e.target.value }))
            }
          />
        </div>

        <div className="sm:col-span-2">
          <label htmlFor={`${idPrefix}-addr`} className="bt-label">
            {b.addressLabel}
          </label>
          <textarea
            id={`${idPrefix}-addr`}
            required
            maxLength={1000}
            disabled={!canEdit}
            className="bt-textarea"
            value={form.addressText}
            onChange={(e) =>
              setForm((prev) => ({ ...prev, addressText: e.target.value }))
            }
          />
        </div>

        <div>
          <label htmlFor={`${idPrefix}-phone`} className="bt-label">
            {b.phoneLabel}
          </label>
          <input
            id={`${idPrefix}-phone`}
            type="text"
            maxLength={40}
            disabled={!canEdit}
            className="bt-input"
            value={form.phone}
            onChange={(e) =>
              setForm((prev) => ({ ...prev, phone: e.target.value }))
            }
          />
        </div>

        <div>
          <label htmlFor={`${idPrefix}-email`} className="bt-label">
            {b.emailLabel}
          </label>
          <input
            id={`${idPrefix}-email`}
            type="email"
            maxLength={160}
            disabled={!canEdit}
            className="bt-input"
            value={form.email}
            onChange={(e) =>
              setForm((prev) => ({ ...prev, email: e.target.value }))
            }
          />
        </div>

        <div>
          <label htmlFor={`${idPrefix}-vat-status`} className="bt-label">
            {b.vatStatusLabel}
          </label>
          <select
            id={`${idPrefix}-vat-status`}
            className="bt-select"
            disabled={!canEdit}
            value={form.vatStatus}
            onChange={(e) =>
              setForm((prev) => ({
                ...prev,
                vatStatus: e.target.value as BillingVatStatus,
              }))
            }
          >
            <option value="not_registered">{b.vatNotRegistered}</option>
            <option value="registered">{b.vatRegistered}</option>
            <option value="exempt">{b.vatExempt}</option>
          </select>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label htmlFor={`${idPrefix}-vat-bps`} className="bt-label">
              {b.defaultVatBpsLabel}
            </label>
            <input
              id={`${idPrefix}-vat-bps`}
              type="text"
              inputMode="decimal"
              disabled={!canEdit}
              className="bt-input bt-tabular"
              value={form.defaultVatPct}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, defaultVatPct: e.target.value }))
              }
            />
          </div>
          <div>
            <label htmlFor={`${idPrefix}-vat-until`} className="bt-label">
              {b.vatEffectiveUntilLabel}
            </label>
            <input
              id={`${idPrefix}-vat-until`}
              type="date"
              disabled={!canEdit}
              className="bt-input bt-tabular"
              value={form.vatRateEffectiveUntil}
              onChange={(e) =>
                setForm((prev) => ({
                  ...prev,
                  vatRateEffectiveUntil: e.target.value,
                }))
              }
            />
          </div>
        </div>
      </div>

      {/* Bank & PromptPay section */}
      <div className="space-y-3.5 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-bold text-[var(--bt-ink)]">
            {b.bankSectionTitle}
          </h2>
          <span
            className={`bt-status ${
              profile?.promptpayVerifiedAt
                ? "bt-status-paid"
                : "bt-status-draft"
            }`}
          >
            <span className="bt-status-dot" aria-hidden="true" />
            {profile?.promptpayVerifiedAt
              ? `${b.promptpayVerifiedStatus} (${formatBangkokTimestamp(profile.promptpayVerifiedAt, locale)})`
              : b.promptpayUnverifiedStatus}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor={`${idPrefix}-bank`} className="bt-label">
              {b.bankNameLabel}
            </label>
            <input
              id={`${idPrefix}-bank`}
              type="text"
              maxLength={120}
              disabled={!canEdit}
              className="bt-input"
              value={form.bankName}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, bankName: e.target.value }))
              }
            />
          </div>
          <div>
            <label htmlFor={`${idPrefix}-acct-no`} className="bt-label">
              {b.bankAccountNoLabel}
            </label>
            <input
              id={`${idPrefix}-acct-no`}
              type="text"
              maxLength={40}
              disabled={!canEdit}
              className="bt-input bt-tabular"
              value={form.bankAccountNo}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, bankAccountNo: e.target.value }))
              }
            />
          </div>
          <div>
            <label htmlFor={`${idPrefix}-acct-name`} className="bt-label">
              {b.bankAccountNameLabel}
            </label>
            <input
              id={`${idPrefix}-acct-name`}
              type="text"
              maxLength={160}
              disabled={!canEdit}
              className="bt-input"
              value={form.bankAccountName}
              onChange={(e) =>
                setForm((prev) => ({
                  ...prev,
                  bankAccountName: e.target.value,
                }))
              }
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor={`${idPrefix}-pp-type`} className="bt-label">
              {b.promptpayTypeLabel}
            </label>
            <select
              id={`${idPrefix}-pp-type`}
              className="bt-select"
              disabled={!canEdit}
              value={form.promptpayProxyType}
              onChange={(e) =>
                updatePromptPayField(
                  "promptpayProxyType",
                  e.target.value as "" | PromptPayProxyType
                )
              }
            >
              <option value="">{b.promptpayNone}</option>
              <option value="mobile">{b.promptpayMobile}</option>
              <option value="national_id">{b.promptpayNationalId}</option>
              <option value="tax_id">{b.promptpayTaxId}</option>
              <option value="ewallet">{b.promptpayEwallet}</option>
            </select>
          </div>
          <div>
            <label htmlFor={`${idPrefix}-pp-val`} className="bt-label">
              {b.promptpayValueLabel}
            </label>
            <input
              id={`${idPrefix}-pp-val`}
              type="text"
              inputMode="numeric"
              maxLength={32}
              disabled={!canEdit || form.promptpayProxyType === ""}
              className="bt-input bt-tabular"
              value={form.promptpayProxyValue}
              onChange={(e) =>
                updatePromptPayField("promptpayProxyValue", e.target.value)
              }
            />
          </div>
          <div>
            <label htmlFor={`${idPrefix}-pp-name`} className="bt-label">
              {b.promptpayDisplayNameLabel}
            </label>
            <input
              id={`${idPrefix}-pp-name`}
              type="text"
              maxLength={160}
              disabled={!canEdit || form.promptpayProxyType === ""}
              className="bt-input"
              value={form.promptpayDisplayName}
              onChange={(e) =>
                updatePromptPayField("promptpayDisplayName", e.target.value)
              }
            />
          </div>
        </div>

        {canEdit && (
          <div className="bt-rail space-y-2 border border-[var(--bt-rule)]">
            {canTickPromptPay && (
              <div className="text-[14px] text-[var(--bt-ink)]">
                <strong>{form.promptpayDisplayName.trim()}</strong>{" "}
                <span className="bt-mono text-[var(--bt-muted)]">
                  ({maskProxyDisplay(form.promptpayProxyType, form.promptpayProxyValue)})
                </span>
              </div>
            )}
            <label className="flex min-h-[44px] items-start gap-3 py-1 text-[14px] leading-[1.5] text-[var(--bt-ink)]">
              <input
                type="checkbox"
                data-v1-billing-pp-verify="true"
                disabled={!canTickPromptPay}
                checked={canTickPromptPay && form.promptpayVerified}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    promptpayVerified: e.target.checked,
                  }))
                }
                className="mt-1 h-5 w-5 shrink-0"
              />
              <span>{b.promptpayVerifyCheckbox}</span>
            </label>
            <p className="text-[13px] text-[var(--bt-muted)]">
              {b.promptpayChangeResetNote}
            </p>
          </div>
        )}
      </div>

      {/* Private Logo & Signature files */}
      <div className="space-y-3 p-4">
        <h2 className="text-[15px] font-bold text-[var(--bt-ink)]">
          {b.brandingSectionTitle}
        </h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-2 border-b border-[var(--bt-rule)] pb-3 sm:border-b-0 sm:border-r sm:pr-4 sm:pb-0">
            <span className="bt-label">{b.logoLabel}</span>
            {form.logoFileId && (
              <div className="flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={billingFileReadUrl(workspaceId, form.logoFileId)}
                  alt={b.logoLabel}
                  width={96}
                  height={48}
                  className="h-12 w-auto max-w-[140px] border border-[var(--bt-rule)] bg-white object-contain p-1"
                />
                {canEdit && (
                  <button
                    type="button"
                    className="bt-btn"
                    onClick={() =>
                      setForm((prev) => ({ ...prev, logoFileId: null }))
                    }
                  >
                    {b.removeFileButton}
                  </button>
                )}
              </div>
            )}
            {canEdit && uploadsEnabled && (
              <div>
                <input
                  ref={logoInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    void handleUploadBranding("billing_logo", f);
                  }}
                />
                <button
                  type="button"
                  className="bt-btn"
                  disabled={uploadingPurpose !== null}
                  onClick={() => logoInputRef.current?.click()}
                >
                  {uploadingPurpose === "billing_logo"
                    ? b.uploadingLabel
                    : b.uploadButton}
                </button>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <span className="bt-label">{b.signatureLabel}</span>
            {form.signatureFileId && (
              <div className="flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={billingFileReadUrl(workspaceId, form.signatureFileId)}
                  alt={b.signatureLabel}
                  width={120}
                  height={48}
                  className="h-12 w-auto max-w-[160px] border border-[var(--bt-rule)] bg-white object-contain p-1"
                />
                {canEdit && (
                  <button
                    type="button"
                    className="bt-btn"
                    onClick={() =>
                      setForm((prev) => ({ ...prev, signatureFileId: null }))
                    }
                  >
                    {b.removeFileButton}
                  </button>
                )}
              </div>
            )}
            {canEdit && uploadsEnabled && (
              <div>
                <input
                  ref={sigInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    void handleUploadBranding("billing_signature", f);
                  }}
                />
                <button
                  type="button"
                  className="bt-btn"
                  disabled={uploadingPurpose !== null}
                  onClick={() => sigInputRef.current?.click()}
                >
                  {uploadingPurpose === "billing_signature"
                    ? b.uploadingLabel
                    : b.uploadButton}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {canEdit && (
        <div className="bt-sticky-actions flex justify-end gap-2 p-4">
          <button
            type="submit"
            data-v1-billing-save-profile="true"
            disabled={saving || uploadingPurpose !== null}
            className="bt-btn bt-btn-primary"
          >
            {saving ? messages.app.saving : messages.app.save}
          </button>
        </div>
      )}
    </form>
  );
}
