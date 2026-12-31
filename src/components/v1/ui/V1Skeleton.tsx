export interface SkeletonProps {
  label?: string;
}

const PULSE =
  "animate-pulse motion-reduce:animate-none rounded-[var(--v1-radius-control)] bg-[var(--v1-active-pill)]";

export function V1InlineTableSkeleton({
  label = "Loading",
  rows = 5,
}: SkeletonProps & { rows?: number }) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-v1-skeleton="inline-table"
      className="space-y-2.5 p-4"
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          className="flex items-center gap-3 border-b border-[var(--v1-border)] pb-2.5 last:border-b-0 last:pb-0"
        >
          <div className={`${PULSE} h-4 w-20 shrink-0`} />
          <div className={`${PULSE} h-4 flex-1`} />
          <div className={`${PULSE} hidden h-4 w-24 sm:block`} />
          <div className={`${PULSE} h-4 w-20 shrink-0`} />
        </div>
      ))}
    </div>
  );
}

export function V1DrawerSkeleton({ label = "Loading" }: SkeletonProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-v1-skeleton="drawer"
      className="space-y-4 p-4"
    >
      <span className="sr-only">{label}</span>
      <div className={`${PULSE} h-6 w-2/3`} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <div className={`${PULSE} h-3.5 w-24`} />
          <div className={`${PULSE} h-11 w-full`} />
        </div>
        <div className="space-y-1.5">
          <div className={`${PULSE} h-3.5 w-24`} />
          <div className={`${PULSE} h-11 w-full`} />
        </div>
      </div>
      <div className="space-y-1.5">
        <div className={`${PULSE} h-3.5 w-28`} />
        <div className={`${PULSE} h-24 w-full`} />
      </div>
    </div>
  );
}

export function V1TablePageSkeleton({ label = "Loading" }: SkeletonProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-v1-skeleton="table-page"
      className="space-y-4"
    >
      <span className="sr-only">{label}</span>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className={`${PULSE} h-8 w-44`} />
        <div className="flex items-center gap-2">
          <div className={`${PULSE} h-11 w-28`} />
          <div className={`${PULSE} h-11 w-32`} />
        </div>
      </div>
      <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className={`${PULSE} h-11 w-full`} />
          <div className={`${PULSE} h-11 w-full`} />
          <div className={`${PULSE} h-11 w-full`} />
          <div className={`${PULSE} h-11 w-full`} />
        </div>
      </div>
      <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
        <V1InlineTableSkeleton label={label} rows={6} />
      </div>
    </div>
  );
}

export function V1DashboardSkeleton({ label = "Loading" }: SkeletonProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-v1-skeleton="dashboard"
      className="space-y-4"
    >
      <span className="sr-only">{label}</span>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className={`${PULSE} h-8 w-40`} />
        <div className="flex items-center gap-2">
          <div className={`${PULSE} h-11 w-36`} />
          <div className={`${PULSE} h-11 w-36`} />
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div
            key={i}
            className="space-y-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4"
          >
            <div className={`${PULSE} h-3.5 w-24`} />
            <div className={`${PULSE} h-9 w-32`} />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4">
          <V1InlineTableSkeleton label={label} rows={4} />
        </div>
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4">
          <V1InlineTableSkeleton label={label} rows={4} />
        </div>
      </div>
    </div>
  );
}

export function V1CalendarSkeleton({ label = "Loading" }: SkeletonProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-v1-skeleton="calendar"
      className="space-y-4"
    >
      <span className="sr-only">{label}</span>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className={`${PULSE} h-8 w-44`} />
        <div className="flex items-center gap-2">
          <div className={`${PULSE} h-11 w-24`} />
          <div className={`${PULSE} h-11 w-24`} />
        </div>
      </div>
      <div className="grid grid-cols-7 gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3">
        {Array.from({ length: 28 }).map((_, i) => (
          <div key={i} className={`${PULSE} h-20 w-full`} />
        ))}
      </div>
    </div>
  );
}

export function V1SettingsSkeleton({ label = "Loading" }: SkeletonProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-v1-skeleton="settings"
      className="space-y-4"
    >
      <span className="sr-only">{label}</span>
      <div className={`${PULSE} h-8 w-40`} />
      {Array.from({ length: 3 }).map((_, i) => (
        <div
          key={i}
          className="space-y-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5"
        >
          <div className={`${PULSE} h-5 w-44`} />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className={`${PULSE} h-11 w-full`} />
            <div className={`${PULSE} h-11 w-full`} />
          </div>
        </div>
      ))}
    </div>
  );
}
