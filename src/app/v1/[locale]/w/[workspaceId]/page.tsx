import { redirect } from "next/navigation";
import { buildWorkspacePath } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

export default async function V1WorkspaceRootPage({
  params,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "planner",
  });

  if (guard.kind === "ok") {
    redirect(buildWorkspacePath(guard.locale, guard.scope.workspaceId, "planner"));
  }
  redirect(`/v1/login?next=${encodeURIComponent("/v1")}`);
}
