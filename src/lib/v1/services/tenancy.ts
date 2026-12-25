import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { StrictVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { isValidNormalizedEmail, normalizeEmail } from "@/lib/v1/auth/normalize";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_USER_EXISTS_SQL,
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  buildInvariantGuardStatement,
  executeGuardedBatch,
  isBatchGuardFailureMessage,
} from "@/lib/v1/dal/batch";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import {
  computePayloadHash,
  IDEMPOTENCY_WINDOW_MS,
} from "@/lib/v1/dal/idempotency";
import {
  assertValidScope,
  MODULE_KEYS,
  type ModuleKey,
  type Scope,
  type WorkspaceKind,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import { createEmailAdapter, type EmailAdapter } from "@/lib/v1/email/index";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const INVITE_TTL_DAYS = 7;
export const INVITE_TTL_MS = INVITE_TTL_DAYS * 24 * 60 * 60 * 1000;

export const INVITABLE_ROLES = [
  "manager",
  "secretary",
  "kol",
  "viewer",
] as const;

export type InvitableRole = (typeof INVITABLE_ROLES)[number];

const INVITABLE_ROLE_SET = new Set<string>(INVITABLE_ROLES);
const OWNER_DEMOTION_ROLES = new Set<string>(["manager", "secretary", "viewer"]);

function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function assertInvitableRole(value: unknown, requestId: string): InvitableRole {
  if (typeof value !== "string" || !INVITABLE_ROLE_SET.has(value)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid workspace member role");
  }
  return value as InvitableRole;
}

function assertTeamWorkspaceScope(scope: Scope): void {
  assertValidScope(scope);
  if (scope.workspaceKind !== "team") {
    throw new DalError(403, "FORBIDDEN", scope.requestId, "Team workspace required");
  }
}

function assertTeamOwnerScope(scope: Scope): void {
  assertTeamWorkspaceScope(scope);
  if (scope.role !== "owner") {
    throw new DalError(403, "FORBIDDEN", scope.requestId, "Team owner role required");
  }
}

export interface WorkspaceSummaryDto {
  id: string;
  kind: WorkspaceKind;
  name: string;
  role: WorkspaceRole;
  timezone: string;
  currency: string;
  joinedAt: number;
  version: number;
}

interface WorkspaceListRow {
  id: string;
  kind: WorkspaceKind;
  name: string;
  role: WorkspaceRole;
  timezone: string;
  currency: string;
  joined_at: number;
  version: number;
}

/**
 * Lists ONLY active workspaces where the verified domain user is an active member.
 * Double-checks personal_user_id ownership invariant on personal workspaces (SEC07).
 */
export async function listUserWorkspaces(
  identity: StrictVerifiedIdentity,
  bindings: V1RuntimeBindings,
  requestId: string
): Promise<WorkspaceSummaryDto[]> {
  try {
    const result = await bindings.db
      .prepare(
        `SELECT
           w.id,
           w.kind,
           w.name,
           m.role,
           w.timezone,
           w.currency,
           m.joined_at,
           w.version
         FROM workspaces w
         INNER JOIN workspace_members m
           ON m.workspace_id = w.id AND m.user_id = ?
         WHERE w.state = 'active'
           AND m.state = 'active'
           AND (w.kind = 'team' OR (w.kind = 'personal' AND w.personal_user_id = ?))
         ORDER BY CASE WHEN w.kind = 'personal' THEN 0 ELSE 1 END, w.created_at ASC, w.id ASC`
      )
      .bind(identity.domainUserId, identity.domainUserId)
      .all<WorkspaceListRow>();

    return (result.results ?? []).map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      role: row.role,
      timezone: row.timezone,
      currency: row.currency,
      joinedAt: row.joined_at,
      version: row.version,
    }));
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
}

export interface CreatedWorkspaceResult {
  workspace: WorkspaceSummaryDto;
  replayed: boolean;
}

interface PersonalWorkspaceIdRow {
  id: string;
}

interface MutationReplayRow {
  payload_hash: string;
  resource_id: string | null;
  result_json: string | null;
  expires_at: number;
}

