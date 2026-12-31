import {
  resolveVerifiedIdentity,
  type StrictVerifiedIdentity,
} from "@/lib/v1/auth/identity-adapter";
import { DalError } from "@/lib/v1/dal/errors";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

const SCOPE_BRAND = Symbol("content-planner.v1.dal.scope");

export const WORKSPACE_ROLES = [
  "owner",
  "manager",
  "secretary",
  "kol",
  "viewer",
] as const;

export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export type WorkspaceKind = "personal" | "team";

export const MODULE_KEYS = [
  "summary",
  "planner",
  "tasks",
  "calendar",
  "ideas",
  "jobs",
  "items",
  "expenses",
  "finance",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

export type Scope = Readonly<{
  readonly [SCOPE_BRAND]: true;
  userId: string;
  authSubject: string;
  workspaceId: string;
  workspaceKind: WorkspaceKind;
  role: WorkspaceRole;
  requestId: string;
  bindings: V1RuntimeBindings;
}>;

export interface ResolveScopeOptions {
  moduleKey?: ModuleKey;
  allowedRoles?: readonly WorkspaceRole[];
  requestId?: string;
  bindings?: V1RuntimeBindings;
  /**
   * Optional per-request pre-verified identity (from React `cache()` within a
   * single SSR HTTP request). Never cached across requests.
   */
  preVerified?: {
    identity: StrictVerifiedIdentity;
    bindings: V1RuntimeBindings;
  };
}

interface WorkspaceMembershipRow {
  workspace_id: string;
  workspace_kind: WorkspaceKind;
  personal_user_id: string | null;
  workspace_state: string;
  member_role: WorkspaceRole;
  member_state: string;
}

interface ModuleEnabledRow {
  enabled: number;
}

export function assertValidScope(scope: unknown): asserts scope is Scope {
  if (
    !scope ||
    typeof scope !== "object" ||
    !(SCOPE_BRAND in scope) ||
    (scope as Record<symbol, unknown>)[SCOPE_BRAND] !== true ||
    typeof (scope as Scope).userId !== "string" ||
    (scope as Scope).userId.length === 0 ||
    typeof (scope as Scope).workspaceId !== "string" ||
    (scope as Scope).workspaceId.length === 0
  ) {
    throw new DalError(401, "UNAUTHENTICATED", crypto.randomUUID(), "Invalid DAL scope");
  }
}

/**
 * Produces the sole trusted server-side Scope for all v1 tenant operations.
 * - Requires verified Better Auth opaque session + active non-null domainUserId
 * - Re-queries active workspace + active membership from D1 on every request (no cross-request cache)
 * - Enforces Personal workspace ownership invariant (SEC07)
 * - Enforces workspace_modules enabled check -> 404 MODULE_DISABLED (SEC21)
 * - Enforces optional role allowlist -> 403 FORBIDDEN (SEC11)
 */
export async function resolveScope(
  requestHeaders: Headers,
  routeWorkspaceId: string,
  options?: ResolveScopeOptions
): Promise<Scope> {
  const requestId = options?.requestId?.trim() || crypto.randomUUID();

  const identityResult = options?.preVerified
    ? ({
        ok: true as const,
        identity: options.preVerified.identity,
        bindings: options.preVerified.bindings,
      })
    : await resolveVerifiedIdentity(requestHeaders, {
        mode: "strict",
        bindings: options?.bindings,
      });

  if (!identityResult.ok) {
    throw new DalError(identityResult.status, identityResult.code, requestId);
  }

  const normalizedWorkspaceId =
    typeof routeWorkspaceId === "string" ? routeWorkspaceId.trim() : "";
  if (normalizedWorkspaceId.length === 0) {
    throw new DalError(404, "NOT_FOUND", requestId);
  }

  const { bindings, identity } = identityResult;

  let row: WorkspaceMembershipRow | null;
  try {
    row = await bindings.db
      .prepare(
        `SELECT
           w.id AS workspace_id,
           w.kind AS workspace_kind,
           w.personal_user_id AS personal_user_id,
           w.state AS workspace_state,
           m.role AS member_role,
           m.state AS member_state
         FROM workspaces w
         INNER JOIN workspace_members m
           ON m.workspace_id = w.id AND m.user_id = ?
         WHERE w.id = ?
         LIMIT 1`
      )
      .bind(identity.domainUserId, normalizedWorkspaceId)
      .first<WorkspaceMembershipRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  // SEC02 / SEC07 / SEC08: Non-existent workspace, foreign tenant, revoked membership,
  // suspended workspace, or another user's Personal workspace all return identical 404 NOT_FOUND.
  if (
    !row ||
    row.workspace_state !== "active" ||
    row.member_state !== "active" ||
    (row.workspace_kind === "personal" &&
      row.personal_user_id !== identity.domainUserId)
  ) {
    throw new DalError(404, "NOT_FOUND", requestId);
  }

  if (options?.moduleKey) {
    let moduleRow: ModuleEnabledRow | null;
    try {
      moduleRow = await bindings.db
        .prepare(
          `SELECT enabled
           FROM workspace_modules
           WHERE workspace_id = ? AND module_key = ?
           LIMIT 1`
        )
        .bind(normalizedWorkspaceId, options.moduleKey)
        .first<ModuleEnabledRow>();
    } catch {
      throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
    }

    if (!moduleRow || moduleRow.enabled !== 1) {
      throw new DalError(404, "MODULE_DISABLED", requestId);
    }
  }

  if (
    options?.allowedRoles &&
    !options.allowedRoles.includes(row.member_role)
  ) {
    throw new DalError(403, "FORBIDDEN", requestId);
  }

  return Object.freeze({
    [SCOPE_BRAND]: true as const,
    userId: identity.domainUserId,
    authSubject: identity.subject,
    workspaceId: row.workspace_id,
    workspaceKind: row.workspace_kind,
    role: row.member_role,
    requestId,
    bindings,
  });
}
