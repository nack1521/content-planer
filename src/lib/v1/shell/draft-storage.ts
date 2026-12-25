export const V1_DRAFT_STORAGE_PREFIX = "gridq:v1:drafts:";

export interface DraftStorageReader {
  getItem(key: string): string | null;
}

export interface DraftStorageWriter {
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DraftStorageIterable {
  readonly length: number;
  key(index: number): string | null;
  removeItem(key: string): void;
}

export function buildDraftStorageKey(
  userId: string,
  workspaceId: string
): string {
  const safeUserId = userId.trim();
  const safeWorkspaceId = workspaceId.trim();
  if (!safeUserId || !safeWorkspaceId) {
    throw new Error("Draft storage key requires non-empty userId and workspaceId");
  }
  return `${V1_DRAFT_STORAGE_PREFIX}${safeUserId}:${safeWorkspaceId}`;
}

export function isDraftKeyOwnedByUser(
  storageKey: string,
  userId: string
): boolean {
  const safeUserId = userId.trim();
  if (!safeUserId) {
    return false;
  }
  const ownedPrefix = `${V1_DRAFT_STORAGE_PREFIX}${safeUserId}:`;
  return (
    storageKey.startsWith(ownedPrefix) &&
    storageKey.length > ownedPrefix.length
  );
}

/**
 * Removes all `gridq:v1:drafts:*` entries belonging to any other user as well as
 * legacy unscoped `gridq:v1:drafts:<workspaceId>` entries that omit `userId`.
 */
export function purgeForeignUserDraftKeys(
  storage: DraftStorageIterable,
  currentUserId: string
): string[] {
  const keysToRemove: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (
      typeof k === "string" &&
      k.startsWith(V1_DRAFT_STORAGE_PREFIX) &&
      !isDraftKeyOwnedByUser(k, currentUserId)
    ) {
      keysToRemove.push(k);
    }
  }
  for (const k of keysToRemove) {
    storage.removeItem(k);
  }
  return keysToRemove;
}

/**
 * Removes every `gridq:v1:drafts:*` entry from storage (used on sign-out).
 */
export function purgeAllDraftKeys(storage: DraftStorageIterable): string[] {
  const keysToRemove: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (typeof k === "string" && k.startsWith(V1_DRAFT_STORAGE_PREFIX)) {
      keysToRemove.push(k);
    }
  }
  for (const k of keysToRemove) {
    storage.removeItem(k);
  }
  return keysToRemove;
}

export function readUserWorkspaceDrafts<T>(
  storage: DraftStorageReader,
  userId: string,
  workspaceId: string
): Record<string, T> {
  try {
    const raw = storage.getItem(buildDraftStorageKey(userId, workspaceId));
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, T>;
  } catch {
    return {};
  }
}

export function writeUserWorkspaceDrafts<T>(
  storage: DraftStorageWriter,
  userId: string,
  workspaceId: string,
  drafts: Record<string, T>
): void {
  const key = buildDraftStorageKey(userId, workspaceId);
  if (Object.keys(drafts).length === 0) {
    storage.removeItem(key);
    return;
  }
  storage.setItem(key, JSON.stringify(drafts));
}
