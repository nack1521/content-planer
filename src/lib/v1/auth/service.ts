import { randomUUID } from "node:crypto";
import { createV1Auth } from "@/lib/v1/auth/better-auth";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
  withNoStoreHeaders,
} from "@/lib/v1/auth/csrf";
import { isValidNormalizedEmail, normalizeEmail } from "@/lib/v1/auth/normalize";
import { enforceRateLimit } from "@/lib/v1/auth/rate-limit";
import {
  extractClientIp,
  extractTurnstileToken,
  verifyTurnstileToken,
} from "@/lib/v1/auth/turnstile";
import {
  issueEmailVerificationToken,
  verifyEmailTokenAndProvision,
} from "@/lib/v1/auth/verification";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import { createEmailAdapter, type EmailAdapter } from "@/lib/v1/email/index";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export interface AuthServiceOptions {
  emailAdapter?: EmailAdapter;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

async function readJsonObjectBody(
  request: Request,
  requestId: string
): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new DalError(422, "INVALID_INPUT", requestId, "Expected JSON body");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Expected JSON object");
  }
  return raw as Record<string, unknown>;
}

/**
 * Shared public sign-up handler enforcing:
 * 1. CSRF / exact trusted Origin (SEC26)
 * 2. Mass-assignment rejection (SEC06)
 * 3. Server-side Turnstile verification BEFORE any auth_user insert
 * 4. Per-IP and per-email rate limiting
 * 5. Consistent trim+lowercase email normalization
 * 6. Better Auth scrypt + auth_user insert (0 domain rows while unverified)
 * 7. Explicit single-use verification token + EmailAdapter delivery (no swallowed errors)
 */
