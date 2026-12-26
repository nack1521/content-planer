import type { Metadata } from "next";
import { Suspense } from "react";
import { SummaryDashboardClient } from "@/components/v1/summary/SummaryDashboardClient";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import {
  DalError,
  getScopedDashboard,
  isValidDateOnly,
  type ScopedDashboardDto,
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
  return { title: messages.summary.title };
}

type RawSearchParams = Record<string, string | string[] | undefined>;

function pickSearchParam(
  sp: RawSearchParams,
  key: string
): string | undefined {
  const raw = sp[key];
  if (Array.isArray(raw)) {
    return typeof raw[0] === "string" ? raw[0] : undefined;
  }
  return typeof raw === "string" ? raw : undefined;
}

export default async function V1SummaryPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
  searchParams: Promise<RawSearchParams>;
}) {
  const [{ locale, workspaceId }, resolvedSearchParams] = await Promise.all([
    params,
    searchParams,
  ]);

  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "summary",
    moduleKey: "summary",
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
        title={messages.summary.loadError}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const rawFrom = pickSearchParam(resolvedSearchParams, "from")?.trim() ?? "";
  const rawTo = pickSearchParam(resolvedSearchParams, "to")?.trim() ?? "";
  const validFrom = isValidDateOnly(rawFrom) ? rawFrom : null;
  const validTo = isValidDateOnly(rawTo) ? rawTo : null;
  const safeRange =
    validFrom && validTo && validFrom <= validTo
      ? { from: validFrom, to: validTo }
      : {};

  let dashboard: ScopedDashboardDto | null = null;
  try {
    dashboard = await getScopedDashboard(guard.scope, safeRange);
  } catch (error) {
    const messages = getV1Messages(guard.locale);
    if (error instanceof DalError) {
      if (error.code === "MODULE_DISABLED") {
        return (
          <V1ModuleDisabledCard
            locale={guard.locale}
            workspaceId={guard.scope.workspaceId}
          />
        );
      }
      return (
        <V1PageErrorCard
          locale={guard.locale}
          title={messages.summary.loadError}
          code={error.code}
          requestId={error.requestId}
        />
      );
    }
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.summary.loadError}
        code="SERVICE_UNAVAILABLE"
        requestId={guard.scope.requestId}
      />
    );
  }

  return (
    <Suspense fallback={null}>
      <SummaryDashboardClient initialDashboard={dashboard} />
    </Suspense>
  );
}
