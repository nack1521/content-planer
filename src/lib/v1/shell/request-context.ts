import { headers } from "next/headers";
import { cache } from "react";
import {
  resolveVerifiedIdentity,
  type StrictVerifiedIdentity,
} from "@/lib/v1/auth/identity-adapter";
import { DalError } from "@/lib/v1/dal/errors";
import { getEffectiveKvFlags } from "@/lib/v1/dal/flags";
import {
  getUserPreferences,
  type UserPreferencesDto,
} from "@/lib/v1/dal/preferences";
import { resolveScope, type Scope } from "@/lib/v1/dal/scope";
import {
  getWorkspaceContext,
  type WorkspaceContextDto,
} from "@/lib/v1/services/tenancy";

/**
 * Per-request Server Component memoization (React `cache()`).
 * Scoped strictly to a single HTTP render pass and NEVER shared across requests
 * or users (preserves SEC08 fresh-D1 checks on every request and API call).
 * Never calls redirect() or notFound() inside cache(); returns discriminated unions.
 */

export const getRequestStrictIdentity = cache(async () => {
  const requestHeaders = await headers();
  return resolveVerifiedIdentity(requestHeaders, { mode: "strict" });
});

export type RequestWorkspaceAuthResult =
  | {
      kind: "ok";
      scope: Scope;
      identity: StrictVerifiedIdentity;
    }
  | {
      kind: "unauthenticated";
      status: number;
      code: string;
    }
  | {
      kind: "dal-error";
      status: number;
      code: string;
      requestId: string;
    };

export const getRequestWorkspaceAuth = cache(
  async (workspaceId: string): Promise<RequestWorkspaceAuthResult> => {
    const identityResult = await getRequestStrictIdentity();
    if (!identityResult.ok) {
      return {
        kind: "unauthenticated",
        status: identityResult.status,
        code: identityResult.code,
      };
    }

    const requestHeaders = await headers();
    try {
      const scope = await resolveScope(requestHeaders, workspaceId, {
        preVerified: {
          identity: identityResult.identity,
          bindings: identityResult.bindings,
        },
      });
      return {
        kind: "ok",
        scope,
        identity: identityResult.identity,
      };
    } catch (error) {
      if (error instanceof DalError) {
        return {
          kind: "dal-error",
          status: error.status,
          code: error.code,
          requestId: error.requestId,
        };
      }
      return {
        kind: "dal-error",
        status: 503,
        code: "SERVICE_UNAVAILABLE",
        requestId: crypto.randomUUID(),
      };
    }
  }
);

export const getRequestWorkspaceContext = cache(
  async (workspaceId: string): Promise<WorkspaceContextDto | null> => {
    const auth = await getRequestWorkspaceAuth(workspaceId);
    if (auth.kind !== "ok") {
      return null;
    }
    return getWorkspaceContext(auth.scope);
  }
);

export const getRequestEffectiveKvFlags = cache(
  async (
    workspaceId: string
  ): Promise<Awaited<ReturnType<typeof getEffectiveKvFlags>> | null> => {
    const auth = await getRequestWorkspaceAuth(workspaceId);
    if (auth.kind !== "ok") {
      return null;
    }
    return getEffectiveKvFlags(auth.scope);
  }
);

export const getRequestUserPreferences = cache(
  async (workspaceId: string): Promise<UserPreferencesDto | null> => {
    const auth = await getRequestWorkspaceAuth(workspaceId);
    if (auth.kind !== "ok") {
      return null;
    }
    return getUserPreferences(
      auth.identity,
      auth.scope.bindings,
      auth.scope.requestId
    );
  }
);
