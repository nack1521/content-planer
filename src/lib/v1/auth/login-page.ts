import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import {
  getV1RuntimeBindings,
  isLocalMockProviderAllowed,
  type RuntimeBindingResult,
} from "@/lib/v1/runtime/cloudflare";

export const DEFAULT_V1_LOGIN_NEXT = "/";

const LOGIN_ERROR_ALLOWLIST: Record<string, string> = {
  TURNSTILE_FAILED: "TURNSTILE_FAILED",
  RATE_LIMITED: "RATE_LIMITED",
  EMAIL_DELIVERY_FAILED: "EMAIL_DELIVERY_FAILED",
  INVALID_OTP: "INVALID_OTP",
  OTP_EXPIRED: "OTP_EXPIRED",
  TOO_MANY_ATTEMPTS: "TOO_MANY_ATTEMPTS",
  USER_SUSPENDED: "USER_SUSPENDED",
  EMAIL_UNVERIFIED: "EMAIL_UNVERIFIED",
  CONFLICT: "CONFLICT",
  CSRF_ORIGIN_DENIED: "CSRF_ORIGIN_DENIED",
  INVALID_INPUT: "INVALID_INPUT",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  PROVIDER_NOT_CONFIGURED: "PROVIDER_NOT_CONFIGURED",
  ACCOUNT_NOT_LINKED: "ACCOUNT_NOT_LINKED",
  UNABLE_TO_LINK_ACCOUNT: "ACCOUNT_NOT_LINKED",
  ACCESS_DENIED: "OAUTH_ERROR",
  STATE_MISMATCH: "OAUTH_ERROR",
  INVALID_CODE: "OAUTH_ERROR",
  OAUTH_ERROR: "OAUTH_ERROR",
  INTERNAL_SERVER_ERROR: "SERVICE_UNAVAILABLE",
};

function firstParam(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Sanitizes the post-login `next` query parameter for `/login`.
 * Permits only single-slash relative paths for gridQ primary routes
 * (`/`, `/playground`, `/invites/accept`, `/th`, `/en`, `/th/w/...`, `/en/w/...`)
 * and legacy `/v1` routes, rejecting protocol-relative URLs (`//`),
 * backslashes (`/\`), external origins, `/old`, `/login`, and control characters.
 */
export function sanitizeV1LoginNext(
  raw: string | string[] | undefined
): string {
  const candidate = firstParam(raw);
  if (!candidate) {
    return DEFAULT_V1_LOGIN_NEXT;
  }

  if (
    candidate.length > 512 ||
    !candidate.startsWith("/") ||
    candidate.startsWith("//") ||
    candidate.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(candidate)
  ) {
    return DEFAULT_V1_LOGIN_NEXT;
  }

  try {
    const sentinel = "https://gridq.invalid";
    const parsed = new URL(candidate, sentinel);
    if (parsed.origin !== sentinel) {
      return DEFAULT_V1_LOGIN_NEXT;
    }
    const p = parsed.pathname;
    if (
      p === "/login" ||
      p.startsWith("/login/") ||
      p === "/v1/login" ||
      p.startsWith("/v1/login/") ||
      p === "/old" ||
      p.startsWith("/old/")
    ) {
      return DEFAULT_V1_LOGIN_NEXT;
    }
    const allowed =
      p === "/" ||
      p === "/playground" ||
      p.startsWith("/playground/") ||
      p === "/invites/accept" ||
      p === "/th" ||
      p === "/en" ||
      p.startsWith("/th/w/") ||
      p.startsWith("/en/w/") ||
      p === "/v1" ||
      p.startsWith("/v1/");
    if (!allowed) {
      return DEFAULT_V1_LOGIN_NEXT;
    }
    return `${p}${parsed.search}${parsed.hash}`;
  } catch {
    return DEFAULT_V1_LOGIN_NEXT;
  }
}

/**
 * Maps an untrusted `error` query parameter through a strict allowlist of known
 * error codes. Unknown or raw user-supplied strings return `null` and are never rendered.
 */
export function sanitizeV1LoginError(
  raw: string | string[] | undefined
): string | null {
  const candidate = firstParam(raw);
  if (!candidate || candidate.length > 64) {
    return null;
  }

  const normalized = candidate.replace(/[\s-]+/g, "_").toUpperCase();
  return LOGIN_ERROR_ALLOWLIST[normalized] ?? null;
}

export type V1LoginPageState =
  | {
      kind: "unavailable";
      code: "RUNTIME_BINDING_MISSING";
    }
  | {
      kind: "authenticated";
      email: string;
      displayName: string;
      nextPath: string;
    }
  | {
      kind: "unauthenticated";
      turnstileSiteKey: string | null;
      isLocalMock: boolean;
      googleEnabled: boolean;
      initialError: string | null;
      nextPath: string;
    };

export async function resolveV1LoginPageState(params: {
  requestHeaders: Headers;
  rawNext?: string | string[];
  rawError?: string | string[];
  bindingResult?: RuntimeBindingResult;
}): Promise<V1LoginPageState> {
  const bindingResult = params.bindingResult ?? (await getV1RuntimeBindings());
  if (!bindingResult.ok) {
    return {
      kind: "unavailable",
      code: bindingResult.code,
    };
  }

  const nextPath = sanitizeV1LoginNext(params.rawNext);
  const queryError = sanitizeV1LoginError(params.rawError);
  const bindings = bindingResult.bindings;

  const identityResult = await resolveVerifiedIdentity(params.requestHeaders, {
    bindings,
  });

  if (identityResult.ok) {
    return {
      kind: "authenticated",
      email: identityResult.identity.email,
      displayName: identityResult.identity.displayName,
      nextPath,
    };
  }

  let initialError = queryError;
  if (
    !initialError &&
    (identityResult.code === "USER_SUSPENDED" ||
      identityResult.code === "EMAIL_UNVERIFIED" ||
      identityResult.code === "SERVICE_UNAVAILABLE")
  ) {
    initialError = identityResult.code;
  }

  return {
    kind: "unauthenticated",
    turnstileSiteKey: bindings.turnstileSiteKey ?? null,
    isLocalMock:
      isLocalMockProviderAllowed(bindings) && !bindings.turnstileSecretKey,
    googleEnabled: Boolean(
      bindings.googleClientId && bindings.googleClientSecret
    ),
    initialError,
    nextPath,
  };
}
