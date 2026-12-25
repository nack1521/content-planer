import type { Metadata } from "next";
import { Suspense } from "react";
import { PlannerShellClient } from "@/components/v1/planner/PlannerShellClient";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import {
  DalError,
  listContentItemsFiltered,
  listScopedPillars,
  listScopedSavedViews,
  listScopedTemplates,
  type ContentItemDto,
  type ContentPillarDto,
  type SavedViewDto,
  type TemplateDto,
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
  return { title: messages.planner.title };
}

export default async function V1PlannerPage({
  params,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "planner",
    moduleKey: "planner",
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
        title={messages.planner.loadError}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  let items: ContentItemDto[] = [];
  let totalCount = 0;
  let page = 1;
  let totalPages = 1;
  let pillars: ContentPillarDto[] = [];
  let savedViews: SavedViewDto[] = [];
  let templates: TemplateDto[] = [];
  let loadError: { code: string; requestId: string } | null = null;

  try {
    const [listRes, pillarsRes, viewsRes, tplRes] = await Promise.all([
      listContentItemsFiltered(guard.scope, { limit: 25, page: 1 }),
      listScopedPillars(guard.scope),
      listScopedSavedViews(guard.scope, { moduleKey: "planner" }),
      listScopedTemplates(guard.scope, { moduleKey: "content" }),
    ]);
    items = listRes.items;
    totalCount = listRes.totalCount;
    page = listRes.page;
    totalPages = listRes.totalPages;
    pillars = pillarsRes;
    savedViews = viewsRes;
    templates = tplRes;
  } catch (error) {
    if (error instanceof DalError) {
      loadError = { code: error.code, requestId: error.requestId };
    } else {
      loadError = {
        code: "SERVICE_UNAVAILABLE",
        requestId: guard.scope.requestId,
      };
    }
  }

  return (
    <Suspense fallback={null}>
      <PlannerShellClient
        initialItems={items}
        initialTotalCount={totalCount}
        initialPage={page}
        initialTotalPages={totalPages}
        pillars={pillars}
        initialSavedViews={savedViews}
        initialTemplates={templates}
        loadError={loadError}
      />
    </Suspense>
  );
}
