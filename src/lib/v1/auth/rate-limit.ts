import { createHash, randomUUID } from "node:crypto";
import { DalError } from "@/lib/v1/dal/errors";

export type RateLimitAction =
  | "signup"
  | "signin"
  | "resend_verification"
  | "invite_accept";

export interface RateLimitRule {
  maxRequests: number;
  windowMs: number;
}

export interface RateLimitPolicy {
  perIp: RateLimitRule;
  perSubject?: RateLimitRule;
  cooldownMs?: number;
}

export const DEFAULT_RATE_LIMIT_POLICIES: Record<RateLimitAction, RateLimitPolicy> = {
  signup: {
    perIp: { maxRequests: 10, windowMs: 15 * 60 * 1000 },
    perSubject: { maxRequests: 5, windowMs: 15 * 60 * 1000 },
  },
  signin: {
    perIp: { maxRequests: 25, windowMs: 15 * 60 * 1000 },
    perSubject: { maxRequests: 10, windowMs: 15 * 60 * 1000 },
  },
  resend_verification: {
    perIp: { maxRequests: 12, windowMs: 15 * 60 * 1000 },
    perSubject: { maxRequests: 5, windowMs: 60 * 60 * 1000 },
    cooldownMs: 60 * 1000,
  },
  invite_accept: {
    perIp: { maxRequests: 20, windowMs: 15 * 60 * 1000 },
    perSubject: { maxRequests: 10, windowMs: 15 * 60 * 1000 },
  },
};

function hashKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

interface BucketPayload {
  count: number;
  windowStartMs: number;
  lastAttemptMs: number;
}

async function consumeBucket(
  db: D1Database,
  identifier: string,
  rule: RateLimitRule,
  cooldownMs: number | undefined,
  nowMs: number,
  requestId: string
): Promise<void> {
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + rule.windowMs).toISOString();

  let row: { id: string; value: string } | null;
  try {
    row = await db
      .prepare("SELECT id, value FROM auth_verification WHERE identifier = ? LIMIT 1")
      .bind(identifier)
      .first<{ id: string; value: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  let payload: BucketPayload | null = null;
  if (row) {
    try {
      payload = JSON.parse(row.value) as BucketPayload;
    } catch {
      payload = null;
    }
  }

  if (payload && nowMs - payload.windowStartMs < rule.windowMs) {
    if (cooldownMs && nowMs - payload.lastAttemptMs < cooldownMs) {
      throw new DalError(429, "RATE_LIMITED", requestId);
    }
    if (payload.count >= rule.maxRequests) {
      throw new DalError(429, "RATE_LIMITED", requestId);
    }

    const updated: BucketPayload = {
      count: payload.count + 1,
      windowStartMs: payload.windowStartMs,
      lastAttemptMs: nowMs,
    };

    try {
      await db
        .prepare(
          `UPDATE auth_verification
           SET value = ?, expiresAt = ?, updatedAt = ?
           WHERE id = ?`
        )
        .bind(JSON.stringify(updated), expiresIso, nowIso, row!.id)
        .run();
    } catch {
      throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
    }
    return;
  }

  const fresh: BucketPayload = {
    count: 1,
    windowStartMs: nowMs,
    lastAttemptMs: nowMs,
  };

  try {
    await db
      .prepare(
        `INSERT INTO auth_verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           value = excluded.value,
           expiresAt = excluded.expiresAt,
           updatedAt = excluded.updatedAt`
      )
      .bind(identifier, identifier, JSON.stringify(fresh), expiresIso, nowIso, nowIso)
      .run();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
}

export interface EnforceRateLimitParams {
  db: D1Database;
  action: RateLimitAction;
  clientIp: string;
  subjectKey?: string;
  nowMs?: number;
  requestId?: string;
  policyOverride?: RateLimitPolicy;
}

/**
 * Enforces D1-backed per-IP and per-email/user throttling and resend cooldowns.
 * Fails closed with 429 RATE_LIMITED when exceeded or 503 SERVICE_UNAVAILABLE on D1 outage.
 */
export async function enforceRateLimit(
  params: EnforceRateLimitParams
): Promise<void> {
  const requestId = params.requestId ?? randomUUID();
  const nowMs = params.nowMs ?? Date.now();
  const policy = params.policyOverride ?? DEFAULT_RATE_LIMIT_POLICIES[params.action];

  const ipId = `v1:rl:${params.action}:ip:${hashKey(params.clientIp || "unknown")}`;
  await consumeBucket(dbOrThrow(params.db, requestId), ipId, policy.perIp, undefined, nowMs, requestId);

  if (policy.perSubject && params.subjectKey && params.subjectKey.trim().length > 0) {
    const normalizedSubject = params.subjectKey.trim().toLowerCase();
    const subjectId = `v1:rl:${params.action}:sub:${hashKey(normalizedSubject)}`;
    await consumeBucket(
      params.db,
      subjectId,
      policy.perSubject,
      policy.cooldownMs,
      nowMs,
      requestId
    );
  }
}

function dbOrThrow(db: D1Database | undefined, requestId: string): D1Database {
  if (!db) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
  return db;
}
