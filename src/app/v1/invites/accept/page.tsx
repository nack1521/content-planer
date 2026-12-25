import { AcceptInviteConfirmClient } from "@/app/v1/invites/accept/AcceptInviteConfirmClient";

export const dynamic = "force-dynamic";

interface AcceptInvitePageProps {
  searchParams: Promise<{ token?: string | string[] }>;
}

export default async function AcceptInvitePage({
  searchParams,
}: AcceptInvitePageProps) {
  const params = await searchParams;
  const rawToken = Array.isArray(params.token) ? params.token[0] : params.token;
  const hasToken = typeof rawToken === "string" && rawToken.trim().length > 0;

  // Scanner-safe GET page: never mutates D1 or consumes the invite token on GET.
  return (
    <main
      className="mx-auto max-w-lg px-6 py-12"
      data-v1-page="accept-invite"
      data-v1-has-token={hasToken ? "true" : "false"}
    >
      <section className="rounded-2xl border border-[#D8DEE8] bg-white p-6 shadow-sm">
        <p className="text-xs font-semibold uppercase tracking-wide text-[#526174]">
          Content Planner · Workspace Invitation
        </p>
        <h1 className="mt-1 text-2xl font-semibold text-[#17212F]">
          ตอบรับคำเชิญเข้าร่วมทีม
        </h1>
        <AcceptInviteConfirmClient hasToken={hasToken} />
      </section>
    </main>
  );
}
