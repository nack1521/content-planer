"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ContentDetailDrawer } from "@/components/v1/planner/ContentDetailDrawer";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { V1StatusBadge } from "@/components/v1/ui/StatusBadge";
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

export function CalendarWorkspaceClient({
  initialYear,
  initialMonth,
  todayBangkok,
  initialItems,
  pillars,
}: CalendarWorkspaceClientProps) {
  const { locale, messages, workspace, role } = useV1Shell();
  const canCreate =
    role === "owner" || role === "manager" || role === "secretary";

  const [year, setYear] = useState(initialYear);
  const [month, setMonth] = useState(initialMonth);
  const [items, setItems] = useState<ContentItemDto[]>(initialItems);
  const [selectedDay, setSelectedDay] = useState<string>(todayBangkok);
  const [loading, setLoading] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [drawerKey, setDrawerKey] = useState<string | null>(null);
  const [createForDate, setCreateForDate] = useState<string | undefined>(
    undefined
  );

  const returnFocusRef = useRef<HTMLElement | null>(null);
  const didMountRef = useRef(false);

  const bounds = useMemo(
    () => getBangkokMonthBounds(year, month),
    [year, month]
  );

  const fetchRange = useCallback(
    async (y: number, m: number) => {
      const b = getBangkokMonthBounds(y, m);
      setLoading(true);
      setErrorBanner(null);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/calendar?startDate=${b.startDate}&endDate=${b.endDate}`,
          { method: "GET", cache: "no-store", credentials: "same-origin" }
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: ContentItemDto[];
        } | null;
        if (res.ok && data?.ok) {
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
    [workspace.id, messages.app.genericError]
  );

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    void fetchRange(year, month);
  }, [year, month, fetchRange]);

  const itemsByDate = useMemo(() => {
    const map = new Map<string, ContentItemDto[]>();
    for (const item of items) {
      if (!item.publishDate) continue;
      const list = map.get(item.publishDate) ?? [];
      list.push(item);
      map.set(item.publishDate, list);
    }
    return map;
  }, [items]);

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
  const selectedDayItems = itemsByDate.get(selectedDay) ?? [];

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

      {errorBanner && (
        <p
          role="alert"
          className="rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
        >
          {errorBanner}
        </p>
      )}

      {loading && (
        <p className="text-sm text-[var(--v1-text-muted)]">
          {messages.app.loading}
        </p>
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
            const cellItems = cell.date ? itemsByDate.get(cell.date) ?? [] : [];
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
                      {cellItems.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          data-v1-calendar-item={item.id}
                          onClick={(e) => {
                            returnFocusRef.current = e.currentTarget;
                            setCreateForDate(undefined);
                            setDrawerKey(item.id);
                          }}
                          className="block w-full truncate rounded-[6px] border border-[var(--v1-border)] bg-[var(--v1-surface)] px-2 py-1 text-left text-xs font-medium text-[var(--v1-text)] hover:bg-[var(--v1-active-pill)]"
                        >
                          {item.title}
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
              const count = (itemsByDate.get(cell.date) ?? []).length;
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
          {selectedDayItems.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--v1-text-muted)]">
              {messages.calendar.dayEmpty}
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {selectedDayItems.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={(e) => {
                      returnFocusRef.current = e.currentTarget;
                      setCreateForDate(undefined);
                      setDrawerKey(item.id);
                    }}
                    className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 py-2 text-left"
                  >
                    <span className="truncate text-sm font-medium text-[var(--v1-text)]">
                      {item.title}
                    </span>
                    <V1StatusBadge status={item.status} messages={messages} />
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
        pillars={pillars}
        onClose={() => setDrawerKey(null)}
        onSaved={() => {
          setDrawerKey(null);
          void fetchRange(year, month);
        }}
        returnFocusToRef={returnFocusRef}
      />
    </div>
  );
}
