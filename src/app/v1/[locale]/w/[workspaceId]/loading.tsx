export default function V1WorkspaceLoading() {
  return (
    <div
      aria-busy="true"
      aria-live="polite"
      data-v1-loading="true"
      className="space-y-4"
    >
      <div className="h-8 w-44 rounded-[var(--v1-radius-control)] bg-[var(--v1-active-pill)]" />
      <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5">
        <div className="space-y-3">
          <div className="h-5 w-2/3 rounded bg-[var(--v1-active-pill)]" />
          <div className="h-5 w-1/2 rounded bg-[var(--v1-active-pill)]" />
          <div className="h-5 w-3/4 rounded bg-[var(--v1-active-pill)]" />
        </div>
      </div>
    </div>
  );
}
