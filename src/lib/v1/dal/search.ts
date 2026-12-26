import { DalError } from "@/lib/v1/dal/errors";
import { getEffectiveKvFlags } from "@/lib/v1/dal/flags";
import {
  assertValidScope,
  type ModuleKey,
  type Scope,
} from "@/lib/v1/dal/scope";

export const MAX_SCOPED_SEARCH_LIMIT = 20;

export type ScopedSearchEntityType =
  | "content"
  | "task"
  | "job"
  | "item"
  | "expense"
  | "finance";

export interface ScopedSearchResultDto {
  entityType: ScopedSearchEntityType;
  id: string;
  code: string | null;
  title: string;
  status: string;
  section: "planner" | "tasks" | "jobs" | "items" | "expenses" | "finance";
  queryDetail: string | null;
  updatedAt: number;
}

export interface ScopedSearchResponseDto {
  query: string;
  items: ScopedSearchResultDto[];
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

interface RawSearchRow {
  id: string;
  code: string | null;
  title: string;
  status: string;
  updated_at: number;
}

/**
 * Executes a strictly workspace-scoped, role-filtered, module-guarded search (max 20 results).
 * Enforces SEC02, SEC03, SEC05 (KOL isolation), SEC07 (Personal isolation), SEC21 (enabled modules),
 * and SEC28 (parameterized escaped LIKE without leaking sensitive fields).
 */
export async function searchWorkspaceScoped(
  scope: Scope,
  params: {
    query: string;
    limit?: number;
  }
): Promise<ScopedSearchResponseDto> {
  assertValidScope(scope);

  const normalizedQuery =
    typeof params.query === "string" ? params.query.trim() : "";
  if (normalizedQuery.length > 120) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Query too long");
  }

