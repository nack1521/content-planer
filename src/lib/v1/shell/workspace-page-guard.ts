import { notFound, redirect } from "next/navigation";
import { DalError } from "@/lib/v1/dal/errors";
import type { KvFlagKey } from "@/lib/v1/dal/flags";
import { getUserPreferences } from "@/lib/v1/dal/preferences";
import type { ModuleKey, Scope } from "@/lib/v1/dal/scope";
import {
  buildWorkspacePath,
  isV1Locale,
  type V1Locale,
  type V1WorkspaceSection,
} from "@/lib/v1/i18n";
import { listUserWorkspaces } from "@/lib/v1/services/tenancy";
import {
  getRequestEffectiveKvFlags,
  getRequestStrictIdentity,
  getRequestWorkspaceAuth,
  getRequestWorkspaceContext,
} from "@/lib/v1/shell/request-context";

export async function redirectToDefaultWorkspace(
  preferredLocale?: V1Locale
): Promise<never> {
  const nextTarget = preferredLocale ? `/${preferredLocale}` : "/";
  const identityResult = await getRequestStrictIdentity();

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
  const currentPath = buildWorkspacePath(
    locale,
    params.workspaceId,
    params.section
  );

  const auth = await getRequestWorkspaceAuth(params.workspaceId);
  if (auth.kind === "unauthenticated") {
    if (auth.status === 401) {
      redirect(`/login?next=${encodeURIComponent(currentPath)}`);
    }
    if (auth.code === "USER_SUSPENDED" || auth.code === "EMAIL_UNVERIFIED") {
      redirect(
        `/login?next=${encodeURIComponent(currentPath)}&error=${encodeURIComponent(auth.code)}`
      );
    }
    return {
      kind: "error",
      locale,
      workspaceId: params.workspaceId,
      code: auth.code,
      requestId: crypto.randomUUID(),
    };
  }

  if (auth.kind === "dal-error") {
    if (auth.status === 401) {
      redirect(`/login?next=${encodeURIComponent(currentPath)}`);
    }
    if (auth.code === "USER_SUSPENDED" || auth.code === "EMAIL_UNVERIFIED") {
      redirect(
        `/login?next=${encodeURIComponent(currentPath)}&error=${encodeURIComponent(auth.code)}`
      );
    }
    if (auth.code === "MODULE_DISABLED") {
      return {
        kind: "module-disabled",
        locale,
        workspaceId: params.workspaceId,
      };
    }
    if (auth.status === 404) {
      notFound();
    }
    return {
      kind: "error",
      locale,
      workspaceId: params.workspaceId,
      code: auth.code,
      requestId: auth.requestId,
    };
  }

  try {
    if (params.moduleKey) {
      const wsContext = await getRequestWorkspaceContext(params.workspaceId);
      if (!wsContext || wsContext.modules[params.moduleKey] === false) {
        return {
          kind: "module-disabled",
          locale,
          workspaceId: params.workspaceId,
        };
      }
    }
    if (params.kvFlagKey) {
      const effectiveFlags = await getRequestEffectiveKvFlags(
        params.workspaceId
      );
      if (!effectiveFlags || effectiveFlags.flags[params.kvFlagKey] === false) {
        return {
          kind: "module-disabled",
          locale,
          workspaceId: params.workspaceId,
        };
      }
    }
    return {
      kind: "ok",
      locale,
      scope: auth.scope,
    };
  } catch (error) {
    if (error instanceof DalError) {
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