async function assertWorkspaceReplayAccess(
  db: D1Database,
  workspaceId: string,
  userId: string,
  requestId: string
): Promise<void> {
  let row: { user_state: string; workspace_state: string; member_state: string } | null;
  try {
    row = await db
      .prepare(
        `SELECT u.state AS user_state, w.state AS workspace_state, m.state AS member_state
         FROM users u
         INNER JOIN workspaces w ON w.id = ?
         INNER JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = u.id
         WHERE u.id = ?
         LIMIT 1`
      )
      .bind(workspaceId, userId)
      .first<{ user_state: string; workspace_state: string; member_state: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!row || row.user_state !== "active") {
    throw new DalError(403, "USER_SUSPENDED", requestId);
  }
  if (row.workspace_state !== "active" || row.member_state !== "active") {
    throw new DalError(404, "NOT_FOUND", requestId);
  }
}

/**
 * Atomically creates a new Team workspace with caller as active owner + all default modules.
 * Supports 24h idempotency (anchored on caller's Personal workspace) and rejects
 * mass assignment or duplicate Personal workspace creation (SEC06 / SEC15).
 */
export async function createTeamWorkspace(
  identity: StrictVerifiedIdentity,
  bindings: V1RuntimeBindings,
  params: {
    body: Record<string, unknown>;
    idempotencyKey?: string | null;
    requestId: string;
    nowMs?: number;
  }
): Promise<CreatedWorkspaceResult> {
  const { body, requestId } = params;
  const nowMs = params.nowMs ?? Date.now();

  assertNoForbiddenFields(body, requestId, [
    "personaluserid",
    "personal_user_id",
    "state",
    "owneruserid",
    "owner_user_id",
  ]);

  if (body.kind !== undefined && body.kind !== "team") {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "Only team workspaces can be created"
    );
  }

  const rawName = typeof body.name === "string" ? body.name.trim() : "";
  if (rawName.length === 0 || rawName.length > 120) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Workspace name is required");
  }

  const rawKey =
    (typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim() : "") ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "");
  const requestKey = rawKey.length > 0 ? rawKey : null;
  if (requestKey && requestKey.length > 128) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid idempotency key");
  }

  // Locate caller's Personal workspace for atomic idempotency tracking.
  let personalWs: PersonalWorkspaceIdRow | null = null;
  if (requestKey) {
    try {
      personalWs = await bindings.db
        .prepare(
          `SELECT id FROM workspaces
           WHERE kind = 'personal' AND personal_user_id = ? AND state = 'active'
           LIMIT 1`
        )
        .bind(identity.domainUserId)
        .first<PersonalWorkspaceIdRow>();
    } catch {
      throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
    }
  }

  const payloadHash = computePayloadHash({ kind: "team", name: rawName });
  const operation = "workspace.create";

  if (requestKey && personalWs) {
    let existing: MutationReplayRow | null;
    try {
      existing = await bindings.db
        .prepare(
          `SELECT payload_hash, resource_id, result_json, expires_at
           FROM mutation_requests
           WHERE workspace_id = ? AND user_id = ? AND operation = ? AND request_key = ?
           LIMIT 1`
        )
        .bind(personalWs.id, identity.domainUserId, operation, requestKey)
        .first<MutationReplayRow>();
    } catch {
      throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
    }

    if (existing && existing.expires_at > nowMs) {
      if (existing.payload_hash !== payloadHash) {
        throw new DalError(409, "IDEMPOTENCY_PAYLOAD_MISMATCH", requestId);
      }
      if (existing.resource_id) {
        await assertWorkspaceReplayAccess(
          bindings.db,
          existing.resource_id,
          identity.domainUserId,
          requestId
        );
      }
      if (existing.result_json) {
        const saved = JSON.parse(existing.result_json) as WorkspaceSummaryDto;
        return { workspace: saved, replayed: true };
      }
    }
  }

  const workspaceId = randomUUID();
  const createdWorkspace: WorkspaceSummaryDto = {
    id: workspaceId,
    kind: "team",
    name: rawName,
    role: "owner",
    timezone: "Asia/Bangkok",
    currency: "THB",
    joinedAt: nowMs,
    version: 1,
  };

  const statements: D1PreparedStatement[] = [
    bindings.db
      .prepare(
        `INSERT INTO workspaces (
           id, kind, name, personal_user_id, state, timezone, currency,
           created_at, updated_at, version
         ) VALUES (?, 'team', ?, NULL, 'active', 'Asia/Bangkok', 'THB', ?, ?, 1)`
      )
      .bind(workspaceId, rawName, nowMs, nowMs),
    bindings.db
      .prepare(
        `INSERT INTO workspace_members (
           workspace_id, user_id, role, state, joined_at,
           created_at, updated_at, version
         ) VALUES (?, ?, 'owner', 'active', ?, ?, ?, 1)`
      )
      .bind(workspaceId, identity.domainUserId, nowMs, nowMs, nowMs),
    ...MODULE_KEYS.map((moduleKey) =>
      bindings.db
        .prepare(
          `INSERT INTO workspace_modules (
             workspace_id, module_key, enabled, updated_by,
             created_at, updated_at, version
           ) VALUES (?, ?, 1, ?, ?, ?, 1)`
        )
        .bind(workspaceId, moduleKey, identity.domainUserId, nowMs, nowMs)
    ),
    bindings.db
      .prepare(
        `INSERT INTO audit_events (
           id, workspace_id, actor_user_id, actor_type, action,
           entity_type, entity_id, request_id, safe_diff_json, occurred_at
         ) VALUES (?, ?, ?, 'user', 'workspace.created', 'workspace', ?, ?, ?, ?)`
      )
      .bind(
        randomUUID(),
        workspaceId,
        identity.domainUserId,
        workspaceId,
        requestId,
        JSON.stringify({ kind: "team", name: rawName }),
        nowMs
      ),
  ];

  if (requestKey && personalWs) {
    statements.push(
      bindings.db
        .prepare(
          `DELETE FROM mutation_requests
           WHERE workspace_id = ? AND user_id = ? AND operation = ? AND request_key = ? AND expires_at <= ?`
        )
        .bind(personalWs.id, identity.domainUserId, operation, requestKey, nowMs),
      bindings.db
        .prepare(
          `INSERT INTO mutation_requests (
             workspace_id, user_id, operation, request_key,
             payload_hash, resource_id, result_json, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          personalWs.id,
          identity.domainUserId,
          operation,
          requestKey,
          payloadHash,
          workspaceId,
          JSON.stringify(createdWorkspace),
          nowMs,
          nowMs + IDEMPOTENCY_WINDOW_MS
        )
    );
  }

  statements.push(
    buildInvariantGuardStatement(bindings.db, {
      workspaceId,
      requestId,
      nowMs,
      conditionSql:
        "EXISTS (SELECT 1 FROM users WHERE id = ? AND state = 'active') AND EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND role = 'owner' AND state = 'active')",
      conditionBindings: [identity.domainUserId, workspaceId, identity.domainUserId],
    })
  );

  try {
    await bindings.db.batch(statements);
    return { workspace: createdWorkspace, replayed: false };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed/i.test(msg) && requestKey && personalWs) {
      const winner = await bindings.db
        .prepare(
          `SELECT payload_hash, resource_id, result_json
           FROM mutation_requests
           WHERE workspace_id = ? AND user_id = ? AND operation = ? AND request_key = ?
           LIMIT 1`
        )
        .bind(personalWs.id, identity.domainUserId, operation, requestKey)
        .first<{ payload_hash: string; resource_id: string | null; result_json: string | null }>();
      if (winner) {
        if (winner.payload_hash !== payloadHash) {
          throw new DalError(409, "IDEMPOTENCY_PAYLOAD_MISMATCH", requestId);
        }
        if (winner.resource_id) {
          await assertWorkspaceReplayAccess(
            bindings.db,
            winner.resource_id,
            identity.domainUserId,
            requestId
          );
        }
        if (winner.result_json) {
          return {
            workspace: JSON.parse(winner.result_json) as WorkspaceSummaryDto,
            replayed: true,
          };
        }
      }
      throw new DalError(409, "CONFLICT", requestId);
    }
    if (isBatchGuardFailureMessage(msg)) {
      throw new DalError(403, "USER_SUSPENDED", requestId);
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
}

export interface WorkspaceContextDto {
  workspace: {
    id: string;
    kind: WorkspaceKind;
    name: string;
    timezone: string;
    currency: string;
    version: number;
  };
  role: WorkspaceRole;
  modules: Record<ModuleKey, boolean>;
  preferences: {
    sidebarCollapsed: boolean;
  };
}

/**
 * Returns the workspace switcher context for a verified Scope.
 * Removed members or foreign tenants already failed with 404 in resolveScope().
 */
export async function getWorkspaceContext(scope: Scope): Promise<WorkspaceContextDto> {
  assertValidScope(scope);

  try {
    const [wsRow, moduleRows, prefRow] = await Promise.all([
      scope.bindings.db
        .prepare(
          `SELECT id, kind, name, timezone, currency, version
           FROM workspaces
           WHERE id = ? AND state = 'active'
           LIMIT 1`
        )
        .bind(scope.workspaceId)
        .first<{
          id: string;
          kind: WorkspaceKind;
          name: string;
          timezone: string;
          currency: string;
          version: number;
        }>(),
      scope.bindings.db
        .prepare(
          `SELECT module_key, enabled
           FROM workspace_modules
           WHERE workspace_id = ?`
        )
        .bind(scope.workspaceId)
        .all<{ module_key: ModuleKey; enabled: number }>(),
      scope.bindings.db
        .prepare(
          `SELECT sidebar_collapsed
           FROM member_preferences
           WHERE workspace_id = ? AND user_id = ?
           LIMIT 1`
        )
        .bind(scope.workspaceId, scope.userId)
        .first<{ sidebar_collapsed: number }>(),
    ]);

    if (!wsRow) {
      throw new DalError(404, "NOT_FOUND", scope.requestId);
    }

    const modules = {} as Record<ModuleKey, boolean>;
    for (const key of MODULE_KEYS) {
      modules[key] = false;
    }
    for (const row of moduleRows.results ?? []) {
      if (row.module_key in modules) {
        modules[row.module_key] = row.enabled === 1;
      }
    }

    return {
      workspace: {
        id: wsRow.id,
        kind: wsRow.kind,
        name: wsRow.name,
        timezone: wsRow.timezone,
        currency: wsRow.currency,
        version: wsRow.version,
      },
      role: scope.role,
      modules,
      preferences: {
        sidebarCollapsed: prefRow?.sidebar_collapsed === 1,
      },
    };
  } catch (error) {
    if (error instanceof DalError) {
      throw error;
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

export interface CreatedInviteDto {
  id: string;
  workspaceId: string;
  emailNormalized: string;
  role: InvitableRole;
  expiresAt: number;
  createdAt: number;
}

/**
 * Creates a team workspace invite (Team owner only).
 * - Rejects Personal workspace invites and role='owner' tampering (SEC20)
 * - Generates server-side opaque token and persists ONLY SHA-256 token_hash
 * - 7-day TTL, delivers invite link via EmailAdapter (never logs raw token)
 * - Emits redacted audit_events entry
 */
export async function createWorkspaceInvite(
  scope: Scope,
  params: {
    body: Record<string, unknown>;
    emailAdapter?: EmailAdapter;
    nowMs?: number;
  }
): Promise<CreatedInviteDto> {
  assertTeamOwnerScope(scope);
  const nowMs = params.nowMs ?? Date.now();

  // Check mass assignment on all fields except the explicitly allowlisted target `role`.
  const restBody: Record<string, unknown> = { ...params.body };
  const rawRole = restBody.role;
  delete restBody.role;
  assertNoForbiddenFields(restBody, scope.requestId, [
    "token",
    "tokenhash",
    "token_hash",
    "acceptedby",
    "accepted_by",
    "acceptedat",
    "accepted_at",
    "revokedat",
    "revoked_at",
    "expiresat",
    "expires_at",
  ]);

  const role = assertInvitableRole(rawRole, scope.requestId);
  const rawEmail = typeof params.body.email === "string" ? params.body.email : "";
  const emailNormalized = normalizeEmail(rawEmail);
  if (!isValidNormalizedEmail(emailNormalized)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Valid email required");
  }

  let wsAndInviter: { workspace_name: string; inviter_name: string } | null;
  try {
    wsAndInviter = await scope.bindings.db
      .prepare(
        `SELECT w.name AS workspace_name, u.display_name AS inviter_name
         FROM workspaces w
         INNER JOIN users u ON u.id = ?
         WHERE w.id = ? AND w.kind = 'team' AND w.state = 'active' AND u.state = 'active'
         LIMIT 1`
      )
      .bind(scope.userId, scope.workspaceId)
      .first<{ workspace_name: string; inviter_name: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!wsAndInviter) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const inviteId = randomUUID();
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hashInviteToken(rawToken);
  const expiresAt = nowMs + INVITE_TTL_MS;

  await executeGuardedBatch(
    scope,
    [
      scope.bindings.db
        .prepare(
          `INSERT INTO workspace_invites (
             id, workspace_id, email_normalized, role, token_hash,
             expires_at, created_by, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(["owner"])}`
        )
        .bind(
          inviteId,
          scope.workspaceId,
          emailNormalized,
          role,
          tokenHash,
          expiresAt,
          scope.userId,
          nowMs,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        ),
      buildBatchGuardStatement(scope.bindings.db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "workspace.invite.created",
        entityType: "workspace_invite",
        entityId: inviteId,
        occurredAt: nowMs,
        diff: {
          inviteId,
          emailNormalized,
          role,
          expiresAt,
        },
      }),
    ],
    {
      onGuardFailStatus: 403,
      onGuardFailCode: "FORBIDDEN",
    }
  );

  const baseOrigin = new URL(scope.bindings.betterAuthUrl).origin;
  const acceptUrl = `${baseOrigin}/v1/invites/accept?token=${encodeURIComponent(rawToken)}`;
  const emailAdapter = params.emailAdapter ?? createEmailAdapter(scope.bindings);
  const sendResult = await emailAdapter.sendWorkspaceInviteEmail({
    to: emailNormalized,
    workspaceName: wsAndInviter.workspace_name,
    inviterName: wsAndInviter.inviter_name,
    role,
    acceptUrl,
    expiresInDays: INVITE_TTL_DAYS,
  });

  if (!sendResult.ok) {
    // Revoke undelivered invite so no orphan pending invite lingers on delivery failure.
    await scope.bindings.db
      .prepare(
        `UPDATE workspace_invites
         SET revoked_at = ?
         WHERE workspace_id = ? AND id = ? AND accepted_at IS NULL AND revoked_at IS NULL`
      )
      .bind(nowMs, scope.workspaceId, inviteId)
      .run()
      .catch(() => {});

    throw new DalError(503, "EMAIL_DELIVERY_FAILED", scope.requestId);
  }

  return {
    id: inviteId,
    workspaceId: scope.workspaceId,
    emailNormalized,
    role,
    expiresAt,
    createdAt: nowMs,
  };
}

/**
 * Revokes an unaccepted team invite (Team owner only).
 */
export async function revokeWorkspaceInvite(
  scope: Scope,
  params: {
    inviteId: string;
    nowMs?: number;
  }
): Promise<{ inviteId: string; revokedAt: number }> {
  assertTeamOwnerScope(scope);
  const nowMs = params.nowMs ?? Date.now();
  const inviteId = params.inviteId.trim();
  if (inviteId.length === 0) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let existing: { id: string; accepted_at: number | null; revoked_at: number | null } | null;
  try {
    existing = await scope.bindings.db
      .prepare(
        `SELECT id, accepted_at, revoked_at
         FROM workspace_invites
         WHERE workspace_id = ? AND id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, inviteId)
      .first<{ id: string; accepted_at: number | null; revoked_at: number | null }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!existing) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (existing.accepted_at !== null) {
    throw new DalError(409, "INVITE_ALREADY_USED", scope.requestId);
  }
  if (existing.revoked_at !== null) {
    throw new DalError(409, "INVITE_REVOKED", scope.requestId);
  }

  await executeGuardedBatch(
    scope,
    [
      scope.bindings.db
        .prepare(
          `UPDATE workspace_invites
           SET revoked_at = ?
           WHERE workspace_id = ?
             AND id = ?
             AND accepted_at IS NULL
             AND revoked_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(["owner"])}`
        )
        .bind(
          nowMs,
          scope.workspaceId,
          inviteId,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        ),
      buildBatchGuardStatement(scope.bindings.db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "workspace.invite.revoked",
        entityType: "workspace_invite",
        entityId: inviteId,
        occurredAt: nowMs,
        diff: { inviteId, revokedAt: nowMs },
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "CONFLICT",
    }
  );

  return { inviteId, revokedAt: nowMs };
}

export interface AcceptedInviteResult {
  workspaceId: string;
  role: InvitableRole;
  acceptedAt: number;
}

interface InviteLookupRow {
  id: string;
  workspace_id: string;
  email_normalized: string;
  role: InvitableRole;
  expires_at: number;
  accepted_at: number | null;
  revoked_at: number | null;
  workspace_kind: WorkspaceKind;
  workspace_state: string;
}

/**
 * Accepts a team workspace invite (SEC20):
 * - Verified active domain user whose D1 email_normalized strictly matches the invite
 * - Rejects unknown, expired, revoked, replayed, or wrong-email invites
 * - Guarded atomic D1 batch marks accepted once and creates/reactivates team membership
 * - Never exposes or modifies the invitee's Personal workspace
 */
export async function acceptWorkspaceInvite(
  identity: StrictVerifiedIdentity,
  bindings: V1RuntimeBindings,
  params: {
    body: Record<string, unknown>;
    requestId: string;
    nowMs?: number;
  }
): Promise<AcceptedInviteResult> {
  const { body, requestId } = params;
  const nowMs = params.nowMs ?? Date.now();

  assertNoForbiddenFields(body, requestId);

  const rawToken = typeof body.token === "string" ? body.token.trim() : "";
  if (rawToken.length === 0 || rawToken.length > 512) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invite token required");
  }

  // Re-verify caller's authoritative active domain email from D1.
  let domainUser: { id: string; email_normalized: string; state: string } | null;
  try {
    domainUser = await bindings.db
      .prepare("SELECT id, email_normalized, state FROM users WHERE id = ? LIMIT 1")
      .bind(identity.domainUserId)
      .first<{ id: string; email_normalized: string; state: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!domainUser || domainUser.state !== "active") {
    throw new DalError(403, "USER_SUSPENDED", requestId);
  }

  const tokenHash = hashInviteToken(rawToken);
  let invite: InviteLookupRow | null;
  try {
    invite = await bindings.db
      .prepare(
        `SELECT
           i.id,
           i.workspace_id,
           i.email_normalized,
           i.role,
           i.expires_at,
           i.accepted_at,
           i.revoked_at,
           w.kind AS workspace_kind,
           w.state AS workspace_state
         FROM workspace_invites i
         INNER JOIN workspaces w ON w.id = i.workspace_id
         WHERE i.token_hash = ?
         LIMIT 1`
      )
      .bind(tokenHash)
      .first<InviteLookupRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!invite || invite.workspace_kind !== "team" || invite.workspace_state !== "active") {
    throw new DalError(404, "NOT_FOUND", requestId);
  }

  if (invite.revoked_at !== null) {
    throw new DalError(409, "INVITE_REVOKED", requestId);
  }

  if (invite.accepted_at !== null) {
    throw new DalError(409, "INVITE_ALREADY_USED", requestId);
  }

  if (invite.expires_at <= nowMs) {
    throw new DalError(409, "INVITE_EXPIRED", requestId);
  }

  if (invite.email_normalized !== domainUser.email_normalized) {
    throw new DalError(403, "INVITE_EMAIL_MISMATCH", requestId);
  }

  const statements: D1PreparedStatement[] = [
    bindings.db
      .prepare(
        `UPDATE workspace_invites
         SET accepted_by = ?, accepted_at = ?
         WHERE id = ?
           AND workspace_id = ?
           AND email_normalized = ?
           AND accepted_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > ?
           AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND kind = 'team' AND state = 'active')
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND state = 'active' AND email_normalized = ?)`
      )
      .bind(
        domainUser.id,
        nowMs,
        invite.id,
        invite.workspace_id,
        domainUser.email_normalized,
        nowMs,
        invite.workspace_id,
        domainUser.id,
        domainUser.email_normalized
      ),
    buildBatchGuardStatement(bindings.db, {
      workspaceId: invite.workspace_id,
      requestId,
      expectedChanges: 1,
      nowMs,
    }),
    bindings.db
      .prepare(
        `INSERT INTO workspace_members (
           workspace_id, user_id, role, state, joined_at,
           created_at, updated_at, version
         ) VALUES (?, ?, ?, 'active', ?, ?, ?, 1)
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET
           role = excluded.role,
           state = 'active',
           joined_at = excluded.joined_at,
           updated_at = excluded.updated_at,
           version = workspace_members.version + 1
         WHERE workspace_members.role != 'owner'`
      )
      .bind(invite.workspace_id, domainUser.id, invite.role, nowMs, nowMs, nowMs),
    buildInvariantGuardStatement(bindings.db, {
      workspaceId: invite.workspace_id,
      requestId,
      nowMs,
      conditionSql:
        "EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND state = 'active')",
      conditionBindings: [invite.workspace_id, domainUser.id],
    }),
    bindings.db
      .prepare(
        `INSERT INTO audit_events (
           id, workspace_id, actor_user_id, actor_type, action,
           entity_type, entity_id, request_id, safe_diff_json, occurred_at
         ) VALUES (?, ?, ?, 'user', 'workspace.invite.accepted', 'workspace_invite', ?, ?, ?, ?)`
      )
      .bind(
        randomUUID(),
        invite.workspace_id,
        domainUser.id,
        invite.id,
        requestId,
        JSON.stringify({
          inviteId: invite.id,
          acceptedByUserId: domainUser.id,
          role: invite.role,
        }),
        nowMs
      ),
  ];

  try {
    await bindings.db.batch(statements);
    return {
      workspaceId: invite.workspace_id,
      role: invite.role,
      acceptedAt: nowMs,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (isBatchGuardFailureMessage(msg)) {
      throw new DalError(409, "INVITE_ALREADY_USED", requestId);
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
}

/**
 * Updates a non-owner team member's role (Team owner only).
 * Forbids promoting directly to 'owner' (use transferWorkspaceOwner) and
 * forbids demoting the last active owner (SEC20).
 */
export async function updateWorkspaceMemberRole(
  scope: Scope,
  params: {
    targetUserId: string;
    body: Record<string, unknown>;
    nowMs?: number;
  }
): Promise<{ workspaceId: string; userId: string; role: InvitableRole; version: number }> {
  assertTeamOwnerScope(scope);
  const nowMs = params.nowMs ?? Date.now();
  const targetUserId = params.targetUserId.trim();
  if (targetUserId.length === 0) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const restBody: Record<string, unknown> = { ...params.body };
  const rawRole = restBody.role;
  delete restBody.role;
  assertNoForbiddenFields(restBody, scope.requestId);

  const newRole = assertInvitableRole(rawRole, scope.requestId);

  let target: { role: WorkspaceRole; state: string; version: number } | null;
  try {
    target = await scope.bindings.db
      .prepare(
        `SELECT role, state, version
         FROM workspace_members
         WHERE workspace_id = ? AND user_id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, targetUserId)
      .first<{ role: WorkspaceRole; state: string; version: number }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!target || target.state !== "active") {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  if (target.role === "owner") {
    throw new DalError(
      409,
      "LAST_OWNER_GUARD",
      scope.requestId,
      "Cannot demote the active owner; transfer ownership atomically instead"
    );
  }

  const expectedVersion =
    typeof params.body.expectedVersion === "number" &&
    Number.isInteger(params.body.expectedVersion) &&
    params.body.expectedVersion > 0
      ? params.body.expectedVersion
      : target.version;

  await executeGuardedBatch(
    scope,
    [
      scope.bindings.db
        .prepare(
          `UPDATE workspace_members
           SET role = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND user_id = ?
             AND state = 'active'
             AND role != 'owner'
             AND version = ?
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(["owner"])}`
        )
        .bind(
          newRole,
          nowMs,
          scope.workspaceId,
          targetUserId,
          expectedVersion,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        ),
      buildBatchGuardStatement(scope.bindings.db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "workspace.member.role_updated",
        entityType: "workspace_member",
        entityId: targetUserId,
        occurredAt: nowMs,
        diff: {
          targetUserId,
          previousRole: target.role,
          newRole,
        },
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return {
    workspaceId: scope.workspaceId,
    userId: targetUserId,
    role: newRole,
    version: expectedVersion + 1,
  };
}

/**
 * Removes a non-owner member from a team workspace (Team owner only).
 * Forbids removing the last active owner (SEC20).
 * Immediately revokes next-request access and blocks concurrent guarded writes (SEC08).
 */
export async function removeWorkspaceMember(
  scope: Scope,
  params: {
    targetUserId: string;
    nowMs?: number;
  }
): Promise<{ workspaceId: string; userId: string; state: "removed" }> {
  assertTeamOwnerScope(scope);
  const nowMs = params.nowMs ?? Date.now();
  const targetUserId = params.targetUserId.trim();
  if (targetUserId.length === 0) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  let target: { role: WorkspaceRole; state: string } | null;
  try {
    target = await scope.bindings.db
      .prepare(
        `SELECT role, state
         FROM workspace_members
         WHERE workspace_id = ? AND user_id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, targetUserId)
      .first<{ role: WorkspaceRole; state: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!target || target.state !== "active") {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  if (target.role === "owner") {
    throw new DalError(
      409,
      "LAST_OWNER_GUARD",
      scope.requestId,
      "Cannot remove the last active owner"
    );
  }

  await executeGuardedBatch(
    scope,
    [
      scope.bindings.db
        .prepare(
          `UPDATE workspace_members
           SET state = 'removed', updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND user_id = ?
             AND state = 'active'
             AND role != 'owner'
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(["owner"])}`
        )
        .bind(
          nowMs,
          scope.workspaceId,
          targetUserId,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId
        ),
      buildBatchGuardStatement(scope.bindings.db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        extraConditionSql:
          "(SELECT COUNT(*) FROM workspace_members WHERE workspace_id = ? AND role = 'owner' AND state = 'active') = 1",
        extraBindings: [scope.workspaceId],
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "workspace.member.removed",
        entityType: "workspace_member",
        entityId: targetUserId,
        occurredAt: nowMs,
        diff: {
          targetUserId,
          previousRole: target.role,
        },
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "CONFLICT",
    }
  );

  return {
    workspaceId: scope.workspaceId,
    userId: targetUserId,
    state: "removed",
  };
}

/**
 * Atomically transfers Team ownership to another active member in one D1.batch() (SEC20).
 * Respects partial unique index uq_workspace_members_active_owner by demoting the current
 * owner first and promoting the target second, with guards guaranteeing strictly 1 active
 * owner after commit or full rollback on any failure.
 */
export async function transferWorkspaceOwner(
  scope: Scope,
  params: {
    body: Record<string, unknown>;
    nowMs?: number;
  }
): Promise<{
  workspaceId: string;
  previousOwnerUserId: string;
  newOwnerUserId: string;
  previousOwnerRole: WorkspaceRole;
}> {
  assertTeamOwnerScope(scope);
  const nowMs = params.nowMs ?? Date.now();

  assertNoForbiddenFields(params.body, scope.requestId);

  const newOwnerUserId =
    typeof params.body.newOwnerUserId === "string"
      ? params.body.newOwnerUserId.trim()
      : "";
  if (newOwnerUserId.length === 0 || newOwnerUserId === scope.userId) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "A distinct active member userId is required"
    );
  }

  const requestedDemotionRole =
    typeof params.body.demotePreviousOwnerTo === "string"
      ? params.body.demotePreviousOwnerTo.trim()
      : "manager";
  if (!OWNER_DEMOTION_ROLES.has(requestedDemotionRole)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid previous owner role");
  }
  const previousOwnerRole = requestedDemotionRole as WorkspaceRole;

  let target: { role: WorkspaceRole; state: string } | null;
  try {
    target = await scope.bindings.db
      .prepare(
        `SELECT role, state
         FROM workspace_members
         WHERE workspace_id = ? AND user_id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, newOwnerUserId)
      .first<{ role: WorkspaceRole; state: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!target || target.state !== "active" || target.role === "owner") {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  await executeGuardedBatch(
    scope,
    [
      // Step 1: Demote current owner ONLY IF actor & target users are active, workspace is active team, and target is active non-owner.
      scope.bindings.db
        .prepare(
          `UPDATE workspace_members
           SET role = ?, updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND user_id = ?
             AND role = 'owner'
             AND state = 'active'
             AND ${ACTIVE_USER_EXISTS_SQL}
             AND ${ACTIVE_USER_EXISTS_SQL}
             AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND kind = 'team' AND state = 'active')
             AND EXISTS (
               SELECT 1 FROM workspace_members
               WHERE workspace_id = ? AND user_id = ? AND state = 'active' AND role != 'owner'
             )`
        )
        .bind(
          previousOwnerRole,
          nowMs,
          scope.workspaceId,
          scope.userId,
          scope.userId,
          newOwnerUserId,
          scope.workspaceId,
          scope.workspaceId,
          newOwnerUserId
        ),
      buildBatchGuardStatement(scope.bindings.db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      // Step 2: Promote target active member to owner (only while target user is active).
      scope.bindings.db
        .prepare(
          `UPDATE workspace_members
           SET role = 'owner', updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND user_id = ?
             AND state = 'active'
             AND role != 'owner'
             AND ${ACTIVE_USER_EXISTS_SQL}`
        )
        .bind(nowMs, scope.workspaceId, newOwnerUserId, newOwnerUserId),
      buildBatchGuardStatement(scope.bindings.db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        extraConditionSql:
          "(SELECT COUNT(*) FROM workspace_members WHERE workspace_id = ? AND role = 'owner' AND state = 'active') = 1",
        extraBindings: [scope.workspaceId],
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "workspace.owner.transferred",
        entityType: "workspace",
        entityId: scope.workspaceId,
        occurredAt: nowMs,
        diff: {
          previousOwnerUserId: scope.userId,
          newOwnerUserId,
          previousOwnerRole,
        },
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "CONFLICT",
    }
  );

  return {
    workspaceId: scope.workspaceId,
    previousOwnerUserId: scope.userId,
    newOwnerUserId,
    previousOwnerRole,
  };
}
