import type { V1Messages } from "@/lib/v1/i18n";
import {
  getStatusShapeName,
  resolveCanonicalStatus,
  type CanonicalStatusKind,
} from "@/lib/v1/ui/status";

export {
  getStatusShapeName,
  resolveCanonicalStatus,
  type CanonicalStatusKind,
  type StatusShapeName,
} from "@/lib/v1/ui/status";

function getStatusColorClass(kind: CanonicalStatusKind): string {
  switch (kind) {
    case "idea":
      return "border-[var(--v1-border)] bg-[var(--v1-surface)] text-[var(--v1-text-muted)]";
    case "production":
      return "border-[var(--v1-border)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]";
    case "review":
      return "border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] text-[var(--v1-warning)]";
    case "approved":
      return "border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] text-[var(--v1-success)]";
    case "blocked":
      return "border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] text-[var(--v1-danger)]";
  }
}

function StatusShapeIcon({ kind }: { kind: CanonicalStatusKind }) {
  switch (kind) {
    case "idea":
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0"
        >
          <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.75" />
        </svg>
      );
    case "production":
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0"
        >
          <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.75" />
          <path d="M8 2.5A5.5 5.5 0 0 1 8 13.5Z" fill="currentColor" />
        </svg>
      );
    case "review":
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0"
        >
          <polygon
            points="8,2 14,8 8,14 2,8"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "approved":
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0"
        >
          <polyline
            points="3,8.5 6.5,12 13,4.5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "blocked":
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0"
        >
          <path
            d="M8 2.2 14.2 13.2H1.8L8 2.2Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <line
            x1="8"
            y1="6.2"
            x2="8"
            y2="9.6"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <circle cx="8" cy="11.5" r="0.9" fill="currentColor" />
        </svg>
      );
  }
}

function getStatusLabel(status: string, messages: V1Messages): string {
  const map = messages.status as Record<string, string>;
  if (map[status]) {
    return map[status];
  }
  const canonical = resolveCanonicalStatus(status);
  return map[canonical] ?? status;
}

export function V1StatusBadge({
  status,
  messages,
  label: labelOverride,
}: {
  status: string;
  messages: V1Messages;
  label?: string;
}) {
  const kind = resolveCanonicalStatus(status);
  const shape = getStatusShapeName(kind);
  const label = labelOverride ?? getStatusLabel(status, messages);

  return (
    <span
      data-v1-status={status}
      data-v1-status-kind={kind}
      data-v1-status-shape={shape}
      className={`inline-flex items-center gap-1.5 rounded-[var(--v1-radius-control)] border px-2.5 py-1 text-sm leading-5 font-medium ${getStatusColorClass(kind)}`}
    >
      <StatusShapeIcon kind={kind} />
      <span>{label}</span>
    </span>
  );
}
