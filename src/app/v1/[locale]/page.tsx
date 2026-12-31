import { notFound, redirect } from "next/navigation";
import { buildRedirectQuerySuffix, isV1Locale } from "@/lib/v1/i18n";

export const dynamic = "force-dynamic";

export default async function LegacyV1LocaleRedirect({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ locale }, sp] = await Promise.all([params, searchParams]);
  if (!isV1Locale(locale)) {
    notFound();
  }
  redirect(`/${locale}${buildRedirectQuerySuffix(sp)}`);
}
