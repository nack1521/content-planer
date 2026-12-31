import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

interface LegacyLoginRedirectProps {
  searchParams: Promise<{
    next?: string | string[];
    error?: string | string[];
  }>;
}

export default async function LegacyV1LoginRedirect({
  searchParams,
}: LegacyLoginRedirectProps) {
  const params = await searchParams;
  const qs = new URLSearchParams();
  const nextVal = Array.isArray(params.next) ? params.next[0] : params.next;
  const errorVal = Array.isArray(params.error) ? params.error[0] : params.error;
  if (typeof nextVal === "string" && nextVal.trim()) {
    qs.set("next", nextVal.trim());
  }
  if (typeof errorVal === "string" && errorVal.trim()) {
    qs.set("error", errorVal.trim());
  }
  const suffix = qs.toString();
  redirect(suffix ? `/login?${suffix}` : "/login");
}
