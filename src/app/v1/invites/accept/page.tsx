import { redirect } from "next/navigation";
import { buildRedirectQuerySuffix } from "@/lib/v1/i18n";

export const dynamic = "force-dynamic";

// Scanner-safe GET redirect: never consumes invite token.
export default async function LegacyV1AcceptInviteRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  redirect(`/invites/accept${buildRedirectQuerySuffix(sp)}`);
}
