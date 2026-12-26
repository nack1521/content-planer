export type DalHttpStatus = 401 | 403 | 404 | 409 | 410 | 422 | 429 | 503;

export type DalErrorCode =
  | "UNAUTHENTICATED"
  | "EMAIL_UNVERIFIED"
  | "USER_SUSPENDED"
  | "USER_NOT_PROVISIONED"
  | "FORBIDDEN"
  | "CSRF_ORIGIN_DENIED"
  | "TURNSTILE_FAILED"
  | "PASSWORD_AUTH_DISABLED"
  | "PROVIDER_NOT_CONFIGURED"
  | "INVALID_OTP"
  | "OTP_EXPIRED"
  | "TOO_MANY_ATTEMPTS"
  | "NOT_FOUND"
  | "MODULE_DISABLED"
  | "CONFLICT"
  | "VERSION_CONFLICT"
  | "IDEMPOTENCY_PAYLOAD_MISMATCH"
  | "DUPLICATE_SLIP"
  | "QUOTA_EXCEEDED"
  | "INVALID_TOKEN"
  | "TOKEN_EXPIRED"
  | "TOKEN_ALREADY_USED"
  | "INVITE_EXPIRED"
  | "INVITE_REVOKED"
  | "INVITE_ALREADY_USED"
  | "INVITE_EMAIL_MISMATCH"
  | "LAST_OWNER_GUARD"
  | "INVALID_INPUT"
  | "MASS_ASSIGNMENT_REJECTED"
  | "RATE_LIMITED"
  | "EMAIL_DELIVERY_FAILED"
  | "RUNTIME_BINDING_MISSING"
  | "SERVICE_UNAVAILABLE";

export interface SafeErrorPayload {
  ok: false;
  code: DalErrorCode;
  requestId: string;
}

export class DalError extends Error {
  readonly status: DalHttpStatus;
  readonly code: DalErrorCode;
  readonly requestId: string;

  constructor(
    status: DalHttpStatus,
    code: DalErrorCode,
    requestId?: string,
    message?: string
  ) {
    super(message ?? code);
    this.name = "DalError";
    this.status = status;
    this.code = code;
    this.requestId = requestId ?? crypto.randomUUID();
  }

  toSafeErrorPayload(): SafeErrorPayload {
    return {
      ok: false,
      code: this.code,
      requestId: this.requestId,
    };
  }
}

const DEFAULT_FORBIDDEN_CLIENT_FIELDS = new Set<string>([
  "role",
  "userid",
  "user_id",
  "workspaceid",
  "workspace_id",
  "tenantid",
  "tenant_id",
  "createdby",
  "created_by",
  "paid",
  "paidat",
  "paid_at",
  "approved",
  "approvedat",
  "approved_at",
  "approvals",
  "approvalslots",
  "approval_slots",
  "emailverified",
  "email_verified",
  "email_verified_at",
  "isadmin",
  "is_admin",
  "platformadmin",
  "platform_admin",
  "auth_issuer",
  "auth_subject",
]);

function inspectObjectForForbiddenFields(
  value: unknown,
  forbiddenSet: Set<string>,
  depth: number
): string | null {
  if (depth > 8 || value === null || typeof value !== "object") {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = inspectObjectForForbiddenFields(item, forbiddenSet, depth + 1);
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (forbiddenSet.has(key.toLowerCase())) {
      return key;
    }
    const hit = inspectObjectForForbiddenFields(nested, forbiddenSet, depth + 1);
    if (hit) {
      return hit;
    }
  }
  return null;
}

/**
 * Rejects client-supplied privilege, tenant, or workflow-authority fields (SEC06).
 * Fails closed with 422 MASS_ASSIGNMENT_REJECTED without echoing internal schema details.
 */
export function assertNoForbiddenFields(
  payload: unknown,
  requestId: string,
  extraForbidden: readonly string[] = []
): void {
  const forbiddenSet =
    extraForbidden.length > 0
      ? new Set<string>([
          ...DEFAULT_FORBIDDEN_CLIENT_FIELDS,
          ...extraForbidden.map((k) => k.toLowerCase()),
        ])
      : DEFAULT_FORBIDDEN_CLIENT_FIELDS;

  const hit = inspectObjectForForbiddenFields(payload, forbiddenSet, 0);
  if (hit !== null) {
    throw new DalError(
      422,
      "MASS_ASSIGNMENT_REJECTED",
      requestId,
      "Forbidden client-supplied field rejected"
    );
  }
}
