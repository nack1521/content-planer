import { notFound, redirect } from "next/navigation";
import {
  buildRedirectQuerySuffix,
  isV1Locale,
  type V1WorkspaceSection,
} from "@/lib/v1/i18n";

export const dynamic = "force-dynamic";

const ALLOWED_SECTIONS = new Set<V1WorkspaceSection>([
  "planner",
  "summary",
  "tasks",
  "calendar",
  "ideas",
  "jobs",
  "items",
  "expenses",
  "finance",
  "playground",
  "settings",
]);

export default async function LegacyV1WorkspaceSectionRedirect({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspaceId: string; section: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ locale, workspaceId, section }, sp] = await Promise.all([
    params,
    searchParams,
  ]);
  if (
    !isV1Locale(locale) ||
    !ALLOWED_SECTIONS.has(section as V1WorkspaceSection)
  ) {
    notFound();
  }
  const suffix = buildRedirectQuerySuffix(sp);
  redirect(
    `/${locale}/w/${encodeURIComponent(workspaceId)}/${section}${suffix}`
  );
}
