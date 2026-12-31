import { notFound, redirect } from "next/navigation";
import { isV1Locale } from "@/lib/v1/i18n";

export const dynamic = "force-dynamic";

export default async function LegacyV1LocaleRedirect({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!isV1Locale(locale)) {
    notFound();
  }
  redirect(`/${locale}`);
}
