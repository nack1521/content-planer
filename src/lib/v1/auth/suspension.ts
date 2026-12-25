import { randomUUID } from "node:crypto";
import { DalError } from "@/lib/v1/dal/errors";

interface TargetUserRow {
  id: string;
  auth_issuer: string;
  auth_subject: string;
  state: string;
}

export interface SuspendUserParams {
  userId: string;
  actorUserId?: string | null;
  reason?: string;
  requestId?: string;
  nowMs?: number;
}

export interface SuspendUserResult {
  userId: string;
  state: "suspended" | "active";
  revokedSessions: number;
}

/**
 * Atomically marks a domain user suspended and deletes ALL Better Auth sessions
 * across all devices for that auth_subject in a single D1.batch() (SEC01).
 */
export async function suspendUserAtomic(
  db: D1Database,
  params: SuspendUserParams
): Promise<SuspendUserResult> {
  const requestId = params.requestId ?? randomUUID();
  const nowMs = params.nowMs ?? Date.now();

  let target: TargetUserRow | null;
  try {
    target = await db
      .prepare(
        "SELECT id, auth_issuer, auth_subject, state FROM users WHERE id = ? LIMIT 1"
      )
      .bind(params.userId)
      .first<TargetUserRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!target) {
    throw new DalError(404, "NOT_FOUND", requestId);
  }

  try {
    const results = await db.batch([
      db
        .prepare(
          `UPDATE users
           SET state = 'suspended',
               session_epoch = session_epoch + 1,
               updated_at = ?,
               version = version + 1
           WHERE id = ?`
        )
        .bind(nowMs, target.id),
      db
        .prepare("DELETE FROM auth_session WHERE userId = ?")
        .bind(target.auth_subject),
      db
        .prepare(
          `INSERT INTO audit_events (
             id, workspace_id, actor_user_id, actor_type, action,
             entity_type, entity_id, request_id, safe_diff_json, occurred_at
           ) VALUES (?, NULL, ?, 'admin', 'user.suspended', 'user', ?, ?, ?, ?)`
        )
        .bind(
          randomUUID(),
          params.actorUserId ?? null,
          target.id,
          requestId,
          JSON.stringify({
            previousState: target.state,
            newState: "suspended",
            reason: params.reason ? params.reason.slice(0, 200) : null,
          }),
          nowMs
        ),
    ]);

    const updatedRows = results[0]?.meta?.changes ?? 0;
    if (updatedRows !== 1) {
      throw new DalError(404, "NOT_FOUND", requestId);
    }

    return {
      userId: target.id,
      state: "suspended",
      revokedSessions: results[1]?.meta?.changes ?? 0,
    };
  } catch (error) {
    if (error instanceof DalError) {
      throw error;
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
}

/**
 * Unsuspends a domain user with a fail-closed revocation barrier (§5 #1 / SEC01):
 * deletes any residual auth_session rows for auth_subject in the same atomic D1.batch()
 * before setting users.state = 'active', ensuring pre-suspension cookies can never
 * regain access and the user must sign in fresh.
 */
export async function unsuspendUserAtomic(
  db: D1Database,
  params: SuspendUserParams
): Promise<SuspendUserResult> {
  const requestId = params.requestId ?? randomUUID();
  const nowMs = params.nowMs ?? Date.now();

  let target: TargetUserRow | null;
  try {
    target = await db
      .prepare(
        "SELECT id, auth_issuer, auth_subject, state FROM users WHERE id = ? LIMIT 1"
      )
      .bind(params.userId)
      .first<TargetUserRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!target) {
    throw new DalError(404, "NOT_FOUND", requestId);
  }

  try {
    const results = await db.batch([
      db
        .prepare("DELETE FROM auth_session WHERE userId = ?")
        .bind(target.auth_subject),
      db
        .prepare(
          `UPDATE users
           SET state = 'active',
               session_epoch = session_epoch + 1,
               updated_at = ?,
               version = version + 1
           WHERE id = ?`
        )
        .bind(nowMs, target.id),
      db
        .prepare(
          `INSERT INTO audit_events (
             id, workspace_id, actor_user_id, actor_type, action,
             entity_type, entity_id, request_id, safe_diff_json, occurred_at
           ) VALUES (?, NULL, ?, 'admin', 'user.unsuspended', 'user', ?, ?, ?, ?)`
        )
        .bind(
          randomUUID(),
          params.actorUserId ?? null,
          target.id,
          requestId,
          JSON.stringify({
            previousState: target.state,
            newState: "active",
            reason: params.reason ? params.reason.slice(0, 200) : null,
          }),
          nowMs
        ),
    ]);

    const updatedRows = results[1]?.meta?.changes ?? 0;
    if (updatedRows !== 1) {
      throw new DalError(404, "NOT_FOUND", requestId);
    }

    return {
      userId: target.id,
      state: "active",
      revokedSessions: results[0]?.meta?.changes ?? 0,
    };
  } catch (error) {
    if (error instanceof DalError) {
      throw error;
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }
}
