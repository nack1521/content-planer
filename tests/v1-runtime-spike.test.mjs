import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  isHttpsUrl,
  validateRuntimeBindings,
} from "../src/lib/v1/runtime/cloudflare.ts";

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

  const testEnv = { ...createValidEnv(), CP_ENV: "test" };
  assert.equal(validateRuntimeBindings(testEnv).ok, true);
});

test("validateRuntimeBindings fails closed on http:// URLs or TRUSTED_ORIGINS outside local/test (preview, production, unset CP_ENV)", () => {
  for (const cpEnv of ["preview", "production", undefined, "", "staging"]) {
    const httpAuthEnv = {
      ...createValidEnv(),
      CP_ENV: cpEnv,
      BETTER_AUTH_URL: "http://preview.example.com",
    };
    const res1 = validateRuntimeBindings(httpAuthEnv);
    assert.equal(
      res1.ok,
      false,
      `Expected http:// BETTER_AUTH_URL to fail for CP_ENV=${String(cpEnv)}`
    );
    if (!res1.ok) {
      assert.equal(res1.code, "RUNTIME_BINDING_MISSING");
      assert.ok(res1.missing.includes("BETTER_AUTH_URL"));
    }

    const httpTrustedOriginEnv = {
      ...createValidEnv(),
      CP_ENV: cpEnv,
      BETTER_AUTH_URL: "https://preview.example.com",
      TRUSTED_ORIGINS: "https://app.example.com,http://insecure.example.com",
    };
    const res2 = validateRuntimeBindings(httpTrustedOriginEnv);
    assert.equal(
      res2.ok,
      false,
      `Expected http:// TRUSTED_ORIGINS to fail for CP_ENV=${String(cpEnv)}`
    );
    if (!res2.ok) {
      assert.equal(res2.code, "RUNTIME_BINDING_MISSING");
      assert.ok(res2.missing.includes("TRUSTED_ORIGINS"));
    }

    const wildcardOriginEnv = {
      ...createValidEnv(),
      CP_ENV: cpEnv,
      BETTER_AUTH_URL: "https://preview.example.com",
      TRUSTED_ORIGINS: "*",
    };
    const res3 = validateRuntimeBindings(wildcardOriginEnv);
    assert.equal(res3.ok, false);
    if (!res3.ok) {
      assert.ok(res3.missing.includes("TRUSTED_ORIGINS"));
    }

    const validHttpsEnv = {
      ...createValidEnv(),
      CP_ENV: cpEnv,
      BETTER_AUTH_URL: "https://preview.example.com",
      TRUSTED_ORIGINS: "https://app.example.com,https://admin.example.com",
    };
    const res4 = validateRuntimeBindings(validHttpsEnv);
    assert.equal(
      res4.ok,
      true,
      `Expected https:// config to pass for CP_ENV=${String(cpEnv)}`
    );

    // Uppercase / mixed-case HTTP:// must still fail closed outside local/test
    const upperHttpAuthEnv = {
      ...createValidEnv(),
      CP_ENV: cpEnv,
      BETTER_AUTH_URL: "HTTP://Preview.Example.COM",
    };
    const res5 = validateRuntimeBindings(upperHttpAuthEnv);
    assert.equal(res5.ok, false);
    if (!res5.ok) {
      assert.equal(res5.code, "RUNTIME_BINDING_MISSING");
      assert.ok(res5.missing.includes("BETTER_AUTH_URL"));
    }

    const upperHttpTrustedOriginEnv = {
      ...createValidEnv(),
      CP_ENV: cpEnv,
      BETTER_AUTH_URL: "HTTPS://Preview.Example.COM",
      TRUSTED_ORIGINS: "HTTPS://App.Example.COM,HtTp://Insecure.Example.COM",
    };
    const res6 = validateRuntimeBindings(upperHttpTrustedOriginEnv);
    assert.equal(res6.ok, false);
    if (!res6.ok) {
      assert.ok(res6.missing.includes("TRUSTED_ORIGINS"));
    }

    // Uppercase / mixed-case HTTPS:// passes and is normalized to canonical lowercase scheme & host
    const upperHttpsEnv = {
      ...createValidEnv(),
      CP_ENV: cpEnv,
      BETTER_AUTH_URL: "HTTPS://Preview.Example.COM/App/Auth/",
      TRUSTED_ORIGINS: "HTTPS://App.Example.COM/ignored, HtTpS://Admin.Example.COM:8443/",
    };
    const res7 = validateRuntimeBindings(upperHttpsEnv);
    assert.equal(res7.ok, true);
    if (res7.ok) {
      assert.equal(
        res7.bindings.betterAuthUrl,
        "https://preview.example.com/App/Auth"
      );
      assert.deepEqual(res7.bindings.trustedOrigins, [
        "https://preview.example.com",
        "https://app.example.com",
        "https://admin.example.com:8443",
      ]);
      assert.equal(isHttpsUrl(res7.bindings.betterAuthUrl), true);
    }
  }

  assert.equal(isHttpsUrl("HTTPS://Preview.Example.COM"), true);
  assert.equal(isHttpsUrl("HtTpS://Preview.Example.COM:8443/path"), true);
  assert.equal(isHttpsUrl("HTTP://Preview.Example.COM"), false);
  assert.equal(isHttpsUrl("not-a-url"), false);
});

