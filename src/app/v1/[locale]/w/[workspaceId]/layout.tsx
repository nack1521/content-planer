import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { Suspense } from "react";
import { V1AppShell } from "@/components/v1/shell/V1AppShell";
import type { V1ShellInitialData } from "@/components/v1/shell/V1ShellContext";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { DalError } from "@/lib/v1/dal/errors";
import { getEffectiveKvFlags } from "@/lib/v1/dal/flags";
import {
  getUserPreferences,
  listReauthorizedFavourites,
} from "@/lib/v1/dal/preferences";
import { resolveScope } from "@/lib/v1/dal/scope";
import { buildWorkspacePath, isV1Locale } from "@/lib/v1/i18n";
import {
  getWorkspaceContext,
  listUserWorkspaces,
} from "@/lib/v1/services/tenancy";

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

  const requestHeaders = await headers();
  const nextPath = buildWorkspacePath(locale, workspaceId, "planner");

  let scope;
  try {
    scope = await resolveScope(requestHeaders, workspaceId);
  } catch (error) {
    if (error instanceof DalError) {
      if (error.status === 401) {
        redirect(`/v1/login?next=${encodeURIComponent(nextPath)}`);
      }
      if (error.code === "USER_SUSPENDED" || error.code === "EMAIL_UNVERIFIED") {
        redirect(
          `/v1/login?next=${encodeURIComponent(nextPath)}&error=${encodeURIComponent(error.code)}`
        );
      }
      if (error.status === 404) {
        notFound();
      }
    }
    throw error;
  }

  const identityResult = await resolveVerifiedIdentity(requestHeaders, {
    mode: "strict",
    bindings: scope.bindings,
  });
  if (!identityResult.ok) {
    redirect(`/v1/login?next=${encodeURIComponent(nextPath)}`);
  }

  const [workspaces, workspaceContext, userPrefs, favourites, effectiveFlags] =
    await Promise.all([
      listUserWorkspaces(
        identityResult.identity,
        scope.bindings,
        scope.requestId
      ),
      getWorkspaceContext(scope),
      getUserPreferences(
        identityResult.identity,
        scope.bindings,
        scope.requestId
      ),
      listReauthorizedFavourites(scope),
      getEffectiveKvFlags(scope),
    ]);

  const initial: V1ShellInitialData = {
    locale,
    theme: userPrefs.theme,
    userId: scope.userId,
    user: {
      displayName: identityResult.identity.displayName,
      email: identityResult.identity.email,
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

  return (
    <Suspense fallback={null}>
      <V1AppShell initial={initial}>{children}</V1AppShell>
    </Suspense>
  );
}
