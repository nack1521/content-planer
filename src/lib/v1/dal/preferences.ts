import type { StrictVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import {
  ACTIVE_USER_EXISTS_SQL,
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildInvariantGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import {
  assertValidScope,
  type ModuleKey,
  type Scope,
} from "@/lib/v1/dal/scope";
import { isV1Locale, type V1Locale } from "@/lib/v1/i18n";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const V1_THEMES = ["light", "dark", "system"] as const;
export type V1Theme = (typeof V1_THEMES)[number];

export const V1_PLATFORMS = [
  "tiktok",
  "instagram",
  "youtube",
  "facebook",
  "x",
] as const;
export type V1Platform = (typeof V1_PLATFORMS)[number];

const THEME_SET = new Set<string>(V1_THEMES);
const PLATFORM_SET = new Set<string>(V1_PLATFORMS);
const ALLOWED_USER_PREF_KEYS = new Set<string>([
  "locale",
  "theme",
  "defaultPlatforms",
]);
const ALLOWED_MEMBER_PREF_KEYS = new Set<string>(["sidebarCollapsed"]);

export interface UserPreferencesDto {
  locale: V1Locale;
  theme: V1Theme;
  defaultPlatforms: V1Platform[];
  version: number;
}

export interface MemberPreferencesDto {
  workspaceId: string;
  sidebarCollapsed: boolean;
  version: number;
}

export interface ReauthorizedFavouriteDto {
  targetType: "view" | "job" | "content";
  targetId: string;
  title: string;
  code: string | null;
  section: "planner" | "summary" | "tasks" | "calendar" | "ideas";
  queryDetail: string | null;
}

interface UserPrefRow {
  locale: string;
  theme: string;
  default_platforms_json: string;
  version: number;
}

interface MemberPrefRow {
  sidebar_collapsed: number;
  version: number;
}

function parsePlatformsJson(raw: string): V1Platform[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const unique: V1Platform[] = [];
    for (const item of parsed) {
      if (
        typeof item === "string" &&
        PLATFORM_SET.has(item) &&
        !unique.includes(item as V1Platform)
      ) {
        unique.push(item as V1Platform);
      }
    }
    return unique;
  } catch {
    return [];
  }
}

export function isV1Theme(value: unknown): value is V1Theme {
  return typeof value === "string" && THEME_SET.has(value);
}

export async function getUserPreferences(
  identity: StrictVerifiedIdentity,
  bindings: V1RuntimeBindings,
  requestId: string
): Promise<UserPreferencesDto> {
  let row: UserPrefRow | null;
  try {
    row = await bindings.db
      .prepare(
        `SELECT locale, theme, default_platforms_json, version
         FROM user_preferences
         WHERE user_id = ?
         LIMIT 1`
      )
      .bind(identity.domainUserId)
      .first<UserPrefRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  if (!row) {
    return {
      locale: "th",
      theme: "light",
      defaultPlatforms: [],
      version: 1,
    };
  }

  return {
    locale: isV1Locale(row.locale) ? row.locale : "th",
    theme: isV1Theme(row.theme) ? row.theme : "light",
    defaultPlatforms: parsePlatformsJson(row.default_platforms_json),
    version: row.version,
  };
}

export async function updateUserPreferences(
  identity: StrictVerifiedIdentity,
  bindings: V1RuntimeBindings,
  rawBody: unknown,
  requestId: string,
  nowMs = Date.now()
): Promise<UserPreferencesDto> {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Object body required");
  }

  assertNoForbiddenFields(rawBody, requestId, [
    "version",
    "created_at",
    "updated_at",
    "createdAt",
    "updatedAt",
    "sidebar_collapsed",
    "sidebarCollapsed",
    "state",
  ]);

  const body = rawBody as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new DalError(422, "INVALID_INPUT", requestId, "No preference fields provided");
  }
  for (const key of keys) {
    if (!ALLOWED_USER_PREF_KEYS.has(key)) {
      throw new DalError(
        422,
        "MASS_ASSIGNMENT_REJECTED",
        requestId,
        "Unexpected preference field"
      );
    }
  }

  const current = await getUserPreferences(identity, bindings, requestId);

  let nextLocale: V1Locale = current.locale;
  if (body.locale !== undefined) {
    if (!isV1Locale(body.locale)) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid locale");
    }
    nextLocale = body.locale;
  }

  let nextTheme: V1Theme = current.theme;
  if (body.theme !== undefined) {
    if (!isV1Theme(body.theme)) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid theme");
    }
    nextTheme = body.theme;
  }

  let nextPlatforms: V1Platform[] = current.defaultPlatforms;
  if (body.defaultPlatforms !== undefined) {
    if (!Array.isArray(body.defaultPlatforms) || body.defaultPlatforms.length > V1_PLATFORMS.length) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid defaultPlatforms");
    }
    const deduped: V1Platform[] = [];
    for (const item of body.defaultPlatforms) {
      if (typeof item !== "string" || !PLATFORM_SET.has(item)) {
        throw new DalError(422, "INVALID_INPUT", requestId, "Invalid platform value");
      }
      if (!deduped.includes(item as V1Platform)) {
        deduped.push(item as V1Platform);
      }
    }
    nextPlatforms = deduped;
  }

  const platformsJson = JSON.stringify(nextPlatforms);

  try {
    const activeUser = await bindings.db
      .prepare("SELECT id FROM users WHERE id = ? AND state = 'active' LIMIT 1")
      .bind(identity.domainUserId)
      .first<{ id: string }>();
    if (!activeUser) {
      throw new DalError(403, "USER_SUSPENDED", requestId);
    }

    await bindings.db
      .prepare(
        `INSERT INTO user_preferences (
           user_id, locale, theme, default_platforms_json, created_at, updated_at, version
         )
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(user_id) DO UPDATE SET
           locale = excluded.locale,
           theme = excluded.theme,
           default_platforms_json = excluded.default_platforms_json,
           updated_at = excluded.updated_at,
           version = user_preferences.version + 1`
      )
      .bind(
        identity.domainUserId,
        nextLocale,
        nextTheme,
        platformsJson,
        nowMs,
        nowMs
      )
      .run();
  } catch (error) {
    if (error instanceof DalError) {
      throw error;
    }
    throw new DalError(503, "SERVICE_UNAVAILABLE", requestId);
  }

  return getUserPreferences(identity, bindings, requestId);
}

