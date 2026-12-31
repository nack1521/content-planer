"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { isWorkspaceAccessLossStatus } from "@/lib/v1/shell/workspace-cache";
import type { StakeholderDto } from "@/lib/v1/dal/stakeholders";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";

interface StakeholderQuickSelectProps {
  id: string;
  label: string;
  noneLabel: string;
  value: string;
  disabled?: boolean;
  stakeholders: StakeholderDto[];
  onChange: (stakeholderId: string) => void;
  onStakeholderCreated: (created: StakeholderDto) => void;
}

export function StakeholderQuickSelect({
  id,
  label,
  noneLabel,
  value,
  disabled = false,
  stakeholders,
  onChange,
  onStakeholderCreated,
}: StakeholderQuickSelectProps) {
  const {
    messages,
    workspace,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickName, setQuickName] = useState("");
  const [quickRole, setQuickRole] = useState("");
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [idemManager] = useState(() => createIdempotencyKeyManager());
  const clearedEpochRef = useRef(workspaceClearedEpoch);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    setQuickOpen(false);
    setQuickName("");
    setQuickRole("");
  }, [workspaceClearedEpoch]);

  const quickNameId = useId();
  const quickRoleId = useId();

  const rolePresets = [
    messages.stakeholders.presetInfluencer,
    messages.stakeholders.presetManager,
    messages.stakeholders.presetCentral,
    messages.stakeholders.presetProduction,
  ];

  const handleQuickCreate = async () => {
    const trimmedName = quickName.trim();
    if (!trimmedName || saving) return;
    setSaving(true);
    setErrorText(null);
    const payload = {
      name: trimmedName,
      roleLabel: quickRole.trim() || null,
    };
    const key = idemManager.getOrCreateKey("stakeholder:quick-create", payload);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/stakeholders`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify(payload),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        stakeholder?: StakeholderDto;
        code?: string;
      } | null;
      if (isWorkspaceAccessLossStatus(res.status)) {
        clearWorkspaceClientState();
        setQuickOpen(false);
        setErrorText(messages.app.genericError);
        return;
      }
      if (!res.ok || !data?.stakeholder) {
        setErrorText(
          res.status === 409
            ? messages.stakeholders.duplicateError
            : messages.app.genericError
        );
        return;
      }
      idemManager.clear("stakeholder:quick-create");
      onStakeholderCreated(data.stakeholder);
      onChange(data.stakeholder.id);
      setQuickName("");
      setQuickRole("");
      setQuickOpen(false);
    } catch {
      setErrorText(messages.app.genericError);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label
          htmlFor={id}
          className="block text-sm font-medium text-[var(--v1-text)]"
        >
          {label}
        </label>
        {!disabled && (
          <button
            type="button"
            data-v1-stakeholder-quick-toggle="true"
            onClick={() => {
              setQuickOpen((prev) => !prev);
              setErrorText(null);
            }}
            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            {quickOpen
              ? messages.app.cancel
              : messages.stakeholders.quickAddButton}
          </button>
        )}
      </div>

      <select
        id={id}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="v1-select w-full"
      >
        <option value="">{noneLabel}</option>
        {stakeholders.map((stk) => (
          <option key={stk.id} value={stk.id}>
            {stk.roleLabel ? `${stk.name} (${stk.roleLabel})` : stk.name}
          </option>
        ))}
      </select>

      {quickOpen && !disabled && (
        <div
          data-v1-stakeholder-quick-form="true"
          className="space-y-2.5 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] p-3"
        >
          {errorText && (
            <p role="alert" className="text-xs text-[var(--v1-danger)]">
              {errorText}
            </p>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <label
                htmlFor={quickNameId}
                className="mb-1 block text-xs font-medium text-[var(--v1-text)]"
              >
                {messages.stakeholders.nameLabel}
              </label>
              <input
                id={quickNameId}
                type="text"
                maxLength={80}
                value={quickName}
                onChange={(e) => setQuickName(e.target.value)}
                placeholder={messages.stakeholders.namePlaceholder}
                className="v1-input w-full"
              />
            </div>
            <div>
              <label
                htmlFor={quickRoleId}
                className="mb-1 block text-xs font-medium text-[var(--v1-text)]"
              >
                {messages.stakeholders.roleLabel}
              </label>
              <input
                id={quickRoleId}
                type="text"
                maxLength={60}
                value={quickRole}
                onChange={(e) => setQuickRole(e.target.value)}
                placeholder={messages.stakeholders.rolePlaceholder}
                className="v1-input w-full"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {rolePresets.map((preset) => (
              <button
                key={preset}
                type="button"
                aria-pressed={quickRole === preset}
                onClick={() => setQuickRole(preset)}
                className={`inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border px-2.5 text-xs font-medium ${
                  quickRole === preset
                    ? "border-[var(--v1-accent)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]"
                    : "border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-[var(--v1-text-muted)]"
                }`}
              >
                {preset}
              </button>
            ))}
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              disabled={saving || quickName.trim().length === 0}
              data-v1-stakeholder-quick-save="true"
              onClick={() => void handleQuickCreate()}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
            >
              {saving
                ? messages.app.saving
                : messages.stakeholders.quickAddSave}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
