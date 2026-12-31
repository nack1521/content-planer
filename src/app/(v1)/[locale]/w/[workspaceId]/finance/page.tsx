import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { FinanceWorkspaceClient } from "@/components/v1/finance/FinanceWorkspaceClient";
import { V1PageErrorCard } from "@/components/v1/ui/ModuleStateCard";
import {
  DalError,
  DEFAULT_PAGE_SIZE,
  DERIVED_FINANCE_STATUSES,
  FINANCE_SORT_ALLOWLIST,
  getScopedFinanceDetail,
  getScopedWorkspaceFinanceSummary,
  getWorkspaceStorageQuota,
  isValidDateOnly,
  listScopedContentItems,
  listScopedFinances,
  listScopedStakeholders,
  listScopedTransactions,
  type ContentItemDto,
  type FinanceDetailDto,
  type FinanceItemDto,
  type StakeholderDto,
  type TransactionListResult,
  type WorkspaceFinanceSummaryDto,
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
  return { title: messages.finance.title };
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

function parseFinanceSearchParams(sp: RawSearchParams) {
  const rawTab = pickSearchParam(sp, "tab")?.trim();
  const tab: "bills" | "transactions" | "documents" =
    rawTab === "transactions"
      ? "transactions"
      : rawTab === "documents"
        ? "documents"
        : "bills";

  const rawView = pickSearchParam(sp, "view");
  const hasExplicitView = rawView === "table" || rawView === "card";
  const view: "table" | "card" = rawView === "card" ? "card" : "table";

  const qRaw = pickSearchParam(sp, "q")?.trim() ?? "";
  const q = qRaw.length > 0 ? qRaw.slice(0, 100) : "";

  const statusRaw = pickSearchParam(sp, "status")?.trim() ?? "";
  const status = (DERIVED_FINANCE_STATUSES as readonly string[]).includes(
    statusRaw
  )
    ? statusRaw
    : "";

  const dueFromRaw = pickSearchParam(sp, "dueFrom")?.trim() ?? "";
  const dueFrom = isValidDateOnly(dueFromRaw) ? dueFromRaw : "";

  const dueToRaw = pickSearchParam(sp, "dueTo")?.trim() ?? "";
  const dueTo = isValidDateOnly(dueToRaw) ? dueToRaw : "";

  const receivedFromRaw = pickSearchParam(sp, "receivedFrom")?.trim() ?? "";
  const receivedFrom = isValidDateOnly(receivedFromRaw) ? receivedFromRaw : "";

  const receivedToRaw = pickSearchParam(sp, "receivedTo")?.trim() ?? "";
  const receivedTo = isValidDateOnly(receivedToRaw) ? receivedToRaw : "";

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

  let sortField = "due_date";
  let sortDirection: "asc" | "desc" = "asc";
  if (rawSort) {
    const [fPart, dPart] = rawSort.includes(":")
      ? rawSort.split(":", 2)
      : [rawSort, rawDir];
    if (
      fPart &&
      Object.prototype.hasOwnProperty.call(FINANCE_SORT_ALLOWLIST, fPart)
    ) {
      sortField = fPart;
    }
    const dirNorm = (dPart || rawDir || "").toLowerCase();
    if (dirNorm === "asc" || dirNorm === "desc") {
      sortDirection = dirNorm;
    }
  } else if (rawDir.toLowerCase() === "desc") {
    sortDirection = "desc";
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
    tab,
    view,
    hasExplicitView,
    q,
    status,
    dueFrom,
    dueTo,
    receivedFrom,
    receivedTo,
    archived,
    sortField,
    sortDirection,
    sortKey: `${sortField}:${sortDirection}`,
    page,
    limit,
    detail,
  };
}

const EMPTY_TRANSACTIONS: TransactionListResult = {
  items: [],
  total: 0,
  page: 1,
  pageSize: DEFAULT_PAGE_SIZE,
  totalPages: 1,
  summary: {
    totalInflowSatang: 0,
    totalOutflowSatang: 0,
    netCashflowSatang: 0,
    byStakeholder: [],
  },
};

const EMPTY_SUMMARY: WorkspaceFinanceSummaryDto = {
  totalGrossSatang: 0,
  totalWithholdingSatang: 0,
  totalExpectedNetSatang: 0,
  totalReceivedSatang: 0,
  totalOutstandingSatang: 0,
  contentLinkedApprovedExpensesSatang: 0,
  contentLinkedPaidExpensesSatang: 0,
  unlinkedApprovedExpensesSatang: 0,
  unlinkedPaidExpensesSatang: 0,
  workspaceApprovedExpensesSatang: 0,
  workspacePaidExpensesSatang: 0,
  workspaceNetAfterApprovedExpensesSatang: 0,
};

export default async function V1FinancePage({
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
  const parsed = parseFinanceSearchParams(resolvedSearchParams);

  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "finance",
    moduleKey: "finance",
    kvFlagKey: "finance",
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
        title={messages.finance.loadError}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const { scope } = guard;
  const messages = getV1Messages(guard.locale);

  // KOL and Viewer cannot access workspace finance records; render notice without querying DAL.
  if (scope.role === "kol" || scope.role === "viewer") {
    return (
      <div
        className="space-y-5"
        data-v1-page="finance"
        data-v1-restricted="true"
      >
        <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
          {messages.finance.title}
        </h1>
        <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.pages.financeRestricted}
          </p>
        </section>
      </div>
    );
  }

  let items: FinanceItemDto[] = [];
  let totalCount = 0;
  let page = parsed.page;
  let totalPages = 1;
  let summary: WorkspaceFinanceSummaryDto = EMPTY_SUMMARY;
  let quota = { usedBytes: 0, limitBytes: 100 * 1024 * 1024 };
  let contentOptions: Array<{ id: string; code: string; title: string }> = [];
  let stakeholders: StakeholderDto[] = [];
  let transactionsData: TransactionListResult = EMPTY_TRANSACTIONS;
  let initialDeepLinkDetail: FinanceDetailDto | null = null;
  let initialDetailNotFound = false;
  let loadError: { code: string; requestId: string } | null = null;

  try {
    const [
      listRes,
      summaryRes,
      quotaRes,
      contentRes,
      stakeholdersRes,
      txRes,
    ] = await Promise.all([
      listScopedFinances(scope, {
        search: parsed.q || undefined,
        status: parsed.status || undefined,
        dueFrom: parsed.dueFrom || undefined,
        dueTo: parsed.dueTo || undefined,
        receivedFrom: parsed.receivedFrom || undefined,
        receivedTo: parsed.receivedTo || undefined,
        archived: parsed.archived,
        sortField: parsed.sortField,
        sortDirection: parsed.sortDirection,
        page: parsed.tab === "bills" ? parsed.page : 1,
        limit: parsed.tab === "bills" ? parsed.limit : DEFAULT_PAGE_SIZE,
      }),
      getScopedWorkspaceFinanceSummary(scope),
      getWorkspaceStorageQuota(scope),
      listScopedContentItems(scope, { limit: 100 }).catch(() => ({
        items: [] as ContentItemDto[],
      })),
      listScopedStakeholders(scope, { includeArchived: false }).catch(
        () => [] as StakeholderDto[]
      ),
      listScopedTransactions(scope, {
        page: parsed.tab === "transactions" ? parsed.page : 1,
        limit: parsed.tab === "transactions" ? parsed.limit : DEFAULT_PAGE_SIZE,
      }).catch(() => EMPTY_TRANSACTIONS),
    ]);

    items = listRes.items;
    totalCount = listRes.total;
    page = listRes.page;
    totalPages = Math.max(1, Math.ceil(listRes.total / listRes.limit));
    summary = summaryRes;
    quota = quotaRes;
    stakeholders = stakeholdersRes;
    transactionsData = txRes;
    contentOptions = contentRes.items.map((c) => ({
      id: c.id,
      code: c.code,
      title: c.title,
    }));

    if (parsed.detail && parsed.detail !== "new") {
      try {
        initialDeepLinkDetail = await getScopedFinanceDetail(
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
      <FinanceWorkspaceClient
        initialItems={items}
        initialTotalCount={totalCount}
        initialPage={page}
        initialTotalPages={totalPages}
        initialPageSize={parsed.limit}
        initialSummary={summary}
        initialQuota={quota}
        contentOptions={contentOptions}
        initialTab={parsed.tab}
        initialStakeholders={stakeholders}
        initialTransactionsData={transactionsData}
        initialFilters={{
          view: parsed.view,
          hasExplicitView: parsed.hasExplicitView,
          q: parsed.q,
          status: parsed.status,
          dueFrom: parsed.dueFrom,
          dueTo: parsed.dueTo,
          receivedFrom: parsed.receivedFrom,
          receivedTo: parsed.receivedTo,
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
