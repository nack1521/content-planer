import { redirect } from "next/navigation";
import { buildWorkspacePath } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

export default async function V1WorkspaceRootPage({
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
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "planner",
    searchParams: sp,
  });

  if (guard.kind === "ok") {
    redirect(buildWorkspacePath(guard.locale, guard.scope.workspaceId, "planner"));
  }
  redirect(`/login?next=${encodeURIComponent("/")}`);
}
