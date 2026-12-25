import { randomUUID } from "node:crypto";
import { redactSensitiveData } from "@/lib/v1/dal/audit";
import { assertValidScope, type Scope } from "@/lib/v1/dal/scope";

export interface OutboxEventInput {
  id?: string;
  eventKey: string;
  eventType: string;
  entityId: string;
  recipientUserId?: string | null;
  payload?: Record<string, unknown>;
  nowMs?: number;
}

/**
 * Builds a composable durable outbox_events INSERT for use inside D1.batch().
 * Enforces UNIQUE(workspace_id, event_key) at the DB level to prevent duplicate events.
 */
export function buildOutboxEventStatement(
  scope: Scope,
  input: OutboxEventInput
): D1PreparedStatement {
  assertValidScope(scope);
  const id = input.id ?? randomUUID();
  const nowMs = input.nowMs ?? Date.now();
  const safePayloadJson = JSON.stringify(redactSensitiveData(input.payload ?? {}));

  return scope.bindings.db
    .prepare(
      `INSERT INTO outbox_events (
         id, workspace_id, event_key, event_type, entity_id,
         recipient_user_id, payload_json, state, attempts,
         next_attempt_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`
    )
    .bind(
      id,
      scope.workspaceId,
      input.eventKey,
      input.eventType,
      input.entityId,
      input.recipientUserId ?? null,
      safePayloadJson,
      nowMs,
      nowMs
    );
}
