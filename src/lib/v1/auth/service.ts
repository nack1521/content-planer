import { randomUUID } from "node:crypto";
import {
  createV1Auth,
  OTP_EXPIRES_IN_SECONDS,
} from "@/lib/v1/auth/better-auth";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  getAllowedOrigins,
  jsonNoStore,
  withNoStoreHeaders,
} from "@/lib/v1/auth/csrf";
import { isValidNormalizedEmail, normalizeEmail } from "@/lib/v1/auth/normalize";
import {
  provisionVerifiedUserAtomic,
  type ProvisionedUserResult,
} from "@/lib/v1/auth/provisioning";
import { enforceRateLimit } from "@/lib/v1/auth/rate-limit";
import {
  extractClientIp,
  extractTurnstileToken,
  verifyTurnstileToken,
} from "@/lib/v1/auth/turnstile";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import type { EmailAdapter, EmailSendResult } from "@/lib/v1/email/index";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export interface AuthServiceOptions {
  emailAdapter?: EmailAdapter;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

const SIX_DIGIT_OTP_RE = /^\d{6}$/;

async function readJsonObjectBody(
  request: Request,
  requestId: string,
  options?: { allowEmpty?: boolean }
): Promise<Record<string, unknown>> {
  const rawText = await request.text().catch(() => null);
  if (rawText === null) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Expected JSON body");
  }
  if (options?.allowEmpty && rawText.trim().length === 0) {
    return {};
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw new DalError(422, "INVALID_INPUT", requestId, "Expected JSON body");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Expected JSON object");
  }
  return raw as Record<string, unknown>;
}

function defaultDisplayNameFromEmail(emailNormalized: string): string {
  const localPart = emailNormalized.split("@")[0]?.trim() ?? "";
  return localPart.length > 0 ? localPart.slice(0, 120) : "User";
}

function validateSafeRedirectUrl(
  rawValue: unknown,
  allowedOrigins: Set<string>,
  requestId: string
): string | undefined {
  if (rawValue === undefined || rawValue === null) {
    return undefined;
  }
  if (typeof rawValue !== "string") {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid redirect URL");
  }
  const trimmed = rawValue.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 2048 ||
    /[\r\n\t\0\\]/.test(trimmed)
  ) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid redirect URL");
  }

  // Allow strictly same-origin relative paths beginning with a single '/'.
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Open redirect rejected");
    }
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid redirect URL");
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !allowedOrigins.has(parsed.origin)
  ) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Untrusted redirect origin");
  }

  return parsed.toString();
}

function copySetCookieHeaders(from: Response, to: Headers): void {
  const setCookies = from.headers.getSetCookie
    ? from.headers.getSetCookie()
    : [];
  for (const cookie of setCookies) {
    to.append("Set-Cookie", cookie);
  }
}

/**
 * Passwordless 6-digit Email OTP send handler:
 * 1. CSRF / exact trusted Origin (SEC26)
 * 2. Mass-assignment rejection (SEC06) + normalized email validation
 * 3. D1 rate limit (otp_send: per-IP + per-email + 60s cooldown -> 429 RATE_LIMITED)
 * 4. Server-side Cloudflare Turnstile verification BEFORE creating OTP or emailing
 * 5. Better Auth emailOTP (storeOTP: "hashed", 6 digits, 5 min TTL)
 * 6. On delivery error: delete pending OTP row and return 503 EMAIL_DELIVERY_FAILED with retryable
 */
