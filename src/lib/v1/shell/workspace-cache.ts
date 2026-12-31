import type { EffectiveFlags } from "@/lib/v1/dal/flags";
import type { ModuleKey, WorkspaceRole } from "@/lib/v1/dal/scope";
import type { V1WorkspaceSection } from "@/lib/v1/i18n";

export const DEFAULT_CACHE_TTL_MS = 60_000;
export const MAX_WORKSPACE_CACHE_ENTRIES = 40;

export function isWorkspaceAccessLossStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

export function buildUrlWithoutDetailParam(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, "http://gridq.local");
    parsed.searchParams.delete("detail");
    parsed.searchParams.delete("item");
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return rawUrl;
  }
}

export function stripDetailParamFromHistory(): void {
  if (typeof window === "undefined") {
    return;
  }
  const nextUrl = buildUrlWithoutDetailParam(window.location.href);
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl !== currentUrl) {
    window.history.replaceState(null, "", nextUrl);
  }
}

export interface WorkspaceCacheScopeKey {
  userId: string;
  workspaceId: string;
  role: WorkspaceRole;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

export function buildWorkspaceCacheKey(
  scope: WorkspaceCacheScopeKey,
  resourceKey: string
): string {
  return `${scope.userId}:${scope.workspaceId}:${scope.role}:${resourceKey}`;
}

export interface WorkspaceMemoryCache {
  readCache: <T>(
    scope: WorkspaceCacheScopeKey,
    resourceKey: string,
    nowMs?: number
  ) => T | null;
  writeCache: <T>(
    scope: WorkspaceCacheScopeKey,
    resourceKey: string,
    value: T,
    ttlMs?: number,
    nowMs?: number
  ) => void;
  invalidatePrefix: (
    scope: WorkspaceCacheScopeKey,
    resourceKeyPrefix: string
  ) => void;
  clearWorkspace: (userId: string, workspaceId: string) => void;
  clearAll: () => void;
  size: () => number;
}

/**
 * In-memory only per-user/workspace/role SWR cache (ZERO localStorage/sessionStorage).
 * Enforces composite key isolation, TTL expiry, and bounded LRU eviction (default 40).
 */
export function createWorkspaceMemoryCache(options?: {
  defaultTtlMs?: number;
  maxEntries?: number;
}): WorkspaceMemoryCache {
  const defaultTtlMs = options?.defaultTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxEntries = options?.maxEntries ?? MAX_WORKSPACE_CACHE_ENTRIES;
  const store = new Map<string, CacheEntry>();

  function readCache<T>(
    scope: WorkspaceCacheScopeKey,
    resourceKey: string,
    nowMs = Date.now()
  ): T | null {
    const key = buildWorkspaceCacheKey(scope, resourceKey);
    const entry = store.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= nowMs) {
      store.delete(key);
      return null;
    }
    // Refresh recency for LRU ordering
    store.delete(key);
    store.set(key, entry);
    return entry.value as T;
  }

  function writeCache<T>(
    scope: WorkspaceCacheScopeKey,
    resourceKey: string,
    value: T,
    ttlMs = defaultTtlMs,
    nowMs = Date.now()
  ): void {
    const key = buildWorkspaceCacheKey(scope, resourceKey);
    if (store.has(key)) {
      store.delete(key);
    }
    store.set(key, {
      value,
      expiresAt: nowMs + Math.max(1, ttlMs),
    });
    while (store.size > maxEntries) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
  }

  function invalidatePrefix(
    scope: WorkspaceCacheScopeKey,
    resourceKeyPrefix: string
  ): void {
    const prefix = buildWorkspaceCacheKey(scope, resourceKeyPrefix);
    for (const key of Array.from(store.keys())) {
      if (key.startsWith(prefix)) {
        store.delete(key);
      }
    }
  }

  function clearWorkspace(userId: string, workspaceId: string): void {
    const prefix = `${userId}:${workspaceId}:`;
    for (const key of Array.from(store.keys())) {
      if (key.startsWith(prefix)) {
        store.delete(key);
      }
    }
  }