export async function handleV1Signup(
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
    const password = typeof body.password === "string" ? body.password : "";
    const name =
      typeof body.name === "string" && body.name.trim().length > 0
        ? body.name.trim().slice(0, 120)
        : typeof body.displayName === "string" && body.displayName.trim().length > 0
          ? body.displayName.trim().slice(0, 120)
          : "";

    if (!isValidNormalizedEmail(emailNormalized) || password.length < 8 || name.length === 0) {
      throw new DalError(422, "INVALID_INPUT", requestId);
    }

    const clientIp = extractClientIp(request);

    // Rate limit before Turnstile/scrypt work to prevent abuse.
    await enforceRateLimit({
      db: bindings.db,
      action: "signup",
      clientIp,
      subjectKey: emailNormalized,
      nowMs,
      requestId,
    });

    // Enforce Turnstile BEFORE creating auth_user or touching Better Auth.
    const turnstileToken = extractTurnstileToken(request, body);
    await verifyTurnstileToken({
      token: turnstileToken,
      remoteIp: clientIp,
      bindings,
      requestId,
      nowMs,
      fetchImpl: options?.fetchImpl,
    });

    const baseOrigin = new URL(bindings.betterAuthUrl).origin;
    const auth = createV1Auth(bindings);

    // Forward only explicit safe fields to Better Auth sign-up/email.
    const forwardHeaders = new Headers();
    forwardHeaders.set("Content-Type", "application/json");
    forwardHeaders.set("Origin", request.headers.get("origin") ?? baseOrigin);

    const signupResponse = await auth.handler(
      new Request(`${baseOrigin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify({
          name,
          email: emailNormalized,
          password,
        }),
      })
    );

    if (!signupResponse.ok) {
      return withNoStoreHeaders(signupResponse);
    }

    const signupData = (await signupResponse.json().catch(() => null)) as {
      user?: { id?: string; email?: string; name?: string };
    } | null;

    // Look up actual unverified auth_user by normalized email; do not expose whether
    // an already-verified account existed, and never create domain rows before verification.
    const dbUser = await bindings.db
      .prepare("SELECT id, name, email, emailVerified FROM auth_user WHERE email = ? LIMIT 1")
      .bind(emailNormalized)
      .first<{ id: string; name: string; email: string; emailVerified: number }>();

    let emailDispatched = false;
    if (dbUser && dbUser.emailVerified === 0) {
      const issued = await issueEmailVerificationToken(bindings.db, {
        authUserId: dbUser.id,
        email: emailNormalized,
        nowMs,
        requestId,
      });

      const verifyUrl = `${baseOrigin}/v1/auth/verify-email?token=${encodeURIComponent(issued.token)}`;
      const emailAdapter = options?.emailAdapter ?? createEmailAdapter(bindings);
      const sendResult = await emailAdapter.sendVerificationEmail({
        to: emailNormalized,
        displayName: dbUser.name,
        verifyUrl,
        expiresInMinutes: issued.ttlMinutes,
      });

      if (!sendResult.ok) {
        await bindings.db
          .prepare("DELETE FROM auth_verification WHERE id = ?")
          .bind(issued.id)
          .run()
          .catch(() => {});
        return jsonNoStore(
          {
            ok: false,
            code: "EMAIL_DELIVERY_FAILED",
            retryable: sendResult.retryable,
            requestId,
          },
          { status: 503 }
        );
      }
      emailDispatched = true;
    }

    return jsonNoStore(
      {
        ok: true,
        requiresEmailVerification: true,
        emailDispatched,
        user: signupData?.user
          ? {
              id: signupData.user.id,
              email: emailNormalized,
              name,
              emailVerified: false,
            }
          : null,
        requestId,
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function handleV1VerifyEmail(
  request: Request,
  bindings: V1RuntimeBindings,
  options?: { nowMs?: number }
): Promise<Response> {
  const requestId = randomUUID();
  const nowMs = options?.nowMs ?? Date.now();

  try {
    // Never consume single-use verification tokens on GET (protects against email link scanners).
    if (request.method.toUpperCase() !== "POST") {
      return jsonNoStore(
        { ok: false, code: "INVALID_INPUT", requestId },
        { status: 405, headers: { Allow: "POST" } }
      );
    }

    assertTrustedOrigin(request, bindings, requestId);
    const body = await readJsonObjectBody(request, requestId);
    assertNoForbiddenFields(body, requestId);
    const token = typeof body.token === "string" ? body.token : null;

    if (!token || token.trim().length === 0) {
      throw new DalError(401, "INVALID_TOKEN", requestId);
    }

    const provisioned = await verifyEmailTokenAndProvision(bindings.db, {
      token,
      nowMs,
      requestId,
    });

    return jsonNoStore({
      ok: true,
      verified: true,
      userId: provisioned.userId,
      personalWorkspaceId: provisioned.personalWorkspaceId,
      created: provisioned.created,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function handleV1ResendVerification(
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

    const clientIp = extractClientIp(request);
    await enforceRateLimit({
      db: bindings.db,
      action: "resend_verification",
      clientIp,
      subjectKey: emailNormalized,
      nowMs,
      requestId,
    });

    const dbUser = await bindings.db
      .prepare("SELECT id, name, email, emailVerified FROM auth_user WHERE email = ? LIMIT 1")
      .bind(emailNormalized)
      .first<{ id: string; name: string; email: string; emailVerified: number }>();

    if (dbUser && dbUser.emailVerified === 0) {
      const issued = await issueEmailVerificationToken(bindings.db, {
        authUserId: dbUser.id,
        email: emailNormalized,
        nowMs,
        requestId,
      });

      const baseOrigin = new URL(bindings.betterAuthUrl).origin;
      const verifyUrl = `${baseOrigin}/v1/auth/verify-email?token=${encodeURIComponent(issued.token)}`;
      const emailAdapter = options?.emailAdapter ?? createEmailAdapter(bindings);
      const sendResult = await emailAdapter.sendVerificationEmail({
        to: emailNormalized,
        displayName: dbUser.name,
        verifyUrl,
        expiresInMinutes: issued.ttlMinutes,
      });

      if (!sendResult.ok) {
        await bindings.db
          .prepare("DELETE FROM auth_verification WHERE id = ?")
          .bind(issued.id)
          .run()
          .catch(() => {});
        return jsonNoStore(
          {
            ok: false,
            code: "EMAIL_DELIVERY_FAILED",
            retryable: sendResult.retryable,
            requestId,
          },
          { status: 503 }
        );
      }
    }

    return jsonNoStore({
      ok: true,
      sent: true,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function handleV1SignIn(
  request: Request,
  bindings: V1RuntimeBindings,
  options?: { nowMs?: number }
): Promise<Response> {
  const requestId = randomUUID();
  const nowMs = options?.nowMs ?? Date.now();

  try {
    assertTrustedOrigin(request, bindings, requestId);
    const body = await readJsonObjectBody(request, requestId);
    assertNoForbiddenFields(body, requestId);

    const rawEmail = typeof body.email === "string" ? body.email : "";
    const emailNormalized = normalizeEmail(rawEmail);
    const password = typeof body.password === "string" ? body.password : "";

    if (!isValidNormalizedEmail(emailNormalized) || password.length === 0) {
      throw new DalError(422, "INVALID_INPUT", requestId);
    }

    const clientIp = extractClientIp(request);
    await enforceRateLimit({
      db: bindings.db,
      action: "signin",
      clientIp,
      subjectKey: emailNormalized,
      nowMs,
      requestId,
    });

    const baseOrigin = new URL(bindings.betterAuthUrl).origin;
    const auth = createV1Auth(bindings);
    const forwardHeaders = new Headers();
    forwardHeaders.set("Content-Type", "application/json");
    forwardHeaders.set("Origin", request.headers.get("origin") ?? baseOrigin);

    const authResponse = await auth.handler(
      new Request(`${baseOrigin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify({
          email: emailNormalized,
          password,
          rememberMe: body.rememberMe !== false,
        }),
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
