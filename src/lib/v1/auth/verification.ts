import { createHash, randomBytes, randomUUID } from "node:crypto";
import { V1_AUTH_ISSUER } from "@/lib/v1/auth/identity-adapter";
import { normalizeEmail } from "@/lib/v1/auth/normalize";
import {
  buildProvisioningBatchStatements,
  type ProvisionedUserResult,
} from "@/lib/v1/auth/provisioning";
import {
  buildInvariantGuardStatement,
  isBatchGuardFailureMessage,
} from "@/lib/v1/dal/batch";
import { DalError } from "@/lib/v1/dal/errors";

export const VERIFICATION_TOKEN_TTL_MS = 60 * 60 * 1000; // 60 minutes
const VERIFICATION_IDENTIFIER_PREFIX = "v1:email-verify:";

interface StoredVerificationPayload {
  authUserId: string;
  emailNormalized: string;
  expiresAtMs: number;
  consumedAt: number | null;
  claimId?: string | null;
}

interface AuthVerificationRow {
  id: string;
  identifier: string;
  value: string;
  expiresAt: string;
}

interface AuthUserRow {
  id: string;
  email: string;
  name: string;
  emailVerified: number;
}

function hashVerificationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function extractErrorMessage(error: unknown): string {
  if (!error || typeof error !== "object") {
    return "";
  }
  const msg =
    "message" in error && typeof error.message === "string" ? error.message : "";
  const causeMsg =
    "cause" in error &&
    error.cause &&
    typeof error.cause === "object" &&
    "message" in error.cause &&
    typeof error.cause.message === "string"
      ? error.cause.message
      : "";
  return `${msg} ${causeMsg}`;
}

