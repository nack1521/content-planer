import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { DalError } from "@/lib/v1/dal/errors";
import { assertKvFlagEnabled, type KvFlagKey } from "@/lib/v1/dal/flags";
import { getUserPreferences } from "@/lib/v1/dal/preferences";
import { resolveScope, type ModuleKey, type Scope } from "@/lib/v1/dal/scope";
import {
  buildWorkspacePath,
  isV1Locale,
  type V1Locale,
  type V1WorkspaceSection,
} from "@/lib/v1/i18n";
import { listUserWorkspaces } from "@/lib/v1/services/tenancy";

export async function redirectToDefaultWorkspace(
  preferredLocale?: V1Locale
): Promise<never> {
  const requestHeaders = await headers();
  const nextTarget = preferredLocale ? `/v1/${preferredLocale}` : "/v1";
  const identityResult = await resolveVerifiedIdentity(requestHeaders, {
    mode: "strict",
  });

  if (!identityResult.ok) {
    const errorParam =
      identityResult.code === "UNAUTHENTICATED"
        ? ""
        : `&error=${encodeURIComponent(identityResult.code)}`;
    redirect(`/v1/login?next=${encodeURIComponent(nextTarget)}${errorParam}`);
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
    redirect(`/v1/login?next=${encodeURIComponent(nextTarget)}`);
  }

  const locale = preferredLocale ?? prefs.locale;
  redirect(buildWorkspacePath(locale, targetWorkspace.id, "planner"));
}

export type WorkspacePageGuardResult =
  | {
      kind: "ok";
      locale: V1Locale;
      scope: Scope;
    }
  | {
      kind: "module-disabled";
      locale: V1Locale;
      workspaceId: string;
    }
  | {
      kind: "error";
      locale: V1Locale;
      workspaceId: string;
      code: string;
      requestId: string;
    };

export async function guardWorkspacePage(params: {
  rawLocale: string;
  workspaceId: string;
  section: V1WorkspaceSection;
  moduleKey?: ModuleKey;
  kvFlagKey?: KvFlagKey;
}): Promise<WorkspacePageGuardResult> {
  if (!isV1Locale(params.rawLocale)) {
    notFound();
  }
  const locale = params.rawLocale;
  const requestHeaders = await headers();
  const currentPath = buildWorkspacePath(
    locale,
    params.workspaceId,
    params.section
  );

  try {
    const scope = await resolveScope(requestHeaders, params.workspaceId, {
      moduleKey: params.moduleKey,
    });
    if (params.kvFlagKey) {
      await assertKvFlagEnabled(scope, params.kvFlagKey);
    }
    return {
      kind: "ok",
      locale,
      scope,
    };
  } catch (error) {
    if (error instanceof DalError) {
      if (error.status === 401) {
        redirect(`/v1/login?next=${encodeURIComponent(currentPath)}`);
      }
      if (error.code === "USER_SUSPENDED" || error.code === "EMAIL_UNVERIFIED") {
        redirect(
          `/v1/login?next=${encodeURIComponent(currentPath)}&error=${encodeURIComponent(error.code)}`
        );
      }
      if (error.code === "MODULE_DISABLED") {
        return {
          kind: "module-disabled",
          locale,
          workspaceId: params.workspaceId,
        };
      }
      if (error.status === 404) {
        notFound();
      }
      return {
        kind: "error",
        locale,
        workspaceId: params.workspaceId,
        code: error.code,
        requestId: error.requestId,
      };
    }
    return {
      kind: "error",
      locale,
      workspaceId: params.workspaceId,
      code: "SERVICE_UNAVAILABLE",
      requestId: crypto.randomUUID(),
    };
  }
}
