"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import type { ScopedDashboardDto } from "@/lib/v1/dal/dashboard";
import { buildWorkspacePath } from "@/lib/v1/i18n";
import { formatSatangCurrency } from "@/lib/v1/ui/money";

interface SummaryDashboardClientProps {
  initialDashboard: ScopedDashboardDto;
}

function getMonthBoundsFromDateOnly(
  year: number,
  month: number
): { from: string; to: string } {
  const mm = String(month).padStart(2, "0");
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    from: `${year}-${mm}-01`,
    to: `${year}-${mm}-${String(lastDay).padStart(2, "0")}`,
  };
}

function formatShortDateLabel(dateOnly: string): string {
  const parts = dateOnly.split("-");
  if (parts.length !== 3) return dateOnly;
  return `${parts[2]}/${parts[1]}`;
}

function DeltaLabel({
  deltaPct,
  priorFrom,
  priorTo,
  vsPriorLabel,
  noPriorLabel,
}: {
  deltaPct: number | null;
  priorFrom: string;
  priorTo: string;
  vsPriorLabel: string;
  noPriorLabel: string;
}) {
  if (deltaPct === null) {
    return (
      <p
        data-v1-delta-null="true"
        className="v1-tabular mt-1.5 text-xs text-[var(--v1-text-muted)]"
      >
        - · {noPriorLabel} ({formatShortDateLabel(priorFrom)}..
        {formatShortDateLabel(priorTo)})
      </p>
    );
  }
  const sign = deltaPct > 0 ? "+" : "";
  return (
    <p className="v1-tabular mt-1.5 text-xs text-[var(--v1-text-muted)]">
      <span className="font-semibold text-[var(--v1-text)]">
        {sign}
        {deltaPct}%
      </span>{" "}
      {vsPriorLabel} ({formatShortDateLabel(priorFrom)}..
      {formatShortDateLabel(priorTo)})
    </p>
  );
}

