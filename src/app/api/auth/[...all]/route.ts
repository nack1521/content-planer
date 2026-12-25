import { randomUUID } from "node:crypto";
import { createV1Auth } from "@/lib/v1/auth/better-auth";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
  withNoStoreHeaders,
} from "@/lib/v1/auth/csrf";
import {
  handleV1ResendVerification,
  handleV1SignIn,
  handleV1SignOut,
  handleV1Signup,
  handleV1VerifyEmail,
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

  // Intercept every public signup, verification, resend, and credential sign-in/out path
  // so direct POSTs to /api/auth/* cannot bypass Turnstile, rate limits, CSRF, or
  // single-use token + atomic domain provisioning invariants.
  if (method === "POST" && subpath.startsWith("/sign-up")) {
    return handleV1Signup(request, bindings);
  }

  if ((method === "GET" || method === "POST") && subpath === "/verify-email") {
    return handleV1VerifyEmail(request, bindings);
  }

  if (method === "POST" && subpath === "/send-verification-email") {
    return handleV1ResendVerification(request, bindings);
  }

  if (method === "POST" && subpath === "/sign-in/email") {
    return handleV1SignIn(request, bindings);
  }

  if (method === "POST" && subpath === "/sign-out") {
    return handleV1SignOut(request, bindings);
  }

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
