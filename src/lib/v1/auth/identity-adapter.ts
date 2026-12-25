import { createV1Auth } from "@/lib/v1/auth/better-auth";
import {
  getV1RuntimeBindings,
  type V1RuntimeBindings,
} from "@/lib/v1/runtime/cloudflare";

export const V1_AUTH_ISSUER = "better-auth" as const;

export type VerifiedIdentity = Readonly<{
  issuer: typeof V1_AUTH_ISSUER;
  subject: string;
  email: string;
  displayName: string;
  emailVerified: true;
  sessionId: string;
  domainUserId: string | null;
}>;

export type IdentityResolutionResult =
  | {
      ok: true;
      identity: VerifiedIdentity;
      bindings: V1RuntimeBindings;
    }
  | {
      ok: false;
      status: 503;
      code: "RUNTIME_BINDING_MISSING";
      missing: string[];
    }
  | {
      ok: false;
      status: 401;
      code: "UNAUTHENTICATED";
    }
  | {
      ok: false;
      status: 403;
      code: "EMAIL_UNVERIFIED" | "USER_SUSPENDED";
    };

interface DomainUserRow {
  id: string;
  state: string;
}

/**
 * Verifies the incoming request's identity against Cloudflare D1 via Better Auth.
 * Fails closed whenever required bindings are absent, the session is missing/invalid,
 * the email is unverified, or the domain user record is suspended.
 */
export async function resolveVerifiedIdentity(
  requestHeaders: Headers
): Promise<IdentityResolutionResult> {
  const bindingResult = await getV1RuntimeBindings();
  if (!bindingResult.ok) {
    return {
      ok: false,
      status: 503,
      code: "RUNTIME_BINDING_MISSING",
      missing: bindingResult.missing,
    };
  }

  const { bindings } = bindingResult;
  const auth = createV1Auth(bindings);

  let sessionResult: Awaited<ReturnType<typeof auth.api.getSession>>;
  try {
    sessionResult = await auth.api.getSession({
      headers: requestHeaders,
    });
  } catch {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHENTICATED",
    };
  }

  if (!sessionResult?.user?.id || !sessionResult?.session?.id) {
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

  const domainUser = await bindings.db
    .prepare(
      "SELECT id, state FROM users WHERE auth_issuer = ? AND auth_subject = ? LIMIT 1"
    )
    .bind(V1_AUTH_ISSUER, sessionResult.user.id)
    .first<DomainUserRow>();

  if (domainUser && domainUser.state !== "active") {
    return {
      ok: false,
      status: 403,
      code: "USER_SUSPENDED",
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
