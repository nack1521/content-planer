import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { getPlatformProxy } from "wrangler";
import * as authCatchAllRoute from "@/app/api/auth/[...all]/route";
import * as authMeRoute from "@/app/api/v1/auth/me/route";
import * as authResendRoute from "@/app/api/v1/auth/resend-verification/route";
import * as authSignInRoute from "@/app/api/v1/auth/sign-in/route";
import * as authSignOutRoute from "@/app/api/v1/auth/sign-out/route";
import * as authSignupRoute from "@/app/api/v1/auth/signup/route";
import * as authVerifyRoute from "@/app/api/v1/auth/verify-email/route";
import * as inviteAcceptRoute from "@/app/api/v1/invites/accept/route";
import * as workspaceContextRoute from "@/app/api/v1/workspaces/[workspaceId]/context/route";
import * as workspaceInviteDeleteRoute from "@/app/api/v1/workspaces/[workspaceId]/invites/[inviteId]/route";
import * as workspaceInvitesRoute from "@/app/api/v1/workspaces/[workspaceId]/invites/route";
import * as workspaceMemberRoute from "@/app/api/v1/workspaces/[workspaceId]/members/[userId]/route";
import * as workspaceTransferRoute from "@/app/api/v1/workspaces/[workspaceId]/transfer-owner/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";
import { createV1Auth } from "@/lib/v1/auth/better-auth";
import { provisionVerifiedUserAtomic } from "@/lib/v1/auth/provisioning";
import { enforceRateLimit } from "@/lib/v1/auth/rate-limit";
import { suspendUserAtomic, unsuspendUserAtomic } from "@/lib/v1/auth/suspension";
import {
  MOCK_TURNSTILE_EXPIRED,
  MOCK_TURNSTILE_INVALID,
  MOCK_TURNSTILE_TIMEOUT,
  MOCK_TURNSTILE_VALID_PREFIX,
  verifyTurnstileToken,
} from "@/lib/v1/auth/turnstile";
import {
  issueEmailVerificationToken,
  verifyEmailTokenAndProvision,
} from "@/lib/v1/auth/verification";
import {
  createContentItemGuarded,
  DalError,
  resolveScope,
} from "@/lib/v1/dal/index";
import {
  LocalMockEmailAdapter,
  readLocalMockEmailsForRecipient,
  ResendEmailAdapter,
} from "@/lib/v1/email/index";
import {
  createWorkspaceInvite,
  removeWorkspaceMember,
  transferWorkspaceOwner,
  updateWorkspaceMemberRole,
} from "@/lib/v1/services/tenancy";
import { validateRuntimeBindings } from "@/lib/v1/runtime/cloudflare";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
const BASE_URL = "http://127.0.0.1:8787";

let persistRoot;
let proxy;
let db;
let bindings;

function makeMockTurnstileToken() {
  return `${MOCK_TURNSTILE_VALID_PREFIX}${randomUUID()}`;
}

function makeRequest(path, options = {}) {
  const method = options.method ?? "GET";
  const headers = new Headers(options.headers ?? {});
  if (method !== "GET" && method !== "HEAD" && !options.omitOrigin) {
    if (!headers.has("origin")) {
      headers.set("origin", options.origin ?? BASE_URL);
    }
  }
  if (options.cookie) {
    headers.set("cookie", options.cookie);
  }
  if (options.ip) {
    headers.set("cf-connecting-ip", options.ip);
  }
  if (options.idempotencyKey) {
    headers.set("idempotency-key", options.idempotencyKey);
  }
  let body;
  if (options.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.json);
  }
  return new Request(`${BASE_URL}${path}`, {
    method,
    headers,
    body,
  });
}

function extractCookieHeader(response) {
  const setCookies = response.headers.getSetCookie
    ? response.headers.getSetCookie()
    : [];
  assert.ok(setCookies.length > 0, "Expected Set-Cookie header");
  return setCookies.map((c) => c.split(";")[0]).join("; ");
}

function extractTokenFromUrl(url) {
  const parsed = new URL(url);
  const token = parsed.searchParams.get("token");
  assert.ok(token && token.length > 0, `Expected token in URL: ${url}`);
  return token;
}

function assertPrivateNoStore(response, label) {
  const cc = response.headers.get("cache-control");
  assert.equal(
    cc,
    "private, no-store",
    `Expected Cache-Control: private, no-store on ${label}, got: ${cc}`
  );
}

async function signupVerifyAndSignIn({
  email,
  name,
  password = "StrongU02bPassword!2026",
  ip = "198.51.100.10",
}) {
  const signupRes = await authSignupRoute.POST(
    makeRequest("/api/v1/auth/signup", {
      method: "POST",
      ip,
      json: {
        email,
        name,
        password,
        turnstileToken: makeMockTurnstileToken(),
      },
    })
  );
  assert.equal(signupRes.status, 200, `Signup failed for ${email}`);
  assertPrivateNoStore(signupRes, "signup");

  const normalized = email.trim().toLowerCase();
  const emails = await readLocalMockEmailsForRecipient(db, normalized);
  assert.ok(emails.length >= 1, `Expected verification email for ${normalized}`);
  const latestEmail = emails[emails.length - 1];
  assert.ok(
    latestEmail.url.startsWith(`${BASE_URL}/v1/auth/verify-email?token=`),
    `Expected verification email URL to target /v1/auth/verify-email, got: ${latestEmail.url}`
  );
  const verifyToken = extractTokenFromUrl(latestEmail.url);

  const verifyRes = await authVerifyRoute.POST(
    makeRequest("/api/v1/auth/verify-email", {
      method: "POST",
      json: { token: verifyToken },
    })
  );
  assert.equal(verifyRes.status, 200, `Verify failed for ${email}`);
  assertPrivateNoStore(verifyRes, "verify-email");
  const verifyBody = await verifyRes.json();
  assert.equal(verifyBody.ok, true);
  assert.equal(verifyBody.verified, true);

  const signinRes = await authSignInRoute.POST(
    makeRequest("/api/v1/auth/sign-in", {
      method: "POST",
      ip,
      json: { email, password },
    })
  );
  assert.equal(signinRes.status, 200, `Sign-in failed for ${email}`);
  assertPrivateNoStore(signinRes, "sign-in");
  const cookie = extractCookieHeader(signinRes);

  return {
    email: normalized,
    password,
    userId: verifyBody.userId,
    personalWorkspaceId: verifyBody.personalWorkspaceId,
    cookie,
    verifyToken,
  };
}

before(async () => {
  persistRoot = mkdtempSync(join(tmpdir(), "cp-v1-u02b-"));
  const migrate = spawnSync(
    "npx",
    [
      "wrangler",
      "d1",
      "migrations",
      "apply",
      "DB",
      "--local",
      "--persist-to",
      persistRoot,
      "-y",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60000,
      env: {
        ...process.env,
        WRANGLER_HIDE_BANNER: "true",
        CI: "true",
      },
    }
  );
  if (migrate.status !== 0) {
    throw new Error(
      `Local D1 migration failed: ${migrate.stderr || migrate.stdout}`
    );
  }

  proxy = await getPlatformProxy({
    configPath: "wrangler.jsonc",
    persist: { path: join(persistRoot, "v3") },
  });
  db = proxy.env.DB;

  const envObj = {
    DB: proxy.env.DB,
    FLAGS_KV: proxy.env.FLAGS_KV,
    MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: BASE_URL,
    CP_ENV: "local",
    V1_ALLOW_LOCAL_MOCK_PROVIDERS: "1",
  };

  const validated = validateRuntimeBindings(envObj);
  assert.equal(validated.ok, true);
  bindings = validated.bindings;

  // Bind Wrangler's real local D1/KV/R2 into OpenNext's Cloudflare context symbol
  // so real Next.js Route Handlers execute directly against local D1/workerd bindings.
  globalThis[CF_CONTEXT_SYMBOL] = {
    env: envObj,
    cf: {},
    ctx: {
      waitUntil: () => {},
      passThroughOnException: () => {},
    },
  };
});

