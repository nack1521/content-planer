"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ContentDetailDrawer } from "@/components/v1/planner/ContentDetailDrawer";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { isWorkspaceAccessLossStatus } from "@/lib/v1/shell/workspace-cache";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
import { V1InlineTableSkeleton } from "@/components/v1/ui/V1Skeleton";
import {
  CALENDAR_DATE_KINDS,
  type CalendarDateKind,
} from "@/lib/v1/dal/constants";
import type { ContentItemDto } from "@/lib/v1/dal/dto";
import { getBangkokMonthBounds } from "@/lib/v1/dal/validation";
import type { ContentPillarDto } from "@/lib/v1/dal/workspace-settings";

interface CalendarWorkspaceClientProps {
  initialYear: number;
  initialMonth: number;
  todayBangkok: string;
  initialItems: ContentItemDto[];
  pillars: ContentPillarDto[];
}

interface CalendarDayEntry {
  item: ContentItemDto;
  kind: CalendarDateKind;
  date: string;
}

function CalendarKindShape({ kind }: { kind: CalendarDateKind }) {
  if (kind === "accepted") {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="shrink-0">
        <circle cx="5" cy="5" r="4" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "shoot") {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="shrink-0">
        <polygon points="5,1 9,9 1,9" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "edit") {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="shrink-0">
        <rect x="1.5" y="1.5" width="7" height="7" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="shrink-0">
      <polygon points="5,1 9,5 5,9 1,5" fill="currentColor" />
    </svg>
  );
}

const KIND_STYLE_CLASS: Record<CalendarDateKind, string> = {
  accepted:
    "border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-[var(--v1-text)]",
  shoot:
    "border-[var(--v1-warning-border)] bg-[var(--v1-warning-bg)] text-[var(--v1-warning)]",
  edit:
    "border-[var(--v1-accent)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]",
  publish:
    "border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] text-[var(--v1-success)]",
};