export async function handleV1SendOtp(
  request: Request,
  bindings: V1RuntimeBindings,
  options?: AuthServiceOptions
): Promise<Response> {
  const requestId = randomUUID();
  const nowMs = options?.nowMs ?? Date.now();

  try {
    assertTrustedOrigin(request, bindings, requestId);

    const body = await readJsonObjectBody(request, requestId);
    assertNoForbiddenFields(body, requestId);

    const rawEmail = typeof body.email === "string" ? body.email : "";
    const emailNormalized = normalizeEmail(rawEmail);
    if (!isValidNormalizedEmail(emailNormalized)) {
      throw new DalError(422, "INVALID_INPUT", requestId);
    }

    // Only sign-in OTP is permitted; reject any attempt to request password-reset OTP.
    if (body.type !== undefined && body.type !== "sign-in") {
      return jsonNoStore(
        {
          ok: false,
          code: "PASSWORD_AUTH_DISABLED",
          requestId,
        },
        { status: 410 }
      );
    }

    const clientIp = extractClientIp(request);

    await enforceRateLimit({
      db: bindings.db,
      action: "otp_send",
      clientIp,
      subjectKey: emailNormalized,
      nowMs,
      requestId,
    });

    const turnstileToken = extractTurnstileToken(request, body);
    await verifyTurnstileToken({
      token: turnstileToken,
      remoteIp: clientIp,
      bindings,
      requestId,
      nowMs,
      fetchImpl: options?.fetchImpl,
    });

    let deliveryFailure: Extract<EmailSendResult, { ok: false }> | null = null;
    const baseOrigin = new URL(bindings.betterAuthUrl).origin;
    const auth = createV1Auth(bindings, {
      emailAdapter: options?.emailAdapter,
      onEmailDeliveryFailure: (failure) => {
        deliveryFailure = failure;
      },
    });

    const forwardHeaders = new Headers();
    forwardHeaders.set("Content-Type", "application/json");
    forwardHeaders.set("Origin", request.headers.get("origin") ?? baseOrigin);

    const authResponse = await auth.handler(
      new Request(`${baseOrigin}/api/auth/email-otp/send-verification-otp`, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify({
          email: emailNormalized,
          type: "sign-in",
        }),
      })
    );

    if (deliveryFailure !== null || !authResponse.ok) {
      // Defense-in-depth: ensure no unused OTP verification row remains after failed send.
      await bindings.db
        .prepare("DELETE FROM auth_verification WHERE identifier = ?")
        .bind(`sign-in-otp-${emailNormalized}`)
        .run()
        .catch(() => {});

      const errPayload = (await authResponse.json().catch(() => null)) as {
        code?: string;
        message?: string;
      } | null;

      if (
        deliveryFailure !== null ||
        authResponse.status === 503 ||
        errPayload?.code === "EMAIL_DELIVERY_FAILED"
      ) {
        const retryable =
          deliveryFailure !== null
            ? (deliveryFailure as Extract<EmailSendResult, { ok: false }>).retryable
            : errPayload?.message !== "non-retryable";
        return jsonNoStore(
          {
            ok: false,
            code: "EMAIL_DELIVERY_FAILED",
            retryable,
            requestId,
          },
          { status: 503 }
        );
      }

      return jsonNoStore(
        {
          ok: false,
          code: errPayload?.code ?? "SERVICE_UNAVAILABLE",
          requestId,
        },
        { status: authResponse.status >= 400 ? authResponse.status : 503 }
      );
    }

    return jsonNoStore(
      {
        ok: true,
        sent: true,
        expiresInSeconds: OTP_EXPIRES_IN_SECONDS,
        requestId,
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

/**
 * Passwordless 6-digit Email OTP verify + sign-in handler:
 * 1. CSRF / exact trusted Origin (SEC26)
 * 2. Mass-assignment rejection (SEC06) + email + /^\d{6}$/ OTP + optional display name
 * 3. D1 rate limit (otp_verify: per-IP + per-email -> 429 RATE_LIMITED)
 * 4. Better Auth /api/auth/sign-in/email-otp (verifies hashed OTP, enforces allowedAttempts: 5,
 *    and executes session hooks for suspension + atomic domain provisioning)
 * 5. Returns domainUserId & personalWorkspaceId + Set-Cookie + Cache-Control: private, no-store
 */
export async function handleV1VerifyOtp(
  request: Request,
  bindings: V1RuntimeBindings,
  options?: AuthServiceOptions
): Promise<Response> {
  const requestId = randomUUID();
  const nowMs = options?.nowMs ?? Date.now();

  try {
    assertTrustedOrigin(request, bindings, requestId);

    const body = await readJsonObjectBody(request, requestId);
    assertNoForbiddenFields(body, requestId);

    const rawEmail = typeof body.email === "string" ? body.email : "";
    const emailNormalized = normalizeEmail(rawEmail);
    const otp = typeof body.otp === "string" ? body.otp.trim() : "";

    const rawName =
      typeof body.name === "string" && body.name.trim().length > 0
        ? body.name.trim().slice(0, 120)
        : typeof body.displayName === "string" && body.displayName.trim().length > 0
          ? body.displayName.trim().slice(0, 120)
          : defaultDisplayNameFromEmail(emailNormalized);

    if (!isValidNormalizedEmail(emailNormalized) || !SIX_DIGIT_OTP_RE.test(otp)) {
      throw new DalError(422, "INVALID_INPUT", requestId);
    }

    const clientIp = extractClientIp(request);
    await enforceRateLimit({
      db: bindings.db,
      action: "otp_verify",
      clientIp,
      subjectKey: emailNormalized,
      nowMs,
      requestId,
    });

    let provisionedFromHook: ProvisionedUserResult | null = null;
    const baseOrigin = new URL(bindings.betterAuthUrl).origin;
    const auth = createV1Auth(bindings, {
      emailAdapter: options?.emailAdapter,
      onProvisioned: (result) => {
        provisionedFromHook = result;
      },
    });

    const forwardHeaders = new Headers();
    forwardHeaders.set("Content-Type", "application/json");
    forwardHeaders.set("Origin", request.headers.get("origin") ?? baseOrigin);

    const authResponse = await auth.handler(
      new Request(`${baseOrigin}/api/auth/sign-in/email-otp`, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify({
          email: emailNormalized,
          otp,
          name: rawName,
        }),
      })
    );

    if (!authResponse.ok) {
      const errBody = (await authResponse.json().catch(() => null)) as {
        code?: string;
      } | null;
      return jsonNoStore(
        {
          ok: false,
          code: errBody?.code ?? "INVALID_OTP",
          requestId,
        },
        { status: authResponse.status }
      );
    }

    const authData = (await authResponse.json().catch(() => null)) as {
      user?: { id?: string; email?: string; name?: string; emailVerified?: boolean };
    } | null;

    if (!authData?.user?.id) {
      throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
    }

    // Use the atomic provisioning result from session.create.after (or fetch idempotently).
    const provisioned =
      provisionedFromHook ??
      (await provisionVerifiedUserAtomic(bindings.db, {
        authSubject: authData.user.id,
        email: emailNormalized,
        displayName: authData.user.name?.trim() || rawName,
        nowMs,
        requestId,
      }));

    const responseHeaders = new Headers();
    copySetCookieHeaders(authResponse, responseHeaders);

    return jsonNoStore(
      {
        ok: true,
        userId: provisioned.userId,
        domainUserId: provisioned.userId,
        personalWorkspaceId: provisioned.personalWorkspaceId,
        created: provisioned.created,
        user: {
          id: authData.user.id,
          email: emailNormalized,
          name: authData.user.name?.trim() || rawName,
          emailVerified: true,
        },
        requestId,
      },
      { status: 200, headers: responseHeaders }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

/**
 * Passwordless Google OAuth initiation handler:
 * 1. CSRF / exact trusted Origin (SEC26) + mass-assignment rejection (SEC06)
 * 2. D1 rate limit (oauth_init -> 429 RATE_LIMITED)
 * 3. Fail-closed 503 PROVIDER_NOT_CONFIGURED when Google OAuth credentials are unset
 * 4. Strict redirect URL validation (relative '/' non-'//' or allowedOrigins only)
 * 5. Delegates to Better Auth /api/auth/sign-in/social with Cache-Control: private, no-store
 */
export async function handleV1GoogleSignIn(
  request: Request,
  bindings: V1RuntimeBindings,
  options?: AuthServiceOptions
): Promise<Response> {
  const requestId = randomUUID();
  const nowMs = options?.nowMs ?? Date.now();

  try {
    assertTrustedOrigin(request, bindings, requestId);

    const body = await readJsonObjectBody(request, requestId, { allowEmpty: true });
    assertNoForbiddenFields(body, requestId);

    const clientIp = extractClientIp(request);
    await enforceRateLimit({
      db: bindings.db,
      action: "oauth_init",
      clientIp,
      nowMs,
      requestId,
    });

    if (body.provider !== undefined && body.provider !== "google") {
      throw new DalError(422, "INVALID_INPUT", requestId, "Unsupported OAuth provider");
    }

    if (!bindings.googleClientId || !bindings.googleClientSecret) {
      throw new DalError(
        503,
        "PROVIDER_NOT_CONFIGURED",
        requestId,
        "Google OAuth provider is not configured"
      );
    }

    const allowedOrigins = getAllowedOrigins(bindings);
    const callbackURL =
      validateSafeRedirectUrl(body.callbackURL, allowedOrigins, requestId) ?? "/";
    const errorCallbackURL = validateSafeRedirectUrl(
      body.errorCallbackURL,
      allowedOrigins,
      requestId
    );
    const newUserCallbackURL = validateSafeRedirectUrl(
      body.newUserCallbackURL,
      allowedOrigins,
      requestId
    );

    const baseOrigin = new URL(bindings.betterAuthUrl).origin;
    const auth = createV1Auth(bindings, {
      emailAdapter: options?.emailAdapter,
    });

    const forwardHeaders = new Headers();
    forwardHeaders.set("Content-Type", "application/json");
    forwardHeaders.set("Origin", request.headers.get("origin") ?? baseOrigin);
    const cookie = request.headers.get("cookie");
    if (cookie) {
      forwardHeaders.set("Cookie", cookie);
    }

    const socialPayload: Record<string, unknown> = {
      provider: "google",
      callbackURL,
      disableRedirect: body.disableRedirect === true,
    };
    if (errorCallbackURL !== undefined) {
      socialPayload.errorCallbackURL = errorCallbackURL;
    }
    if (newUserCallbackURL !== undefined) {
      socialPayload.newUserCallbackURL = newUserCallbackURL;
    }

    const authResponse = await auth.handler(
      new Request(`${baseOrigin}/api/auth/sign-in/social`, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify(socialPayload),
      })
    );

    return withNoStoreHeaders(authResponse);
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function handleV1SignOut(
  request: Request,
  bindings: V1RuntimeBindings
): Promise<Response> {
  const requestId = randomUUID();

  try {
    assertTrustedOrigin(request, bindings, requestId);
    const baseOrigin = new URL(bindings.betterAuthUrl).origin;
    const auth = createV1Auth(bindings);

    const forwardHeaders = new Headers();
    const cookie = request.headers.get("cookie");
    if (cookie) {
      forwardHeaders.set("Cookie", cookie);
    }
    forwardHeaders.set("Origin", request.headers.get("origin") ?? baseOrigin);
    forwardHeaders.set("Content-Type", "application/json");

    const authResponse = await auth.handler(
      new Request(`${baseOrigin}/api/auth/sign-out`, {
        method: "POST",
        headers: forwardHeaders,
        body: "{}",
      })
    );

    return withNoStoreHeaders(authResponse);
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
