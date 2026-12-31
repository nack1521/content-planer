import type { Metadata } from "next";
import { Suspense } from "react";
import { PlannerShellClient } from "@/components/v1/planner/PlannerShellClient";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import {
  CONTENT_FORMATS,
  CONTENT_GOALS,
  CONTENT_PLANNER_SORT_ALLOWLIST,
  CONTENT_STATUSES,
  DalError,
  getScopedContentDetail,
  listContentItemsFiltered,
  listScopedPillars,
  listScopedSavedViews,
  listScopedTemplates,
  V1_PLATFORMS,
  type ContentItemDto,
  type ContentPillarDto,
  type SavedViewDto,
  type TemplateDto,
} from "@/lib/v1/dal";
import { getV1Messages, isV1Locale } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";
import { parseUiPageSize } from "@/lib/v1/ui/pagination";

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

function parsePlannerSearchParams(sp: RawSearchParams) {
  const rawView = pickSearchParam(sp, "view");
  const view: "table" | "card" | "kanban" =
    rawView === "card" || rawView === "kanban" || rawView === "table"
      ? rawView
      : "table";

  const qRaw = pickSearchParam(sp, "q")?.trim() ?? "";
  const q = qRaw.length > 0 ? qRaw.slice(0, 100) : "";

  const statusRaw = pickSearchParam(sp, "status")?.trim() ?? "";
  const status = (CONTENT_STATUSES as readonly string[]).includes(statusRaw)
    ? statusRaw
    : "";

  const platformRaw = pickSearchParam(sp, "platform")?.trim() ?? "";
  const platform = (V1_PLATFORMS as readonly string[]).includes(platformRaw)
    ? platformRaw
    : "";

  const pillarId = pickSearchParam(sp, "pillarId")?.trim() ?? "";

  const formatRaw = pickSearchParam(sp, "format")?.trim() ?? "";
  const format = (CONTENT_FORMATS as readonly string[]).includes(formatRaw)
    ? formatRaw
    : "";

  const goalRaw = pickSearchParam(sp, "goal")?.trim() ?? "";
  const goal = (CONTENT_GOALS as readonly string[]).includes(goalRaw)
    ? goalRaw
    : "";

  const archivedRaw = pickSearchParam(sp, "archived")?.trim() ?? "active";
  const archived: "active" | "archived" | "all" =
    archivedRaw === "archived" || archivedRaw === "all"
      ? archivedRaw
      : "active";

  const rawSort =
    pickSearchParam(sp, "sort")?.trim() ||
    pickSearchParam(sp, "sortField")?.trim() ||
    "";
  const rawDir =
    pickSearchParam(sp, "dir")?.trim() ||
    pickSearchParam(sp, "sortDirection")?.trim() ||
    "";

  let sortField = "created_at";
  let sortDirection: "asc" | "desc" = "desc";
  if (rawSort) {
    const [fPart, dPart] = rawSort.includes(":")
      ? rawSort.split(":", 2)
      : [rawSort, rawDir];
    if (
      fPart &&
      Object.prototype.hasOwnProperty.call(CONTENT_PLANNER_SORT_ALLOWLIST, fPart)
    ) {
      sortField = fPart;
    }
    const dirNorm = (dPart || rawDir || "").toLowerCase();
    if (dirNorm === "asc" || dirNorm === "desc") {
      sortDirection = dirNorm;
    }
  } else if (rawDir.toLowerCase() === "asc") {
    sortDirection = "asc";
  }

  const pageRaw = pickSearchParam(sp, "page")?.trim();
  const parsedPage = pageRaw ? Number(pageRaw) : 1;
  const page =
    Number.isInteger(parsedPage) && parsedPage >= 1 && parsedPage <= 10000
      ? parsedPage
      : 1;

  const limit = parseUiPageSize(pickSearchParam(sp, "limit"));

  const detail =
    pickSearchParam(sp, "detail")?.trim() ||
    pickSearchParam(sp, "item")?.trim() ||
    null;

  return {
    view,
    q,
    status,
    platform,
    pillarId,
    format,
    goal,
    archived,
    sortField,
    sortDirection,
    sortKey: `${sortField}:${sortDirection}`,
    page,
    limit,
    detail,
  };
}

export default async function V1PlannerPage({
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
  const parsed = parsePlannerSearchParams(resolvedSearchParams);

  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "planner",
    moduleKey: "planner",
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
        title={messages.planner.loadError}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  let items: ContentItemDto[] = [];
  let totalCount = 0;
  let page = parsed.page;
  let totalPages = 1;
  let pillars: ContentPillarDto[] = [];
  let savedViews: SavedViewDto[] = [];
  let templates: TemplateDto[] = [];
  let initialDeepLinkItem: ContentItemDto | null = null;
  let initialDetailNotFound = false;
  let loadError: { code: string; requestId: string } | null = null;

  try {
    const [listRes, pillarsRes, viewsRes, tplRes] = await Promise.all([
      listContentItemsFiltered(guard.scope, {
        search: parsed.q || undefined,
        status: parsed.status || undefined,
        platform: parsed.platform || undefined,
        pillarId: parsed.pillarId || undefined,
        format: parsed.format || undefined,
        goal: parsed.goal || undefined,
        archived: parsed.archived,
        sortField: parsed.sortField,
        sortDirection: parsed.sortDirection,
        page: parsed.page,
        limit: parsed.limit,
      }),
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

    if (parsed.detail && parsed.detail !== "new") {
      const inCurrentPage = items.find((i) => i.id === parsed.detail) ?? null;
      if (inCurrentPage) {
        initialDeepLinkItem = inCurrentPage;
      } else {
        try {
          const detailRes = await getScopedContentDetail(
            guard.scope,
            parsed.detail
          );
          initialDeepLinkItem = detailRes.item;
        } catch {
          // Missing or unauthorized/cross-tenant ID: fail closed without leaking tenant state.
          initialDeepLinkItem = null;
          initialDetailNotFound = true;
        }
      }
    }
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
        initialPageSize={parsed.limit}
        initialFilters={{
          view: parsed.view,
          q: parsed.q,
          status: parsed.status,
          platform: parsed.platform,
          pillarId: parsed.pillarId,
          format: parsed.format,
          goal: parsed.goal,
          archived: parsed.archived,
          sortKey: parsed.sortKey,
          detail: initialDetailNotFound ? null : parsed.detail,
        }}
        initialDeepLinkItem={initialDeepLinkItem}
        pillars={pillars}
        initialSavedViews={savedViews}
        initialTemplates={templates}
        loadError={loadError}
      />
    </Suspense>
  );
}