export function CalendarWorkspaceClient({
  initialYear,
  initialMonth,
  todayBangkok,
  initialItems,
  pillars,
}: CalendarWorkspaceClientProps) {
  const {
    locale,
    messages,
    workspace,
    role,
    readWorkspaceCache,
    writeWorkspaceCache,
    invalidateWorkspaceCache,
    clearWorkspaceClientState,
    workspaceClearedEpoch,
  } = useV1Shell();
  const canCreate =
    role === "owner" || role === "manager" || role === "secretary";

  const [year, setYear] = useState(initialYear);
  const [month, setMonth] = useState(initialMonth);
  const [availablePillars, setAvailablePillars] = useState(pillars);
  const [items, setItems] = useState<ContentItemDto[]>(initialItems);
  const [activeKinds, setActiveKinds] = useState<CalendarDateKind[]>([
    "accepted",
    "shoot",
    "edit",
    "publish",
  ]);
  const [selectedDay, setSelectedDay] = useState<string>(todayBangkok);
  const [loading, setLoading] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [drawerKey, setDrawerKey] = useState<string | null>(null);
  const [createForDate, setCreateForDate] = useState<string | undefined>(
    undefined
  );

  const returnFocusRef = useRef<HTMLElement | null>(null);
  const clearedEpochRef = useRef(workspaceClearedEpoch);
  const didMountRef = useRef(false);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    setItems([]);
    setAvailablePillars([]);
    setDrawerKey(null);
  }, [workspaceClearedEpoch]);

  const bounds = useMemo(
    () => getBangkokMonthBounds(year, month),
    [year, month]
  );

  const kindLabels = useMemo<Record<CalendarDateKind, string>>(
    () => ({
      accepted: messages.calendar.kindAccepted,
      shoot: messages.calendar.kindShoot,
      edit: messages.calendar.kindEdit,
      publish: messages.calendar.kindPublish,
    }),
    [messages.calendar]
  );

  const fetchRange = useCallback(
    async (
      y: number,
      m: number,
      kinds: readonly CalendarDateKind[],
      opts?: { silent?: boolean }
    ) => {
      const b = getBangkokMonthBounds(y, m);
      if (kinds.length === 0) {
        setItems([]);
        return;
      }
      const cacheKey = `calendar:${b.startDate}:${b.endDate}:${kinds.join(",")}`;
      const cached = !opts?.silent
        ? readWorkspaceCache<{ items?: ContentItemDto[] }>(cacheKey)
        : null;
      if (cached?.items) {
        setItems(cached.items);
      } else if (!opts?.silent) {
        setLoading(true);
      }
      setErrorBanner(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/calendar?startDate=${b.startDate}&endDate=${b.endDate}&dateKinds=${encodeURIComponent(kinds.join(","))}`,
          { method: "GET", cache: "no-store", credentials: "same-origin" }
        );
        if (isWorkspaceAccessLossStatus(res.status)) {
          clearWorkspaceClientState();
          setItems([]);
          setAvailablePillars([]);
          setDrawerKey(null);
          setErrorBanner(messages.app.genericError);
          return;
        }
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: ContentItemDto[];
        } | null;
        if (res.ok && data?.ok) {
          writeWorkspaceCache(cacheKey, data);
          setItems(data.items ?? []);
        } else {
          setErrorBanner(messages.app.genericError);
        }
      } catch {
        setErrorBanner(messages.app.genericError);
      } finally {
        setLoading(false);
      }
    },
    [
      workspace.id,
      messages.app.genericError,
      readWorkspaceCache,
      writeWorkspaceCache,
      clearWorkspaceClientState,
    ]
  );

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    void fetchRange(year, month, activeKinds);
  }, [year, month, activeKinds, fetchRange]);

  const toggleDateKind = (kind: CalendarDateKind) => {
    setActiveKinds((prev) => {
      if (prev.includes(kind)) {
        if (prev.length === 1) {
          return prev;
        }
        return prev.filter((k) => k !== kind);
      }
      return CALENDAR_DATE_KINDS.filter((k) => k === kind || prev.includes(k));
    });
  };

  const entriesByDate = useMemo(() => {
    const map = new Map<string, CalendarDayEntry[]>();
    const addEntry = (
      date: string | null | undefined,
      kind: CalendarDateKind,
      item: ContentItemDto
    ) => {
      if (!date || !activeKinds.includes(kind)) return;
      if (date < bounds.startDate || date > bounds.endDate) return;
      const list = map.get(date) ?? [];
      list.push({ item, kind, date });
      map.set(date, list);
    };

    for (const item of items) {
      addEntry(item.acceptedDate, "accepted", item);
      addEntry(item.shootDate, "shoot", item);
      addEntry(item.editDate, "edit", item);
      addEntry(item.publishDate, "publish", item);
    }
    return map;
  }, [items, activeKinds, bounds.startDate, bounds.endDate]);

  const calendarCells = useMemo(() => {
    const cells: Array<{ date: string | null; dayNum: number | null }> = [];
    for (let i = 0; i < bounds.firstWeekday; i += 1) {
      cells.push({ date: null, dayNum: null });
    }
    const mm = String(month).padStart(2, "0");
    for (let d = 1; d <= bounds.daysInMonth; d += 1) {
      const dd = String(d).padStart(2, "0");
      cells.push({ date: `${year}-${mm}-${dd}`, dayNum: d });
    }
    return cells;
  }, [bounds.daysInMonth, bounds.firstWeekday, month, year]);

  const shiftMonth = (delta: number) => {
    const total = year * 12 + (month - 1) + delta;
    const nextYear = Math.floor(total / 12);
    const nextMonth = (total % 12) + 1;
    setYear(nextYear);
    setMonth(nextMonth);
    setSelectedDay(
      `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`
    );
  };

  const monthLabel = useMemo(() => {
    const dt = new Date(Date.UTC(year, month - 1, 15));
    return dt.toLocaleDateString(locale === "th" ? "th-TH" : "en-US", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
  }, [year, month, locale]);

  const weekdays = messages.calendar.weekdays.split(",");
  const activeItem =
    drawerKey && drawerKey !== "new"
      ? items.find((i) => i.id === drawerKey) ?? null
      : null;
  const selectedDayEntries = entriesByDate.get(selectedDay) ?? [];

  return (
    <div className="space-y-4" data-v1-page="calendar">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
          {messages.calendar.title}
        </h1>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-label={messages.calendar.prevMonth}
            onClick={() => shiftMonth(-1)}
            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            {messages.app.prev}
          </button>
          <span
            data-v1-calendar-month-label="true"
            className="min-w-[140px] text-center text-sm font-semibold text-[var(--v1-text)]"
          >
            {monthLabel}
          </span>
          <button
            type="button"
            aria-label={messages.calendar.nextMonth}
            onClick={() => shiftMonth(1)}
            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            {messages.app.next}
          </button>
          <button
            type="button"
            onClick={() => {
              const [ty, tm] = todayBangkok.split("-").map(Number);
              setYear(ty);
              setMonth(tm);
              setSelectedDay(todayBangkok);
            }}
            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-3 text-sm font-medium text-[var(--v1-text)]"
          >
            {messages.app.today}
          </button>
          {canCreate && (
            <button
              type="button"
              data-v1-calendar-schedule-btn="true"
              onClick={(e) => {
                returnFocusRef.current = e.currentTarget;
                setCreateForDate(selectedDay);
                setDrawerKey("new");
              }}
              className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
            >
              {messages.calendar.scheduleButton}
            </button>
          )}
        </div>
      </div>

      {/* 4-Stage Milestone Filter Chips */}
      <div
        role="group"
        aria-label={messages.calendar.filterDateKindsLabel}
        data-v1-calendar-date-chips="true"
        className="flex flex-wrap items-center gap-2 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3"
      >
        <span className="text-xs font-semibold text-[var(--v1-text-muted)]">
          {messages.calendar.filterDateKindsLabel}
        </span>
        {CALENDAR_DATE_KINDS.map((kind) => {
          const pressed = activeKinds.includes(kind);
          return (
            <button
              key={kind}
              type="button"
              aria-pressed={pressed}
              data-v1-calendar-kind-chip={kind}
              onClick={() => toggleDateKind(kind)}
              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--v1-radius-control)] border px-3 text-sm font-medium transition-colors ${
                pressed
                  ? KIND_STYLE_CLASS[kind]
                  : "border-[var(--v1-border)] bg-[var(--v1-bg)] text-[var(--v1-text-muted)] opacity-70"
              }`}
            >
              <CalendarKindShape kind={kind} />
              <span>{kindLabels[kind]}</span>
            </button>
          );
        })}
      </div>

      {errorBanner && (
        <p
          role="alert"
          className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
        >
          {errorBanner}
        </p>
      )}

      {loading && (
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)]">
          <V1InlineTableSkeleton label={messages.app.loading} rows={4} />
        </div>
      )}

      {/* Desktop Bangkok month grid */}
      <div className="hidden overflow-hidden rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] shadow-[var(--v1-shadow-card)] md:block">
        <div className="grid grid-cols-7 border-b border-[var(--v1-border)] bg-[var(--v1-bg)]">
          {weekdays.map((wd) => (
            <div
              key={wd}
              className="px-2 py-2 text-center text-xs font-semibold text-[var(--v1-text-muted)]"
            >
              {wd}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7 divide-x divide-y divide-[var(--v1-border)]">
          {calendarCells.map((cell, idx) => {
            const cellEntries = cell.date
              ? entriesByDate.get(cell.date) ?? []
              : [];
            const isToday = cell.date === todayBangkok;
            const isSelected = cell.date === selectedDay;
            return (
              <div
                key={cell.date ?? `empty-${idx}`}
                className={`min-h-[112px] p-2 ${
                  isSelected ? "bg-[var(--v1-active-pill)]/40" : ""
                }`}
              >
                {cell.date && (
                  <>
                    <button
                      type="button"
                      onClick={() => setSelectedDay(cell.date!)}
                      className={`v1-tabular inline-flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold ${
                        isToday
                          ? "bg-[var(--v1-accent)] text-[var(--v1-on-accent)]"
                          : "text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                      }`}
                    >
                      {cell.dayNum}
                    </button>
                    <div className="mt-1 space-y-1">
                      {cellEntries.map((entry) => (
                        <button
                          key={`${entry.item.id}-${entry.kind}`}
                          type="button"
                          data-v1-calendar-item={entry.item.id}
                          data-v1-calendar-entry-kind={entry.kind}
                          onClick={(e) => {
                            returnFocusRef.current = e.currentTarget;
                            setCreateForDate(undefined);
                            setDrawerKey(entry.item.id);
                          }}
                          className={`flex w-full items-center gap-1 truncate rounded-[6px] border px-2 py-1 text-left text-xs font-medium hover:opacity-90 ${KIND_STYLE_CLASS[entry.kind]}`}
                        >
                          <CalendarKindShape kind={entry.kind} />
                          <span className="shrink-0 font-semibold">
                            [{kindLabels[entry.kind]}]
                          </span>
                          <span className="truncate">{entry.item.title}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Mobile selected-day agenda (<768px) */}
      <div className="space-y-3 md:hidden">
        <div className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-3">
          <div className="grid grid-cols-7 gap-1 text-center text-xs text-[var(--v1-text-muted)]">
            {weekdays.map((wd) => (
              <span key={wd}>{wd}</span>
            ))}
          </div>
          <div className="mt-2 grid grid-cols-7 gap-1">
            {calendarCells.map((cell, idx) => {
              if (!cell.date) {
                return <span key={`m-empty-${idx}`} />;
              }
              const count = (entriesByDate.get(cell.date) ?? []).length;
              const isSelected = cell.date === selectedDay;
              return (
                <button
                  key={cell.date}
                  type="button"
                  onClick={() => setSelectedDay(cell.date!)}
                  className={`v1-tabular flex min-h-[44px] flex-col items-center justify-center rounded-[var(--v1-radius-control)] text-xs font-medium ${
                    isSelected
                      ? "bg-[var(--v1-accent)] text-[var(--v1-on-accent)]"
                      : "text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                  }`}
                >
                  <span>{cell.dayNum}</span>
                  {count > 0 && (
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 h-1.5 w-1.5 rounded-full ${
                        isSelected
                          ? "bg-[var(--v1-on-accent)]"
                          : "bg-[var(--v1-accent)]"
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-4">
          <h2 className="v1-tabular text-sm font-semibold text-[var(--v1-text)]">
            {selectedDay}
          </h2>
          {selectedDayEntries.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--v1-text-muted)]">
              {messages.calendar.dayEmpty}
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {selectedDayEntries.map((entry) => (
                <li key={`${entry.item.id}-${entry.kind}`}>
                  <button
                    type="button"
                    data-v1-calendar-mobile-entry={entry.kind}
                    onClick={(e) => {
                      returnFocusRef.current = e.currentTarget;
                      setCreateForDate(undefined);
                      setDrawerKey(entry.item.id);
                    }}
                    className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 py-2 text-left"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-[6px] border px-1.5 py-0.5 text-xs font-semibold ${KIND_STYLE_CLASS[entry.kind]}`}
                      >
                        <CalendarKindShape kind={entry.kind} />
                        <span>{kindLabels[entry.kind]}</span>
                      </span>
                      <span className="truncate text-sm font-medium text-[var(--v1-text)]">
                        {entry.item.title}
                      </span>
                    </div>
                    <V1StatusBadge status={entry.item.status} messages={messages} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <ContentDetailDrawer
        open={drawerKey !== null && (drawerKey === "new" || activeItem !== null)}
        draftKey={drawerKey ? `cal:${drawerKey}` : null}
        item={activeItem}
        defaultPublishDate={createForDate}
        pillars={availablePillars}
        onClose={() => setDrawerKey(null)}
        onSaved={() => {
          setDrawerKey(null);
          invalidateWorkspaceCache("calendar:");
          invalidateWorkspaceCache("planner:");
          invalidateWorkspaceCache("summary:");
          void fetchRange(year, month, activeKinds, { silent: true });
        }}
        returnFocusToRef={returnFocusRef}
      />
    </div>
  );
}