export function SummaryDashboardClient({
  initialDashboard,
}: SummaryDashboardClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const {
    locale,
    messages,
    workspace,
    readWorkspaceCache,
    writeWorkspaceCache,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();

  const [dashboard, setDashboard] = useState<ScopedDashboardDto | null>(
    initialDashboard
  );
  const [fromDate, setFromDate] = useState(initialDashboard.period.from);
  const [toDate, setToDate] = useState(initialDashboard.period.to);
  const [loading, setLoading] = useState(false);
  const [errorState, setErrorState] = useState<{
    text: string;
    requestId: string | null;
  } | null>(null);

  const [weeklyView, setWeeklyView] = useState<"chart" | "table">("chart");
  const [selectedWeekStart, setSelectedWeekStart] = useState<string | null>(
    () => {
      const current = initialDashboard.weeklyOutput.buckets.find(
        (b) => b.isCurrentWeek
      );
      return (
        current?.weekStart ??
        initialDashboard.weeklyOutput.buckets[
          initialDashboard.weeklyOutput.buckets.length - 1
        ]?.weekStart ??
        null
      );
    }
  );

  const abortRef = useRef<AbortController | null>(null);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const fromInputId = useId();
  const toInputId = useId();

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    abortRef.current?.abort();
    setDashboard(null);
    setSelectedWeekStart(null);
  }, [workspaceClearedEpoch]);

  const fetchDashboardRange = useCallback(
    async (nextFrom: string, nextTo: string) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const cacheKey = `summary:${nextFrom}:${nextTo}`;
      const cached = readWorkspaceCache<{ dashboard?: ScopedDashboardDto }>(
        cacheKey
      );
      if (cached?.dashboard) {
        setDashboard(cached.dashboard);
        setFromDate(cached.dashboard.period.from);
        setToDate(cached.dashboard.period.to);
      } else {
        setLoading(true);
      }
      setErrorState(null);
      try {
        const qs = new URLSearchParams({ from: nextFrom, to: nextTo });
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/dashboard?${qs.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          clearWorkspaceClientState();
          setDashboard(null);
          setSelectedWeekStart(null);
        }
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          dashboard?: ScopedDashboardDto;
          message?: string;
          requestId?: string;
        } | null;

        if (!res.ok || !data?.dashboard) {
          setErrorState({
            text: data?.message || messages.summary.loadError,
            requestId: data?.requestId ?? null,
          });
          return;
        }
        writeWorkspaceCache(cacheKey, data);
        setDashboard(data.dashboard);
        setFromDate(data.dashboard.period.from);
        setToDate(data.dashboard.period.to);
        const curWeek = data.dashboard.weeklyOutput.buckets.find(
          (b) => b.isCurrentWeek
        );
        setSelectedWeekStart(
          curWeek?.weekStart ??
            data.dashboard.weeklyOutput.buckets[
              data.dashboard.weeklyOutput.buckets.length - 1
            ]?.weekStart ??
            null
        );
        router.replace(
          `${pathname}?from=${encodeURIComponent(data.dashboard.period.from)}&to=${encodeURIComponent(data.dashboard.period.to)}`,
          { scroll: false }
        );
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setErrorState({ text: messages.summary.loadError, requestId: null });
      } finally {
        setLoading(false);
      }
    },
    [
      workspace.id,
      messages.summary.loadError,
      pathname,
      router,
      readWorkspaceCache,
      writeWorkspaceCache,
      clearWorkspaceClientState,
    ]
  );

  useEffect(() => {
    const cacheKey = `summary:${initialDashboard.period.from}:${initialDashboard.period.to}`;
    writeWorkspaceCache(cacheKey, { ok: true, dashboard: initialDashboard });
    writeWorkspaceCache("summary:default", { ok: true, dashboard: initialDashboard });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

  const handlePreset = (kind: "thisMonth" | "lastMonth") => {
    const todayRef = dashboard?.period.today ?? initialDashboard.period.today;
    const [todayY, todayM] = todayRef.split("-").map(Number);
    const bounds =
      kind === "thisMonth"
        ? getMonthBoundsFromDateOnly(todayY, todayM)
        : getMonthBoundsFromDateOnly(
            todayM === 1 ? todayY - 1 : todayY,
            todayM === 1 ? 12 : todayM - 1
          );
    setFromDate(bounds.from);
    setToDate(bounds.to);
    void fetchDashboardRange(bounds.from, bounds.to);
  };

  const maxWeeklyCount = useMemo(() => {
    if (!dashboard) return 1;
    let maxVal = 0;
    for (const bucket of dashboard.weeklyOutput.buckets) {
      if (bucket.publishedCount > maxVal) {
        maxVal = bucket.publishedCount;
      }
    }
    return Math.max(1, maxVal);
  }, [dashboard]);

  const activeBucket = useMemo(() => {
    if (!dashboard) return null;
    if (!selectedWeekStart) {
      return dashboard.weeklyOutput.buckets[0] ?? null;
    }
    return (
      dashboard.weeklyOutput.buckets.find(
        (b) => b.weekStart === selectedWeekStart
      ) ??
      dashboard.weeklyOutput.buckets[0] ??
      null
    );
  }, [dashboard, selectedWeekStart]);

  const plannerBase = buildWorkspacePath(locale, workspace.id, "planner");
  const tasksBase = buildWorkspacePath(locale, workspace.id, "tasks");
  const jobsBase = buildWorkspacePath(locale, workspace.id, "jobs");
  const financeBase = buildWorkspacePath(locale, workspace.id, "finance");
  const expensesBase = buildWorkspacePath(locale, workspace.id, "expenses");
  const ideasBase = buildWorkspacePath(locale, workspace.id, "ideas");

  const activePeriodFrom = dashboard?.period.from ?? fromDate;
  const activePeriodTo = dashboard?.period.to ?? toDate;

  const financeReceivedPeriodHref = `${financeBase}?receivedFrom=${encodeURIComponent(
    activePeriodFrom
  )}&receivedTo=${encodeURIComponent(activePeriodTo)}`;
  const financeDuePeriodHref = `${financeBase}?dueFrom=${encodeURIComponent(
    activePeriodFrom
  )}&dueTo=${encodeURIComponent(activePeriodTo)}`;

  return (
    <div
      className="space-y-5"
      data-v1-summary-dashboard="true"
      data-v1-role={dashboard?.role ?? initialDashboard.role}
      data-v1-workspace-kind={dashboard?.workspaceKind ?? workspace.kind}
    >
      {/* Header + Bangkok Date Filter */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
            {messages.summary.title}
          </h1>
          <p className="v1-tabular mt-1 text-sm text-[var(--v1-text-muted)]">
            {messages.summary.periodPrefix}: {activePeriodFrom} ..{" "}
            {activePeriodTo} · {messages.summary.timezoneNote}
          </p>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (fromDate && toDate) {
              void fetchDashboardRange(fromDate, toDate);
            }
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => handlePreset("thisMonth")}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
            >
              {messages.summary.presetThisMonth}
            </button>
            <button
              type="button"
              onClick={() => handlePreset("lastMonth")}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
            >
              {messages.summary.presetLastMonth}
            </button>
          </div>

          <div className="grid grid-cols-1 items-end gap-2 sm:grid-cols-3">
            <div className="min-w-0">
              <label
                htmlFor={fromInputId}
                className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]"
              >
                {messages.summary.filterFrom}
              </label>
              <input
                id={fromInputId}
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="v1-input w-full min-w-0"
              />
            </div>

            <div className="min-w-0">
              <label
                htmlFor={toInputId}
                className="mb-1 block text-xs font-medium text-[var(--v1-text-muted)]"
              >
                {messages.summary.filterTo}
              </label>
              <input
                id={toInputId}
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="v1-input w-full min-w-0"
              />
            </div>

            <button
              type="submit"
              disabled={loading || !fromDate || !toDate || fromDate > toDate}
              className="inline-flex min-h-[44px] w-full min-w-0 items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
            >
              {loading ? messages.app.loading : messages.summary.applyRange}
            </button>
          </div>
        </form>
      </div>

      {/* Error alert */}
      {errorState && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--v1-radius-card)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] p-4 text-sm text-[var(--v1-danger)]"
        >
          <div>
            <p className="font-semibold">{errorState.text}</p>
            {errorState.requestId && (
              <p className="mt-0.5 text-xs">
                {messages.app.requestRef}: {errorState.requestId}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => void fetchDashboardRange(fromDate, toDate)}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-surface)] px-3.5 text-sm font-semibold text-[var(--v1-danger)]"
          >
            {messages.app.retry}
          </button>
        </div>
      )}

      {/* Role-based KPI row: 12-col desktop (3 cols each), 1 col on 360px, up to 2 compact cols >=390px */}
      {dashboard && (
      <>
      <section
        aria-label={messages.summary.title}
        className="grid grid-cols-1 gap-3 min-[390px]:grid-cols-2 lg:grid-cols-12"
      >
        {/* 1) Due today (separate Content vs Task counts) */}
        <article
          data-v1-kpi="due-today"
          className="flex flex-col justify-between rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)] lg:col-span-3"
        >
          <div>
            <p className="text-sm font-medium text-[var(--v1-text-muted)]">
              {messages.summary.kpiDueToday}
            </p>
            <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <div>
                <span className="v1-kpi text-[var(--v1-text)]">
                  {dashboard.dueToday.contentCount}
                </span>{" "}
                <span className="text-xs text-[var(--v1-text-muted)]">
                  {messages.summary.contentCountUnit}
                </span>
              </div>
              <div>
                <span className="v1-tabular text-xl font-semibold text-[var(--v1-text)]">
                  {dashboard.dueToday.taskCount}
                </span>{" "}
                <span className="text-xs text-[var(--v1-text-muted)]">
                  {messages.summary.taskCountUnit}
                </span>
              </div>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link
              href={plannerBase}
              className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-accent)] hover:underline"
            >
              {messages.summary.drillPlanner}
            </Link>
            <Link
              href={tasksBase}
              className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-text-muted)] hover:text-[var(--v1-text)] hover:underline"
            >
              {messages.summary.drillTasks}
            </Link>
          </div>
        </article>

        {/* 2) Overdue (separate Content vs Task counts) */}
        <article
          data-v1-kpi="overdue"
          className="flex flex-col justify-between rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)] lg:col-span-3"
        >
          <div>
            <p className="text-sm font-medium text-[var(--v1-text-muted)]">
              {messages.summary.kpiOverdue}
            </p>
            <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <div>
                <span className="v1-kpi text-[var(--v1-text)]">
                  {dashboard.overdue.contentCount}
                </span>{" "}
                <span className="text-xs text-[var(--v1-text-muted)]">
                  {messages.summary.contentCountUnit}
                </span>
              </div>
              <div>
                <span className="v1-tabular text-xl font-semibold text-[var(--v1-text)]">
                  {dashboard.overdue.taskCount}
                </span>{" "}
                <span className="text-xs text-[var(--v1-text-muted)]">
                  {messages.summary.taskCountUnit}
                </span>
              </div>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link
              href={plannerBase}
              className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-accent)] hover:underline"
            >
              {messages.summary.drillPlanner}
            </Link>
            <Link
              href={tasksBase}
              className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-text-muted)] hover:text-[var(--v1-text)] hover:underline"
            >
              {messages.summary.drillTasks}
            </Link>
          </div>
        </article>

        {/* 3) Waiting review (hidden from Viewer when omitted by DAL) */}
        {dashboard.waitingReview !== undefined && (
          <article
            data-v1-kpi="waiting-review"
            className="flex flex-col justify-between rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)] lg:col-span-3"
          >
            <div>
              <p className="text-sm font-medium text-[var(--v1-text-muted)]">
                {messages.summary.kpiWaitingReview}
              </p>
              <p className="v1-kpi mt-2 text-[var(--v1-text)]">
                {dashboard.waitingReview.count}
              </p>
            </div>
            <div className="mt-3">
              <Link
                href={plannerBase}
                className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-accent)] hover:underline"
              >
                {messages.summary.drillPlanner}
              </Link>
            </div>
          </article>
        )}

        {/* 4) Accepted jobs */}
        {dashboard.acceptedJobs !== null && (
          <article
            data-v1-kpi="accepted-jobs"
            className="flex flex-col justify-between rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)] lg:col-span-3"
          >
            <div>
              <p className="text-sm font-medium text-[var(--v1-text-muted)]">
                {messages.summary.kpiAcceptedJobs}
              </p>
              <p className="v1-kpi mt-2 text-[var(--v1-text)]">
                {dashboard.acceptedJobs.count}
              </p>
              <DeltaLabel
                deltaPct={dashboard.acceptedJobs.deltaPct}
                priorFrom={dashboard.period.priorFrom}
                priorTo={dashboard.period.priorTo}
                vsPriorLabel={messages.summary.vsPriorPeriod}
                noPriorLabel={messages.summary.noPriorBaseline}
              />
            </div>
            <div className="mt-3">
              <Link
                href={`${jobsBase}?status=accepted`}
                className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-accent)] hover:underline"
              >
                {messages.summary.drillJobs}
              </Link>
            </div>
          </article>
        )}

        {/* 5 & 6) Received / Outstanding (Owner, Manager, Secretary only) */}
        {dashboard.financials !== undefined && (
          <>
            <article
              data-v1-kpi="received"
              className="flex flex-col justify-between rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)] lg:col-span-3"
            >
              <div>
                <p className="text-sm font-medium text-[var(--v1-text-muted)]">
                  {messages.summary.kpiReceived}
                </p>
                <p className="v1-kpi mt-2 whitespace-nowrap text-right !text-[clamp(1.25rem,1.8vw,1.75rem)] !leading-9 text-[var(--v1-text)]">
                  {formatSatangCurrency(
                    dashboard.financials.receivedSatang,
                    locale,
                    workspace.currency
                  )}
                </p>
                <p className="mt-1 text-xs text-[var(--v1-text-muted)]">
                  {messages.summary.basisReceivedDate}
                </p>
                <DeltaLabel
                  deltaPct={dashboard.financials.receivedDeltaPct}
                  priorFrom={dashboard.period.priorFrom}
                  priorTo={dashboard.period.priorTo}
                  vsPriorLabel={messages.summary.vsPriorPeriod}
                  noPriorLabel={messages.summary.noPriorBaseline}
                />
              </div>
              <div className="mt-3">
                <Link
                  href={financeReceivedPeriodHref}
                  className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-accent)] hover:underline"
                >
                  {messages.summary.drillFinance}
                </Link>
              </div>
            </article>

            <article
              data-v1-kpi="outstanding"
              className="flex flex-col justify-between rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)] lg:col-span-3"
            >
              <div>
                <p className="text-sm font-medium text-[var(--v1-text-muted)]">
                  {messages.summary.kpiOutstanding}
                </p>
                <p className="v1-kpi mt-2 whitespace-nowrap text-right !text-[clamp(1.25rem,1.8vw,1.75rem)] !leading-9 text-[var(--v1-text)]">
                  {formatSatangCurrency(
                    dashboard.financials.outstandingSatang,
                    locale,
                    workspace.currency
                  )}
                </p>
                <p className="mt-1 text-xs text-[var(--v1-text-muted)]">
                  {messages.summary.basisDueDate}
                </p>
                <DeltaLabel
                  deltaPct={dashboard.financials.outstandingDeltaPct}
                  priorFrom={dashboard.period.priorFrom}
                  priorTo={dashboard.period.priorTo}
                  vsPriorLabel={messages.summary.vsPriorPeriod}
                  noPriorLabel={messages.summary.noPriorBaseline}
                />
              </div>
              <div className="mt-3">
                <Link
                  href={financeDuePeriodHref}
                  className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-accent)] hover:underline"
                >
                  {messages.summary.drillFinance}
                </Link>
              </div>
            </article>
          </>
        )}

        {/* 7) My agreed fee (KOL only, with mandatory spec disclaimer) */}
        {dashboard.myAgreedFee !== undefined && (
          <article
            data-v1-kpi="my-agreed-fee"
            className="flex flex-col justify-between rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 shadow-[var(--v1-shadow-card)] lg:col-span-3"
          >
            <div>
              <p className="text-sm font-medium text-[var(--v1-text-muted)]">
                {messages.summary.kpiMyAgreedFee}
              </p>
              <p className="v1-kpi mt-2 whitespace-nowrap text-right !text-[clamp(1.25rem,1.8vw,1.75rem)] !leading-9 text-[var(--v1-text)]">
                {formatSatangCurrency(
                  dashboard.myAgreedFee.totalSatang,
                  locale,
                  workspace.currency
                )}
              </p>
              <p className="v1-tabular mt-1 text-xs text-[var(--v1-text-muted)]">
                {dashboard.myAgreedFee.assignmentCount}{" "}
                {messages.summary.assignmentsUnit}
              </p>
              <p
                data-v1-agreed-fee-disclaimer="true"
                className="mt-1.5 text-xs font-medium text-[var(--v1-warning)]"
              >
                {messages.summary.myAgreedFeeDisclaimer}
              </p>
            </div>
            <div className="mt-3">
              <Link
                href={jobsBase}
                className="inline-flex min-h-[44px] items-center text-sm font-medium text-[var(--v1-accent)] hover:underline"
              >
                {messages.summary.drillJobs}
              </Link>
            </div>
          </article>
        )}
      </section>

      {/* Main 12-column row: Weekly Output (8 cols) + Action List (4 cols) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Weekly Output Chart + Table Alternative */}
        <section
          aria-label={messages.summary.weeklyOutputTitle}
          data-v1-weekly-output="true"
          className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] lg:col-span-8"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base leading-6 font-semibold text-[var(--v1-text)]">
                {messages.summary.weeklyOutputTitle}
              </h2>
              <p className="v1-tabular mt-0.5 text-sm text-[var(--v1-text-muted)]">
                {messages.summary.weeklyTotalLabel}:{" "}
                <span className="font-semibold text-[var(--v1-text)]">
                  {dashboard.weeklyOutput.totalPublished}
                </span>
              </p>
              <DeltaLabel
                deltaPct={dashboard.weeklyOutput.deltaPct}
                priorFrom={dashboard.period.priorFrom}
                priorTo={dashboard.period.priorTo}
                vsPriorLabel={messages.summary.vsPriorPeriod}
                noPriorLabel={messages.summary.noPriorBaseline}
              />
            </div>

            <div
              role="group"
              aria-label={messages.summary.weeklyOutputTitle}
              className="inline-flex items-center gap-1"
            >
              {(["chart", "table"] as const).map((mode) => {
                const active = weeklyView === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={active}
                    data-v1-weekly-view-toggle={mode}
                    onClick={() => setWeeklyView(mode)}
                    className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border px-3 text-sm font-medium transition-colors ${
                      active
                        ? "border-[var(--v1-border-control)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]"
                        : "border-transparent text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)] hover:text-[var(--v1-text)]"
                    }`}
                  >
                    {mode === "chart"
                      ? messages.summary.viewChartButton
                      : messages.summary.viewTableButton}
                  </button>
                );
              })}
            </div>
          </div>

          {dashboard.weeklyOutput.buckets.length === 0 ? (
            <p className="mt-6 text-sm text-[var(--v1-text-muted)]">
              {messages.summary.weeklyEmpty}
            </p>
          ) : weeklyView === "chart" ? (
            <div className="mt-5 space-y-3">
              {/* Keyboard-accessible tooltip / live announcement for focused or selected week */}
              <div
                aria-live="polite"
                data-v1-weekly-tooltip="true"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-bg)] px-3 py-2 text-sm"
              >
                {activeBucket && (
                  <>
                    <span className="v1-tabular font-medium text-[var(--v1-text)]">
                      {activeBucket.weekStart} .. {activeBucket.weekEnd}
                      {activeBucket.isCurrentWeek
                        ? ` (${messages.summary.currentWeekTag})`
                        : ""}
                    </span>
                    <span className="v1-tabular font-semibold text-[var(--v1-text)]">
                      {activeBucket.publishedCount}{" "}
                      {messages.summary.colPublished}
                    </span>
                  </>
                )}
              </div>

              <div className="overflow-x-auto pb-1">
                <div
                  role="list"
                  className="flex min-h-[196px] items-end gap-2 pt-4"
                >
                  {dashboard.weeklyOutput.buckets.map((bucket) => {
                    const isSelected =
                      activeBucket?.weekStart === bucket.weekStart;
                    const heightPct = Math.max(
                      8,
                      Math.round((bucket.publishedCount / maxWeeklyCount) * 100)
                    );
                    const barLabel = `${bucket.weekStart}..${bucket.weekEnd}: ${bucket.publishedCount} ${messages.summary.colPublished}`;

                    return (
                      <div
                        key={bucket.weekStart}
                        role="listitem"
                        className="flex min-w-[52px] flex-1 flex-col items-center gap-1.5"
                      >
                        <button
                          type="button"
                          aria-label={barLabel}
                          aria-pressed={isSelected}
                          data-v1-weekly-bar={bucket.weekStart}
                          onFocus={() => setSelectedWeekStart(bucket.weekStart)}
                          onMouseEnter={() =>
                            setSelectedWeekStart(bucket.weekStart)
                          }
                          onClick={() => setSelectedWeekStart(bucket.weekStart)}
                          className="group flex min-h-[156px] w-full flex-col items-center justify-end gap-1 rounded-[var(--v1-radius-control)] p-1 transition-colors hover:bg-[var(--v1-hover-surface)]"
                        >
                          <span className="v1-tabular text-xs font-semibold text-[var(--v1-text)]">
                            {bucket.publishedCount}
                          </span>
                          <span
                            style={{ height: `${heightPct}px` }}
                            className={`w-full max-w-[40px] rounded-t-[6px] border transition-colors ${
                              isSelected || bucket.isCurrentWeek
                                ? "border-[var(--v1-accent)] bg-[var(--v1-accent)]"
                                : "border-[var(--v1-border-control)] bg-[var(--v1-active-pill)]"
                            }`}
                          />
                        </button>
                        <span className="v1-tabular text-xs text-[var(--v1-text-muted)]">
                          {formatShortDateLabel(bucket.weekStart)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            <div
              data-v1-weekly-table="true"
              className="mt-4 overflow-x-auto rounded-[var(--v1-radius-control)] border border-[var(--v1-border)]"
            >
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="h-[44px] border-b border-[var(--v1-border)] bg-[var(--v1-bg)] text-xs font-semibold text-[var(--v1-text-muted)]">
                    <th className="px-3 py-2">{messages.summary.colWeek}</th>
                    <th className="px-3 py-2 text-right">
                      {messages.summary.colPublished}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--v1-border)]">
                  {dashboard.weeklyOutput.buckets.map((bucket) => (
                    <tr key={bucket.weekStart} className="h-[44px]">
                      <td className="v1-tabular px-3 py-2 text-[var(--v1-text)]">
                        {bucket.weekStart} .. {bucket.weekEnd}
                        {bucket.isCurrentWeek && (
                          <span className="ml-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-active-pill)] px-1.5 py-0.5 text-xs font-medium text-[var(--v1-text)]">
                            {messages.summary.currentWeekTag}
                          </span>
                        )}
                      </td>
                      <td className="v1-tabular px-3 py-2 text-right font-semibold text-[var(--v1-text)]">
                        {bucket.publishedCount}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Action List (4 cols) */}
        <aside
          aria-label={messages.summary.actionListTitle}
          data-v1-action-list="true"
          className="space-y-4 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] lg:col-span-4"
        >
          <h2 className="text-base leading-6 font-semibold text-[var(--v1-text)]">
            {messages.summary.actionListTitle}
          </h2>

          {/* Next due */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-[var(--v1-text-muted)]">
              {messages.summary.actionNextDueTitle}
            </h3>
            {dashboard.actionList.nextDue.length === 0 ? (
              <p className="text-sm text-[var(--v1-text-muted)]">
                {messages.summary.actionNextDueEmpty}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {dashboard.actionList.nextDue.map((item) => {
                  const href =
                    item.entityType === "content"
                      ? `${plannerBase}?detail=${encodeURIComponent(item.id)}`
                      : tasksBase;
                  return (
                    <li key={`${item.entityType}:${item.id}`}>
                      <Link
                        href={href}
                        className="flex min-h-[44px] items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 py-2 text-sm transition-colors hover:bg-[var(--v1-hover-surface)]"
                      >
                        <span className="min-w-0 truncate font-medium text-[var(--v1-text)]">
                          {item.code ? `${item.code} · ` : ""}
                          {item.title}
                        </span>
                        <span
                          className={`v1-tabular shrink-0 text-xs font-medium ${
                            item.isOverdue
                              ? "text-[var(--v1-danger)]"
                              : "text-[var(--v1-text-muted)]"
                          }`}
                        >
                          {item.dueDate}
                          {item.isOverdue
                            ? ` · ${messages.summary.overdueTag}`
                            : ""}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Changes requested (omitted for Viewer) */}
          {dashboard.actionList.changesRequested !== undefined && (
            <div className="space-y-2 border-t border-[var(--v1-border)] pt-3">
              <h3 className="text-xs font-semibold text-[var(--v1-text-muted)]">
                {messages.summary.actionChangesTitle}
              </h3>
              {dashboard.actionList.changesRequested.length === 0 ? (
                <p className="text-sm text-[var(--v1-text-muted)]">
                  {messages.summary.actionChangesEmpty}
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {dashboard.actionList.changesRequested.map((cr) => (
                    <li key={`${cr.contentId}:${cr.revision}`}>
                      <Link
                        href={`${plannerBase}?detail=${encodeURIComponent(cr.contentId)}`}
                        className="block min-h-[44px] rounded-[var(--v1-radius-control)] border border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] px-3 py-2 text-sm text-[var(--v1-warning)] hover:opacity-95"
                      >
                        <p className="truncate font-semibold">
                          {cr.contentCode} · {cr.contentTitle}
                        </p>
                        {cr.comment && (
                          <p className="mt-0.5 truncate text-xs">
                            {cr.comment}
                          </p>
                        )}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Pending expense approvals (Team staff only; strictly absent for Personal Creator, KOL, Viewer) */}
          {dashboard.actionList.pendingExpenseApprovals !== undefined && (
            <div
              data-v1-pending-expense-approvals="true"
              className="space-y-2 border-t border-[var(--v1-border)] pt-3"
            >
              <h3 className="text-xs font-semibold text-[var(--v1-text-muted)]">
                {messages.summary.actionApprovalsTitle}
              </h3>
              {dashboard.actionList.pendingExpenseApprovals.length === 0 ? (
                <p className="text-sm text-[var(--v1-text-muted)]">
                  {messages.summary.actionApprovalsEmpty}
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {dashboard.actionList.pendingExpenseApprovals.map((app) => (
                    <li key={app.expenseId}>
                      <Link
                        href={`${expensesBase}?detail=${encodeURIComponent(app.expenseId)}`}
                        className="flex min-h-[44px] items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 py-2 text-sm transition-colors hover:bg-[var(--v1-hover-surface)]"
                      >
                        <span className="min-w-0 truncate font-medium text-[var(--v1-text)]">
                          {app.payee} ({messages.summary.slotLabel} {app.slot})
                        </span>
                        <span className="v1-tabular shrink-0 font-semibold text-[var(--v1-text)]">
                          {formatSatangCurrency(
                            app.amountSatang,
                            locale,
                            workspace.currency
                          )}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Unscheduled ideas (omitted for KOL) */}
          {dashboard.actionList.unscheduledIdeas !== undefined && (
            <div className="space-y-2 border-t border-[var(--v1-border)] pt-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-[var(--v1-text-muted)]">
                  {messages.summary.actionIdeasTitle}
                </h3>
                <Link
                  href={ideasBase}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-end text-xs font-medium text-[var(--v1-accent)] hover:underline"
                >
                  {messages.nav.ideas}
                </Link>
              </div>
              {dashboard.actionList.unscheduledIdeas.length === 0 ? (
                <p className="text-sm text-[var(--v1-text-muted)]">
                  {messages.summary.actionIdeasEmpty}
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {dashboard.actionList.unscheduledIdeas.map((idea) => (
                    <li key={idea.id}>
                      <Link
                        href={`${plannerBase}?detail=${encodeURIComponent(idea.id)}`}
                        className="flex min-h-[44px] items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 py-2 text-sm transition-colors hover:bg-[var(--v1-hover-surface)]"
                      >
                        <span className="min-w-0 truncate font-medium text-[var(--v1-text)]">
                          {idea.code} · {idea.title}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </aside>
      </div>
      </>
      )}
    </div>
  );
}
