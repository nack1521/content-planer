import { notFound } from "next/navigation";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export default async function ExpensesSectionLayout({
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
    section: "expenses",
    moduleKey: "expenses",
    kvFlagKey: "expenses",
  });
  if (guard.kind === "module-disabled") {
    notFound();
  }
  return children;
}
