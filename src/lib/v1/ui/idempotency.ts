export interface IdempotencyTrackerEntry {
  signature: string;
  key: string;
}

export interface IdempotencyKeyManager {
  getOrCreateKey(scope: string, payload: unknown): string;
  clear(scope: string): void;
  clearAll(): void;
  peek(scope: string): IdempotencyTrackerEntry | null;
}

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) {
    return String(value);
  }
  if (typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(obj[key])}`)
    .join(",")}}`;
}

function defaultKeyFactory(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Tracks client-side Idempotency-Key values per mutation scope and payload signature.
 * Reuses the exact same key across retries of an identical payload (e.g. dropped response/5xx),
 * rotates the key automatically when payload changes, and clears only on confirmed 2xx or form reset.
 */
export function createIdempotencyKeyManager(
  keyFactory: () => string = defaultKeyFactory
): IdempotencyKeyManager {
  const entries = new Map<string, IdempotencyTrackerEntry>();

  return {
    getOrCreateKey(scope: string, payload: unknown): string {
      const signature = stableSerialize(payload);
      const existing = entries.get(scope);
      if (existing && existing.signature === signature) {
        return existing.key;
      }
      const nextKey = keyFactory();
      entries.set(scope, { signature, key: nextKey });
      return nextKey;
    },
    clear(scope: string): void {
      entries.delete(scope);
    },
    clearAll(): void {
      entries.clear();
    },
    peek(scope: string): IdempotencyTrackerEntry | null {
      return entries.get(scope) ?? null;
    },
  };
}
