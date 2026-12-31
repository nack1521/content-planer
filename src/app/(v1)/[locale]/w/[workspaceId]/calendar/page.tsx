import type { Metadata } from "next";
import { CalendarWorkspaceClient } from "@/components/v1/calendar/CalendarWorkspaceClient";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import {
  getBangkokMonthBounds,
  getTodayBangkokDateOnly,
  listCalendarContentRange,
  listScopedPillars,
} from "@/lib/v1/dal";
import { getV1Messages, isV1Locale } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const messages = getV1Messages(isV1Locale(locale) ? locale : "th");
  return { title: messages.pages.calendarTitle };
}

export default async function V1CalendarPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ locale, workspaceId }, resolvedSearchParams] = await Promise.all([
    params,
    searchParams,
  ]);
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "calendar",
    moduleKey: "calendar",
    searchParams: resolvedSearchParams,
  });

  if (guard.kind === "module-disabled") {
    return (
      <V1ModuleDisabledCard
        locale={guard.locale}
        workspaceId={guard.workspaceId}
      />
    );
  }
  if (guard.kind === "error") {
    const messages = getV1Messages(guard.locale);
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.pages.calendarTitle}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const todayBangkok = getTodayBangkokDateOnly();
  const [year, month] = todayBangkok.split("-").map(Number);
  const bounds = getBangkokMonthBounds(year, month);

  const [items, pillars] = await Promise.all([
    listCalendarContentRange(guard.scope, {
      startDate: bounds.startDate,
      endDate: bounds.endDate,
      dateKinds: ["accepted", "shoot", "edit", "publish"],
    }),
    listScopedPillars(guard.scope),
  ]);

  return (
    <CalendarWorkspaceClient
      initialYear={year}
      initialMonth={month}
      todayBangkok={todayBangkok}
      initialItems={items}
      pillars={pillars}
    />
  );
}