export async function updateMemberPreferences(
  scope: Scope,
  rawBody: unknown,
  nowMs = Date.now()
): Promise<MemberPreferencesDto> {
  assertValidScope(scope);

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Object body required");
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "version",
    "created_at",
    "updated_at",
    "createdAt",
    "updatedAt",
    "locale",
    "theme",
    "state",
  ]);

  const body = rawBody as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "sidebarCollapsed is required");
  }
  for (const key of keys) {
    if (!ALLOWED_MEMBER_PREF_KEYS.has(key)) {
      throw new DalError(
        422,
        "MASS_ASSIGNMENT_REJECTED",
        scope.requestId,
        "Unexpected member preference field"
      );
    }
  }

  if (typeof body.sidebarCollapsed !== "boolean") {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "sidebarCollapsed must be boolean");
  }

  const collapsedInt = body.sidebarCollapsed ? 1 : 0;
  const db = scope.bindings.db;

  await executeGuardedBatch(
    scope,
    [
      buildInvariantGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        conditionSql: `${ACTIVE_WORKSPACE_EXISTS_SQL} AND ${ACTIVE_USER_EXISTS_SQL} AND EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND state = 'active')`,
        conditionBindings: [
          scope.workspaceId,
          scope.userId,
          scope.workspaceId,
          scope.userId,
        ],
        nowMs,
      }),
      db
        .prepare(
          `INSERT INTO member_preferences (
             workspace_id, user_id, sidebar_collapsed, created_at, updated_at, version
           )
           VALUES (?, ?, ?, ?, ?, 1)
           ON CONFLICT(workspace_id, user_id) DO UPDATE SET
             sidebar_collapsed = excluded.sidebar_collapsed,
             updated_at = excluded.updated_at,
             version = member_preferences.version + 1`
        )
        .bind(scope.workspaceId, scope.userId, collapsedInt, nowMs, nowMs),
    ],
    {
      onGuardFailStatus: 404,
      onGuardFailCode: "NOT_FOUND",
    }
  );

  let row: MemberPrefRow | null;
  try {
    row = await db
      .prepare(
        `SELECT sidebar_collapsed, version
         FROM member_preferences
         WHERE workspace_id = ? AND user_id = ?
         LIMIT 1`
      )
      .bind(scope.workspaceId, scope.userId)
      .first<MemberPrefRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    workspaceId: scope.workspaceId,
    sidebarCollapsed: row?.sidebar_collapsed === 1,
    version: row?.version ?? 1,
  };
}

interface RawFavouriteRow {
  target_type: "view" | "job" | "content";
  target_id: string;
  sort_order: number;
  content_title: string | null;
  content_code: string | null;
  content_archived_at: number | null;
  content_assigned_to: string | null;
  content_kol_assigned: number;
  job_title: string | null;
  job_code: string | null;
  job_archived_at: number | null;
  job_kol_assigned: number;
  view_name: string | null;
  view_module_key: ModuleKey | null;
  view_visibility: "private" | "workspace" | null;
  view_owner_user_id: string | null;
  view_archived_at: number | null;
}

const KOL_DISALLOWED_VIEW_MODULES = new Set<ModuleKey>([
  "ideas",
  "expenses",
  "finance",
]);

const VIEWER_DISALLOWED_VIEW_MODULES = new Set<ModuleKey>([
  "expenses",
  "finance",
]);

function mapViewModuleToSection(
  moduleKey: ModuleKey
): "planner" | "summary" | "tasks" | "calendar" | "ideas" {
  switch (moduleKey) {
    case "summary":
      return "summary";
    case "tasks":
      return "tasks";
    case "calendar":
      return "calendar";
    case "ideas":
      return "ideas";
    default:
      return "planner";
  }
}

