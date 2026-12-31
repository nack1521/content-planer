import { redirect } from "next/navigation";
import { buildRedirectQuerySuffix } from "@/lib/v1/i18n";

export const dynamic = "force-dynamic";

export default async function LegacyV1PlaygroundRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  redirect(`/playground${buildRedirectQuerySuffix(sp)}`);
}