test("validateRuntimeBindings normalizes optional Google OAuth credentials and TURNSTILE_SITE_KEY while ignoring placeholders", () => {
  const placeholderEnv = {
    ...createValidEnv(),
    GOOGLE_CLIENT_ID: "replace-with-google-client-id",
    GOOGLE_CLIENT_SECRET: "REPLACE_WITH_GOOGLE_CLIENT_SECRET",
    TURNSTILE_SITE_KEY: "REPLACE_WITH_PRODUCTION_TURNSTILE_SITE_KEY",
    TURNSTILE_SECRET_KEY: "replace-with-turnstile-secret-key",
  };
  const r1 = validateRuntimeBindings(placeholderEnv);
  assert.equal(r1.ok, true);
  if (r1.ok) {
    assert.equal(r1.bindings.googleClientId, undefined);
    assert.equal(r1.bindings.googleClientSecret, undefined);
    assert.equal(r1.bindings.turnstileSiteKey, undefined);
    assert.equal(r1.bindings.turnstileSecretKey, undefined);
  }

  const lowerPlaceholderEnv = {
    ...createValidEnv(),
    TURNSTILE_SITE_KEY: "replace-with-turnstile-site-key",
  };
  const r1b = validateRuntimeBindings(lowerPlaceholderEnv);
  assert.equal(r1b.ok, true);
  if (r1b.ok) {
    assert.equal(r1b.bindings.turnstileSiteKey, undefined);
  }

  const configuredEnv = {
    ...createValidEnv(),
    GOOGLE_CLIENT_ID: "  123456.apps.googleusercontent.com  ",
    GOOGLE_CLIENT_SECRET: "  GOCSPX-test-secret-value  ",
    TURNSTILE_SITE_KEY: "  0x4AAAAAAHBCQ6eMI9XlSfuc  ",
  };
  const r2 = validateRuntimeBindings(configuredEnv);
  assert.equal(r2.ok, true);
  if (r2.ok) {
    assert.equal(r2.bindings.googleClientId, "123456.apps.googleusercontent.com");
    assert.equal(r2.bindings.googleClientSecret, "GOCSPX-test-secret-value");
    assert.equal(r2.bindings.turnstileSiteKey, "0x4AAAAAAHBCQ6eMI9XlSfuc");
  }
});

test("wrangler.jsonc configures gridQ worker names, custom domains under costudio.live, Turnstile sitekeys, and no top-level routes", () => {
  const wranglerConfig = JSON.parse(
    readFileSync(resolve(process.cwd(), "wrangler.jsonc"), "utf8")
  );
  assert.equal(wranglerConfig.name, "gridq-local");
  assert.equal(wranglerConfig.routes, undefined);
  assert.equal(wranglerConfig.services?.[0]?.service, "gridq-local");
  assert.equal(wranglerConfig.vars?.TURNSTILE_SITE_KEY, undefined);

  const preview = wranglerConfig.env?.preview;
  assert.equal(preview?.name, "gridq-dev");
  assert.equal(preview?.workers_dev, true);
  assert.equal(preview?.services?.[0]?.service, "gridq-dev");
  assert.deepEqual(preview?.routes, [
    { pattern: "gridq-dev.costudio.live", custom_domain: true },
  ]);
  assert.equal(
    preview?.vars?.TURNSTILE_SITE_KEY,
    "0x4AAAAAAHBCQ6eMI9XlSfuc"
  );
  assert.equal(
    preview?.d1_databases?.[0]?.database_id,
    "d68c3d2c-74a9-4764-a301-441a75000f08"
  );
  assert.equal(
    preview?.kv_namespaces?.[0]?.id,
    "786aa904165a4ab0baae21a053dca04e"
  );
  assert.equal(
    preview?.r2_buckets?.[0]?.bucket_name,
    "content-planner-v1-media-preview"
  );

  const production = wranglerConfig.env?.production;
  assert.equal(production?.name, "gridq");
  assert.equal(production?.workers_dev, false);
  assert.equal(production?.services?.[0]?.service, "gridq");
  assert.deepEqual(production?.routes, [
    { pattern: "gridq.costudio.live", custom_domain: true },
  ]);
  assert.equal(
    production?.vars?.TURNSTILE_SITE_KEY,
    "REPLACE_WITH_PRODUCTION_TURNSTILE_SITE_KEY"
  );
});

test("v0 Supabase proxy is strictly scoped to /old, isolating /, /v1, /api/v1, and /api/auth", () => {
  const proxySource = readFileSync(
    resolve(process.cwd(), "src/proxy.ts"),
    "utf8"
  );
  assert.match(proxySource, /['"]\/old['"]/);
  assert.match(proxySource, /['"]\/old\/:path\*['"]/);
  assert.match(proxySource, /if\s*\(\s*!isOldRoute/);
  assert.match(proxySource, /return NextResponse\.next\(\)/);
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
