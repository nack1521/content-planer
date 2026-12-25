import { randomUUID } from "node:crypto";
import { createV1Auth } from "@/lib/v1/auth/better-auth";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
  withNoStoreHeaders,
} from "@/lib/v1/auth/csrf";
import {
  handleV1GoogleSignIn,
  handleV1SendOtp,
  handleV1SignOut,
  handleV1VerifyOtp,
} from "@/lib/v1/auth/service";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const dynamic = "force-dynamic";

function normalizeAuthSubpath(request: Request): string {
  const pathname = new URL(request.url).pathname;
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed.startsWith("/api/auth")
    ? trimmed.slice("/api/auth".length) || "/"
    : trimmed;
}

function isDisabledPasswordOrLegacyRoute(subpath: string): boolean {
  return (
    subpath.startsWith("/sign-up") ||
    subpath === "/sign-in/email" ||
    subpath.startsWith("/forget-password") ||
    subpath.startsWith("/request-password-reset") ||
    subpath.startsWith("/reset-password") ||
    subpath === "/change-password" ||
    subpath === "/set-password" ||
    subpath === "/email-otp/request-password-reset" ||
    subpath === "/email-otp/reset-password" ||
    subpath === "/email-otp/check-verification-otp" ||
    subpath === "/email-otp/verify-email" ||
    subpath === "/verify-email" ||
    subpath === "/send-verification-email"
  );
}

async function handleAuthRequest(request: Request): Promise<Response> {
  const requestId = randomUUID();
  const bindingResult = await getV1RuntimeBindings();
  if (!bindingResult.ok) {
    return jsonNoStore(
      {
        error: bindingResult.code,
        code: bindingResult.code,
        missing: bindingResult.missing,
        requestId,
      },
      { status: 503 }
    );
  }

  const bindings = bindingResult.bindings;
  const method = request.method.toUpperCase();
  const subpath = normalizeAuthSubpath(request);

  // Permanently disable all password, password-reset, and legacy email-verification endpoints.
  if (isDisabledPasswordOrLegacyRoute(subpath)) {
    return jsonNoStore(
      {
        ok: false,
        code: "PASSWORD_AUTH_DISABLED",
        requestId,
      },
      { status: 410 }
    );
  }

  // Intercept passwordless OTP & Google OAuth entry points so direct calls to /api/auth/*
  // cannot bypass Turnstile, D1 rate limits, CSRF/Origin, or open-redirect checks.
  if (method === "POST" && subpath === "/email-otp/send-verification-otp") {
    return handleV1SendOtp(request, bindings);
  }

  if (method === "POST" && subpath === "/sign-in/email-otp") {
    return handleV1VerifyOtp(request, bindings);
  }

  if (method === "POST" && subpath === "/sign-in/social") {
    return handleV1GoogleSignIn(request, bindings);
  }

  if (method === "POST" && subpath === "/sign-out") {
    return handleV1SignOut(request, bindings);
  }

  // Allow GET /api/auth/callback/google and safe read endpoints cleanly with private, no-store.
  try {
    assertTrustedOrigin(request, bindings, requestId);
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }

  const auth = createV1Auth(bindings);
  const response = await auth.handler(request);
  return withNoStoreHeaders(response);
}

export async function GET(request: Request): Promise<Response> {
  return handleAuthRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleAuthRequest(request);
}
