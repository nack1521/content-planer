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

interface AtomicRateLimitRow {
  allowed: number;
  count: number;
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
  const effectiveCooldownMs = cooldownMs ?? 0;

  // Single atomic SQLite UPSERT + RETURNING eliminates read-modify-write lost updates
  // under concurrent Promise.all requests against D1.
  let row: AtomicRateLimitRow | null;
  try {
    row = await db
      .prepare(
        `INSERT INTO auth_verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES (
           ?,
           ?,
           json_object('count', 1, 'windowStartMs', ?, 'lastAttemptMs', ?, 'allowed', 1),
           ?,
           ?,
           ?
         )
         ON CONFLICT(id) DO UPDATE SET
           expiresAt = CASE
             WHEN json_valid(auth_verification.value) = 1
              AND (? - CAST(COALESCE(json_extract(auth_verification.value, '$.windowStartMs'), 0) AS INTEGER)) < ?
             THEN auth_verification.expiresAt
             ELSE excluded.expiresAt
           END,
           value = CASE
             WHEN json_valid(auth_verification.value) = 1
              AND (? - CAST(COALESCE(json_extract(auth_verification.value, '$.windowStartMs'), 0) AS INTEGER)) < ?
             THEN CASE
               WHEN (? > 0 AND (? - CAST(COALESCE(json_extract(auth_verification.value, '$.lastAttemptMs'), 0) AS INTEGER)) < ?)
                 OR CAST(COALESCE(json_extract(auth_verification.value, '$.count'), 0) AS INTEGER) >= ?
               THEN json_object(
                 'count', CAST(COALESCE(json_extract(auth_verification.value, '$.count'), 0) AS INTEGER),
                 'windowStartMs', CAST(COALESCE(json_extract(auth_verification.value, '$.windowStartMs'), 0) AS INTEGER),
                 'lastAttemptMs', CAST(COALESCE(json_extract(auth_verification.value, '$.lastAttemptMs'), 0) AS INTEGER),
                 'allowed', 0
               )
               ELSE json_object(
                 'count', CAST(COALESCE(json_extract(auth_verification.value, '$.count'), 0) AS INTEGER) + 1,
                 'windowStartMs', CAST(COALESCE(json_extract(auth_verification.value, '$.windowStartMs'), 0) AS INTEGER),
                 'lastAttemptMs', ?,
                 'allowed', 1
               )
             END
             ELSE json_object('count', 1, 'windowStartMs', ?, 'lastAttemptMs', ?, 'allowed', 1)
           END,
           updatedAt = excluded.updatedAt
         RETURNING
           CAST(json_extract(value, '$.allowed') AS INTEGER) AS allowed,
           CAST(json_extract(value, '$.count') AS INTEGER) AS count`
      )
      .bind(
        identifier,
        identifier,
        nowMs,
        nowMs,
        expiresIso,
        nowIso,
        nowIso,
        nowMs,
        rule.windowMs,
        nowMs,
        rule.windowMs,
        effectiveCooldownMs,
        nowMs,
        effectiveCooldownMs,
        rule.maxRequests,
        nowMs,
        nowMs,
        nowMs
      )
      .first<AtomicRateLimitRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!row || row.allowed !== 1) {
    throw new DalError(429, "RATE_LIMITED", requestId);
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