/**
 * Reauthorizes every favourite row against the caller's active workspace,
 * enabled modules, and role visibility rules (§4.5 / SEC05 / SEC07 / SEC21).
 * Dangling, archived, disabled-module, or unauthorized targets are silently omitted.
 */
export async function listReauthorizedFavourites(
  scope: Scope
): Promise<ReauthorizedFavouriteDto[]> {
  assertValidScope(scope);

  let enabledModules: Set<ModuleKey>;
  let rows: RawFavouriteRow[];

  try {
    const [modulesRes, favsRes] = await Promise.all([
      scope.bindings.db
        .prepare(
          `SELECT module_key
           FROM workspace_modules
           WHERE workspace_id = ? AND enabled = 1`
        )
        .bind(scope.workspaceId)
        .all<{ module_key: ModuleKey }>(),
      scope.bindings.db
        .prepare(
          `SELECT
             f.target_type,
             f.target_id,
             f.sort_order,
             c.title AS content_title,
             c.code AS content_code,
             c.archived_at AS content_archived_at,
             c.assigned_to AS content_assigned_to,
             CASE WHEN c.job_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM job_assignments ja
               WHERE ja.workspace_id = f.workspace_id
                 AND ja.job_id = c.job_id
                 AND ja.user_id = f.user_id
                 AND ja.state = 'active'
             ) THEN 1 ELSE 0 END AS content_kol_assigned,
             j.title AS job_title,
             j.code AS job_code,
             j.archived_at AS job_archived_at,
             CASE WHEN EXISTS (
               SELECT 1 FROM job_assignments ja2
               WHERE ja2.workspace_id = f.workspace_id
                 AND ja2.job_id = j.id
                 AND ja2.user_id = f.user_id
                 AND ja2.state = 'active'
             ) THEN 1 ELSE 0 END AS job_kol_assigned,
             sv.name AS view_name,
             sv.module_key AS view_module_key,
             sv.visibility AS view_visibility,
             sv.owner_user_id AS view_owner_user_id,
             sv.archived_at AS view_archived_at
           FROM favourites f
           LEFT JOIN content_items c
             ON f.target_type = 'content'
            AND c.workspace_id = f.workspace_id
            AND c.id = f.target_id
           LEFT JOIN jobs j
             ON f.target_type = 'job'
            AND j.workspace_id = f.workspace_id
            AND j.id = f.target_id
           LEFT JOIN saved_views sv
             ON f.target_type = 'view'
            AND sv.workspace_id = f.workspace_id
            AND sv.id = f.target_id
           WHERE f.workspace_id = ? AND f.user_id = ?
           ORDER BY f.sort_order ASC, f.target_type ASC, f.target_id ASC
           LIMIT 50`
        )
        .bind(scope.workspaceId, scope.userId)
        .all<RawFavouriteRow>(),
    ]);

    enabledModules = new Set(
      (modulesRes.results ?? []).map((m) => m.module_key)
    );
    rows = favsRes.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const authorized: ReauthorizedFavouriteDto[] = [];

  for (const row of rows) {
    if (row.target_type === "content") {
      if (
        !enabledModules.has("planner") ||
        !row.content_title ||
        row.content_archived_at !== null
      ) {
        continue;
      }
      if (
        scope.role === "kol" &&
        (row.content_assigned_to !== scope.userId ||
          row.content_kol_assigned !== 1)
      ) {
        continue;
      }
      authorized.push({
        targetType: "content",
        targetId: row.target_id,
        title: row.content_title,
        code: row.content_code,
        section: "planner",
        queryDetail: row.target_id,
      });
      continue;
    }

    if (row.target_type === "job") {
      if (
        !enabledModules.has("jobs") ||
        !row.job_title ||
        row.job_archived_at !== null
      ) {
        continue;
      }
      if (scope.role === "kol" && row.job_kol_assigned !== 1) {
        continue;
      }
      authorized.push({
        targetType: "job",
        targetId: row.target_id,
        title: row.job_title,
        code: row.job_code,
        section: "planner",
        queryDetail: null,
      });
      continue;
    }

    if (row.target_type === "view") {
      if (
        !row.view_name ||
        !row.view_module_key ||
        row.view_archived_at !== null ||
        !enabledModules.has(row.view_module_key)
      ) {
        continue;
      }
      if (
        row.view_visibility === "private" &&
        row.view_owner_user_id !== scope.userId
      ) {
        continue;
      }
      if (
        scope.role === "kol" &&
        KOL_DISALLOWED_VIEW_MODULES.has(row.view_module_key)
      ) {
        continue;
      }
      if (
        scope.role === "viewer" &&
        VIEWER_DISALLOWED_VIEW_MODULES.has(row.view_module_key)
      ) {
        continue;
      }
      authorized.push({
        targetType: "view",
        targetId: row.target_id,
        title: row.view_name,
        code: null,
        section: mapViewModuleToSection(row.view_module_key),
        queryDetail: null,
      });
    }
  }

  return authorized;
}
