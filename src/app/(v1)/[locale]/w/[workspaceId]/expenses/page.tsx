import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ExpensesWorkspaceClient } from "@/components/v1/expenses/ExpensesWorkspaceClient";
import { V1PageErrorCard } from "@/components/v1/ui/ModuleStateCard";
import {
  DalError,
  EXPENSE_CATEGORIES,
  EXPENSE_SORT_ALLOWLIST,
  EXPENSE_STATUSES,
  getScopedApprovalSlots,
  getScopedExpenseDetail,
  getWorkspaceStorageQuota,
  listScopedContentItems,
  listScopedExpenses,
  listScopedStakeholders,
  type ApprovalSlotDto,
  type ContentItemDto,
  type EligibleApproverDto,
  type ExpenseDetailDto,
  type ExpenseDto,
  type StakeholderDto,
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
  return { title: messages.expenses.title };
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

function parseExpensesSearchParams(sp: RawSearchParams) {
  const rawView = pickSearchParam(sp, "view");
  const hasExplicitView = rawView === "table" || rawView === "card";
  const view: "table" | "card" = rawView === "card" ? "card" : "table";

  const qRaw = pickSearchParam(sp, "q")?.trim() ?? "";
  const q = qRaw.length > 0 ? qRaw.slice(0, 100) : "";

  const statusRaw = pickSearchParam(sp, "status")?.trim() ?? "";
  const status = (EXPENSE_STATUSES as readonly string[]).includes(statusRaw)
    ? statusRaw
    : "";

  const categoryRaw = pickSearchParam(sp, "category")?.trim() ?? "";
  const category = (EXPENSE_CATEGORIES as readonly string[]).includes(
    categoryRaw
  )
    ? categoryRaw
    : "";

  const payerStakeholderId =
    pickSearchParam(sp, "payerStakeholderId")?.trim() ?? "";

  const pendingRaw = pickSearchParam(sp, "pendingMyApproval")?.trim() ?? "";
  const pendingMyApproval = pendingRaw === "1" || pendingRaw === "true";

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
      Object.prototype.hasOwnProperty.call(EXPENSE_SORT_ALLOWLIST, fPart)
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
    hasExplicitView,
    q,
    status,
    category,
    payerStakeholderId,
    pendingMyApproval,
    archived,
    sortField,
    sortDirection,
    sortKey: `${sortField}:${sortDirection}`,
    page,
    limit,
    detail,
  };
}

export default async function V1ExpensesPage({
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
  const parsed = parseExpensesSearchParams(resolvedSearchParams);

  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "expenses",
    moduleKey: "expenses",
    kvFlagKey: "expenses",
    searchParams: resolvedSearchParams,
  });

  if (guard.kind === "module-disabled") {
    notFound();
  }
  if (guard.kind === "error") {
    const messages = getV1Messages(guard.locale);
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.expenses.loadError}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const { scope } = guard;
  const messages = getV1Messages(guard.locale);

  // KOL and Viewer cannot access team expenses; render localized notice without querying financial DAL.
  if (scope.role === "kol" || scope.role === "viewer") {
    return (
      <div
        className="space-y-5"
        data-v1-page="expenses"
        data-v1-restricted="true"
      >
        <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
          {messages.expenses.title}
        </h1>
        <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.pages.expensesRestricted}
          </p>
        </section>
      </div>
    );
  }

  let items: ExpenseDto[] = [];
  let totalCount = 0;
  let page = parsed.page;
  let totalPages = 1;
  let slots: ApprovalSlotDto[] = [];
  let eligibleMembers: EligibleApproverDto[] = [];
  let slotsConfigured = false;
  let quota = { usedBytes: 0, limitBytes: 100 * 1024 * 1024 };
  let contentOptions: Array<{ id: string; code: string; title: string }> = [];
  let stakeholders: StakeholderDto[] = [];
  let initialDeepLinkDetail: ExpenseDetailDto | null = null;
  let initialDetailNotFound = false;
  let loadError: { code: string; requestId: string } | null = null;

  try {
    const [listRes, slotsRes, quotaRes, contentRes, stakeholdersRes] =
      await Promise.all([
        listScopedExpenses(scope, {
          search: parsed.q || undefined,
          status: parsed.status || undefined,
          category: parsed.category || undefined,
          payerStakeholderId: parsed.payerStakeholderId || undefined,
          pendingMyApproval: parsed.pendingMyApproval,
          archived: parsed.archived,
          sortField: parsed.sortField,
          sortDirection: parsed.sortDirection,
          page: parsed.page,
          limit: parsed.limit,
        }),
        getScopedApprovalSlots(scope),
        getWorkspaceStorageQuota(scope),
        listScopedContentItems(scope, { limit: 100 }).catch(() => ({
          items: [] as ContentItemDto[],
        })),
        listScopedStakeholders(scope, { includeArchived: false }).catch(
          () => [] as StakeholderDto[]
        ),
      ]);

    items = listRes.items;
    totalCount = listRes.total;
    page = listRes.page;
    totalPages = Math.max(1, Math.ceil(listRes.total / listRes.limit));
    slots = slotsRes.slots;
    eligibleMembers = slotsRes.eligibleMembers;
    slotsConfigured = slotsRes.configured;
    quota = quotaRes;
    stakeholders = stakeholdersRes;
    contentOptions = contentRes.items.map((c) => ({
      id: c.id,
      code: c.code,
      title: c.title,
    }));

    if (parsed.detail && parsed.detail !== "new") {
      try {
        initialDeepLinkDetail = await getScopedExpenseDetail(
          scope,
          parsed.detail
        );
      } catch {
        initialDeepLinkDetail = null;
        initialDetailNotFound = true;
      }
    }
  } catch (error) {
    if (error instanceof DalError) {
      if (error.code === "MODULE_DISABLED") {
        notFound();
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
      <ExpensesWorkspaceClient
        initialItems={items}
        initialTotalCount={totalCount}
        initialPage={page}
        initialTotalPages={totalPages}
        initialPageSize={parsed.limit}
        initialSlots={slots}
        eligibleMembers={eligibleMembers}
        initialSlotsConfigured={slotsConfigured}
        initialQuota={quota}
        contentOptions={contentOptions}
        initialStakeholders={stakeholders}
        initialFilters={{
          view: parsed.view,
          hasExplicitView: parsed.hasExplicitView,
          q: parsed.q,
          status: parsed.status,
          category: parsed.category,
          payerStakeholderId: parsed.payerStakeholderId,
          pendingMyApproval: parsed.pendingMyApproval,
          archived: parsed.archived,
          sortKey: parsed.sortKey,
          detail: initialDetailNotFound ? null : parsed.detail,
        }}
        initialDeepLinkDetail={initialDeepLinkDetail}
        loadError={loadError}
      />
    </Suspense>
  );
}