export async function issueEmailVerificationToken(
  db: D1Database,
  params: {
    authUserId: string;
    email: string;
    ttlMs?: number;
    nowMs?: number;
    requestId?: string;
  }
): Promise<{ id: string; token: string; expiresAtMs: number; ttlMinutes: number }> {
  const requestId = params.requestId ?? randomUUID();
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? VERIFICATION_TOKEN_TTL_MS;
  const expiresAtMs = nowMs + ttlMs;
  const emailNormalized = normalizeEmail(params.email);

  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashVerificationToken(token);
  const identifier = `${VERIFICATION_IDENTIFIER_PREFIX}${tokenHash}`;
  const id = randomUUID();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(expiresAtMs).toISOString();

  const payload: StoredVerificationPayload = {
    authUserId: params.authUserId,
    emailNormalized,
    expiresAtMs,
    consumedAt: null,
    claimId: null,
  };

  try {
    await db
      .prepare(
        `INSERT INTO auth_verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(id, identifier, JSON.stringify(payload), expiresIso, nowIso, nowIso)
      .run();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  return {
    id,
    token,
    expiresAtMs,
    ttlMinutes: Math.max(1, Math.round(ttlMs / 60000)),
  };
}

/**
 * Verifies a single-use email verification token and atomically:
 * 1. Marks the token consumed (rejecting replay with 409 TOKEN_ALREADY_USED)
 * 2. Sets auth_user.emailVerified = 1
 * 3. Provisions domain users + Personal workspace + owner membership + default modules
 *    + user_preferences in the same atomic D1.batch() (idempotent if another valid
 *    token for the same auth_subject already provisioned the account).
 */
export async function verifyEmailTokenAndProvision(
  db: D1Database,
  params: {
    token: string;
    nowMs?: number;
    requestId?: string;
    extraBatchStatements?: readonly D1PreparedStatement[];
  }
): Promise<ProvisionedUserResult> {
  const requestId = params.requestId ?? randomUUID();
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rawToken = typeof params.token === "string" ? params.token.trim() : "";

  if (rawToken.length === 0 || rawToken.length > 512) {
    throw new DalError(401, "INVALID_TOKEN", requestId);
  }

  const identifier = `${VERIFICATION_IDENTIFIER_PREFIX}${hashVerificationToken(rawToken)}`;

  let verificationRow: AuthVerificationRow | null;
  try {
    verificationRow = await db
      .prepare(
        "SELECT id, identifier, value, expiresAt FROM auth_verification WHERE identifier = ? LIMIT 1"
      )
      .bind(identifier)
      .first<AuthVerificationRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!verificationRow) {
    throw new DalError(401, "INVALID_TOKEN", requestId);
  }

  let stored: StoredVerificationPayload;
  try {
    stored = JSON.parse(verificationRow.value) as StoredVerificationPayload;
  } catch {
    throw new DalError(401, "INVALID_TOKEN", requestId);
  }

  if (stored.consumedAt !== null) {
    throw new DalError(409, "TOKEN_ALREADY_USED", requestId);
  }

  if (stored.expiresAtMs <= nowMs) {
    throw new DalError(401, "TOKEN_EXPIRED", requestId);
  }

  let authUser: AuthUserRow | null;
  try {
    authUser = await db
      .prepare("SELECT id, email, name, emailVerified FROM auth_user WHERE id = ? LIMIT 1")
      .bind(stored.authUserId)
      .first<AuthUserRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!authUser || normalizeEmail(authUser.email) !== stored.emailNormalized) {
    throw new DalError(401, "INVALID_TOKEN", requestId);
  }

  // Check if this (auth_issuer, auth_subject) was already provisioned (e.g. via an earlier valid token).
  let existing: { user_id: string; workspace_id: string | null } | null;
  try {
    existing = await db
      .prepare(
        `SELECT u.id AS user_id, w.id AS workspace_id
         FROM users u
         LEFT JOIN workspaces w ON w.personal_user_id = u.id
         WHERE u.auth_issuer = ? AND u.auth_subject = ?
         LIMIT 1`
      )
      .bind(V1_AUTH_ISSUER, authUser.id)
      .first<{ user_id: string; workspace_id: string | null }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  const claimId = randomUUID();
  const consumeTokenSql = `
    UPDATE auth_verification
    SET value = json_set(value, '$.consumedAt', ?, '$.claimId', ?),
        updatedAt = ?
    WHERE id = ?
      AND json_extract(value, '$.consumedAt') IS NULL
      AND CAST(json_extract(value, '$.expiresAtMs') AS INTEGER) > ?
  `;

  if (existing && existing.workspace_id) {
    // Still enforce single-use consumption on this token atomically without touching
    // existing user/workspace/module rows.
    const results = await db.batch([
      db
        .prepare(consumeTokenSql)
        .bind(nowMs, claimId, nowIso, verificationRow.id, nowMs),
      db
        .prepare("UPDATE auth_user SET emailVerified = 1, updatedAt = ? WHERE id = ?")
        .bind(nowIso, authUser.id),
      buildInvariantGuardStatement(db, {
        workspaceId: existing.workspace_id,
        requestId,
        nowMs,
        conditionSql:
          "json_extract((SELECT value FROM auth_verification WHERE id = ?), '$.claimId') = ?",
        conditionBindings: [verificationRow.id, claimId],
      }),
    ]).catch((error) => {
      const msg = extractErrorMessage(error);
      if (isBatchGuardFailureMessage(msg)) {
        throw new DalError(409, "TOKEN_ALREADY_USED", requestId);
      }
      throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
    });
    void results;

    return {
      userId: existing.user_id,
      personalWorkspaceId: existing.workspace_id,
      created: false,
    };
  }

  const userId = randomUUID();
  const personalWorkspaceId = randomUUID();
  const displayName = authUser.name.trim() || "User";

  const provisioningStatements = buildProvisioningBatchStatements(db, {
    userId,
    personalWorkspaceId,
    authSubject: authUser.id,
    emailNormalized: stored.emailNormalized,
    displayName,
    emailVerifiedAt: nowMs,
    requestId,
    nowMs,
    extraBatchStatements: params.extraBatchStatements,
  });

  const atomicStatements: D1PreparedStatement[] = [
    db
      .prepare(consumeTokenSql)
      .bind(nowMs, claimId, nowIso, verificationRow.id, nowMs),
    db
      .prepare("UPDATE auth_user SET emailVerified = 1, updatedAt = ? WHERE id = ?")
      .bind(nowIso, authUser.id),
    ...provisioningStatements,
    buildInvariantGuardStatement(db, {
      workspaceId: personalWorkspaceId,
      requestId,
      nowMs,
      conditionSql:
        "json_extract((SELECT value FROM auth_verification WHERE id = ?), '$.claimId') = ?",
      conditionBindings: [verificationRow.id, claimId],
    }),
  ];

  try {
    await db.batch(atomicStatements);
    return {
      userId,
      personalWorkspaceId,
      created: true,
    };
  } catch (error) {
    const msg = extractErrorMessage(error);

    if (isBatchGuardFailureMessage(msg)) {
      throw new DalError(409, "TOKEN_ALREADY_USED", requestId);
    }

    if (/UNIQUE constraint failed/i.test(msg)) {
      // Concurrent verification using a second valid token for the same auth_subject:
      // re-read by (auth_issuer, auth_subject) ONLY; never merge distinct subjects by email.
      const winner = await db
        .prepare(
          `SELECT u.id AS user_id, w.id AS workspace_id
           FROM users u
           LEFT JOIN workspaces w ON w.personal_user_id = u.id
           WHERE u.auth_issuer = ? AND u.auth_subject = ?
           LIMIT 1`
        )
        .bind(V1_AUTH_ISSUER, authUser.id)
        .first<{ user_id: string; workspace_id: string | null }>();

      if (winner && winner.workspace_id) {
        // Consume this distinct token so it cannot be replayed later.
        const consumeRes = await db
          .prepare(consumeTokenSql)
          .bind(nowMs, claimId, nowIso, verificationRow.id, nowMs)
          .run();
        if ((consumeRes.meta?.changes ?? 0) !== 1) {
          throw new DalError(409, "TOKEN_ALREADY_USED", requestId);
        }
        return {
          userId: winner.user_id,
          personalWorkspaceId: winner.workspace_id,
          created: false,
        };
      }

      throw new DalError(409, "CONFLICT", requestId);
    }

    if (/FOREIGN KEY constraint failed|CHECK constraint failed|NOT NULL/i.test(msg)) {
      throw new DalError(422, "INVALID_INPUT", requestId);
    }

    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
}
