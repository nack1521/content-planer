import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

interface LegacyAcceptInviteRedirectProps {
  searchParams: Promise<{ token?: string | string[] }>;
}

// Scanner-safe GET redirect: never consumes invite token.
export default async function LegacyV1AcceptInviteRedirect({
  searchParams,
}: LegacyAcceptInviteRedirectProps) {
  const params = await searchParams;
  const rawToken = Array.isArray(params.token) ? params.token[0] : params.token;
  if (typeof rawToken === "string" && rawToken.trim()) {
    redirect(`/invites/accept?token=${encodeURIComponent(rawToken.trim())}`);
  }
  redirect("/invites/accept");
}
