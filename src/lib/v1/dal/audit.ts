import { randomUUID } from "node:crypto";
import { assertValidScope, type Scope } from "@/lib/v1/dal/scope";

const SENSITIVE_KEY_PATTERN =
  /password|secret|token|cookie|authorization|signed_?url|api_?key|raw_?slip/i;

function sanitizeStringValue(value: string): string {
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return "[REDACTED_URL]";
    }
  }
  return value;
}

export function redactSensitiveData(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return sanitizeStringValue(value);
  }
  if (typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, depth + 1));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = "[REDACTED]";
      continue;
    }
    sanitized[key] = redactSensitiveData(nested, depth + 1);
  }
  return sanitized;
}

export interface AuditEventInput {
  id?: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  diff?: Record<string, unknown>;
  actorType?: "user" | "system" | "admin";
  occurredAt?: number;
}

/**
 * Builds a composable append-only audit_events INSERT for use inside D1.batch().
 * Automatically redacts secrets, tokens, cookies, raw slip fields, and URL query strings.
 */
export function buildAuditEventStatement(
  scope: Scope,
  input: AuditEventInput
): D1PreparedStatement {
  assertValidScope(scope);
  const id = input.id ?? randomUUID();
  const safeDiff = redactSensitiveData(input.diff ?? {});
  const safeDiffJson = JSON.stringify(safeDiff);
  const occurredAt = input.occurredAt ?? Date.now();
  const actorType = input.actorType ?? "user";

  return scope.bindings.db
    .prepare(
      `INSERT INTO audit_events (
         id, workspace_id, actor_user_id, actor_type,
         action, entity_type, entity_id, request_id,
         safe_diff_json, occurred_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      scope.workspaceId,
      scope.userId,
      actorType,
      input.action,
      input.entityType,
      input.entityId ?? null,
      scope.requestId,
      safeDiffJson,
      occurredAt
    );
}