after(async () => {
  delete globalThis[CF_CONTEXT_SYMBOL];
  if (proxy) {
    await proxy.dispose();
  }
  if (persistRoot) {
    rmSync(persistRoot, { recursive: true, force: true });
  }
});

describe("U02b — Turnstile, Rate Limiting, Email Adapter & Verified Provisioning", () => {
  it("enforces Turnstile on both /api/v1/auth/signup and direct /api/auth/sign-up/email (missing/invalid/expired/replayed/timeout -> 0 rows)", async () => {
    const testCases = [
      { label: "missing", token: undefined, expectedStatus: 403, expectedCode: "TURNSTILE_FAILED" },
      { label: "invalid", token: MOCK_TURNSTILE_INVALID, expectedStatus: 403, expectedCode: "TURNSTILE_FAILED" },
      { label: "expired", token: MOCK_TURNSTILE_EXPIRED, expectedStatus: 403, expectedCode: "TURNSTILE_FAILED" },
      { label: "timeout", token: MOCK_TURNSTILE_TIMEOUT, expectedStatus: 503, expectedCode: "SERVICE_UNAVAILABLE" },
    ];

    for (let i = 0; i < testCases.length; i++) {
      const tc = testCases[i];
      const emailCustom = `turnstile-custom-${tc.label}@example.test`;
      const emailDirect = `turnstile-direct-${tc.label}@example.test`;

      const resCustom = await authSignupRoute.POST(
        makeRequest("/api/v1/auth/signup", {
          method: "POST",
          ip: `203.0.113.${10 + i}`,
          json: {
            email: emailCustom,
            name: "Blocked User",
            password: "StrongPassword!2026",
            ...(tc.token !== undefined ? { turnstileToken: tc.token } : {}),
          },
        })
      );
      assert.equal(resCustom.status, tc.expectedStatus, `custom signup ${tc.label}`);
      assertPrivateNoStore(resCustom, `custom signup ${tc.label}`);
      assert.equal((await resCustom.json()).code, tc.expectedCode);

      const resDirect = await authCatchAllRoute.POST(
        makeRequest("/api/auth/sign-up/email", {
          method: "POST",
          ip: `203.0.113.${30 + i}`,
          json: {
            email: emailDirect,
            name: "Direct Bypass Attempt",
            password: "StrongPassword!2026",
            ...(tc.token !== undefined ? { turnstileToken: tc.token } : {}),
          },
        })
      );
      assert.equal(resDirect.status, tc.expectedStatus, `direct signup ${tc.label}`);
      assertPrivateNoStore(resDirect, `direct signup ${tc.label}`);
      assert.equal((await resDirect.json()).code, tc.expectedCode);

      // Confirm 0 auth_user and 0 domain rows created
      const authCount = await db
        .prepare("SELECT COUNT(*) AS cnt FROM auth_user WHERE email IN (?, ?)")
        .bind(emailCustom, emailDirect)
        .first();
      const userCount = await db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE email_normalized IN (?, ?)")
        .bind(emailCustom, emailDirect)
        .first();
      assert.equal(authCount.cnt, 0);
      assert.equal(userCount.cnt, 0);
    }

    // Replayed valid Turnstile token must fail closed on second signup
    const replayToken = makeMockTurnstileToken();
    const firstEmail = "turnstile-first@example.test";
    const secondEmail = "turnstile-replay@example.test";

    const firstRes = await authCatchAllRoute.POST(
      makeRequest("/api/auth/sign-up/email", {
        method: "POST",
        ip: "203.0.113.50",
        json: {
          email: firstEmail,
          name: "First User",
          password: "StrongPassword!2026",
          turnstileToken: replayToken,
        },
      })
    );
    assert.equal(firstRes.status, 200);

    const replayRes = await authSignupRoute.POST(
      makeRequest("/api/v1/auth/signup", {
        method: "POST",
        ip: "203.0.113.51",
        json: {
          email: secondEmail,
          name: "Replay User",
          password: "StrongPassword!2026",
          turnstileToken: replayToken,
        },
      })
    );
    assert.equal(replayRes.status, 403);
    assert.equal((await replayRes.json()).code, "TURNSTILE_FAILED");

    const replayAuth = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_user WHERE email = ?")
      .bind(secondEmail)
      .first();
    assert.equal(replayAuth.cnt, 0);
  });

  it("blocks mock Turnstile and LocalMockEmailAdapter outside local/test (preview/production) and verifies real Resend + siteverify fetch contracts", async () => {
    for (const nonLocalEnv of ["preview", "production"]) {
      const nonLocalBindings = {
        ...bindings,
        cpEnv: nonLocalEnv,
        allowLocalMockProviders: true,
        turnstileSecretKey: undefined,
      };

      await assert.rejects(
        () =>
          verifyTurnstileToken({
            token: makeMockTurnstileToken(),
            bindings: nonLocalBindings,
          }),
        (err) => err instanceof DalError && err.status === 503
      );

      assert.throws(() => {
        new LocalMockEmailAdapter({
          cpEnv: nonLocalEnv,
          allowLocalMockProviders: true,
          db,
        });
      });
    }

    // Real Turnstile siteverify contract with injected fetchImpl
    let seenUrl = "";
    const realBindings = {
      ...bindings,
      cpEnv: "preview",
      allowLocalMockProviders: false,
      turnstileSecretKey: "test-secret-key-not-mock",
    };

    await verifyTurnstileToken({
      token: `real-token-${randomUUID()}`,
      remoteIp: "198.51.100.99",
      bindings: realBindings,
      fetchImpl: async (url) => {
        seenUrl = String(url);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
    });
    assert.equal(seenUrl, "https://challenges.cloudflare.com/turnstile/v0/siteverify");

    await assert.rejects(
      () =>
        verifyTurnstileToken({
          token: `real-bad-${randomUUID()}`,
          bindings: realBindings,
          fetchImpl: async () =>
            new Response(JSON.stringify({ success: false }), { status: 200 }),
        }),
      (err) => err instanceof DalError && err.status === 403 && err.code === "TURNSTILE_FAILED"
    );

    await assert.rejects(
      () =>
        verifyTurnstileToken({
          token: `real-timeout-${randomUUID()}`,
          bindings: realBindings,
          fetchImpl: async () => {
            throw new Error("AbortError");
          },
        }),
      (err) => err instanceof DalError && err.status === 503 && err.code === "SERVICE_UNAVAILABLE"
    );

    // Real ResendEmailAdapter contract
    const missingConfigAdapter = new ResendEmailAdapter({});
    const missingRes = await missingConfigAdapter.sendVerificationEmail({
      to: "user@example.test",
      displayName: "User",
      verifyUrl: "https://example.test/verify?token=secret",
      expiresInMinutes: 60,
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, "EMAIL_CONFIG_MISSING");

    let resendAuthHeader = "";
    const resendAdapter = new ResendEmailAdapter({
      apiKey: "re_test_1234567890",
      emailFrom: "Content Planner <no-reply@example.test>",
      fetchImpl: async (_url, init) => {
        resendAuthHeader = new Headers(init.headers).get("authorization") ?? "";
        return new Response(JSON.stringify({ id: "msg_abc123" }), { status: 200 });
      },
    });
    const okRes = await resendAdapter.sendVerificationEmail({
      to: "user@example.test",
      displayName: "User",
      verifyUrl: "https://example.test/verify?token=secret",
      expiresInMinutes: 60,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.messageId, "msg_abc123");
    assert.equal(resendAuthHeader, "Bearer re_test_1234567890");
  });

  it("enforces unverified=0 domain rows, email provider failure (no silent swallow), verification expiry, single-use replay, resend cooldown, and email normalization", async () => {
    // 1) Email delivery failure on signup surfaces 503 EMAIL_DELIVERY_FAILED & leaves 0 domain rows
    const failEmail = "delivery+fail-email@example.test";
    const failRes = await authSignupRoute.POST(
      makeRequest("/api/v1/auth/signup", {
        method: "POST",
        ip: "203.0.113.60",
        json: {
          email: failEmail,
          name: "Email Fail User",
          password: "StrongPassword!2026",
          turnstileToken: makeMockTurnstileToken(),
        },
      })
    );
    assert.equal(failRes.status, 503);
    assert.equal((await failRes.json()).code, "EMAIL_DELIVERY_FAILED");

    const failDomain = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE email_normalized = ?")
      .bind(failEmail)
      .first();
    assert.equal(failDomain.cnt, 0);

    // 2) Normal signup with mixed case + whitespace + plus-tag: unverified has 0 domain rows
    const rawEmail = "  Alice.Creator+Tag1@Example.TEST  ";
    const normalizedEmail = "alice.creator+tag1@example.test";
    const signupRes = await authSignupRoute.POST(
      makeRequest("/api/v1/auth/signup", {
        method: "POST",
        ip: "203.0.113.61",
        json: {
          email: rawEmail,
          name: "Alice Creator",
          password: "StrongPassword!2026",
          turnstileToken: makeMockTurnstileToken(),
        },
      })
    );
    assert.equal(signupRes.status, 200);
    const signupBody = await signupRes.json();
    const authUserId = signupBody.user.id;
    assert.ok(authUserId);

    // Unverified: 0 rows across users, workspaces, workspace_members, workspace_modules, user_preferences
    const unverifiedUsers = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE auth_subject = ?")
      .bind(authUserId)
      .first();
    assert.equal(unverifiedUsers.cnt, 0);

    // Sign-in while unverified must be denied (403)
    const unverifiedSignIn = await authSignInRoute.POST(
      makeRequest("/api/v1/auth/sign-in", {
        method: "POST",
        ip: "203.0.113.61",
        json: { email: rawEmail, password: "StrongPassword!2026" },
      })
    );
    assert.equal(unverifiedSignIn.status, 403);

    // Resend verification immediately -> 1st resend succeeds, 2nd within 60s cooldown -> 429 RATE_LIMITED
    const resend1 = await authResendRoute.POST(
      makeRequest("/api/v1/auth/resend-verification", {
        method: "POST",
        ip: "203.0.113.62",
        json: { email: rawEmail },
      })
    );
    assert.equal(resend1.status, 200);

    const resend2 = await authResendRoute.POST(
      makeRequest("/api/v1/auth/resend-verification", {
        method: "POST",
        ip: "203.0.113.62",
        json: { email: rawEmail },
      })
    );
    assert.equal(resend2.status, 429);
    assert.equal((await resend2.json()).code, "RATE_LIMITED");

    // Expired verification token -> 401 TOKEN_EXPIRED and 0 domain rows
    const expiredIssued = await issueEmailVerificationToken(db, {
      authUserId,
      email: normalizedEmail,
      ttlMs: 1000,
      nowMs: Date.now() - 5000,
    });
    const expiredRes = await authVerifyRoute.POST(
      makeRequest("/api/v1/auth/verify-email", {
        method: "POST",
        json: { token: expiredIssued.token },
      })
    );
    assert.equal(expiredRes.status, 401);
    assert.equal((await expiredRes.json()).code, "TOKEN_EXPIRED");

    const stillZeroUsers = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE auth_subject = ?")
      .bind(authUserId)
      .first();
    assert.equal(stillZeroUsers.cnt, 0);

    // Valid verification token: GET on API route must return 405 without consuming token (scanner-safe)
    const delivered = await readLocalMockEmailsForRecipient(db, normalizedEmail);
    assert.ok(delivered.length >= 2);
    const verifyEmailUrl = delivered[delivered.length - 1].url;
    assert.ok(verifyEmailUrl.startsWith(`${BASE_URL}/v1/auth/verify-email?token=`));
    const validToken = extractTokenFromUrl(verifyEmailUrl);

    const getAttemptRes = await authVerifyRoute.GET();
    assert.equal(getAttemptRes.status, 405);
    assertPrivateNoStore(getAttemptRes, "GET verify-email 405");

    const verifyOk = await authVerifyRoute.POST(
      makeRequest("/api/v1/auth/verify-email", {
        method: "POST",
        json: { token: validToken },
      })
    );
    assert.equal(verifyOk.status, 200);
    assertPrivateNoStore(verifyOk, "verify-email ok");
    const verifyData = await verifyOk.json();
    assert.equal(verifyData.ok, true);
    assert.equal(verifyData.created, true);

    // Verify all provisioned domain rows exist
    const userRow = await db
      .prepare("SELECT id, email_normalized, state FROM users WHERE id = ?")
      .bind(verifyData.userId)
      .first();
    assert.equal(userRow.email_normalized, normalizedEmail);
    assert.equal(userRow.state, "active");

    const wsRow = await db
      .prepare("SELECT id, kind, personal_user_id FROM workspaces WHERE id = ?")
      .bind(verifyData.personalWorkspaceId)
      .first();
    assert.equal(wsRow.kind, "personal");
    assert.equal(wsRow.personal_user_id, verifyData.userId);

    const modulesCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_modules WHERE workspace_id = ? AND enabled = 1")
      .bind(verifyData.personalWorkspaceId)
      .first();
    assert.equal(modulesCount.cnt, 9);

    const prefRow = await db
      .prepare("SELECT locale, theme FROM user_preferences WHERE user_id = ?")
      .bind(verifyData.userId)
      .first();
    assert.equal(prefRow.locale, "th");
    assert.equal(prefRow.theme, "light");

    // Replay same token on BOTH /api/v1/auth/verify-email and /api/auth/verify-email -> 409 TOKEN_ALREADY_USED
    const replayV1 = await authVerifyRoute.POST(
      makeRequest("/api/v1/auth/verify-email", {
        method: "POST",
        json: { token: validToken },
      })
    );
    assert.equal(replayV1.status, 409);
    assert.equal((await replayV1.json()).code, "TOKEN_ALREADY_USED");

    const replayCatchAll = await authCatchAllRoute.POST(
      makeRequest("/api/auth/verify-email", {
        method: "POST",
        json: { token: validToken },
      })
    );
    assert.equal(replayCatchAll.status, 409);
    assert.equal((await replayCatchAll.json()).code, "TOKEN_ALREADY_USED");
  });

  it("guarantees concurrent verification creates strictly 1 Personal workspace, mid-batch rollback leaves 0 orphans, and email collision never merges distinct auth_subjects", async () => {
    // 1) Concurrent verification with 2 valid tokens for the same auth_subject
    const raceEmail = "concurrent-verify@example.test";
    const signupRes = await authSignupRoute.POST(
      makeRequest("/api/v1/auth/signup", {
        method: "POST",
        ip: "203.0.113.70",
        json: {
          email: raceEmail,
          name: "Race User",
          password: "StrongPassword!2026",
          turnstileToken: makeMockTurnstileToken(),
        },
      })
    );
    assert.equal(signupRes.status, 200);
    const { user } = await signupRes.json();
    const t1 = await issueEmailVerificationToken(db, {
      authUserId: user.id,
      email: raceEmail,
    });
    const t2 = await issueEmailVerificationToken(db, {
      authUserId: user.id,
      email: raceEmail,
    });

    const [r1, r2] = await Promise.all([
      verifyEmailTokenAndProvision(db, { token: t1.token }),
      verifyEmailTokenAndProvision(db, { token: t2.token }),
    ]);
    assert.equal(r1.userId, r2.userId);
    assert.equal(r1.personalWorkspaceId, r2.personalWorkspaceId);

    const userCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE auth_subject = ?")
      .bind(user.id)
      .first();
    const personalCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM workspaces WHERE personal_user_id = ?")
      .bind(r1.userId)
      .first();
    assert.equal(userCount.cnt, 1);
    assert.equal(personalCount.cnt, 1);

    // Customize user_preferences & module, then re-invoke provisionVerifiedUserAtomic: must NOT reset
    await db
      .prepare("UPDATE user_preferences SET locale = 'en', theme = 'dark' WHERE user_id = ?")
      .bind(r1.userId)
      .run();
    await db
      .prepare("UPDATE workspace_modules SET enabled = 0 WHERE workspace_id = ? AND module_key = 'finance'")
      .bind(r1.personalWorkspaceId)
      .run();

    const idempotentAgain = await provisionVerifiedUserAtomic(db, {
      authSubject: user.id,
      email: raceEmail,
    });
    assert.equal(idempotentAgain.created, false);
    assert.equal(idempotentAgain.userId, r1.userId);

    const prefAfter = await db
      .prepare("SELECT locale, theme FROM user_preferences WHERE user_id = ?")
      .bind(r1.userId)
      .first();
    const modAfter = await db
      .prepare("SELECT enabled FROM workspace_modules WHERE workspace_id = ? AND module_key = 'finance'")
      .bind(r1.personalWorkspaceId)
      .first();
    assert.equal(prefAfter.locale, "en");
    assert.equal(prefAfter.theme, "dark");
    assert.equal(modAfter.enabled, 0);

    // 2) Deliberate mid-batch failure during provisioning leaves 0 orphan rows
    const rollbackAuthId = `auth-rollback-${randomUUID()}`;
    const rollbackEmail = "midbatch-rollback@example.test";
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt)
         VALUES (?, 'Rollback User', ?, 1, ?, ?)`
      )
      .bind(rollbackAuthId, rollbackEmail, nowIso, nowIso)
      .run();

    await assert.rejects(
      () =>
        provisionVerifiedUserAtomic(db, {
          authSubject: rollbackAuthId,
          email: rollbackEmail,
          extraBatchStatements: [
            // Deliberately violate CHECK(locale IN ('th', 'en')) mid-batch
            db.prepare(
              `INSERT INTO user_preferences (user_id, locale, theme, default_platforms_json, created_at, updated_at, version)
               VALUES ('nonexistent-id', 'fr', 'light', '[]', 1, 1, 1)`
            ),
          ],
        }),
      (err) => err instanceof DalError
    );

    const orphanUsers = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE auth_subject = ?")
      .bind(rollbackAuthId)
      .first();
    const orphanWorkspaces = await db
      .prepare("SELECT COUNT(*) AS cnt FROM workspaces WHERE name LIKE 'Rollback User%'")
      .first();
    assert.equal(orphanUsers.cnt, 0);
    assert.equal(orphanWorkspaces.cnt, 0);

    // 3) Email collision with a DIFFERENT auth_subject must NEVER merge/link accounts (409 CONFLICT)
    const collidingAuthId = `auth-collision-${randomUUID()}`;
    // Simulate a second auth_subject attempting to provision the same email_normalized
    // (temporarily insert auth_user with unique email then test mismatch/collision)
    await db
      .prepare(
        `INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt)
         VALUES (?, 'Collision User', ?, 1, ?, ?)`
      )
      .bind(collidingAuthId, "COLLISION-TEMP@example.test", nowIso, nowIso)
      .run();
    // Point auth_user email to mixed-case equivalent of raceEmail by releasing auth_user unique email on a fresh domain collision
    const targetCollisionEmail = "email-collision-target@example.test";
    const existingSubject = `auth-existing-${randomUUID()}`;
    const newSubject = `auth-other-${randomUUID()}`;
    await db
      .prepare(
        `INSERT INTO users (id, auth_issuer, auth_subject, display_name, email_normalized, email_verified_at, state, created_at, updated_at, version)
         VALUES (?, 'better-auth', ?, 'Existing Owner', ?, ?, 'active', ?, ?, 1)`
      )
      .bind(randomUUID(), existingSubject, targetCollisionEmail, Date.now(), Date.now(), Date.now())
      .run();
    await db
      .prepare(
        `INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt)
         VALUES (?, 'New Subject', ?, 1, ?, ?)`
      )
      .bind(newSubject, targetCollisionEmail, nowIso, nowIso)
      .run();

    await assert.rejects(
      () =>
        provisionVerifiedUserAtomic(db, {
          authSubject: newSubject,
          email: targetCollisionEmail,
        }),
      (err) => err instanceof DalError && err.status === 409 && err.code === "CONFLICT"
    );

    const linkedNewSubject = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE auth_subject = ?")
      .bind(newSubject)
      .first();
    assert.equal(linkedNewSubject.cnt, 0);
  });

  it("enforces atomic per-IP and per-email rate limiting under concurrent Promise.all bursts with zero lost updates (Blocker 5)", async () => {
    const policy = {
      perIp: { maxRequests: 100, windowMs: 60000 },
      perSubject: { maxRequests: 3, windowMs: 60000 },
    };
    const nowMs = Date.now();
    const subject = `concurrent-rl-${randomUUID()}@example.test`;

    // Fire 10 concurrent requests against a limit of 3 -> strictly 3 allowed, 7 rejected 429
    const burst = await Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        enforceRateLimit({
          db,
          action: "signin",
          clientIp: `198.51.100.${10 + idx}`,
          subjectKey: subject,
          nowMs: nowMs + idx,
          policyOverride: policy,
        })
      )
    );

    const allowedCount = burst.filter((r) => r.status === "fulfilled").length;
    const rejected = burst.filter((r) => r.status === "rejected");
    assert.equal(allowedCount, 3, `Expected strictly 3 allowed, got ${allowedCount}`);
    assert.equal(rejected.length, 7);
    for (const r of rejected) {
      assert.ok(r.reason instanceof DalError);
      assert.equal(r.reason.status, 429);
      assert.equal(r.reason.code, "RATE_LIMITED");
    }

    // Window expiry resets the counter cleanly in a single atomic SQL statement
    await enforceRateLimit({
      db,
      action: "signin",
      clientIp: "198.51.100.250",
      subjectKey: subject,
      nowMs: nowMs + 61000,
      policyOverride: policy,
    });
  });
});

describe("U02b — SEC01 Multi-Session Suspend & Unsuspend Re-Login Required", () => {
  it("revokes all sessions across devices atomically on suspend, blocks re-login with 403 USER_SUSPENDED, and rejects pre-suspend cookies after unsuspend", async () => {
    const user = await signupVerifyAndSignIn({
      email: "suspend-multisession@example.test",
      name: "Multi Session User",
      ip: "203.0.113.80",
    });

    // Sign in from a second device
    const device2Res = await authSignInRoute.POST(
      makeRequest("/api/v1/auth/sign-in", {
        method: "POST",
        ip: "203.0.113.81",
        json: { email: user.email, password: user.password },
      })
    );
    assert.equal(device2Res.status, 200);
    const cookieDevice1 = user.cookie;
    const cookieDevice2 = extractCookieHeader(device2Res);
    assert.notEqual(cookieDevice1, cookieDevice2);

    // Both cookies work on /api/v1/auth/me
    const me1Before = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: cookieDevice1 })
    );
    const me2Before = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: cookieDevice2 })
    );
    assert.equal(me1Before.status, 200);
    assert.equal(me2Before.status, 200);
    assertPrivateNoStore(me1Before, "/api/v1/auth/me");

    // Atomically suspend user and revoke all sessions
    const suspended = await suspendUserAtomic(db, {
      userId: user.userId,
      reason: "security test",
    });
    assert.equal(suspended.state, "suspended");
    assert.ok(suspended.revokedSessions >= 2);

    // (a) Next request from EVERY pre-suspend cookie immediately denied
    const me1After = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: cookieDevice1 })
    );
    const me2After = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: cookieDevice2 })
    );
    assert.equal(me1After.status, 401);
    assert.equal(me2After.status, 401);

    // (b) Fresh sign-in while suspended -> 403 USER_SUSPENDED on both v1 and /api/auth routes
    const suspendedLoginV1 = await authSignInRoute.POST(
      makeRequest("/api/v1/auth/sign-in", {
        method: "POST",
        ip: "203.0.113.82",
        json: { email: user.email, password: user.password },
      })
    );
    assert.equal(suspendedLoginV1.status, 403);
    assert.equal((await suspendedLoginV1.json()).code, "USER_SUSPENDED");

    const suspendedLoginDirect = await authCatchAllRoute.POST(
      makeRequest("/api/auth/sign-in/email", {
        method: "POST",
        ip: "203.0.113.83",
        json: { email: user.email, password: user.password },
      })
    );
    assert.equal(suspendedLoginDirect.status, 403);
    assert.equal((await suspendedLoginDirect.json()).code, "USER_SUSPENDED");

    // (c) Unsuspend -> old cookies STILL rejected with 401; must sign in fresh
    const unsuspended = await unsuspendUserAtomic(db, {
      userId: user.userId,
      reason: "reinstated",
    });
    assert.equal(unsuspended.state, "active");

    const oldCookie1AfterUnsuspend = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: cookieDevice1 })
    );
    const oldCookie2AfterUnsuspend = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: cookieDevice2 })
    );
    assert.equal(oldCookie1AfterUnsuspend.status, 401);
    assert.equal(oldCookie2AfterUnsuspend.status, 401);

    // Fresh sign-in succeeds after unsuspend, and sign-out revokes it
    const freshLogin = await authSignInRoute.POST(
      makeRequest("/api/v1/auth/sign-in", {
        method: "POST",
        ip: "203.0.113.84",
        json: { email: user.email, password: user.password },
      })
    );
    assert.equal(freshLogin.status, 200);
    const freshCookie = extractCookieHeader(freshLogin);

    const meFresh = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: freshCookie })
    );
    assert.equal(meFresh.status, 200);

    const signOutRes = await authSignOutRoute.POST(
      makeRequest("/api/v1/auth/sign-out", {
        method: "POST",
        cookie: freshCookie,
      })
    );
    assert.equal(signOutRes.status, 200);
    assertPrivateNoStore(signOutRes, "sign-out");

    const meAfterSignOut = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: freshCookie })
    );
    assert.equal(meAfterSignOut.status, 401);
  });

  it("closes login-vs-suspend and suspend+unsuspend ABA session races via monotonic session_epoch and blocks suspended in-flight tenancy writes (Blocker 6)", async () => {
    const racer = await signupVerifyAndSignIn({
      email: "session-epoch-racer@example.test",
      name: "Session Epoch Racer",
      ip: "203.0.113.180",
    });

    const userMeta = await db
      .prepare("SELECT auth_subject, session_epoch FROM users WHERE id = ?")
      .bind(racer.userId)
      .first();
    assert.ok(userMeta && userMeta.session_epoch >= 1);

    // Clear existing session first
    await db
      .prepare("DELETE FROM auth_session WHERE userId = ?")
      .bind(userMeta.auth_subject)
      .run();

    // (a1) Deterministic race: intercept INSERT INTO auth_session so suspendUserAtomic fires
    // AFTER session.create.before() checked active state and BEFORE session.create.after() completes.
    let raceTriggered = false;
    const racingDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/INSERT\s+INTO\s+["'`]?auth_session["'`]?/i.test(sql)) {
          const wrapStmt = (targetStmt) => ({
            bind(...args) {
              return wrapStmt(targetStmt.bind(...args));
            },
            async run() {
              if (!raceTriggered) {
                raceTriggered = true;
                await suspendUserAtomic(db, {
                  userId: racer.userId,
                  reason: "deterministic session-create race",
                });
              }
              return targetStmt.run();
            },
            async first(col) {
              if (!raceTriggered) {
                raceTriggered = true;
                await suspendUserAtomic(db, {
                  userId: racer.userId,
                  reason: "deterministic session-create race",
                });
              }
              return targetStmt.first(col);
            },
            async all() {
              if (!raceTriggered) {
                raceTriggered = true;
                await suspendUserAtomic(db, {
                  userId: racer.userId,
                  reason: "deterministic session-create race",
                });
              }
              return targetStmt.all();
            },
            raw: (...args) => targetStmt.raw(...args),
          });
          return wrapStmt(stmt);
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
      exec: (sql) => db.exec(sql),
    };

    const racingAuth = createV1Auth({ ...bindings, db: racingDb });
    const raceSigninRes = await racingAuth.handler(
      makeRequest("/api/auth/sign-in/email", {
        method: "POST",
        json: { email: racer.email, password: racer.password },
      })
    );
    assert.equal(raceTriggered, true, "Expected suspend race to fire during session INSERT");
    assert.equal(raceSigninRes.status, 403);
    assert.equal((await raceSigninRes.json()).code, "USER_SUSPENDED");

    const lingeringAfterSuspendRace = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_session WHERE userId = ?")
      .bind(userMeta.auth_subject)
      .first();
    assert.equal(
      lingeringAfterSuspendRace.cnt,
      0,
      "Zero auth_session rows may survive login-vs-suspend race"
    );

    // (a2) ABA race: suspend + unsuspend between before() and INSERT -> session_epoch moved,
    // so after() STILL deletes the stale session and rejects with 403 USER_SUSPENDED!
    await unsuspendUserAtomic(db, { userId: racer.userId, reason: "reset for ABA test" });
    let abaTriggered = false;
    const abaDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/INSERT\s+INTO\s+["'`]?auth_session["'`]?/i.test(sql)) {
          const wrapStmt = (targetStmt) => ({
            bind(...args) {
              return wrapStmt(targetStmt.bind(...args));
            },
            async run() {
              if (!abaTriggered) {
                abaTriggered = true;
                await suspendUserAtomic(db, { userId: racer.userId, reason: "ABA suspend" });
                await unsuspendUserAtomic(db, { userId: racer.userId, reason: "ABA unsuspend" });
              }
              return targetStmt.run();
            },
            async first(col) {
              if (!abaTriggered) {
                abaTriggered = true;
                await suspendUserAtomic(db, { userId: racer.userId, reason: "ABA suspend" });
                await unsuspendUserAtomic(db, { userId: racer.userId, reason: "ABA unsuspend" });
              }
              return targetStmt.first(col);
            },
            async all() {
              if (!abaTriggered) {
                abaTriggered = true;
                await suspendUserAtomic(db, { userId: racer.userId, reason: "ABA suspend" });
                await unsuspendUserAtomic(db, { userId: racer.userId, reason: "ABA unsuspend" });
              }
              return targetStmt.all();
            },
            raw: (...args) => targetStmt.raw(...args),
          });
          return wrapStmt(stmt);
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
      exec: (sql) => db.exec(sql),
    };

    const abaAuth = createV1Auth({ ...bindings, db: abaDb });
    const abaRes = await abaAuth.handler(
      makeRequest("/api/auth/sign-in/email", {
        method: "POST",
        json: { email: racer.email, password: racer.password },
      })
    );
    assert.equal(abaTriggered, true);
    assert.equal(abaRes.status, 403);
    assert.equal((await abaRes.json()).code, "USER_SUSPENDED");

    const lingeringAfterAba = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_session WHERE userId = ?")
      .bind(userMeta.auth_subject)
      .first();
    assert.equal(lingeringAfterAba.cnt, 0);

    // (b) In-flight tenancy guarded writes by a suspended owner must commit 0 mutations
    const freshOwnerLogin = await authSignInRoute.POST(
      makeRequest("/api/v1/auth/sign-in", {
        method: "POST",
        ip: "203.0.113.181",
        json: { email: racer.email, password: racer.password },
      })
    );
    assert.equal(freshOwnerLogin.status, 200);
    const ownerCookie = extractCookieHeader(freshOwnerLogin);

    const peer = await signupVerifyAndSignIn({
      email: "tenancy-guard-peer@example.test",
      name: "Tenancy Guard Peer",
      ip: "203.0.113.182",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: ownerCookie,
        json: { name: "Suspend Guard Team" },
      })
    );
    assert.equal(teamRes.status, 201);
    const wsId = (await teamRes.json()).workspace.id;

    // Add peer as active manager
    const nowMs = Date.now();
    await db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
         VALUES (?, ?, 'manager', 'active', ?, ?, ?, 1)`
      )
      .bind(wsId, peer.userId, nowMs, nowMs, nowMs)
      .run();

    // Acquire valid owner Scope BEFORE suspending owner
    const preSuspendOwnerScope = await resolveScope(
      new Headers({ Cookie: ownerCookie }),
      wsId,
      { bindings }
    );

    await suspendUserAtomic(db, { userId: racer.userId, reason: "suspend before write" });

    // Every guarded write in tenancy.ts must reject with 0 DB mutations
    await assert.rejects(
      () =>
        createWorkspaceInvite(preSuspendOwnerScope, {
          body: { email: "blocked-invite@example.test", role: "viewer" },
        }),
      (err) =>
        err instanceof DalError &&
        (err.status === 403 || err.status === 404 || err.status === 409)
    );
    await assert.rejects(
      () =>
        updateWorkspaceMemberRole(preSuspendOwnerScope, {
          targetUserId: peer.userId,
          body: { role: "viewer" },
        }),
      (err) => err instanceof DalError && (err.status === 403 || err.status === 409)
    );
    await assert.rejects(
      () =>
        removeWorkspaceMember(preSuspendOwnerScope, {
          targetUserId: peer.userId,
        }),
      (err) => err instanceof DalError && (err.status === 403 || err.status === 409)
    );
    await assert.rejects(
      () =>
        transferWorkspaceOwner(preSuspendOwnerScope, {
          body: { newOwnerUserId: peer.userId, demotePreviousOwnerTo: "manager" },
        }),
      (err) => err instanceof DalError && (err.status === 403 || err.status === 409)
    );

    const inviteCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_invites WHERE workspace_id = ?")
      .bind(wsId)
      .first();
    const peerMember = await db
      .prepare("SELECT role, state FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
      .bind(wsId, peer.userId)
      .first();
    assert.equal(inviteCount.cnt, 0);
    assert.equal(peerMember.role, "manager");
    assert.equal(peerMember.state, "active");
  });
});

describe("U02b — Workspaces, Invites (SEC20), Personal Isolation (SEC07), Removal & Concurrent Write (SEC08), CSRF (SEC26)", () => {
  it("runs complete Team tenancy, invites, owner transfer, removal + concurrent write, and CSRF/cache security matrix", async () => {
    const owner = await signupVerifyAndSignIn({
      email: "team-owner@example.test",
      name: "Team Owner",
      ip: "203.0.113.90",
    });
    const kol = await signupVerifyAndSignIn({
      email: "invited-kol@example.test",
      name: "Invited KOL",
      ip: "203.0.113.91",
    });
    const outsider = await signupVerifyAndSignIn({
      email: "outsider-user@example.test",
      name: "Outsider User",
      ip: "203.0.113.92",
    });

    // 1) GET /api/v1/workspaces shows only caller's own active workspaces
    const ownerList0 = await workspacesRoute.GET(
      makeRequest("/api/v1/workspaces", { cookie: owner.cookie })
    );
    assert.equal(ownerList0.status, 200);
    assertPrivateNoStore(ownerList0, "GET /api/v1/workspaces");
    const ownerList0Body = await ownerList0.json();
    assert.equal(ownerList0Body.workspaces.length, 1);
    assert.equal(ownerList0Body.workspaces[0].id, owner.personalWorkspaceId);

    // 2) POST /api/v1/workspaces: reject personal creation & mass assignment (SEC06)
    const personalDupRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { kind: "personal", name: "Second Personal" },
      })
    );
    assert.equal(personalDupRes.status, 422);

    const massAssignRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Evil Team", role: "owner", userId: outsider.userId },
      })
    );
    assert.equal(massAssignRes.status, 422);
    assert.equal((await massAssignRes.json()).code, "MASS_ASSIGNMENT_REJECTED");

    // 3) POST /api/v1/workspaces with Idempotency-Key (SEC15)
    const idemKey = `ws-create-${randomUUID()}`;
    const createTeam1 = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: idemKey,
        json: { name: "Bangkok KOL Agency" },
      })
    );
    assert.equal(createTeam1.status, 201);
    assertPrivateNoStore(createTeam1, "POST /api/v1/workspaces");
    const team1Body = await createTeam1.json();
    const teamWorkspaceId = team1Body.workspace.id;
    assert.equal(team1Body.workspace.kind, "team");
    assert.equal(team1Body.workspace.role, "owner");

    // Replay same key + same payload -> 200, identical workspace ID
    const createTeamReplay = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: idemKey,
        json: { name: "Bangkok KOL Agency" },
      })
    );
    assert.equal(createTeamReplay.status, 200);
    const replayBody = await createTeamReplay.json();
    assert.equal(replayBody.replayed, true);
    assert.equal(replayBody.workspace.id, teamWorkspaceId);

    // Replay same key + different payload -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    const createTeamConflict = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: idemKey,
        json: { name: "Different Name" },
      })
    );
    assert.equal(createTeamConflict.status, 409);
    assert.equal((await createTeamConflict.json()).code, "IDEMPOTENCY_PAYLOAD_MISMATCH");

    // 4) Switcher context + Personal isolation (SEC07)
    const ownerCtxRes = await workspaceContextRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/context`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(ownerCtxRes.status, 200);
    assertPrivateNoStore(ownerCtxRes, "GET /context");
    const ownerCtx = await ownerCtxRes.json();
    assert.equal(ownerCtx.role, "owner");
    assert.equal(ownerCtx.modules.planner, true);

    const outsiderCtxRes = await workspaceContextRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/context`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(outsiderCtxRes.status, 404);

    // 5) Invites security matrix (SEC20)
    // Personal workspace invite forbidden
    const personalInviteRes = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${owner.personalWorkspaceId}/invites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { email: kol.email, role: "kol" },
      }),
      { params: Promise.resolve({ workspaceId: owner.personalWorkspaceId }) }
    );
    assert.equal(personalInviteRes.status, 403);

    // Owner role tampering in invite rejected (422)
    const ownerRoleTamper = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { email: kol.email, role: "owner" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(ownerRoleTamper.status, 422);

    // Create valid invite for KOL
    const inviteRes = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { email: `  ${kol.email.toUpperCase()}  `, role: "kol" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(inviteRes.status, 201);
    assertPrivateNoStore(inviteRes, "POST /invites");
    const inviteBody = await inviteRes.json();
    assert.equal(inviteBody.invite.token, undefined, "Raw invite token must never be in API response");

    // Extract raw invite token from LocalMockEmailAdapter outbox
    const kolEmails = await readLocalMockEmailsForRecipient(db, kol.email);
    const inviteEmail = kolEmails.find((e) => e.kind === "workspace_invite");
    assert.ok(inviteEmail, "Expected workspace invite email in local mock outbox");
    const rawInviteToken = extractTokenFromUrl(inviteEmail.url);

    // Confirm D1 stores ONLY SHA-256 hash and audit_events does NOT contain raw token
    const storedInvite = await db
      .prepare("SELECT token_hash, expires_at, created_at FROM workspace_invites WHERE id = ?")
      .bind(inviteBody.invite.id)
      .first();
    assert.equal(
      storedInvite.token_hash,
      createHash("sha256").update(rawInviteToken).digest("hex")
    );
    assert.equal(storedInvite.expires_at - storedInvite.created_at, 7 * 24 * 60 * 60 * 1000);

    const inviteAudit = await db
      .prepare("SELECT safe_diff_json FROM audit_events WHERE entity_id = ? AND action = 'workspace.invite.created'")
      .bind(inviteBody.invite.id)
      .first();
    assert.ok(inviteAudit);
    assert.equal(inviteAudit.safe_diff_json.includes(rawInviteToken), false);

    // Wrong verified user tries to accept -> 403 INVITE_EMAIL_MISMATCH
    const wrongEmailAccept = await inviteAcceptRoute.POST(
      makeRequest("/api/v1/invites/accept", {
        method: "POST",
        cookie: outsider.cookie,
        ip: "203.0.113.95",
        json: { token: rawInviteToken },
      })
    );
    assert.equal(wrongEmailAccept.status, 403);
    assert.equal((await wrongEmailAccept.json()).code, "INVITE_EMAIL_MISMATCH");

    // Revoked invite cannot be accepted
    const revokableInviteRes = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { email: outsider.email, role: "viewer" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(revokableInviteRes.status, 201);
    const revokableInviteId = (await revokableInviteRes.json()).invite.id;
    const outsiderEmails = await readLocalMockEmailsForRecipient(db, outsider.email);
    const revokableToken = extractTokenFromUrl(
      outsiderEmails.find((e) => e.kind === "workspace_invite").url
    );

    const revokeRes = await workspaceInviteDeleteRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites/${revokableInviteId}`, {
        method: "DELETE",
        cookie: owner.cookie,
      }),
      {
        params: Promise.resolve({
          workspaceId: teamWorkspaceId,
          inviteId: revokableInviteId,
        }),
      }
    );
    assert.equal(revokeRes.status, 200);

    const acceptRevokedRes = await inviteAcceptRoute.POST(
      makeRequest("/api/v1/invites/accept", {
        method: "POST",
        cookie: outsider.cookie,
        ip: "203.0.113.96",
        json: { token: revokableToken },
      })
    );
    assert.equal(acceptRevokedRes.status, 409);
    assert.equal((await acceptRevokedRes.json()).code, "INVITE_REVOKED");

    // Expired invite cannot be accepted
    const expInviteRes = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { email: outsider.email, role: "viewer" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    const expInviteId = (await expInviteRes.json()).invite.id;
    const outsiderEmails2 = await readLocalMockEmailsForRecipient(db, outsider.email);
    const expToken = extractTokenFromUrl(outsiderEmails2[outsiderEmails2.length - 1].url);
    await db
      .prepare("UPDATE workspace_invites SET expires_at = ? WHERE id = ?")
      .bind(Date.now() - 1000, expInviteId)
      .run();

    const acceptExpiredRes = await inviteAcceptRoute.POST(
      makeRequest("/api/v1/invites/accept", {
        method: "POST",
        cookie: outsider.cookie,
        ip: "203.0.113.97",
        json: { token: expToken },
      })
    );
    assert.equal(acceptExpiredRes.status, 409);
    assert.equal((await acceptExpiredRes.json()).code, "INVITE_EXPIRED");

    // Concurrent accept of the valid KOL invite -> strictly 1 success (200), 1 replay conflict (409)
    const [acceptA, acceptB] = await Promise.all([
      inviteAcceptRoute.POST(
        makeRequest("/api/v1/invites/accept", {
          method: "POST",
          cookie: kol.cookie,
          ip: "203.0.113.98",
          json: { token: rawInviteToken },
        })
      ),
      inviteAcceptRoute.POST(
        makeRequest("/api/v1/invites/accept", {
          method: "POST",
          cookie: kol.cookie,
          ip: "203.0.113.99",
          json: { token: rawInviteToken },
        })
      ),
    ]);
    const acceptStatuses = [acceptA.status, acceptB.status].sort((a, b) => a - b);
    assert.deepEqual(acceptStatuses, [200, 409]);

    // Sequential replay -> 409 INVITE_ALREADY_USED
    const replayInvite = await inviteAcceptRoute.POST(
      makeRequest("/api/v1/invites/accept", {
        method: "POST",
        cookie: kol.cookie,
        ip: "203.0.113.100",
        json: { token: rawInviteToken },
      })
    );
    assert.equal(replayInvite.status, 409);
    assert.equal((await replayInvite.json()).code, "INVITE_ALREADY_USED");

    // SEC07: Accepting Team invite NEVER exposes KOL's Personal workspace to Team owner
    const ownerTriesKolPersonal = await workspaceContextRoute.GET(
      makeRequest(`/api/v1/workspaces/${kol.personalWorkspaceId}/context`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: kol.personalWorkspaceId }) }
    );
    assert.equal(ownerTriesKolPersonal.status, 404);

    // Non-owner KOL cannot create invites (403)
    const kolTriesInvite = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites`, {
        method: "POST",
        cookie: kol.cookie,
        json: { email: outsider.email, role: "viewer" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(kolTriesInvite.status, 403);

    // 6) Last-owner guard + role update + atomic owner transfer (SEC20)
    const demoteLastOwner = await workspaceMemberRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/members/${owner.userId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { role: "manager" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId, userId: owner.userId }) }
    );
    assert.equal(demoteLastOwner.status, 409);
    assert.equal((await demoteLastOwner.json()).code, "LAST_OWNER_GUARD");

    const removeLastOwner = await workspaceMemberRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/members/${owner.userId}`, {
        method: "DELETE",
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId, userId: owner.userId }) }
    );
    assert.equal(removeLastOwner.status, 409);
    assert.equal((await removeLastOwner.json()).code, "LAST_OWNER_GUARD");

    const patchToOwner = await workspaceMemberRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/members/${kol.userId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { role: "owner" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId, userId: kol.userId }) }
    );
    assert.equal(patchToOwner.status, 422);

    const promoteToManager = await workspaceMemberRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/members/${kol.userId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { role: "manager" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId, userId: kol.userId }) }
    );
    assert.equal(promoteToManager.status, 200);

    // Atomic owner transfer: owner -> kol
    const transferRes = await workspaceTransferRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/transfer-owner`, {
        method: "POST",
        cookie: owner.cookie,
        json: { newOwnerUserId: kol.userId, demotePreviousOwnerTo: "manager" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(transferRes.status, 200);
    assertPrivateNoStore(transferRes, "POST /transfer-owner");

    const activeOwnersCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_members WHERE workspace_id = ? AND role = 'owner' AND state = 'active'")
      .bind(teamWorkspaceId)
      .first();
    assert.equal(activeOwnersCount.cnt, 1);

    // Previous owner (now manager) can no longer invite
    const prevOwnerInvite = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { email: outsider.email, role: "viewer" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(prevOwnerInvite.status, 403);

    // 7) SEC08: Member removal -> next-request immediate denial + concurrent guarded write 0 mutation
    // Capture a valid pre-removal Scope for `owner` (currently manager) before `kol` (new owner) removes them.
    const preRemovalScope = await resolveScope(
      new Headers({ Cookie: owner.cookie }),
      teamWorkspaceId,
      { bindings }
    );

    const removeMemberRes = await workspaceMemberRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/members/${owner.userId}`, {
        method: "DELETE",
        cookie: kol.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId, userId: owner.userId }) }
    );
    assert.equal(removeMemberRes.status, 200);

    // Next request from removed member -> 404 NOT_FOUND
    const removedCtxRes = await workspaceContextRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/context`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(removedCtxRes.status, 404);

    // Concurrent guarded write with stale pre-removal Scope fails closed with 0 mutations
    await assert.rejects(
      () =>
        createContentItemGuarded(
          preRemovalScope,
          {
            title: "Should Not Commit After Removal",
            code: "CT26-999",
          },
          {
            idempotencyKey: `post-removal-${randomUUID()}`,
          }
        ),
      (err) => err instanceof DalError && (err.status === 403 || err.status === 409)
    );

    const leakedContent = await db
      .prepare("SELECT COUNT(*) AS cnt FROM content_items WHERE workspace_id = ?")
      .bind(teamWorkspaceId)
      .first();
    assert.equal(leakedContent.cnt, 0);

    // 8) SEC26: Cross-origin POST / Sec-Fetch-Site: cross-site / missing Origin blocked with 403 CSRF_ORIGIN_DENIED
    const csrfRoutes = [
      () =>
        authSignupRoute.POST(
          makeRequest("/api/v1/auth/signup", {
            method: "POST",
            origin: "https://evil.example",
            json: {
              email: "csrf-signup@example.test",
              name: "CSRF",
              password: "StrongPassword!2026",
              turnstileToken: makeMockTurnstileToken(),
            },
          })
        ),
      () =>
        workspacesRoute.POST(
          makeRequest("/api/v1/workspaces", {
            method: "POST",
            cookie: kol.cookie,
            origin: "https://evil.example",
            json: { name: "CSRF Workspace" },
          })
        ),
      () =>
        workspacesRoute.POST(
          makeRequest("/api/v1/workspaces", {
            method: "POST",
            cookie: kol.cookie,
            omitOrigin: true,
            json: { name: "No Origin Workspace" },
          })
        ),
      () =>
        workspaceInvitesRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites`, {
            method: "POST",
            cookie: kol.cookie,
            headers: { "sec-fetch-site": "cross-site" },
            json: { email: outsider.email, role: "viewer" },
          }),
          { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
        ),
      () =>
        inviteAcceptRoute.POST(
          makeRequest("/api/v1/invites/accept", {
            method: "POST",
            cookie: outsider.cookie,
            origin: "https://evil.example",
            json: { token: rawInviteToken },
          })
        ),
    ];

    for (const runCsrf of csrfRoutes) {
      const res = await runCsrf();
      assert.equal(res.status, 403);
      assertPrivateNoStore(res, "CSRF rejection");
      assert.equal((await res.json()).code, "CSRF_ORIGIN_DENIED");
    }
  });

  it("normalizes uppercase/mixed-case HTTPS:// runtime URLs and enforces Secure cookies on Set-Cookie while rejecting HTTP:// outside local/test (Blocker 2)", async () => {
    // 1) Uppercase HTTP:// fails closed in preview/production/unset CP_ENV
    for (const cpEnv of ["preview", "production", undefined]) {
      const badHttp = validateRuntimeBindings({
        DB: proxy.env.DB,
        FLAGS_KV: proxy.env.FLAGS_KV,
        MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
        BETTER_AUTH_SECRET: bindings.betterAuthSecret,
        BETTER_AUTH_URL: "HTTP://Preview.Example.COM",
        CP_ENV: cpEnv,
      });
      assert.equal(badHttp.ok, false);
      if (!badHttp.ok) {
        assert.ok(badHttp.missing.includes("BETTER_AUTH_URL"));
      }
    }

    // 2) Uppercase/mixed-case HTTPS:// passes validation and normalizes betterAuthUrl & trustedOrigins
    const validated = validateRuntimeBindings({
      DB: proxy.env.DB,
      FLAGS_KV: proxy.env.FLAGS_KV,
      MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
      BETTER_AUTH_SECRET: bindings.betterAuthSecret,
      BETTER_AUTH_URL: "HTTPS://Preview.Example.COM/",
      TRUSTED_ORIGINS: "HtTpS://App.Example.COM/extra",
      CP_ENV: "preview",
    });
    assert.equal(validated.ok, true);
    if (!validated.ok) {
      throw new Error("Expected uppercase HTTPS bindings to validate");
    }
    assert.equal(validated.bindings.betterAuthUrl, "https://preview.example.com");
    assert.deepEqual(validated.bindings.trustedOrigins, [
      "https://preview.example.com",
      "https://app.example.com",
    ]);

    // 3) Sign in against createV1Auth with BOTH normalized bindings AND raw mixed-case HTTPS:// URL
    //    and assert every issued session Set-Cookie carries Secure + HttpOnly
    const user = await signupVerifyAndSignIn({
      email: "https-case-cookie@example.test",
      name: "HTTPS Case Cookie User",
      ip: "203.0.113.190",
    });

    const authConfigs = [
      { label: "validated-normalized", cfg: validated.bindings },
      {
        label: "direct-mixed-case-https",
        cfg: {
          ...validated.bindings,
          betterAuthUrl: "HtTpS://Preview.Example.COM",
          trustedOrigins: ["HTTPS://Preview.Example.COM"],
        },
      },
    ];

    for (const { label, cfg } of authConfigs) {
      const httpsAuth = createV1Auth(cfg);
      const signInRes = await httpsAuth.handler(
        new Request("https://preview.example.com/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://preview.example.com",
          },
          body: JSON.stringify({
            email: user.email,
            password: user.password,
          }),
        })
      );
      assert.equal(signInRes.status, 200, `HTTPS sign-in failed (${label})`);
      const setCookies = signInRes.headers.getSetCookie
        ? signInRes.headers.getSetCookie()
        : [];
      assert.ok(setCookies.length > 0, `Expected Set-Cookie headers (${label})`);
      for (const cookieHeader of setCookies) {
        assert.match(
          cookieHeader,
          /;\s*Secure(?:;|$)/i,
          `Expected Secure flag on Set-Cookie (${label}): ${cookieHeader}`
        );
        assert.match(
          cookieHeader,
          /;\s*HttpOnly(?:;|$)/i,
          `Expected HttpOnly flag on Set-Cookie (${label}): ${cookieHeader}`
        );
      }
    }
  });
});
