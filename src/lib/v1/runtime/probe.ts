import { randomUUID } from "node:crypto";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export interface RuntimeProbeResult {
  cpEnv: string;
  d1Ok: boolean;
  d1Tables: string[];
  kvOk: boolean;
  r2Ok: boolean;
  checkedAt: string;
}

const EXPECTED_TABLES = [
  "auth_account",
  "auth_session",
  "auth_user",
  "auth_verification",
  "users",
] as const;

/**
 * Exercises real D1 batch(), KV read/write/delete, and private R2 put/get/delete
 * bindings inside the active Cloudflare Workers runtime.
 */
export async function runBindingsRoundTripProbe(
  bindings: V1RuntimeBindings,
  actorSubject: string
): Promise<RuntimeProbeResult> {
  const probeId = randomUUID();
  const payload = JSON.stringify({
    probeId,
    actorSubject,
    cpEnv: bindings.cpEnv,
  });

  // 1. D1 atomic batch() verification
  const [pingResult, tablesResult] = await bindings.db.batch([
    bindings.db.prepare("SELECT 1 AS ok"),
    bindings.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('auth_user', 'auth_session', 'auth_account', 'auth_verification', 'users') ORDER BY name ASC"
    ),
  ]);

  const pingRow = (pingResult.results?.[0] as { ok?: number } | undefined) ?? null;
  const d1Tables = ((tablesResult.results ?? []) as Array<{ name: string }>).map(
    (row) => row.name
  );
  const d1Ok =
    pingResult.success === true &&
    pingRow?.ok === 1 &&
    EXPECTED_TABLES.every((table) => d1Tables.includes(table));

  // 2. KV write -> read -> delete verification
  const kvKey = `spike:probe:${probeId}`;
  let kvOk = false;
  try {
    await bindings.flagsKv.put(kvKey, payload, { expirationTtl: 60 });
    const kvRead = await bindings.flagsKv.get(kvKey);
    kvOk = kvRead === payload;
  } finally {
    await bindings.flagsKv.delete(kvKey);
  }

  // 3. Private R2 put -> get -> delete verification
  const r2Key = `spike/probe/${probeId}.json`;
  let r2Ok = false;
  try {
    await bindings.mediaBucket.put(r2Key, payload, {
      httpMetadata: { contentType: "application/json" },
    });
    const r2Object = await bindings.mediaBucket.get(r2Key);
    const r2Text = r2Object ? await r2Object.text() : null;
    r2Ok = r2Text === payload;
  } finally {
    await bindings.mediaBucket.delete(r2Key);
  }

  return {
    cpEnv: bindings.cpEnv,
    d1Ok,
    d1Tables,
    kvOk,
    r2Ok,
    checkedAt: new Date().toISOString(),
  };
}