  function clearAll(): void {
    store.clear();
  }

  return {
    readCache,
    writeCache,
    invalidatePrefix,
    clearWorkspace,
    clearAll,
    size: () => store.size,
  };
}

const defaultCache = createWorkspaceMemoryCache();

export const readCache = defaultCache.readCache;
export const writeCache = defaultCache.writeCache;
export const invalidatePrefix = defaultCache.invalidatePrefix;
export const clearWorkspace = defaultCache.clearWorkspace;
export const clearAll = defaultCache.clearAll;

export interface PreloadTarget {
  section: V1WorkspaceSection;
  resourceKey: string;
  url: string;
}

/**
 * Builds a strictly role-, module-, and flag-gated list of background preload
 * targets for the current workspace, skipping the active section already
 * hydrated via SSR.
 */
export function buildPreloadPlan(params: {
  workspaceId: string;
  role: WorkspaceRole;
  modules: Record<ModuleKey, boolean>;
  flags: EffectiveFlags;
  activeSection: V1WorkspaceSection;
}): PreloadTarget[] {
  const { workspaceId, role, modules, flags, activeSection } = params;
  const ws = encodeURIComponent(workspaceId);
  const isFinancialStaff =
    role === "owner" || role === "manager" || role === "secretary";

  const candidates: Array<PreloadTarget & { allowed: boolean }> = [
    {
      section: "planner",
      resourceKey: "planner:sortField=created_at&sortDirection=desc&page=1&limit=10",
      url: `/api/v1/workspaces/${ws}/content?sortField=created_at&sortDirection=desc&page=1&limit=10`,
      allowed: modules.planner !== false,
    },
    {
      section: "tasks",
      resourceKey: "tasks:sortField=due_date&sortDirection=asc&page=1&limit=10",
      url: `/api/v1/workspaces/${ws}/tasks?sortField=due_date&sortDirection=asc&page=1&limit=10`,
      allowed: modules.tasks !== false,
    },
    {
      section: "summary",
      resourceKey: "summary:default",
      url: `/api/v1/workspaces/${ws}/dashboard`,
      allowed: modules.summary !== false,
    },
    {
      section: "ideas",
      resourceKey: "ideas:unscheduled=1&page=1&limit=10",
      url: `/api/v1/workspaces/${ws}/content?unscheduled=1&page=1&limit=10`,
      allowed: modules.ideas !== false && role !== "kol",
    },
    {
      section: "jobs",
      resourceKey: "jobs:sortField=created_at&sortDirection=desc&page=1&limit=10",
      url: `/api/v1/workspaces/${ws}/jobs?sortField=created_at&sortDirection=desc&page=1&limit=10`,
      allowed: modules.jobs !== false && flags.jobs !== false,
    },
    {
      section: "items",
      resourceKey: "items:sortField=created_at&sortDirection=desc&page=1&limit=10",
      url: `/api/v1/workspaces/${ws}/items?sortField=created_at&sortDirection=desc&page=1&limit=10`,
      allowed: modules.items !== false && flags.items !== false,
    },
    {
      section: "expenses",
      resourceKey: "expenses:sortField=created_at&sortDirection=desc&page=1&limit=10",
      url: `/api/v1/workspaces/${ws}/expenses?sortField=created_at&sortDirection=desc&page=1&limit=10`,
      allowed:
        isFinancialStaff &&
        modules.expenses !== false &&
        flags.expenses !== false,
    },
    {
      section: "finance",
      resourceKey: "finance:sortField=due_date&sortDirection=asc&page=1&limit=10",
      url: `/api/v1/workspaces/${ws}/finances?sortField=due_date&sortDirection=asc&page=1&limit=10`,
      allowed:
        isFinancialStaff &&
        modules.finance !== false &&
        flags.finance !== false,
    },
  ];

  return candidates
    .filter((c) => c.allowed && c.section !== activeSection)
    .map(({ section, resourceKey, url }) => ({ section, resourceKey, url }));
}
