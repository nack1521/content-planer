import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { validateRuntimeBindings } from "../src/lib/v1/runtime/cloudflare.ts";

function createValidEnv() {
  return {
    DB: {
      prepare: () => ({}),
      batch: async () => [],
      exec: async () => ({ count: 0, duration: 0 }),
    },
    FLAGS_KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    },
    MEDIA_BUCKET: {
      get: async () => null,
      put: async () => null,
      delete: async () => undefined,
      head: async () => null,
    },
    BETTER_AUTH_SECRET: "a".repeat(48),
    BETTER_AUTH_URL: "http://127.0.0.1:8787",
    CP_ENV: "local",
  };
}

test("validateRuntimeBindings fails closed when Cloudflare env is missing", () => {
  const result = validateRuntimeBindings(undefined);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "RUNTIME_BINDING_MISSING");
    assert.ok(result.missing.includes("CLOUDFLARE_CONTEXT"));
    assert.ok(result.missing.includes("DB"));
    assert.ok(result.missing.includes("FLAGS_KV"));
    assert.ok(result.missing.includes("MEDIA_BUCKET"));
    assert.ok(result.missing.includes("BETTER_AUTH_SECRET"));
    assert.ok(result.missing.includes("BETTER_AUTH_URL"));
  }
});

test("validateRuntimeBindings fails closed for each individual missing binding", () => {
  const requiredKeys = [
    "DB",
    "FLAGS_KV",
    "MEDIA_BUCKET",
    "BETTER_AUTH_SECRET",
    "BETTER_AUTH_URL",
  ];

  for (const key of requiredKeys) {
    const env = createValidEnv();
    delete env[key];
    const result = validateRuntimeBindings(env);
    assert.equal(result.ok, false, `expected failure when ${key} is missing`);
    if (!result.ok) {
      assert.equal(result.code, "RUNTIME_BINDING_MISSING");
      assert.deepEqual(result.missing, [key]);
    }
  }
});

test("validateRuntimeBindings rejects weak/placeholder auth secret and invalid URLs", () => {
  const shortSecret = createValidEnv();
  shortSecret.BETTER_AUTH_SECRET = "too-short";
  const r1 = validateRuntimeBindings(shortSecret);
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.deepEqual(r1.missing, ["BETTER_AUTH_SECRET"]);

  const placeholderSecret = createValidEnv();
  placeholderSecret.BETTER_AUTH_SECRET =
    "replace-with-at-least-32-character-random-secret";
  const r2 = validateRuntimeBindings(placeholderSecret);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.deepEqual(r2.missing, ["BETTER_AUTH_SECRET"]);

  const badUrl = createValidEnv();
  badUrl.BETTER_AUTH_URL = "javascript:alert(1)";
  const r3 = validateRuntimeBindings(badUrl);
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.deepEqual(r3.missing, ["BETTER_AUTH_URL"]);
});

test("validateRuntimeBindings succeeds when all required bindings are valid", () => {
  const env = createValidEnv();
  const result = validateRuntimeBindings(env);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.bindings.cpEnv, "local");
    assert.equal(result.bindings.betterAuthUrl, "http://127.0.0.1:8787");
  }
});

test("v1 proxy bypass isolates /v1, /api/v1, and /api/auth from v0 Supabase proxy", () => {
  const proxySource = readFileSync(
    resolve(process.cwd(), "src/proxy.ts"),
    "utf8"
  );
  assert.match(proxySource, /['"]\/v1['"]/);
  assert.match(proxySource, /['"]\/api\/v1['"]/);
  assert.match(proxySource, /['"]\/api\/auth['"]/);
});

test("D1 bootstrap migration defines required Better Auth and v1 users tables", () => {
  const sql = readFileSync(
    resolve(process.cwd(), "d1/migrations/0001_v1_runtime_bootstrap.sql"),
    "utf8"
  );
  for (const table of [
    "auth_user",
    "auth_session",
    "auth_account",
    "auth_verification",
    "users",
  ]) {
    assert.match(sql, new RegExp(`CREATE TABLE "${table}"`));
  }
  assert.match(sql, /UNIQUE \("auth_issuer", "auth_subject"\)/);
  assert.match(sql, /UNIQUE \("email_normalized"\)/);
  assert.match(sql, /CHECK \("state" IN \('active', 'suspended'\)\)/);
});
