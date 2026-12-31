import { notFound, redirect } from "next/navigation";
import { isV1Locale, type V1WorkspaceSection } from "@/lib/v1/i18n";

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

function buildQuerySuffix(
  raw: Record<string, string | string[] | undefined>
): string {
  const qs = new URLSearchParams();
  for (const [key, val] of Object.entries(raw)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        qs.append(key, item);
      }
    } else if (typeof val === "string") {
      qs.append(key, val);
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : "";
}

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
  const suffix = buildQuerySuffix(sp);
  redirect(
    `/${locale}/w/${encodeURIComponent(workspaceId)}/${section}${suffix}`
  );
}
