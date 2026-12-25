import { createHash, randomUUID } from "node:crypto";
import { DalError } from "@/lib/v1/dal/errors";
import {
  isLocalMockProviderAllowed,
  type V1RuntimeBindings,
} from "@/lib/v1/runtime/cloudflare";

const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 5000;
const TURNSTILE_REPLAY_WINDOW_MS = 10 * 60 * 1000;

export const MOCK_TURNSTILE_EXPIRED = "mock-turnstile-expired";
export const MOCK_TURNSTILE_INVALID = "mock-turnstile-invalid";
export const MOCK_TURNSTILE_TIMEOUT = "mock-turnstile-timeout";
export const MOCK_TURNSTILE_VALID_PREFIX = "mock-turnstile-ok-";

interface TurnstileSiteVerifyResponse {
  success?: boolean;
  hostname?: string;
  "error-codes"?: string[];
}

export function extractTurnstileToken(
  request: Request,
  parsedBody?: Record<string, unknown> | null
): string | null {
  const fromHeader =
    request.headers.get("cf-turnstile-response") ??
    request.headers.get("x-turnstile-token");
  if (typeof fromHeader === "string" && fromHeader.trim().length > 0) {
    return fromHeader.trim();
  }

  if (parsedBody && typeof parsedBody === "object") {
    const candidate =
      parsedBody["cf-turnstile-response"] ??
      parsedBody.cfTurnstileResponse ??
      parsedBody.turnstileToken;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  return null;
}

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) {
    return cfIp;
  }
  const forwarded = request.headers.get("x-forwarded-for")?.trim();
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) {
      return first;
    }
  }
  return "unknown";
}

function hashTurnstileToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function consumeTurnstileReplayGuard(
  db: D1Database,
  tokenHash: string,
  requestId: string,
  nowMs: number
): Promise<void> {
  const identifier = `v1:turnstile-used:${tokenHash}`;
  const expiresIso = new Date(nowMs + TURNSTILE_REPLAY_WINDOW_MS).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  let existing: { id: string } | null;
  try {
    existing = await db
      .prepare("SELECT id FROM auth_verification WHERE identifier = ? LIMIT 1")
      .bind(identifier)
      .first<{ id: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (existing) {
    throw new DalError(403, "TURNSTILE_FAILED", requestId, "Turnstile token replayed");
  }

  try {
    // Use deterministic id = identifier so concurrent replay races fail on PRIMARY KEY.
    await db
      .prepare(
        `INSERT INTO auth_verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(identifier, identifier, "used", expiresIso, nowIso, nowIso)
      .run();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/UNIQUE|PRIMARY KEY/i.test(msg)) {
      throw new DalError(403, "TURNSTILE_FAILED", requestId, "Turnstile token replayed");
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
}

export interface VerifyTurnstileParams {
  token: string | null | undefined;
  remoteIp?: string;
  bindings: V1RuntimeBindings;
  requestId?: string;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Verifies a Cloudflare Turnstile token server-side before creating any auth_user.
 * - Fails closed on missing, invalid, expired, or replayed token -> 403 TURNSTILE_FAILED
 * - Fails closed on provider timeout/network/config outage -> 503 SERVICE_UNAVAILABLE
 * - Local mock verifier is strictly restricted to CP_ENV === 'local' | 'test' with
 *   V1_ALLOW_LOCAL_MOCK_PROVIDERS=1; never active in preview or production.
 */
export async function verifyTurnstileToken(
  params: VerifyTurnstileParams
): Promise<void> {
  const requestId = params.requestId ?? randomUUID();
  const nowMs = params.nowMs ?? Date.now();
  const token = typeof params.token === "string" ? params.token.trim() : "";

  if (token.length === 0 || token.length > 2048) {
    throw new DalError(403, "TURNSTILE_FAILED", requestId, "Missing Turnstile token");
  }

  const useMock =
    isLocalMockProviderAllowed(params.bindings) &&
    !params.bindings.turnstileSecretKey;

  if (useMock) {
    if (token === MOCK_TURNSTILE_TIMEOUT) {
      throw new DalError(
        503,
        "SERVICE_UNAVAILABLE",
        requestId,
        "Turnstile verification provider timed out"
      );
    }
    if (
      token === MOCK_TURNSTILE_EXPIRED ||
      token === MOCK_TURNSTILE_INVALID ||
      !token.startsWith(MOCK_TURNSTILE_VALID_PREFIX)
    ) {
      throw new DalError(403, "TURNSTILE_FAILED", requestId, "Invalid Turnstile token");
    }
    await consumeTurnstileReplayGuard(
      params.bindings.db,
      hashTurnstileToken(token),
      requestId,
      nowMs
    );
    return;
  }

  const secret = params.bindings.turnstileSecretKey;
  if (!secret) {
    throw new DalError(
      503,
      "SERVICE_UNAVAILABLE",
      requestId,
      "Turnstile server secret is not configured"
    );
  }

  const tokenHash = hashTurnstileToken(token);
  const fetcher = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURNSTILE_TIMEOUT_MS);

  let response: Response;
  try {
    const form = new URLSearchParams();
    form.set("secret", secret);
    form.set("response", token);
    if (params.remoteIp && params.remoteIp !== "unknown") {
      form.set("remoteip", params.remoteIp);
    }

    response = await fetcher(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: controller.signal,
    });
  } catch {
    throw new DalError(
      503,
      "SERVICE_UNAVAILABLE",
      requestId,
      "Turnstile verification request failed"
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new DalError(
      503,
      "SERVICE_UNAVAILABLE",
      requestId,
      "Turnstile verification provider error"
    );
  }

  let data: TurnstileSiteVerifyResponse;
  try {
    data = (await response.json()) as TurnstileSiteVerifyResponse;
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (data.success !== true) {
    throw new DalError(403, "TURNSTILE_FAILED", requestId, "Turnstile verification failed");
  }

  await consumeTurnstileReplayGuard(params.bindings.db, tokenHash, requestId, nowMs);
}
