import { randomUUID } from "node:crypto";
import { V1_AUTH_ISSUER } from "@/lib/v1/auth/identity-adapter";
import { normalizeEmail } from "@/lib/v1/auth/normalize";
import { buildInvariantGuardStatement } from "@/lib/v1/dal/batch";
import { DalError } from "@/lib/v1/dal/errors";
import { MODULE_KEYS } from "@/lib/v1/dal/scope";

export interface ProvisionVerifiedUserParams {
  authSubject: string;
  email: string;
  displayName?: string;
  emailVerifiedAt?: number;
  requestId?: string;
  nowMs?: number;
  /** Optional extra statements placed inside the atomic D1 batch (e.g. rollback tests). */
  extraBatchStatements?: readonly D1PreparedStatement[];
}

export interface ProvisionedUserResult {
  userId: string;
  personalWorkspaceId: string;
  created: boolean;
}

interface ExistingProvisionRow {
  user_id: string;
  workspace_id: string | null;
}

interface AuthUserRow {
  id: string;
  email: string;
  name: string;
  emailVerified: number;
}

function buildDefaultPersonalWorkspaceName(displayName: string): string {
  const trimmed = displayName.trim();
  if (trimmed.length === 0) {
    return "Personal Workspace";
  }
  return `${trimmed.slice(0, 80)} Personal`;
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

export function buildProvisioningBatchStatements(
  db: D1Database,
  params: {
    userId: string;
    personalWorkspaceId: string;
    authSubject: string;
    emailNormalized: string;
    displayName: string;
    emailVerifiedAt: number;
    requestId: string;
    nowMs: number;
    extraBatchStatements?: readonly D1PreparedStatement[];
  }
): D1PreparedStatement[] {
  const {
    userId,
    personalWorkspaceId,
    authSubject,
    emailNormalized,
    displayName,
    emailVerifiedAt,
    requestId,
    nowMs,
  } = params;
  const workspaceName = buildDefaultPersonalWorkspaceName(displayName);

  const statements: D1PreparedStatement[] = [
    // Guard against unverified auth_user at SQL level: if emailVerified != 1, 0 rows insert
    // and the subsequent FK to users(id) aborts the entire atomic batch.
    db
      .prepare(
        `INSERT INTO users (
           id, auth_issuer, auth_subject, display_name, email_normalized,
           email_verified_at, state, created_at, updated_at, version
         )
         SELECT ?, ?, ?, ?, ?, ?, 'active', ?, ?, 1
         WHERE EXISTS (
           SELECT 1 FROM auth_user
           WHERE id = ? AND emailVerified = 1
         )`
      )
      .bind(
        userId,
        V1_AUTH_ISSUER,
        authSubject,
        displayName,
        emailNormalized,
        emailVerifiedAt,
        nowMs,
        nowMs,
        authSubject
      ),
    db
      .prepare(
        `INSERT INTO workspaces (
           id, kind, name, personal_user_id, state, timezone, currency,
           created_at, updated_at, version
         ) VALUES (?, 'personal', ?, ?, 'active', 'Asia/Bangkok', 'THB', ?, ?, 1)`
      )
      .bind(personalWorkspaceId, workspaceName, userId, nowMs, nowMs),
    db
      .prepare(
        `INSERT INTO workspace_members (
           workspace_id, user_id, role, state, joined_at,
           created_at, updated_at, version
         ) VALUES (?, ?, 'owner', 'active', ?, ?, ?, 1)`
      )
      .bind(personalWorkspaceId, userId, nowMs, nowMs, nowMs),
    ...MODULE_KEYS.map((moduleKey) =>
      db
        .prepare(
          `INSERT INTO workspace_modules (
             workspace_id, module_key, enabled, updated_by,
             created_at, updated_at, version
           ) VALUES (?, ?, 1, ?, ?, ?, 1)`
        )
        .bind(personalWorkspaceId, moduleKey, userId, nowMs, nowMs)
    ),
    db
      .prepare(
        `INSERT INTO user_preferences (
           user_id, locale, theme, default_platforms_json,
           created_at, updated_at, version
         ) VALUES (?, 'th', 'light', '[]', ?, ?, 1)`
      )
      .bind(userId, nowMs, nowMs),
    db
      .prepare(
        `INSERT INTO audit_events (
           id, workspace_id, actor_user_id, actor_type, action,
           entity_type, entity_id, request_id, safe_diff_json, occurred_at
         ) VALUES (?, ?, ?, 'system', 'user.provisioned', 'workspace', ?, ?, ?, ?)`
      )
      .bind(
        randomUUID(),
        personalWorkspaceId,
        userId,
        personalWorkspaceId,
        requestId,
        JSON.stringify({ kind: "personal", modulesCount: MODULE_KEYS.length }),
        nowMs
      ),
  ];

  if (params.extraBatchStatements && params.extraBatchStatements.length > 0) {
    statements.push(...params.extraBatchStatements);
  }

  statements.push(
    buildInvariantGuardStatement(db, {
      workspaceId: personalWorkspaceId,
      requestId,
      nowMs,
      conditionSql: `
        EXISTS (SELECT 1 FROM users WHERE id = ? AND auth_issuer = ? AND auth_subject = ? AND state = 'active')
        AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND kind = 'personal' AND personal_user_id = ? AND state = 'active')
        AND EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND role = 'owner' AND state = 'active')
      `,
      conditionBindings: [
        userId,
        V1_AUTH_ISSUER,
        authSubject,
        personalWorkspaceId,
        userId,
        personalWorkspaceId,
        userId,
      ],
    })
  );

  return statements;
}

async function findExistingProvisionBySubject(
  db: D1Database,
  authSubject: string
): Promise<ExistingProvisionRow | null> {
  return db
    .prepare(
      `SELECT u.id AS user_id, w.id AS workspace_id
       FROM users u
       LEFT JOIN workspaces w ON w.personal_user_id = u.id
       WHERE u.auth_issuer = ? AND u.auth_subject = ?
       LIMIT 1`
    )
    .bind(V1_AUTH_ISSUER, authSubject)
    .first<ExistingProvisionRow>();
}

/**
 * Atomically provisions domain users + Personal workspace + owner membership +
 * default workspace_modules + user_preferences for a verified ('better-auth', authSubject).
 * - Refuses unverified auth_user (0 domain rows created).
 * - Idempotent on repeated or concurrent calls for the same (auth_issuer, auth_subject)
 *   without resetting existing roles, modules, or preferences.
 * - Never links or merges distinct auth_subjects on email collision (throws 409 CONFLICT).
 */
export async function provisionVerifiedUserAtomic(
  db: D1Database,
  params: ProvisionVerifiedUserParams
): Promise<ProvisionedUserResult> {
  const requestId = params.requestId ?? randomUUID();
  const nowMs = params.nowMs ?? Date.now();
  const emailNormalized = normalizeEmail(params.email);

  let authUser: AuthUserRow | null;
  try {
    authUser = await db
      .prepare("SELECT id, email, name, emailVerified FROM auth_user WHERE id = ? LIMIT 1")
      .bind(params.authSubject)
      .first<AuthUserRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!authUser || authUser.emailVerified !== 1) {
    throw new DalError(403, "EMAIL_UNVERIFIED", requestId);
  }

  if (normalizeEmail(authUser.email) !== emailNormalized) {
    throw new DalError(403, "FORBIDDEN", requestId);
  }

  let existing: ExistingProvisionRow | null;
  try {
    existing = await findExistingProvisionBySubject(db, params.authSubject);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (existing && existing.workspace_id) {
    return {
      userId: existing.user_id,
      personalWorkspaceId: existing.workspace_id,
      created: false,
    };
  }

  const userId = randomUUID();
  const personalWorkspaceId = randomUUID();
  const displayName = (params.displayName ?? authUser.name ?? "").trim() || "User";
  const statements = buildProvisioningBatchStatements(db, {
    userId,
    personalWorkspaceId,
    authSubject: params.authSubject,
    emailNormalized,
    displayName,
    emailVerifiedAt: params.emailVerifiedAt ?? nowMs,
    requestId,
    nowMs,
    extraBatchStatements: params.extraBatchStatements,
  });

  try {
    await db.batch(statements);
    return {
      userId,
      personalWorkspaceId,
      created: true,
    };
  } catch (error) {
    const msg = extractErrorMessage(error);

    if (/UNIQUE constraint failed/i.test(msg)) {
      // Distinguish concurrent duplicate for the SAME auth_subject from email collision
      // with a DIFFERENT auth_subject. Never merge distinct subjects by email (§4.2).
      const winner = await findExistingProvisionBySubject(db, params.authSubject);
      if (winner && winner.workspace_id) {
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
