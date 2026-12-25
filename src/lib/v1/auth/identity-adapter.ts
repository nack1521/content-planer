import { createV1Auth } from "@/lib/v1/auth/better-auth";
import {
  getV1RuntimeBindings,
  type V1RuntimeBindings,
} from "@/lib/v1/runtime/cloudflare";

export const V1_AUTH_ISSUER = "better-auth" as const;

export type IdentityResolutionMode = "spike" | "strict";

export interface ResolveIdentityOptions {
  mode?: IdentityResolutionMode;
  bindings?: V1RuntimeBindings;
}

export type VerifiedIdentity = Readonly<{
  issuer: typeof V1_AUTH_ISSUER;
  subject: string;
  email: string;
  displayName: string;
  emailVerified: true;
  sessionId: string;
  domainUserId: string | null;
}>;

export type StrictVerifiedIdentity = Readonly<
  Omit<VerifiedIdentity, "domainUserId"> & {
    domainUserId: string;
  }
>;

export type IdentityFailureResult =
  | {
      ok: false;
      status: 503;
      code: "RUNTIME_BINDING_MISSING";
      missing: string[];
    }
  | {
      ok: false;
      status: 503;
      code: "SERVICE_UNAVAILABLE";
    }
  | {
      ok: false;
      status: 401;
      code: "UNAUTHENTICATED";
    }
  | {
      ok: false;
      status: 403;
      code: "EMAIL_UNVERIFIED" | "USER_SUSPENDED" | "USER_NOT_PROVISIONED";
    };

export type IdentityResolutionResult =
  | {
      ok: true;
      identity: VerifiedIdentity;
      bindings: V1RuntimeBindings;
    }
  | IdentityFailureResult;

export type StrictIdentityResolutionResult =
  | {
      ok: true;
      identity: StrictVerifiedIdentity;
      bindings: V1RuntimeBindings;
    }
  | IdentityFailureResult;

interface DomainUserRow {
  id: string;
  state: string;
}

function isDependencyFailureError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const message =
    "message" in error && typeof error.message === "string"
      ? error.message
      : "";
  const causeMessage =
    "cause" in error &&
    error.cause &&
    typeof error.cause === "object" &&
    "message" in error.cause &&
    typeof error.cause.message === "string"
      ? error.cause.message
      : "";
  const combined = `${message} ${causeMessage}`;
  return /D1_|SQLITE_|database|storage|unavailable|timeout|ECONN|network|connection/i.test(
    combined
  );
}

async function isDatabaseHealthy(db: D1Database): Promise<boolean> {
  try {
    const row = await db.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    return row?.ok === 1;
  } catch {
    return false;
  }
}

export function resolveVerifiedIdentity(
  requestHeaders: Headers,
  options: ResolveIdentityOptions & { mode: "strict" }
): Promise<StrictIdentityResolutionResult>;
export function resolveVerifiedIdentity(
  requestHeaders: Headers,
  options?: ResolveIdentityOptions
): Promise<IdentityResolutionResult>;

/**
 * Verifies the incoming request's opaque Better Auth session against Cloudflare D1.
 * Fails closed:
 * - Missing Cloudflare bindings -> 503 RUNTIME_BINDING_MISSING
 * - D1 / runtime dependency outage -> 503 SERVICE_UNAVAILABLE (never collapsed into 401)
 * - Missing / invalid / expired / revoked session -> 401 UNAUTHENTICATED
 * - Unverified email -> 403 EMAIL_UNVERIFIED
 * - Suspended domain user -> 403 USER_SUSPENDED
 * - Strict business mode with unprovisioned domain user -> 403 USER_NOT_PROVISIONED
 */
export async function resolveVerifiedIdentity(
  requestHeaders: Headers,
  options?: ResolveIdentityOptions
): Promise<IdentityResolutionResult | StrictIdentityResolutionResult> {
  const mode: IdentityResolutionMode = options?.mode ?? "spike";

  let bindings: V1RuntimeBindings;
  if (options?.bindings) {
    bindings = options.bindings;
  } else {
    const bindingResult = await getV1RuntimeBindings();
    if (!bindingResult.ok) {
      return {
        ok: false,
        status: 503,
        code: "RUNTIME_BINDING_MISSING",
        missing: bindingResult.missing,
      };
    }
    bindings = bindingResult.bindings;
  }

  const auth = createV1Auth(bindings);

  let sessionResult: Awaited<ReturnType<typeof auth.api.getSession>>;
  try {
    sessionResult = await auth.api.getSession({
      headers: requestHeaders,
    });
  } catch (error) {
    if (isDependencyFailureError(error) || !(await isDatabaseHealthy(bindings.db))) {
      return {
        ok: false,
        status: 503,
        code: "SERVICE_UNAVAILABLE",
      };
    }
    return {
      ok: false,
      status: 401,
      code: "UNAUTHENTICATED",
    };
  }

  if (!sessionResult?.user?.id || !sessionResult?.session?.id) {
    // Distinguish genuine unauthenticated requests from D1 outage swallowed by the auth layer.
    if (!(await isDatabaseHealthy(bindings.db))) {
      return {
        ok: false,
        status: 503,
        code: "SERVICE_UNAVAILABLE",
      };
    }
    return {
      ok: false,
      status: 401,
      code: "UNAUTHENTICATED",
    };
  }

  if (sessionResult.user.emailVerified !== true) {
    return {
      ok: false,
      status: 403,
      code: "EMAIL_UNVERIFIED",
    };
  }

  let domainUser: DomainUserRow | null;
  try {
    domainUser = await bindings.db
      .prepare(
        "SELECT id, state FROM users WHERE auth_issuer = ? AND auth_subject = ? LIMIT 1"
      )
      .bind(V1_AUTH_ISSUER, sessionResult.user.id)
      .first<DomainUserRow>();
  } catch {
    return {
      ok: false,
      status: 503,
      code: "SERVICE_UNAVAILABLE",
    };
  }

  if (domainUser && domainUser.state !== "active") {
    return {
      ok: false,
      status: 403,
      code: "USER_SUSPENDED",
    };
  }

  if (mode === "strict") {
    if (!domainUser) {
      return {
        ok: false,
        status: 403,
        code: "USER_NOT_PROVISIONED",
      };
    }
    return {
      ok: true,
      bindings,
      identity: {
        issuer: V1_AUTH_ISSUER,
        subject: sessionResult.user.id,
        email: sessionResult.user.email.trim().toLowerCase(),
        displayName: sessionResult.user.name,
        emailVerified: true,
        sessionId: sessionResult.session.id,
        domainUserId: domainUser.id,
      },
    };
  }

  return {
    ok: true,
    bindings,
    identity: {
      issuer: V1_AUTH_ISSUER,
      subject: sessionResult.user.id,
      email: sessionResult.user.email.trim().toLowerCase(),
      displayName: sessionResult.user.name,
      emailVerified: true,
      sessionId: sessionResult.session.id,
      domainUserId: domainUser?.id ?? null,
    },
  };
}
