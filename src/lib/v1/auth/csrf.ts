import { NextResponse } from "next/server";
import { DalError } from "@/lib/v1/dal/errors";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function getAllowedOrigins(bindings: V1RuntimeBindings): Set<string> {
  const allowed = new Set<string>();
  allowed.add(new URL(bindings.betterAuthUrl).origin);
  if (bindings.trustedOrigins) {
    for (const origin of bindings.trustedOrigins) {
      allowed.add(origin);
    }
  }
  return allowed;
}

function extractOriginFromReferer(referer: string): string | null {
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

/**
 * Enforces exact trusted-origin CSRF protection on state-changing requests (SEC26).
 * Rejects cross-site Fetch metadata, untrusted Origin/Referer headers, and missing
 * origin metadata on cookie-authenticated mutations.
 */
export function assertTrustedOrigin(
  request: Request,
  bindings: V1RuntimeBindings,
  requestId: string
): void {
  if (!MUTATION_METHODS.has(request.method.toUpperCase())) {
    return;
  }

  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    throw new DalError(403, "CSRF_ORIGIN_DENIED", requestId);
  }

  const allowedOrigins = getAllowedOrigins(bindings);
  const originHeader = request.headers.get("origin")?.trim() ?? "";

  if (originHeader.length > 0) {
    if (originHeader === "null" || !allowedOrigins.has(originHeader)) {
      throw new DalError(403, "CSRF_ORIGIN_DENIED", requestId);
    }
    return;
  }

  const refererHeader = request.headers.get("referer")?.trim() ?? "";
  if (refererHeader.length > 0) {
    const refererOrigin = extractOriginFromReferer(refererHeader);
    if (!refererOrigin || !allowedOrigins.has(refererOrigin)) {
      throw new DalError(403, "CSRF_ORIGIN_DENIED", requestId);
    }
    return;
  }

  // Require Origin or Referer on all state-changing auth/tenant requests to prevent
  // cross-origin form/fetch CSRF bypasses.
  throw new DalError(403, "CSRF_ORIGIN_DENIED", requestId);
}

export function jsonNoStore(
  body: unknown,
  init?: { status?: number; headers?: HeadersInit }
): NextResponse {
  const headers = new Headers(init?.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Vary", "Cookie, Origin");
  return NextResponse.json(body, {
    status: init?.status ?? 200,
    headers,
  });
}

export function withNoStoreHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Vary", "Cookie, Origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function errorResponseFromUnknown(
  error: unknown,
  requestId: string
): NextResponse {
  if (error instanceof DalError) {
    return jsonNoStore(error.toSafeErrorPayload(), { status: error.status });
  }
  return jsonNoStore(
    {
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      requestId,
    },
    { status: 503 }
  );
}
