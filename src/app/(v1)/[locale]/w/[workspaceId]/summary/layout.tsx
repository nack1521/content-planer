import { notFound } from "next/navigation";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export default async function SummarySectionLayout({
  params,
  children,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
  children: React.ReactNode;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "summary",
    moduleKey: "summary",
  });
  if (guard.kind === "module-disabled") {
    notFound();
  }
  return children;
}
