import { notFound } from "next/navigation";
import { isV1Locale } from "@/lib/v1/i18n";
import { redirectToDefaultWorkspace } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

export default async function V1LocaleRootPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!isV1Locale(locale)) {
    notFound();
  }
  await redirectToDefaultWorkspace(locale);
}
