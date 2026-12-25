import { randomUUID } from "node:crypto";
import { DalError, type DalErrorCode, type DalHttpStatus } from "@/lib/v1/dal/errors";
import {
  assertValidScope,
  WORKSPACE_ROLES,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";

export const ACTIVE_USER_EXISTS_SQL =
  "EXISTS (SELECT 1 FROM users WHERE id = ? AND state = 'active')";

export const ACTIVE_WORKSPACE_EXISTS_SQL =
  "EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND state = 'active')";

export const ACTIVE_MEMBER_EXISTS_SQL =
  "EXISTS (SELECT 1 FROM workspace_members wm INNER JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id = ? AND wm.user_id = ? AND wm.state = 'active' AND u.state = 'active')";

export function buildActiveMemberWithRolesSql(
  allowedRoles: readonly WorkspaceRole[]
): string {
  if (allowedRoles.length === 0) {
    throw new Error("allowedRoles must not be empty");
  }
  const roleSet = new Set<string>(WORKSPACE_ROLES);
  const literals = allowedRoles.map((role) => {
    if (!roleSet.has(role)) {
      throw new Error(`Invalid workspace role: ${role}`);
    }
    return `'${role}'`;
  });
  return `EXISTS (SELECT 1 FROM workspace_members wm INNER JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id = ? AND wm.user_id = ? AND wm.state = 'active' AND u.state = 'active' AND wm.role IN (${literals.join(", ")}))`;
}

export interface BatchGuardOptions {
  guardKey?: string;
  workspaceId: string;
  requestId: string;
  expectedChanges?: number;
  extraConditionSql?: string;
  extraBindings?: readonly unknown[];
  nowMs?: number;
}

/**
 * Builds an atomic assertion statement for D1.batch() (§5 #4).
 * When the preceding conditional INSERT/UPDATE/DELETE modifies fewer/more rows
 * than expectedChanges (e.g., 0 rows due to version race or revoked membership),
 * `success` evaluates to 0, violating CHECK (success = 1) and rolling back the
 * entire D1 batch transaction atomically.
 */
export function buildBatchGuardStatement(
  db: D1Database,
  options: BatchGuardOptions
): D1PreparedStatement {
  const guardKey = options.guardKey ?? randomUUID();
  const expectedChanges = options.expectedChanges ?? 1;
  const nowMs = options.nowMs ?? Date.now();
  const extraSql = options.extraConditionSql
    ? ` AND (${options.extraConditionSql})`
    : "";
  const extraBindings = options.extraBindings ?? [];

  return db
    .prepare(
      `INSERT INTO batch_command_guards (guard_key, workspace_id, request_id, success, created_at)
       VALUES (?, ?, ?, CASE WHEN changes() = ?${extraSql} THEN 1 ELSE 0 END, ?)`
    )
    .bind(
      guardKey,
      options.workspaceId,
      options.requestId,
      expectedChanges,
      ...extraBindings,
      nowMs
    );
}

/**
 * Builds an invariant-only assertion statement (independent of changes()) for D1.batch(),
 * useful when asserting active workspace + active membership before or after inserts.
 */
export function buildInvariantGuardStatement(
  db: D1Database,
  options: {
    guardKey?: string;
    workspaceId: string;
    requestId: string;
    conditionSql: string;
    conditionBindings: readonly unknown[];
    nowMs?: number;
  }
): D1PreparedStatement {
  const guardKey = options.guardKey ?? randomUUID();
  const nowMs = options.nowMs ?? Date.now();

  return db
    .prepare(
      `INSERT INTO batch_command_guards (guard_key, workspace_id, request_id, success, created_at)
       VALUES (?, ?, ?, CASE WHEN (${options.conditionSql}) THEN 1 ELSE 0 END, ?)`
    )
    .bind(
      guardKey,
      options.workspaceId,
      options.requestId,
      ...options.conditionBindings,
      nowMs
    );
}

export interface ExecuteGuardedBatchOptions {
  onGuardFailStatus?: DalHttpStatus;
  onGuardFailCode?: DalErrorCode;
}

function extractErrorMessage(error: unknown): string {
  if (!error || typeof error !== "object") {
    return "";
  }
  const msg =
    "message" in error && typeof error.message === "string"
      ? error.message
      : "";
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

export function isBatchGuardFailureMessage(message: string): boolean {
  return /CHECK constraint failed:.*["']?success["']?\s*=\s*1/i.test(message);
}

/**
 * Executes an ordered atomic D1.batch() inside a verified Scope and translates
 * SQLite constraint failures into safe DalErrors without leaking SQL details.
 * Always appends a write-time active-user invariant guard so a suspended user
 * cannot commit any mutation even on an in-flight pre-suspend Scope (SEC01).
 */
export async function executeGuardedBatch<T = unknown>(
  scope: Scope,
  statements: readonly D1PreparedStatement[],
  options?: ExecuteGuardedBatchOptions
): Promise<D1Result<T>[]> {
  assertValidScope(scope);

  if (statements.length === 0) {
    return [];
  }

  const activeUserGuard = buildInvariantGuardStatement(scope.bindings.db, {
    workspaceId: scope.workspaceId,
    requestId: scope.requestId,
    conditionSql: ACTIVE_USER_EXISTS_SQL,
    conditionBindings: [scope.userId],
  });

  try {
    return await scope.bindings.db.batch<T>([...statements, activeUserGuard]);
  } catch (error) {
    const message = extractErrorMessage(error);

    if (isBatchGuardFailureMessage(message)) {
      throw new DalError(
        options?.onGuardFailStatus ?? 409,
        options?.onGuardFailCode ?? "VERSION_CONFLICT",
        scope.requestId
      );
    }

    if (/UNIQUE constraint failed/i.test(message)) {
      throw new DalError(409, "CONFLICT", scope.requestId);
    }

    if (/FOREIGN KEY constraint failed/i.test(message)) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId);
    }

    if (/CHECK constraint failed|NOT NULL constraint failed/i.test(message)) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId);
    }

    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}