  const rawLimit = params.limit ?? MAX_SCOPED_SEARCH_LIMIT;
  if (
    !Number.isInteger(rawLimit) ||
    rawLimit < 1 ||
    rawLimit > MAX_SCOPED_SEARCH_LIMIT
  ) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid search limit");
  }

  if (normalizedQuery.length === 0) {
    return { query: "", items: [] };
  }

  const likePattern = `%${escapeLikePattern(normalizedQuery)}%`;
  const db = scope.bindings.db;

  let enabledModules: Set<ModuleKey>;
  try {
    const res = await db
      .prepare(
        `SELECT module_key
         FROM workspace_modules
         WHERE workspace_id = ? AND enabled = 1`
      )
      .bind(scope.workspaceId)
      .all<{ module_key: ModuleKey }>();
    enabledModules = new Set((res.results ?? []).map((r) => r.module_key));
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const { flags: kvFlags } = await getEffectiveKvFlags(scope);

  const results: ScopedSearchResultDto[] = [];

  try {
    if (enabledModules.has("planner")) {
      const contentSql =
        scope.role === "kol"
          ? `SELECT c.id, c.code, c.title, c.status, c.updated_at
             FROM content_items c
             WHERE c.workspace_id = ?
               AND c.archived_at IS NULL
               AND c.assigned_to = ?
               AND c.job_id IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM job_assignments ja
                 WHERE ja.workspace_id = c.workspace_id
                   AND ja.job_id = c.job_id
                   AND ja.user_id = ?
                   AND ja.state = 'active'
               )
               AND (c.title LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\')
             ORDER BY c.updated_at DESC, c.id DESC
             LIMIT ?`
          : `SELECT c.id, c.code, c.title, c.status, c.updated_at
             FROM content_items c
             WHERE c.workspace_id = ?
               AND c.archived_at IS NULL
               AND (c.title LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\')
             ORDER BY c.updated_at DESC, c.id DESC
             LIMIT ?`;

      const contentBindings =
        scope.role === "kol"
          ? [
              scope.workspaceId,
              scope.userId,
              scope.userId,
              likePattern,
              likePattern,
              rawLimit,
            ]
          : [scope.workspaceId, likePattern, likePattern, rawLimit];

      const contentRes = await db
        .prepare(contentSql)
        .bind(...contentBindings)
        .all<RawSearchRow>();

      for (const row of contentRes.results ?? []) {
        results.push({
          entityType: "content",
          id: row.id,
          code: row.code,
          title: row.title,
          status: row.status,
          section: "planner",
          queryDetail: row.id,
          updatedAt: row.updated_at,
        });
      }
    }

    if (enabledModules.has("tasks")) {
      const taskSql =
        scope.role === "kol"
          ? `SELECT t.id, NULL AS code, t.title, t.status, t.updated_at
             FROM production_tasks t
             WHERE t.workspace_id = ?
               AND t.archived_at IS NULL
               AND t.assigned_to = ?
               AND (
                 t.content_id IS NULL
                 OR EXISTS (
                   SELECT 1 FROM content_items c
                   INNER JOIN job_assignments ja
                     ON ja.workspace_id = c.workspace_id
                    AND ja.job_id = c.job_id
                    AND ja.user_id = ?
                    AND ja.state = 'active'
                   WHERE c.workspace_id = t.workspace_id
                     AND c.id = t.content_id
                     AND c.archived_at IS NULL
                     AND c.assigned_to = ?
                 )
               )
               AND t.title LIKE ? ESCAPE '\\'
             ORDER BY t.updated_at DESC, t.id DESC
             LIMIT ?`
          : `SELECT t.id, NULL AS code, t.title, t.status, t.updated_at
             FROM production_tasks t
             WHERE t.workspace_id = ?
               AND t.archived_at IS NULL
               AND t.title LIKE ? ESCAPE '\\'
             ORDER BY t.updated_at DESC, t.id DESC
             LIMIT ?`;

      const taskBindings =
        scope.role === "kol"
          ? [
              scope.workspaceId,
              scope.userId,
              scope.userId,
              scope.userId,
              likePattern,
              rawLimit,
            ]
          : [scope.workspaceId, likePattern, rawLimit];

      const taskRes = await db
        .prepare(taskSql)
        .bind(...taskBindings)
        .all<RawSearchRow>();

      for (const row of taskRes.results ?? []) {
        results.push({
          entityType: "task",
          id: row.id,
          code: null,
          title: row.title,
          status: row.status,
          section: "tasks",
          queryDetail: null,
          updatedAt: row.updated_at,
        });
      }
    }

    if (enabledModules.has("jobs") && kvFlags.jobs) {
      // Never project budget_satang or private_notes in search results (SEC05 / SEC22).
      const jobSql =
        scope.role === "kol"
          ? `SELECT j.id, j.code, j.title, j.status, j.updated_at
             FROM jobs j
             INNER JOIN job_assignments ja
               ON ja.workspace_id = j.workspace_id
              AND ja.job_id = j.id
              AND ja.user_id = ?
              AND ja.state = 'active'
             WHERE j.workspace_id = ?
               AND j.archived_at IS NULL
               AND (j.title LIKE ? ESCAPE '\\' OR j.code LIKE ? ESCAPE '\\')
             ORDER BY j.updated_at DESC, j.id DESC
             LIMIT ?`
          : `SELECT j.id, j.code, j.title, j.status, j.updated_at
             FROM jobs j
             WHERE j.workspace_id = ?
               AND j.archived_at IS NULL
               AND (j.title LIKE ? ESCAPE '\\' OR j.code LIKE ? ESCAPE '\\')
             ORDER BY j.updated_at DESC, j.id DESC
             LIMIT ?`;

      const jobBindings =
        scope.role === "kol"
          ? [scope.userId, scope.workspaceId, likePattern, likePattern, rawLimit]
          : [scope.workspaceId, likePattern, likePattern, rawLimit];

      const jobRes = await db
        .prepare(jobSql)
        .bind(...jobBindings)
        .all<RawSearchRow>();

      for (const row of jobRes.results ?? []) {
        results.push({
          entityType: "job",
          id: row.id,
          code: row.code,
          title: row.title,
          status: row.status,
          section: "jobs",
          queryDetail: row.id,
          updatedAt: row.updated_at,
        });
      }
    }

    if (enabledModules.has("items") && kvFlags.items) {
      const itemSql =
        scope.role === "kol"
          ? `SELECT i.id, i.code, i.name AS title, i.status, i.updated_at
             FROM items i
             WHERE i.workspace_id = ?
               AND i.archived_at IS NULL
               AND EXISTS (
                 SELECT 1 FROM content_items_items cii
                 INNER JOIN content_items c
                   ON c.workspace_id = cii.workspace_id
                  AND c.id = cii.content_id
                 INNER JOIN job_assignments ja
                   ON ja.workspace_id = c.workspace_id
                  AND ja.job_id = c.job_id
                  AND ja.user_id = ?
                  AND ja.state = 'active'
                 WHERE cii.workspace_id = i.workspace_id
                   AND cii.item_id = i.id
                   AND c.archived_at IS NULL
                   AND c.assigned_to = ?
               )
               AND (i.name LIKE ? ESCAPE '\\' OR i.code LIKE ? ESCAPE '\\')
             ORDER BY i.updated_at DESC, i.id DESC
             LIMIT ?`
          : `SELECT i.id, i.code, i.name AS title, i.status, i.updated_at
             FROM items i
             WHERE i.workspace_id = ?
               AND i.archived_at IS NULL
               AND (i.name LIKE ? ESCAPE '\\' OR i.code LIKE ? ESCAPE '\\')
             ORDER BY i.updated_at DESC, i.id DESC
             LIMIT ?`;

      const itemBindings =
        scope.role === "kol"
          ? [
              scope.workspaceId,
              scope.userId,
              scope.userId,
              likePattern,
              likePattern,
              rawLimit,
            ]
          : [scope.workspaceId, likePattern, likePattern, rawLimit];

      const itemRes = await db
        .prepare(itemSql)
        .bind(...itemBindings)
        .all<RawSearchRow>();

      for (const row of itemRes.results ?? []) {
        results.push({
          entityType: "item",
          id: row.id,
          code: row.code,
          title: row.title,
          status: row.status,
          section: "items",
          queryDetail: row.id,
          updatedAt: row.updated_at,
        });
      }
    }

    const isFinancialStaff =
      scope.role === "owner" ||
      scope.role === "manager" ||
      scope.role === "secretary";

    if (isFinancialStaff && enabledModules.has("expenses") && kvFlags.expenses) {
      const expenseRes = await db
        .prepare(
          `SELECT e.id, NULL AS code, e.payee AS title, e.status, e.updated_at
           FROM expenses e
           WHERE e.workspace_id = ?
             AND e.archived_at IS NULL
             AND (
               e.payee LIKE ? ESCAPE '\\'
               OR COALESCE(e.description, '') LIKE ? ESCAPE '\\'
             )
           ORDER BY e.updated_at DESC, e.id DESC
           LIMIT ?`
        )
        .bind(scope.workspaceId, likePattern, likePattern, rawLimit)
        .all<RawSearchRow>();

      for (const row of expenseRes.results ?? []) {
        results.push({
          entityType: "expense",
          id: row.id,
          code: null,
          title: row.title,
          status: row.status,
          section: "expenses",
          queryDetail: row.id,
          updatedAt: row.updated_at,
        });
      }
    }

    if (isFinancialStaff && enabledModules.has("finance") && kvFlags.finance) {
      const financeRes = await db
        .prepare(
          `SELECT
             fin.id,
             c.code,
             c.title,
             'unpaid' AS status,
             fin.updated_at
           FROM finances fin
           INNER JOIN content_items c
             ON c.workspace_id = fin.workspace_id
            AND c.id = fin.content_id
           WHERE fin.workspace_id = ?
             AND fin.archived_at IS NULL
             AND (
               c.title LIKE ? ESCAPE '\\'
               OR c.code LIKE ? ESCAPE '\\'
             )
           ORDER BY fin.updated_at DESC, fin.id DESC
           LIMIT ?`
        )
        .bind(scope.workspaceId, likePattern, likePattern, rawLimit)
        .all<RawSearchRow>();

      for (const row of financeRes.results ?? []) {
        results.push({
          entityType: "finance",
          id: row.id,
          code: row.code,
          title: row.title,
          status: row.status,
          section: "finance",
          queryDetail: row.id,
          updatedAt: row.updated_at,
        });
      }
    }
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  results.sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }
    return a.id.localeCompare(b.id);
  });

  return {
    query: normalizedQuery,
    items: results.slice(0, rawLimit),
  };
}
