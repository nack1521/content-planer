import { notFound, redirect } from "next/navigation";
import { buildRedirectQuerySuffix, isV1Locale } from "@/lib/v1/i18n";

export const dynamic = "force-dynamic";

export default async function LegacyV1WorkspaceRootRedirect({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ locale, workspaceId }, sp] = await Promise.all([
    params,
    searchParams,
  ]);
  if (!isV1Locale(locale)) {
    notFound();
  }
  const suffix = buildRedirectQuerySuffix(sp);
  redirect(`/${locale}/w/${encodeURIComponent(workspaceId)}/planner${suffix}`);
}
