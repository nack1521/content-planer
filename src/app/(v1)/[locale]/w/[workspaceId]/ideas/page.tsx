import type { Metadata } from "next";
import { Suspense } from "react";
import { IdeasWorkspaceClient } from "@/components/v1/ideas/IdeasWorkspaceClient";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import {
  listContentItemsFiltered,
  listScopedPillars,
  listScopedReferenceAccounts,
} from "@/lib/v1/dal";
import { getV1Messages, isV1Locale } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";
import { parseUiPageSize } from "@/lib/v1/ui/pagination";

export const dynamic = "force-dynamic";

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

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const messages = getV1Messages(isV1Locale(locale) ? locale : "th");
  return { title: messages.pages.ideasTitle };
}

export default async function V1IdeasPage({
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
  const rawTab = pickSearchParam(resolvedSearchParams, "tab")?.trim();
  const initialTab: "ideas" | "references" =
    rawTab === "references" ? "references" : "ideas";
  const pageRaw = pickSearchParam(resolvedSearchParams, "page")?.trim();
  const parsedPage = pageRaw ? Number(pageRaw) : 1;
  const page =
    Number.isInteger(parsedPage) && parsedPage >= 1 && parsedPage <= 10000
      ? parsedPage
      : 1;
  const limit = parseUiPageSize(pickSearchParam(resolvedSearchParams, "limit"));

  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "ideas",
    moduleKey: "ideas",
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
        title={messages.pages.ideasTitle}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  const messages = getV1Messages(guard.locale);

  // KOL does not access general team idea bank or reference accounts (§2 / SEC05).
  if (guard.scope.role === "kol") {
    return (
      <div className="space-y-5" data-v1-page="ideas">
        <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
          {messages.pages.ideasTitle}
        </h1>
        <section className="max-w-2xl rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-6 shadow-[var(--v1-shadow-card)]">
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.pages.ideasKolRestricted}
          </p>
        </section>
      </div>
    );
  }

  const [ideasRes, refsRes, pillars] = await Promise.all([
    listContentItemsFiltered(guard.scope, {
      unscheduledOnly: true,
      page: initialTab === "ideas" ? page : 1,
      limit,
    }),
    listScopedReferenceAccounts(guard.scope, {
      page: initialTab === "references" ? page : 1,
      limit,
    }),
    listScopedPillars(guard.scope),
  ]);

  return (
    <Suspense fallback={null}>
      <IdeasWorkspaceClient
        initialTab={initialTab}
        initialIdeas={ideasRes.items}
        initialIdeasTotalCount={ideasRes.totalCount}
        initialIdeasPage={ideasRes.page}
        initialIdeasTotalPages={ideasRes.totalPages}
        initialReferences={refsRes.items}
        initialReferencesTotalCount={refsRes.totalCount}
        initialReferencesPage={refsRes.page}
        initialReferencesTotalPages={refsRes.totalPages}
        initialPageSize={limit}
        pillars={pillars}
      />
    </Suspense>
  );
}
