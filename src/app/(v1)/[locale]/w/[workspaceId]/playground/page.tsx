import PlaygroundClient from "@/components/v1/playground/PlaygroundClient";
import { V1PageErrorCard } from "@/components/v1/ui/ModuleStateCard";
import { getV1Messages } from "@/lib/v1/i18n";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

export default async function PlaygroundPage({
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
    section: "playground",
    searchParams: sp,
  });
  if (guard.kind !== "ok") {
    const messages = getV1Messages(guard.locale);
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.app.brand}
        code={guard.kind === "error" ? guard.code : "MODULE_DISABLED"}
        requestId={guard.kind === "error" ? guard.requestId : "-"}
      />
    );
  }
  return <PlaygroundClient />;
}
