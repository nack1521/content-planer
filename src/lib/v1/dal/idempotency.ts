import { createHash } from "node:crypto";
import { DalError } from "@/lib/v1/dal/errors";
import { assertValidScope, type Scope } from "@/lib/v1/dal/scope";

export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_REQUEST_KEY_LENGTH = 128;

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const val = (value as Record<string, unknown>)[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val);
    }
  }
  return sorted;
}

export function computePayloadHash(payload: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeValue(payload));
  return createHash("sha256").update(canonicalJson).digest("hex");
}

function assertValidRequestKey(requestKey: string, requestId: string): string {
  const trimmed = typeof requestKey === "string" ? requestKey.trim() : "";
  if (trimmed.length === 0 || trimmed.length > MAX_REQUEST_KEY_LENGTH) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid idempotency key");
  }
  return trimmed;
}

export type VerifyReplayAccessFn = (resourceId: string) => Promise<void> | void;

export type IdempotencyCheckResult<T> =
  | {
      replayed: true;
      resourceId: string | null;
      result: T;
    }
  | {
      replayed: false;
      requestKey: string;
      payloadHash: string;
    };

interface MutationRequestRow {
  payload_hash: string;
  resource_id: string | null;
  result_json: string | null;
  expires_at: number;
}

/**
 * Checks 24-hour workspace+user+operation+key idempotency window (SEC15).
 * Must always be called AFTER resolveScope() so revoked/unauthorized callers
 * never receive a replayed response. When `verifyReplayAccess` is provided and
 * `resource_id` is present, re-verifies resource-level access before replaying.
 */
export async function checkIdempotencyReplay<T>(
  scope: Scope,
  params: {
    operation: string;
    requestKey: string;
    payload: unknown;
    nowMs?: number;
    verifyReplayAccess?: VerifyReplayAccessFn;
  }
): Promise<IdempotencyCheckResult<T>> {
  assertValidScope(scope);
  const requestKey = assertValidRequestKey(params.requestKey, scope.requestId);
  const payloadHash = computePayloadHash(params.payload);
  const nowMs = params.nowMs ?? Date.now();

  let row: MutationRequestRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT payload_hash, resource_id, result_json, expires_at
         FROM mutation_requests
         WHERE workspace_id = ?
           AND user_id = ?
           AND operation = ?
           AND request_key = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, scope.userId, params.operation, requestKey)
      .first<MutationRequestRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row || row.expires_at <= nowMs) {
    return {
      replayed: false,
      requestKey,
      payloadHash,
    };
  }

  if (row.payload_hash !== payloadHash) {
    throw new DalError(409, "IDEMPOTENCY_PAYLOAD_MISMATCH", scope.requestId);
  }

  if (params.verifyReplayAccess && row.resource_id !== null) {
    await params.verifyReplayAccess(row.resource_id);
  }

  const parsedResult =
    row.result_json !== null ? (JSON.parse(row.result_json) as T) : (null as T);

  return {
    replayed: true,
    resourceId: row.resource_id,
    result: parsedResult,
  };
}

/**
 * Recovers cleanly from a concurrent idempotency race where two requests with the
 * same (workspace_id, user_id, operation, request_key) both passed the initial
 * pre-check and the loser hit a UNIQUE / 409 conflict during commit.
 * Re-queries mutation_requests, enforces payload_hash equality (409 mismatch if
 * different) and resource-level verifyReplayAccess, and returns the winner's stored
 * actor-safe result with strictly 1 side effect.
 */
export async function resolveIdempotencyConflict<T>(
  scope: Scope,
  error: unknown,
  params: {
    operation: string;
    requestKey: string;
    payload: unknown;
    nowMs?: number;
    verifyReplayAccess?: VerifyReplayAccessFn;
  }
): Promise<{ resourceId: string | null; result: T }> {
  const isConflict =
    error instanceof DalError &&
    (error.status === 409 &&
      (error.code === "CONFLICT" || error.code === "VERSION_CONFLICT"));

  if (!isConflict) {
    throw error;
  }

  const replay = await checkIdempotencyReplay<T>(scope, params);
  if (replay.replayed) {
    return {
      resourceId: replay.resourceId,
      result: replay.result,
    };
  }

  throw error;
}

/**
 * Builds composable D1 statements to persist an idempotency record atomically
 * inside the same D1.batch() as the business mutation.
 */
export function buildIdempotencyStatements(
  scope: Scope,
  params: {
    operation: string;
    requestKey: string;
    payloadHash: string;
    resourceId: string | null;
    result: unknown;
    nowMs?: number;
  }
): D1PreparedStatement[] {
  assertValidScope(scope);
  const requestKey = assertValidRequestKey(params.requestKey, scope.requestId);
  const nowMs = params.nowMs ?? Date.now();
  const expiresAt = nowMs + IDEMPOTENCY_WINDOW_MS;
  const resultJson = JSON.stringify(params.result);

  return [
    scope.bindings.db
      .prepare(
        `DELETE FROM mutation_requests
         WHERE workspace_id = ?
           AND user_id = ?
           AND operation = ?
           AND request_key = ?
           AND expires_at <= ?`
      )
      .bind(scope.workspaceId, scope.userId, params.operation, requestKey, nowMs),
    scope.bindings.db
      .prepare(
        `INSERT INTO mutation_requests (
           workspace_id, user_id, operation, request_key,
           payload_hash, resource_id, result_json, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        scope.workspaceId,
        scope.userId,
        params.operation,
        requestKey,
        params.payloadHash,
        params.resourceId,
        resultJson,
        nowMs,
        expiresAt
      ),
  ];
}
