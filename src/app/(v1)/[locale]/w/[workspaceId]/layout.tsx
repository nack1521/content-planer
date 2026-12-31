import { notFound, redirect } from "next/navigation";
import { V1AppShell } from "@/components/v1/shell/V1AppShell";
import type { V1ShellInitialData } from "@/components/v1/shell/V1ShellContext";
import { listReauthorizedFavourites } from "@/lib/v1/dal/preferences";
import { buildWorkspacePath, isV1Locale } from "@/lib/v1/i18n";
import { listUserWorkspaces } from "@/lib/v1/services/tenancy";
import {
  getRequestEffectiveKvFlags,
  getRequestUserPreferences,
  getRequestWorkspaceAuth,
  getRequestWorkspaceContext,
} from "@/lib/v1/shell/request-context";

export const dynamic = "force-dynamic";

export default async function V1WorkspaceLayout({
  params,
  children,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
  children: React.ReactNode;
}) {
  const { locale, workspaceId } = await params;
  if (!isV1Locale(locale)) {
    notFound();
  }

  const nextPath = buildWorkspacePath(locale, workspaceId, "planner");
  const auth = await getRequestWorkspaceAuth(workspaceId);

  if (auth.kind === "unauthenticated") {
    if (auth.code === "USER_SUSPENDED" || auth.code === "EMAIL_UNVERIFIED") {
      redirect(
        `/login?next=${encodeURIComponent(nextPath)}&error=${encodeURIComponent(auth.code)}`
      );
    }
    redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  }

  if (auth.kind === "dal-error") {
    if (auth.status === 401) {
      redirect(`/login?next=${encodeURIComponent(nextPath)}`);
    }
    if (auth.code === "USER_SUSPENDED" || auth.code === "EMAIL_UNVERIFIED") {
      redirect(
        `/login?next=${encodeURIComponent(nextPath)}&error=${encodeURIComponent(auth.code)}`
      );
    }
    if (auth.status === 404) {
      notFound();
    }
    redirect(`/login?next=${encodeURIComponent(nextPath)}&error=${encodeURIComponent(auth.code)}`);
  }

  const { scope, identity } = auth;

  const [workspaces, workspaceContext, userPrefs, favourites, effectiveFlags] =
    await Promise.all([
      listUserWorkspaces(identity, scope.bindings, scope.requestId),
      getRequestWorkspaceContext(workspaceId),
      getRequestUserPreferences(workspaceId),
      listReauthorizedFavourites(scope),
      getRequestEffectiveKvFlags(workspaceId),
    ]);

  if (!workspaceContext || !userPrefs || !effectiveFlags) {
    notFound();
  }

  const initial: V1ShellInitialData = {
    locale,
    theme: userPrefs.theme,
    userId: scope.userId,
    user: {
      displayName: identity.displayName,
      email: identity.email,
    },
    workspace: {
      id: workspaceContext.workspace.id,
      kind: workspaceContext.workspace.kind,
      name: workspaceContext.workspace.name,
      timezone: workspaceContext.workspace.timezone,
      currency: workspaceContext.workspace.currency,
    },
    workspaces,
    role: workspaceContext.role,
    modules: workspaceContext.modules,
    flags: effectiveFlags.flags,
    favourites,
    sidebarCollapsed: workspaceContext.preferences.sidebarCollapsed,
  };

  return <V1AppShell initial={initial}>{children}</V1AppShell>;
}
