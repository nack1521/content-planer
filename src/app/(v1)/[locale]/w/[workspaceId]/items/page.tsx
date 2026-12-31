import type { Metadata } from "next";
import { Suspense } from "react";
import { ItemsWorkspaceClient } from "@/components/v1/items/ItemsWorkspaceClient";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import {
  DalError,
  getScopedItemDetail,
  getWorkspaceStorageQuota,
  ITEM_LIST_SORT_ALLOWLIST,
  ITEM_STATUSES,
  listScopedItemsFiltered,
  listWorkspaceMembersAndInvites,
  type ScopedItemDto,
  type WorkspaceMemberItemDto,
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
  return { title: messages.items.title };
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

function parseItemsSearchParams(sp: RawSearchParams) {
  const rawView = pickSearchParam(sp, "view");
  const view: "table" | "card" = rawView === "card" ? "card" : "table";

  const qRaw = pickSearchParam(sp, "q")?.trim() ?? "";
  const q = qRaw.length > 0 ? qRaw.slice(0, 100) : "";

  const statusRaw = pickSearchParam(sp, "status")?.trim() ?? "";
  const status = (ITEM_STATUSES as readonly string[]).includes(statusRaw)
    ? statusRaw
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
      Object.prototype.hasOwnProperty.call(ITEM_LIST_SORT_ALLOWLIST, fPart)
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

  const detail = pickSearchParam(sp, "detail")?.trim() || null;

  return {
    view,
    q,
    status,
    archived,
    sortField,
    sortDirection,
    sortKey: `${sortField}:${sortDirection}`,
    page,
    limit,
    detail,
  };
}

export default async function V1ItemsPage({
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
  const parsed = parseItemsSearchParams(resolvedSearchParams);

  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "items",
    moduleKey: "items",
    kvFlagKey: "items",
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
        title={messages.items.loadError}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const { scope } = guard;
  const canWrite =
    scope.role === "owner" ||
    scope.role === "manager" ||
    scope.role === "secretary";

  let items: ScopedItemDto[] = [];
  let totalCount = 0;
  let page = parsed.page;
  let totalPages = 1;
  let quota = { usedBytes: 0, limitBytes: 100 * 1024 * 1024 };
  let members: WorkspaceMemberItemDto[] = [];
  let initialDeepLinkItem: ScopedItemDto | null = null;
  let initialDetailNotFound = false;
  let loadError: { code: string; requestId: string } | null = null;

  try {
    const [listRes, quotaRes, memberRes] = await Promise.all([
      listScopedItemsFiltered(scope, {
        search: parsed.q || undefined,
        status: parsed.status || undefined,
        archived: parsed.archived,
        sortField: parsed.sortField,
        sortDirection: parsed.sortDirection,
        page: parsed.page,
        limit: parsed.limit,
      }),
      getWorkspaceStorageQuota(scope),
      canWrite
        ? listWorkspaceMembersAndInvites(scope).catch(() => ({
            members: [] as WorkspaceMemberItemDto[],
            invites: [],
          }))
        : Promise.resolve({
            members: [] as WorkspaceMemberItemDto[],
            invites: [],
          }),
    ]);

    items = listRes.items;
    totalCount = listRes.totalCount;
    page = listRes.page;
    totalPages = listRes.totalPages;
    quota = quotaRes;
    members = memberRes.members;

    if (parsed.detail && parsed.detail !== "new") {
      const existing = items.find((i) => i.id === parsed.detail) ?? null;
      if (existing) {
        initialDeepLinkItem = existing;
      } else {
        try {
          initialDeepLinkItem = await getScopedItemDetail(scope, parsed.detail);
        } catch {
          initialDeepLinkItem = null;
          initialDetailNotFound = true;
        }
      }
    }
  } catch (error) {
    if (error instanceof DalError) {
      if (error.code === "MODULE_DISABLED") {
        return (
          <V1ModuleDisabledCard
            locale={guard.locale}
            workspaceId={scope.workspaceId}
          />
        );
      }
      loadError = { code: error.code, requestId: error.requestId };
    } else {
      loadError = {
        code: "SERVICE_UNAVAILABLE",
        requestId: scope.requestId,
      };
    }
  }

  return (
    <Suspense fallback={null}>
      <ItemsWorkspaceClient
        initialItems={items}
        initialTotalCount={totalCount}
        initialPage={page}
        initialTotalPages={totalPages}
        initialPageSize={parsed.limit}
        initialQuota={quota}
        initialFilters={{
          view: parsed.view,
          q: parsed.q,
          status: parsed.status,
          archived: parsed.archived,
          sortKey: parsed.sortKey,
          detail: initialDetailNotFound ? null : parsed.detail,
        }}
        initialDeepLinkItem={initialDeepLinkItem}
        members={members}
        loadError={loadError}
      />
    </Suspense>
  );
}
