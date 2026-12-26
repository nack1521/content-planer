import { DalError } from "@/lib/v1/dal/errors";
import { assertValidScope, type Scope } from "@/lib/v1/dal/scope";

export const KV_FLAG_KEYS = [
  "jobs",
  "items",
  "expenses",
  "finance",
  "kanban",
  "uploads",
] as const;

export type KvFlagKey = (typeof KV_FLAG_KEYS)[number];

export type EffectiveFlags = Record<KvFlagKey, boolean>;

// Compiled safe defaults used on KV read failure (§6).
const KV_ERROR_SAFE_DEFAULTS: Readonly<EffectiveFlags> = Object.freeze({
  jobs: false,
  items: false,
  expenses: false,
  finance: false,
  kanban: true,
  uploads: false,
});

// Default flags when KV keys have not been explicitly written yet (non-error empty KV).
const KV_UNSET_DEFAULTS: Readonly<EffectiveFlags> = Object.freeze({
  jobs: true,
  items: true,
  expenses: false,
  finance: false,
  kanban: true,
  uploads: true,
});

interface RawKvFlagPayload {
  schemaVersion?: unknown;
  revision?: unknown;
  flags?: unknown;
}

function parseFlagMap(raw: string | null): Partial<Record<KvFlagKey, boolean>> | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as RawKvFlagPayload;
    if (!parsed || typeof parsed !== "object" || !parsed.flags || typeof parsed.flags !== "object") {
      return null;
    }
    const flagsObj = parsed.flags as Record<string, unknown>;
    const result: Partial<Record<KvFlagKey, boolean>> = {};
    for (const key of KV_FLAG_KEYS) {
      if (typeof flagsObj[key] === "boolean") {
        result[key] = flagsObj[key];
      }
    }
    return result;
  } catch {
    return null;
  }
}

/**
 * Resolves effective KV feature flags for a workspace (§6):
 * - Unknown flags are ignored (treated as false).
 * - effective = global.enabled AND workspaceOverride (if set, else global).
 * - Global false acts as a rollout kill-switch overriding workspace true.
 * - KV read outage falls back to compiled safe defaults (jobs/items/uploads/expenses/finance = false).
 */
export async function getEffectiveKvFlags(
  scope: Scope
): Promise<{ flags: EffectiveFlags; degraded: boolean }> {
  assertValidScope(scope);

  try {
    const [globalRaw, wsRaw] = await Promise.all([
      scope.bindings.flagsKv.get("flags:v1:global"),
      scope.bindings.flagsKv.get(`flags:v1:workspace:${scope.workspaceId}`),
    ]);

    const globalMap = parseFlagMap(globalRaw);
    const wsMap = parseFlagMap(wsRaw);

    const flags: EffectiveFlags = { ...KV_UNSET_DEFAULTS };
    for (const key of KV_FLAG_KEYS) {
      const globalVal =
        globalMap && typeof globalMap[key] === "boolean"
          ? globalMap[key]
          : KV_UNSET_DEFAULTS[key];
      if (!globalVal) {
        flags[key] = false;
        continue;
      }
      if (wsMap && typeof wsMap[key] === "boolean") {
        flags[key] = wsMap[key];
      } else {
        flags[key] = true;
      }
    }

    return { flags, degraded: false };
  } catch {
    return { flags: { ...KV_ERROR_SAFE_DEFAULTS }, degraded: true };
  }
}

export async function assertKvFlagEnabled(
  scope: Scope,
  flagKey: KvFlagKey
): Promise<void> {
  const { flags } = await getEffectiveKvFlags(scope);
  if (!flags[flagKey]) {
    throw new DalError(404, "MODULE_DISABLED", scope.requestId);
  }
}
