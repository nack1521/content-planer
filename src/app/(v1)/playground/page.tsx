import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { getUserPreferences } from "@/lib/v1/dal/preferences";
import { buildWorkspacePath } from "@/lib/v1/i18n";
import { listUserWorkspaces } from "@/lib/v1/services/tenancy";

export const dynamic = "force-dynamic";

export default async function PlaygroundShortcutPage() {
  const requestHeaders = await headers();
  const nextTarget = "/playground";
  const identityResult = await resolveVerifiedIdentity(requestHeaders, {
    mode: "strict",
  });

  if (!identityResult.ok) {
    const errorParam =
      identityResult.code === "UNAUTHENTICATED"
        ? ""
        : `&error=${encodeURIComponent(identityResult.code)}`;
    redirect(`/login?next=${encodeURIComponent(nextTarget)}${errorParam}`);
  }

  const requestId = crypto.randomUUID();
  const [prefs, workspaces] = await Promise.all([
    getUserPreferences(
      identityResult.identity,
      identityResult.bindings,
      requestId
    ),
    listUserWorkspaces(
      identityResult.identity,
      identityResult.bindings,
      requestId
    ),
  ]);

  const targetWorkspace =
    workspaces.find((w) => w.kind === "personal") ?? workspaces[0];
  if (!targetWorkspace) {
    redirect(`/login?next=${encodeURIComponent(nextTarget)}`);
  }

  redirect(buildWorkspacePath(prefs.locale, targetWorkspace.id, "playground"));
}
