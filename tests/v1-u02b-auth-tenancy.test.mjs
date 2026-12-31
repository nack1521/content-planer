import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { APIError } from "better-auth/api";
import { getPlatformProxy } from "wrangler";
import * as authCatchAllRoute from "@/app/api/auth/[...all]/route";
import * as authGoogleRoute from "@/app/api/v1/auth/google/route";
import * as authMeRoute from "@/app/api/v1/auth/me/route";
import * as authOtpSendRoute from "@/app/api/v1/auth/otp/send/route";
import * as authOtpVerifyRoute from "@/app/api/v1/auth/otp/verify/route";
import * as authSignOutRoute from "@/app/api/v1/auth/sign-out/route";
import * as inviteAcceptRoute from "@/app/api/v1/invites/accept/route";
import * as workspaceContextRoute from "@/app/api/v1/workspaces/[workspaceId]/context/route";
import * as workspaceInviteDeleteRoute from "@/app/api/v1/workspaces/[workspaceId]/invites/[inviteId]/route";
import * as workspaceInvitesRoute from "@/app/api/v1/workspaces/[workspaceId]/invites/route";
import * as workspaceMemberRoute from "@/app/api/v1/workspaces/[workspaceId]/members/[userId]/route";
import * as workspaceTransferRoute from "@/app/api/v1/workspaces/[workspaceId]/transfer-owner/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";
import { createV1Auth } from "@/lib/v1/auth/better-auth";
import {
  DEFAULT_V1_LOGIN_NEXT,
  resolveV1LoginPageState,
  sanitizeV1LoginError,
  sanitizeV1LoginNext,
} from "@/lib/v1/auth/login-page";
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
  createContentItemGuarded,
  DalError,
  resolveScope,
} from "@/lib/v1/dal/index";
import {
  LocalMockEmailAdapter,
  readLocalMockEmailsForRecipient,
  ResendEmailAdapter,
} from "@/lib/v1/email/index";
import { validateRuntimeBindings } from "@/lib/v1/runtime/cloudflare";
import {
  createWorkspaceInvite,
  removeWorkspaceMember,
  transferWorkspaceOwner,
  updateWorkspaceMemberRole,
} from "@/lib/v1/services/tenancy";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
const BASE_URL = "http://127.0.0.1:8787";

let persistRoot;
let proxy;
let db;
let bindings;
let baseEnvObj;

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

async function readLatestOtpForEmail(email) {
  const normalized = email.trim().toLowerCase();
  const emails = await readLocalMockEmailsForRecipient(db, normalized);
  const otpEmails = emails.filter((e) => e.kind === "otp" && typeof e.otp === "string");
  assert.ok(otpEmails.length >= 1, `Expected OTP email for ${normalized}`);
  const latest = otpEmails[otpEmails.length - 1];
  assert.match(latest.otp, /^\d{6}$/, `Expected 6-digit OTP, got: ${latest.otp}`);
  return latest.otp;
}

async function clearOtpSendRateLimit(email) {
  await db
    .prepare("DELETE FROM auth_verification WHERE id LIKE 'v1:rl:otp_send:%'")
    .run();
  void email;
}

async function signInWithOtp({
  email,
  name,
  ip = "198.51.100.10",
  resetCooldown = false,
}) {
  const normalized = email.trim().toLowerCase();
  if (resetCooldown) {
    await clearOtpSendRateLimit(normalized);
  }

  const sendRes = await authOtpSendRoute.POST(
    makeRequest("/api/v1/auth/otp/send", {
      method: "POST",
      ip,
      json: {
        email,
        turnstileToken: makeMockTurnstileToken(),
      },
    })
  );
  assert.equal(sendRes.status, 200, `OTP send failed for ${email}`);
  assertPrivateNoStore(sendRes, "otp/send");
  const sendBody = await sendRes.json();
  assert.equal(sendBody.ok, true);
  assert.equal(sendBody.sent, true);
  assert.equal(sendBody.expiresInSeconds, 300);
  assert.equal(sendBody.otp, undefined, "OTP must never appear in HTTP response");

  const otp = await readLatestOtpForEmail(normalized);

  const verifyRes = await authOtpVerifyRoute.POST(
    makeRequest("/api/v1/auth/otp/verify", {
      method: "POST",
      ip,
      json: {
        email,
        otp,
        ...(name !== undefined ? { name } : {}),
      },
    })
  );
  assert.equal(verifyRes.status, 200, `OTP verify failed for ${email}`);
  assertPrivateNoStore(verifyRes, "otp/verify");
  const cookie = extractCookieHeader(verifyRes);
  const verifyBody = await verifyRes.json();
  assert.equal(verifyBody.ok, true);
  assert.ok(verifyBody.domainUserId);
  assert.ok(verifyBody.personalWorkspaceId);

  return {
    email: normalized,
    authUserId: verifyBody.user.id,
    userId: verifyBody.domainUserId,
    personalWorkspaceId: verifyBody.personalWorkspaceId,
    created: verifyBody.created,
    cookie,
    otp,
  };
}

function signTestRs256Jwt(payload, privateKey, kid) {
  const header = { alg: "RS256", typ: "JWT", kid };
  const encodePart = (obj) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  const unsigned = `${encodePart(header)}.${encodePart(payload)}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(privateKey).toString("base64url");
  return `${unsigned}.${signature}`;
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

  baseEnvObj = {
    DB: proxy.env.DB,
    FLAGS_KV: proxy.env.FLAGS_KV,
    MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: BASE_URL,
    CP_ENV: "local",
    V1_ALLOW_LOCAL_MOCK_PROVIDERS: "1",
  };

  const validated = validateRuntimeBindings(baseEnvObj);
  assert.equal(validated.ok, true);
  bindings = validated.bindings;

  globalThis[CF_CONTEXT_SYMBOL] = {
    env: baseEnvObj,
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

describe("U02b — Passwordless Email OTP, Turnstile, Disabled Password Routes & Provisioning", () => {
  it("returns 410 PASSWORD_AUTH_DISABLED with private, no-store on all disabled password and legacy verification routes", async () => {
    const disabledPostRoutes = [
      "/api/auth/sign-up/email",
      "/api/auth/sign-in/email",
      "/api/auth/forget-password",
      "/api/auth/forget-password/email-otp",
      "/api/auth/request-password-reset",
      "/api/auth/reset-password",
      "/api/auth/change-password",
      "/api/auth/email-otp/request-password-reset",
      "/api/auth/email-otp/reset-password",
      "/api/auth/email-otp/check-verification-otp",
      "/api/auth/email-otp/verify-email",
      "/api/auth/verify-email",
      "/api/auth/send-verification-email",
    ];

    for (const path of disabledPostRoutes) {
      const res = await authCatchAllRoute.POST(
        makeRequest(path, {
          method: "POST",
          json: { email: "legacy@example.test", password: "Password!2026" },
        })
      );
      assert.equal(res.status, 410, `Expected 410 on POST ${path}`);
      assertPrivateNoStore(res, `POST ${path}`);
      assert.equal((await res.json()).code, "PASSWORD_AUTH_DISABLED");
    }

    const getVerifyRes = await authCatchAllRoute.GET(
      makeRequest("/api/auth/verify-email?token=abc")
    );
    assert.equal(getVerifyRes.status, 410);
    assertPrivateNoStore(getVerifyRes, "GET /api/auth/verify-email");
    assert.equal((await getVerifyRes.json()).code, "PASSWORD_AUTH_DISABLED");

    // Non-sign-in OTP type passed to /api/v1/auth/otp/send also returns 410 PASSWORD_AUTH_DISABLED
    const resetOtpTypeRes = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.5",
        json: {
          email: "reset-attempt@example.test",
          type: "forget-password",
          turnstileToken: makeMockTurnstileToken(),
        },
      })
    );
    assert.equal(resetOtpTypeRes.status, 410);
    assertPrivateNoStore(resetOtpTypeRes, "otp/send forget-password");
    assert.equal((await resetOtpTypeRes.json()).code, "PASSWORD_AUTH_DISABLED");

    // Fail-closed password hashing guard: Better Auth context password.hash/verify must reject with 410 PASSWORD_AUTH_DISABLED
    const auth = createV1Auth(bindings);
    const authCtx = await auth.$context;
    await assert.rejects(
      () => authCtx.password.hash("Password!2026"),
      (err) =>
        err instanceof APIError &&
        err.statusCode === 410 &&
        err.body?.code === "PASSWORD_AUTH_DISABLED"
    );
    await assert.rejects(
      () => authCtx.password.verify({ hash: "a:b", password: "Password!2026" }),
      (err) =>
        err instanceof APIError &&
        err.statusCode === 410 &&
        err.body?.code === "PASSWORD_AUTH_DISABLED"
    );
  });

  it("enforces Turnstile BEFORE creating OTP or emailing on both /api/v1/auth/otp/send and /api/auth/email-otp/send-verification-otp", async () => {
    const testCases = [
      { label: "missing", token: undefined, expectedStatus: 403, expectedCode: "TURNSTILE_FAILED" },
      { label: "invalid", token: MOCK_TURNSTILE_INVALID, expectedStatus: 403, expectedCode: "TURNSTILE_FAILED" },
      { label: "expired", token: MOCK_TURNSTILE_EXPIRED, expectedStatus: 403, expectedCode: "TURNSTILE_FAILED" },
      { label: "timeout", token: MOCK_TURNSTILE_TIMEOUT, expectedStatus: 503, expectedCode: "SERVICE_UNAVAILABLE" },
    ];

    for (let i = 0; i < testCases.length; i++) {
      const tc = testCases[i];
      const emailCustom = `otp-turnstile-custom-${tc.label}@example.test`;
      const emailDirect = `otp-turnstile-direct-${tc.label}@example.test`;

      const resCustom = await authOtpSendRoute.POST(
        makeRequest("/api/v1/auth/otp/send", {
          method: "POST",
          ip: `203.0.113.${10 + i}`,
          json: {
            email: emailCustom,
            ...(tc.token !== undefined ? { turnstileToken: tc.token } : {}),
          },
        })
      );
      assert.equal(resCustom.status, tc.expectedStatus, `custom otp/send ${tc.label}`);
      assertPrivateNoStore(resCustom, `custom otp/send ${tc.label}`);
      assert.equal((await resCustom.json()).code, tc.expectedCode);

      const resDirect = await authCatchAllRoute.POST(
        makeRequest("/api/auth/email-otp/send-verification-otp", {
          method: "POST",
          ip: `203.0.113.${30 + i}`,
          json: {
            email: emailDirect,
            type: "sign-in",
            ...(tc.token !== undefined ? { turnstileToken: tc.token } : {}),
          },
        })
      );
      assert.equal(resDirect.status, tc.expectedStatus, `direct otp/send ${tc.label}`);
      assertPrivateNoStore(resDirect, `direct otp/send ${tc.label}`);
      assert.equal((await resDirect.json()).code, tc.expectedCode);

      // Confirm 0 OTP rows, 0 auth_user rows, 0 domain rows, and 0 mock emails sent
      const otpRows = await db
        .prepare("SELECT COUNT(*) AS cnt FROM auth_verification WHERE identifier IN (?, ?)")
        .bind(`sign-in-otp-${emailCustom}`, `sign-in-otp-${emailDirect}`)
        .first();
      const authCount = await db
        .prepare("SELECT COUNT(*) AS cnt FROM auth_user WHERE email IN (?, ?)")
        .bind(emailCustom, emailDirect)
        .first();
      const userCount = await db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE email_normalized IN (?, ?)")
        .bind(emailCustom, emailDirect)
        .first();
      assert.equal(otpRows.cnt, 0);
      assert.equal(authCount.cnt, 0);
      assert.equal(userCount.cnt, 0);
      assert.equal((await readLocalMockEmailsForRecipient(db, emailCustom)).length, 0);
      assert.equal((await readLocalMockEmailsForRecipient(db, emailDirect)).length, 0);
    }

    // Replayed valid Turnstile token must fail closed on second OTP send
    const replayToken = makeMockTurnstileToken();
    const firstEmail = "otp-turnstile-first@example.test";
    const secondEmail = "otp-turnstile-replay@example.test";

    const firstRes = await authCatchAllRoute.POST(
      makeRequest("/api/auth/email-otp/send-verification-otp", {
        method: "POST",
        ip: "203.0.113.50",
        json: {
          email: firstEmail,
          type: "sign-in",
          turnstileToken: replayToken,
        },
      })
    );
    assert.equal(firstRes.status, 200);

    const replayRes = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.51",
        json: {
          email: secondEmail,
          turnstileToken: replayToken,
        },
      })
    );
    assert.equal(replayRes.status, 403);
    assert.equal((await replayRes.json()).code, "TURNSTILE_FAILED");

    const replayOtpRow = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_verification WHERE identifier = ?")
      .bind(`sign-in-otp-${secondEmail}`)
      .first();
    assert.equal(replayOtpRow.cnt, 0);
  });

  it("blocks mock Turnstile & LocalMockEmailAdapter outside local/test and verifies Resend gridQ OTP + invite email contracts", async () => {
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

    // ResendEmailAdapter OTP & Invite contracts (bilingual gridQ branding)
    const missingConfigAdapter = new ResendEmailAdapter({});
    const missingRes = await missingConfigAdapter.sendOtpEmail({
      to: "user@example.test",
      otp: "123456",
      expiresInMinutes: 5,
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, "EMAIL_CONFIG_MISSING");

    const sentPayloads = [];
    let resendAuthHeader = "";
    const resendAdapter = new ResendEmailAdapter({
      apiKey: "re_test_1234567890",
      emailFrom: "gridQ <noreply@costudio.live>",
      fetchImpl: async (_url, init) => {
        resendAuthHeader = new Headers(init.headers).get("authorization") ?? "";
        sentPayloads.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: "msg_gridq_001" }), { status: 200 });
      },
    });

    const otpRes = await resendAdapter.sendOtpEmail({
      to: "user@example.test",
      otp: "654321",
      expiresInMinutes: 5,
      locale: "th",
    });
    assert.equal(otpRes.ok, true);
    assert.equal(otpRes.messageId, "msg_gridq_001");
    assert.equal(resendAuthHeader, "Bearer re_test_1234567890");
    assert.match(sentPayloads[0].subject, /gridQ/);
    assert.match(sentPayloads[0].text, /654321/);
    assert.match(sentPayloads[0].text, /5 นาที/);
    assert.match(sentPayloads[0].text, /5 minutes/);
    assert.match(sentPayloads[0].html, /gridQ/);

    const inviteRes = await resendAdapter.sendWorkspaceInviteEmail({
      to: "kol@example.test",
      workspaceName: "Bangkok KOL Studio",
      inviterName: "Nack",
      role: "kol",
      acceptUrl: "https://gridq-dev.costudio.live/v1/invites/accept?token=abc",
      expiresInDays: 7,
    });
    assert.equal(inviteRes.ok, true);
    assert.match(sentPayloads[1].subject, /gridQ/);
    assert.doesNotMatch(sentPayloads[1].subject, /Content Planner/);
    assert.match(sentPayloads[1].html, /gridQ/);
  });

  it("enforces hashed OTP in D1, 0 pre-verify domain rows, delivery failure cleanup, 60s cooldown, expiry, 5-attempt lockout, and single-use replay", async () => {
    // 1) Email delivery failure returns 503 EMAIL_DELIVERY_FAILED with retryable and deletes pending OTP row
    const failEmail = "delivery+fail-email@example.test";
    const failRes = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.60",
        json: {
          email: failEmail,
          turnstileToken: makeMockTurnstileToken(),
        },
      })
    );
    assert.equal(failRes.status, 503);
    assertPrivateNoStore(failRes, "otp/send delivery failure");
    const failBody = await failRes.json();
    assert.equal(failBody.code, "EMAIL_DELIVERY_FAILED");
    assert.equal(failBody.retryable, true);

    const pendingAfterFail = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_verification WHERE identifier = ?")
      .bind(`sign-in-otp-${failEmail}`)
      .first();
    assert.equal(pendingAfterFail.cnt, 0, "Failed OTP delivery must delete unused OTP row");

    // 2) Normal OTP send with mixed case + whitespace + plus-tag
    const rawEmail = "  Alice.Creator+Tag1@Example.TEST  ";
    const normalizedEmail = "alice.creator+tag1@example.test";

    const send1 = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.61",
        json: {
          email: rawEmail,
          turnstileToken: makeMockTurnstileToken(),
        },
      })
    );
    assert.equal(send1.status, 200);
    assertPrivateNoStore(send1, "otp/send ok");
    const send1Body = await send1.json();
    assert.equal(send1Body.expiresInSeconds, 300);

    // 60s cooldown on immediate resend -> 429 RATE_LIMITED
    const send2Cooldown = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.61",
        json: {
          email: rawEmail,
          turnstileToken: makeMockTurnstileToken(),
        },
      })
    );
    assert.equal(send2Cooldown.status, 429);
    assert.equal((await send2Cooldown.json()).code, "RATE_LIMITED");

    // Pre-verify: 0 rows in auth_user and 0 rows in users/workspaces
    const preAuthUser = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_user WHERE email = ?")
      .bind(normalizedEmail)
      .first();
    const preDomainUser = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE email_normalized = ?")
      .bind(normalizedEmail)
      .first();
    assert.equal(preAuthUser.cnt, 0);
    assert.equal(preDomainUser.cnt, 0);

    // Stored OTP in D1 must be hashed (SHA-256 base64url + ":0"), NEVER plaintext
    const otp1 = await readLatestOtpForEmail(normalizedEmail);
    const storedOtpRow = await db
      .prepare("SELECT id, value, expiresAt FROM auth_verification WHERE identifier = ? LIMIT 1")
      .bind(`sign-in-otp-${normalizedEmail}`)
      .first();
    assert.ok(storedOtpRow);
    assert.equal(
      storedOtpRow.value.includes(otp1),
      false,
      "D1 auth_verification must never store plaintext OTP"
    );
    assert.match(storedOtpRow.value, /^[A-Za-z0-9_-]{40,}:0$/);

    // Non-6-digit OTP rejected with 422 INVALID_INPUT
    const malformedOtp = await authOtpVerifyRoute.POST(
      makeRequest("/api/v1/auth/otp/verify", {
        method: "POST",
        ip: "203.0.113.61",
        json: { email: rawEmail, otp: "12ab56" },
      })
    );
    assert.equal(malformedOtp.status, 422);

    // 3) Attempt limit (allowedAttempts: 5) -> 5 wrong attempts return 400 INVALID_OTP, 6th locks out with 403 TOO_MANY_ATTEMPTS
    const wrongOtp = otp1 === "000000" ? "999999" : "000000";
    for (let attempt = 1; attempt <= 5; attempt++) {
      const badRes = await authOtpVerifyRoute.POST(
        makeRequest("/api/v1/auth/otp/verify", {
          method: "POST",
          ip: `203.0.113.${120 + attempt}`,
          json: { email: rawEmail, otp: wrongOtp },
        })
      );
      assert.equal(badRes.status, 400, `Expected 400 on wrong attempt #${attempt}`);
      assert.equal((await badRes.json()).code, "INVALID_OTP");
    }

    const lockedRes = await authOtpVerifyRoute.POST(
      makeRequest("/api/v1/auth/otp/verify", {
        method: "POST",
        ip: "203.0.113.126",
        json: { email: rawEmail, otp: otp1 },
      })
    );
    assert.equal(lockedRes.status, 403);
    assert.equal((await lockedRes.json()).code, "TOO_MANY_ATTEMPTS");

    // 4) Expired OTP -> 400 OTP_EXPIRED and 0 domain rows
    await clearOtpSendRateLimit(normalizedEmail);
    const sendExp = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.62",
        json: { email: rawEmail, turnstileToken: makeMockTurnstileToken() },
      })
    );
    assert.equal(sendExp.status, 200);
    const expOtp = await readLatestOtpForEmail(normalizedEmail);
    await db
      .prepare("UPDATE auth_verification SET expiresAt = ? WHERE identifier = ?")
      .bind(new Date(Date.now() - 10_000).toISOString(), `sign-in-otp-${normalizedEmail}`)
      .run();

    const expiredRes = await authOtpVerifyRoute.POST(
      makeRequest("/api/v1/auth/otp/verify", {
        method: "POST",
        ip: "203.0.113.62",
        json: { email: rawEmail, otp: expOtp },
      })
    );
    assert.equal(expiredRes.status, 400);
    assert.equal((await expiredRes.json()).code, "OTP_EXPIRED");

    const stillZeroDomain = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE email_normalized = ?")
      .bind(normalizedEmail)
      .first();
    assert.equal(stillZeroDomain.cnt, 0);

    // 5) Fresh valid OTP verify -> creates auth_user + provisions users, Personal workspace, 9 modules, user_preferences
    //    without requiring explicit name (falls back to email local-part)
    await clearOtpSendRateLimit(normalizedEmail);
    const sendGood = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.63",
        json: { email: rawEmail, turnstileToken: makeMockTurnstileToken() },
      })
    );
    assert.equal(sendGood.status, 200);
    const goodOtp = await readLatestOtpForEmail(normalizedEmail);

    const verifyOk = await authOtpVerifyRoute.POST(
      makeRequest("/api/v1/auth/otp/verify", {
        method: "POST",
        ip: "203.0.113.63",
        json: { email: rawEmail, otp: goodOtp },
      })
    );
    assert.equal(verifyOk.status, 200);
    assertPrivateNoStore(verifyOk, "otp/verify ok");
    const cookie = extractCookieHeader(verifyOk);
    const verifyData = await verifyOk.json();
    assert.equal(verifyData.ok, true);
    assert.equal(verifyData.created, true);
    assert.equal(verifyData.user.name, "alice.creator+tag1");

    const userRow = await db
      .prepare("SELECT id, email_normalized, display_name, state FROM users WHERE id = ?")
      .bind(verifyData.domainUserId)
      .first();
    assert.equal(userRow.email_normalized, normalizedEmail);
    assert.equal(userRow.display_name, "alice.creator+tag1");
    assert.equal(userRow.state, "active");

    const wsRow = await db
      .prepare("SELECT id, kind, personal_user_id FROM workspaces WHERE id = ?")
      .bind(verifyData.personalWorkspaceId)
      .first();
    assert.equal(wsRow.kind, "personal");
    assert.equal(wsRow.personal_user_id, verifyData.domainUserId);

    const modulesCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_modules WHERE workspace_id = ? AND enabled = 1")
      .bind(verifyData.personalWorkspaceId)
      .first();
    assert.equal(modulesCount.cnt, 9);

    const prefRow = await db
      .prepare("SELECT locale, theme FROM user_preferences WHERE user_id = ?")
      .bind(verifyData.domainUserId)
      .first();
    assert.equal(prefRow.locale, "th");
    assert.equal(prefRow.theme, "light");

    // /api/v1/auth/me works immediately with cookie
    const meRes = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie })
    );
    assert.equal(meRes.status, 200);
    assertPrivateNoStore(meRes, "/api/v1/auth/me");

    // Replaying the consumed OTP on BOTH /api/v1/auth/otp/verify and /api/auth/sign-in/email-otp fails
    const replayV1 = await authOtpVerifyRoute.POST(
      makeRequest("/api/v1/auth/otp/verify", {
        method: "POST",
        ip: "203.0.113.64",
        json: { email: rawEmail, otp: goodOtp },
      })
    );
    assert.equal(replayV1.status, 400);

    const replayCatchAll = await authCatchAllRoute.POST(
      makeRequest("/api/auth/sign-in/email-otp", {
        method: "POST",
        ip: "203.0.113.65",
        json: { email: rawEmail, otp: goodOtp },
      })
    );
    assert.equal(replayCatchAll.status, 400);
  });

  it("guarantees idempotent concurrent provisioning, mid-batch rollback (0 orphans), and fails closed on email collision across distinct auth_subjects", async () => {
    const first = await signInWithOtp({
      email: "idempotent-user@example.test",
      name: "Idempotent User",
      ip: "203.0.113.70",
    });
    assert.equal(first.created, true);

    // Customize preferences & module, then run concurrent provisionVerifiedUserAtomic calls
    await db
      .prepare("UPDATE user_preferences SET locale = 'en', theme = 'dark' WHERE user_id = ?")
      .bind(first.userId)
      .run();
    await db
      .prepare("UPDATE workspace_modules SET enabled = 0 WHERE workspace_id = ? AND module_key = 'finance'")
      .bind(first.personalWorkspaceId)
      .run();

    const [p1, p2] = await Promise.all([
      provisionVerifiedUserAtomic(db, {
        authSubject: first.authUserId,
        email: first.email,
      }),
      provisionVerifiedUserAtomic(db, {
        authSubject: first.authUserId,
        email: first.email,
      }),
    ]);
    assert.equal(p1.userId, first.userId);
    assert.equal(p2.userId, first.userId);
    assert.equal(p1.created, false);
    assert.equal(p2.created, false);

    const prefAfter = await db
      .prepare("SELECT locale, theme FROM user_preferences WHERE user_id = ?")
      .bind(first.userId)
      .first();
    const modAfter = await db
      .prepare("SELECT enabled FROM workspace_modules WHERE workspace_id = ? AND module_key = 'finance'")
      .bind(first.personalWorkspaceId)
      .first();
    assert.equal(prefAfter.locale, "en");
    assert.equal(prefAfter.theme, "dark");
    assert.equal(modAfter.enabled, 0);

    // Mid-batch failure during provisioning leaves 0 orphan rows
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
    assert.equal(orphanUsers.cnt, 0);

    // Email collision with a DIFFERENT auth_subject fails closed with 409 CONFLICT
    // and deletes any newly created auth_session row
    const collisionEmail = "email-collision-otp@example.test";
    const existingSubject = `auth-existing-${randomUUID()}`;
    await db
      .prepare(
        `INSERT INTO users (id, auth_issuer, auth_subject, display_name, email_normalized, email_verified_at, state, created_at, updated_at, version)
         VALUES (?, 'better-auth', ?, 'Existing Subject', ?, ?, 'active', ?, ?, 1)`
      )
      .bind(randomUUID(), existingSubject, collisionEmail, Date.now(), Date.now(), Date.now())
      .run();

    const sendCollision = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.71",
        json: { email: collisionEmail, turnstileToken: makeMockTurnstileToken() },
      })
    );
    assert.equal(sendCollision.status, 200);
    const collisionOtp = await readLatestOtpForEmail(collisionEmail);

    const verifyCollision = await authOtpVerifyRoute.POST(
      makeRequest("/api/v1/auth/otp/verify", {
        method: "POST",
        ip: "203.0.113.71",
        json: { email: collisionEmail, otp: collisionOtp, name: "Colliding User" },
      })
    );
    assert.equal(verifyCollision.status, 409);
    assert.equal((await verifyCollision.json()).code, "CONFLICT");

    const collidedAuthUser = await db
      .prepare("SELECT id FROM auth_user WHERE email = ? LIMIT 1")
      .bind(collisionEmail)
      .first();
    assert.ok(collidedAuthUser);
    const lingeringCollisionSessions = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_session WHERE userId = ?")
      .bind(collidedAuthUser.id)
      .first();
    assert.equal(
      lingeringCollisionSessions.cnt,
      0,
      "Session created during 409 email collision must be deleted immediately"
    );
  });

  it("enforces atomic per-IP and per-email rate limiting under concurrent Promise.all bursts with zero lost updates (Blocker 5)", async () => {
    const policy = {
      perIp: { maxRequests: 100, windowMs: 60000 },
      perSubject: { maxRequests: 3, windowMs: 60000 },
    };
    const nowMs = Date.now();
    const subject = `concurrent-rl-${randomUUID()}@example.test`;

    const burst = await Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        enforceRateLimit({
          db,
          action: "otp_verify",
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

    await enforceRateLimit({
      db,
      action: "otp_verify",
      clientIp: "198.51.100.250",
      subjectKey: subject,
      nowMs: nowMs + 61000,
      policyOverride: policy,
    });
  });
});

describe("U02b — Google OAuth (Unconfigured Fail-Closed, Open Redirect Guard, Verified Callback & Account Linking)", () => {
  it("returns 503 PROVIDER_NOT_CONFIGURED when unconfigured, rejects open redirects, generates valid /api/auth/callback/google URI, and provisions/links verified Google callback", async () => {
    // 1) Unconfigured Google credentials -> 503 PROVIDER_NOT_CONFIGURED on BOTH v1 and /api/auth/sign-in/social
    const unconfV1 = await authGoogleRoute.POST(
      makeRequest("/api/v1/auth/google", {
        method: "POST",
        ip: "203.0.113.150",
        json: { callbackURL: "/v1" },
      })
    );
    assert.equal(unconfV1.status, 503);
    assertPrivateNoStore(unconfV1, "google unconfigured v1");
    assert.equal((await unconfV1.json()).code, "PROVIDER_NOT_CONFIGURED");

    const unconfSocial = await authCatchAllRoute.POST(
      makeRequest("/api/auth/sign-in/social", {
        method: "POST",
        ip: "203.0.113.151",
        json: { provider: "google", callbackURL: "/v1" },
      })
    );
    assert.equal(unconfSocial.status, 503);
    assertPrivateNoStore(unconfSocial, "google unconfigured social");
    assert.equal((await unconfSocial.json()).code, "PROVIDER_NOT_CONFIGURED");

    // 2) Enable Google OAuth credentials in Cloudflare context for remaining OAuth checks
    const testGoogleClientId = "gridq-test-client.apps.googleusercontent.com";
    const testGoogleClientSecret = "GOCSPX-gridq-test-secret";
    const prevEnv = globalThis[CF_CONTEXT_SYMBOL].env;
    const googleEnv = {
      ...baseEnvObj,
      GOOGLE_CLIENT_ID: testGoogleClientId,
      GOOGLE_CLIENT_SECRET: testGoogleClientSecret,
    };
    globalThis[CF_CONTEXT_SYMBOL].env = googleEnv;

    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const publicJwk = publicKey.export({ format: "jwk" });
    const testKid = "gridq-google-test-kid-1";
    const originalFetch = globalThis.fetch;

    try {
      // Open redirect attempts must be rejected with 422 INVALID_INPUT
      const badRedirectPayloads = [
        { callbackURL: "https://evil.example/steal" },
        { callbackURL: "//evil.example/steal" },
        { callbackURL: "javascript:alert(1)" },
        { callbackURL: "/\\evil.example" },
        { callbackURL: "/v1", errorCallbackURL: "https://evil.example/err" },
        { callbackURL: "/v1", newUserCallbackURL: "//evil.example/new" },
        { provider: "github", callbackURL: "/v1" },
      ];
      for (let i = 0; i < badRedirectPayloads.length; i++) {
        const res = await authGoogleRoute.POST(
          makeRequest("/api/v1/auth/google", {
            method: "POST",
            ip: `203.0.113.${160 + i}`,
            json: badRedirectPayloads[i],
          })
        );
        assert.equal(
          res.status,
          422,
          `Expected 422 for bad Google redirect payload #${i}: ${JSON.stringify(badRedirectPayloads[i])}`
        );
        assertPrivateNoStore(res, `google open redirect #${i}`);
      }

      // Helper to run full Google OAuth initiate -> GET /api/auth/callback/google with mocked Google endpoints
      async function runGoogleOAuthFlow({ sub, email, name, emailVerified }) {
        const initRes = await authGoogleRoute.POST(
          makeRequest("/api/v1/auth/google", {
            method: "POST",
            ip: "203.0.113.175",
            json: {
              callbackURL: "/v1/planner",
              errorCallbackURL: "/v1/login",
              disableRedirect: true,
            },
          })
        );
        assert.equal(initRes.status, 200);
        assertPrivateNoStore(initRes, "google init");
        const stateCookie = extractCookieHeader(initRes);
        const initBody = await initRes.json();
        assert.ok(typeof initBody.url === "string");

        const authUrl = new URL(initBody.url);
        assert.equal(authUrl.origin, "https://accounts.google.com");
        assert.equal(
          authUrl.searchParams.get("redirect_uri"),
          `${BASE_URL}/api/auth/callback/google`
        );
        const state = authUrl.searchParams.get("state");
        assert.ok(state);

        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = signTestRs256Jwt(
          {
            iss: "https://accounts.google.com",
            aud: testGoogleClientId,
            sub,
            email,
            email_verified: emailVerified,
            name,
            iat: nowSec,
            exp: nowSec + 300,
          },
          privateKey,
          testKid
        );

        globalThis.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (urlStr === "https://oauth2.googleapis.com/token") {
            return new Response(
              JSON.stringify({
                access_token: `ya29.test-${randomUUID()}`,
                id_token: idToken,
                token_type: "Bearer",
                expires_in: 3600,
                scope: "openid email profile",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          if (urlStr === "https://www.googleapis.com/oauth2/v3/certs") {
            return new Response(
              JSON.stringify({
                keys: [{ ...publicJwk, kid: testKid, alg: "RS256", use: "sig" }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return originalFetch(input, init);
        };

        const callbackRes = await authCatchAllRoute.GET(
          makeRequest(
            `/api/auth/callback/google?code=mock-auth-code&state=${encodeURIComponent(state)}`,
            { cookie: stateCookie }
          )
        );
        assertPrivateNoStore(callbackRes, "google callback");
        return callbackRes;
      }

      // Helper to verify no Better Auth session cookie was emitted on a rejected OAuth callback
      function assertNoSessionSetCookie(response, label) {
        const setCookies = response.headers.getSetCookie
          ? response.headers.getSetCookie()
          : [];
        const sessionCookies = setCookies.filter((header) =>
          /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/i.test(header) &&
          !/Max-Age=0/i.test(header)
        );
        assert.equal(
          sessionCookies.length,
          0,
          `Expected no session Set-Cookie on ${label}, got: ${JSON.stringify(setCookies)}`
        );
      }

      // (a) First-time verified Google user -> 302 to /v1/planner + Set-Cookie + atomic Personal workspace provisioned
      const newGoogleEmail = "google-first@example.test";
      const cbOk = await runGoogleOAuthFlow({
        sub: "google-sub-001",
        email: newGoogleEmail,
        name: "Google Creator",
        emailVerified: true,
      });
      assert.equal(cbOk.status, 302);
      assert.equal(cbOk.headers.get("location"), "/v1/planner");
      const googleCookie = extractCookieHeader(cbOk);

      const meGoogle = await authMeRoute.GET(
        makeRequest("/api/v1/auth/me", { cookie: googleCookie })
      );
      assert.equal(meGoogle.status, 200);
      const meGoogleBody = await meGoogle.json();
      assert.equal(meGoogleBody.user.email, newGoogleEmail);
      assert.ok(meGoogleBody.user.id);

      const googlePersonalWs = await db
        .prepare("SELECT COUNT(*) AS cnt FROM workspaces WHERE personal_user_id = ?")
        .bind(meGoogleBody.user.id)
        .first();
      assert.equal(googlePersonalWs.cnt, 1);

      // (b) Existing verified gridQ user (Email OTP) + Google OAuth callback with SAME email
      //     and email_verified: false -> MUST fail closed (no link, no session cookie, 0 new sessions)
      const victimEmail = "victim-verified-otp@example.test";
      const victimOtpUser = await signInWithOtp({
        email: victimEmail,
        name: "Verified Victim",
        ip: "203.0.113.175",
      });
      const victimSessionsBefore = await db
        .prepare("SELECT COUNT(*) AS cnt FROM auth_session WHERE userId = ?")
        .bind(victimOtpUser.authUserId)
        .first();
      assert.equal(victimSessionsBefore.cnt, 1);

      const cbHijackUnverified = await runGoogleOAuthFlow({
        sub: "google-sub-hijack-unverified",
        email: victimEmail,
        name: "Unverified Attacker",
        emailVerified: false,
      });
      assert.equal(cbHijackUnverified.status, 302);
      assert.match(
        cbHijackUnverified.headers.get("location") ?? "",
        /\/v1\/login\?error=/
      );
      assertNoSessionSetCookie(
        cbHijackUnverified,
        "google callback email_verified=false against verified user"
      );

      const hijackLinkedBySub = await db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM auth_account WHERE providerId = 'google' AND accountId = ?"
        )
        .bind("google-sub-hijack-unverified")
        .first();
      assert.equal(hijackLinkedBySub.cnt, 0);

      const hijackLinkedByVictim = await db
        .prepare("SELECT COUNT(*) AS cnt FROM auth_account WHERE userId = ?")
        .bind(victimOtpUser.authUserId)
        .first();
      assert.equal(hijackLinkedByVictim.cnt, 0);

      const victimSessionsAfter = await db
        .prepare("SELECT COUNT(*) AS cnt FROM auth_session WHERE userId = ?")
        .bind(victimOtpUser.authUserId)
        .first();
      assert.equal(
        victimSessionsAfter.cnt,
        victimSessionsBefore.cnt,
        "Expected 0 new auth_session rows for victim after unverified Google callback"
      );

      // (c) Verified-email account linking: existing Email OTP user signs in via Google OAuth
      //     with the same verified email (email_verified: true) -> shares identical auth_user.id & users.id
      const linkedEmail = "linked-otp-google@example.test";
      const otpUser = await signInWithOtp({
        email: linkedEmail,
        name: "Linked OTP User",
        ip: "203.0.113.176",
      });

      const cbLinked = await runGoogleOAuthFlow({
        sub: "google-sub-linked-002",
        email: linkedEmail,
        name: "Linked Google Name",
        emailVerified: true,
      });
      assert.equal(cbLinked.status, 302);
      assert.equal(cbLinked.headers.get("location"), "/v1/planner");
      const linkedGoogleCookie = extractCookieHeader(cbLinked);

      const meLinked = await authMeRoute.GET(
        makeRequest("/api/v1/auth/me", { cookie: linkedGoogleCookie })
      );
      assert.equal(meLinked.status, 200);
      const meLinkedBody = await meLinked.json();
      assert.equal(meLinkedBody.user.id, otpUser.userId);
      assert.equal(meLinkedBody.user.email, linkedEmail);

      const linkedAccount = await db
        .prepare(
          "SELECT userId, providerId FROM auth_account WHERE providerId = 'google' AND accountId = ? LIMIT 1"
        )
        .bind("google-sub-linked-002")
        .first();
      assert.ok(linkedAccount);
      assert.equal(linkedAccount.userId, otpUser.authUserId);

      const linkedUsersCount = await db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE email_normalized = ?")
        .bind(linkedEmail)
        .first();
      assert.equal(linkedUsersCount.cnt, 1);

      // (d) Pre-existing UNVERIFIED local auth_user (emailVerified = 0) + Google OAuth callback
      //     with email_verified: true -> MUST fail closed (0 auth_account, 0 auth_session, 0 domain users)
      const unverifiedLocalEmail = "preseeded-unverified-local@example.test";
      const unverifiedLocalAuthId = `auth-unverified-local-${randomUUID()}`;
      const seededIso = new Date().toISOString();
      await db
        .prepare(
          `INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt)
           VALUES (?, 'Unverified Local Preseed', ?, 0, ?, ?)`
        )
        .bind(unverifiedLocalAuthId, unverifiedLocalEmail, seededIso, seededIso)
        .run();

      const cbPreseededLocal = await runGoogleOAuthFlow({
        sub: "google-sub-preseeded-004",
        email: unverifiedLocalEmail,
        name: "Verified Google User",
        emailVerified: true,
      });
      assert.equal(cbPreseededLocal.status, 302);
      assert.match(
        cbPreseededLocal.headers.get("location") ?? "",
        /\/v1\/login\?error=/
      );
      assertNoSessionSetCookie(
        cbPreseededLocal,
        "google callback against unverified local auth_user"
      );

      const preseededLinkedAccounts = await db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM auth_account WHERE userId = ? OR (providerId = 'google' AND accountId = ?)"
        )
        .bind(unverifiedLocalAuthId, "google-sub-preseeded-004")
        .first();
      assert.equal(preseededLinkedAccounts.cnt, 0);

      const preseededSessions = await db
        .prepare("SELECT COUNT(*) AS cnt FROM auth_session WHERE userId = ?")
        .bind(unverifiedLocalAuthId)
        .first();
      assert.equal(preseededSessions.cnt, 0);

      const preseededDomainUsers = await db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE email_normalized = ?")
        .bind(unverifiedLocalEmail)
        .first();
      assert.equal(preseededDomainUsers.cnt, 0);

      // (e) Fresh unverified Google email (no prior local row) -> fail closed: 0 auth_session, 0 users
      const unverifiedGoogleEmail = "google-unverified@example.test";
      const cbUnverified = await runGoogleOAuthFlow({
        sub: "google-sub-unverified-003",
        email: unverifiedGoogleEmail,
        name: "Unverified Google",
        emailVerified: false,
      });
      assert.equal(cbUnverified.status, 302);
      assert.match(cbUnverified.headers.get("location") ?? "", /\/v1\/login\?error=/);
      assertNoSessionSetCookie(cbUnverified, "fresh unverified google callback");
      const unverifiedSessions = await db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM auth_session s
           INNER JOIN auth_user u ON u.id = s.userId
           WHERE u.email = ?`
        )
        .bind(unverifiedGoogleEmail)
        .first();
      const unverifiedDomainUsers = await db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE email_normalized = ?")
        .bind(unverifiedGoogleEmail)
        .first();
      assert.equal(unverifiedSessions.cnt, 0);
      assert.equal(unverifiedDomainUsers.cnt, 0);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis[CF_CONTEXT_SYMBOL].env = prevEnv;
    }
  });
});

describe("U02b — SEC01 Multi-Session Suspend, session_epoch ABA Race & Unsuspend Re-Login", () => {
  it("revokes all sessions across devices atomically on suspend, blocks OTP sign-in with 403 USER_SUSPENDED, and rejects pre-suspend cookies after unsuspend", async () => {
    const user = await signInWithOtp({
      email: "suspend-multisession@example.test",
      name: "Multi Session User",
      ip: "203.0.113.80",
    });

    // Sign in from a second device via OTP
    const device2 = await signInWithOtp({
      email: user.email,
      ip: "203.0.113.81",
      resetCooldown: true,
    });
    const cookieDevice1 = user.cookie;
    const cookieDevice2 = device2.cookie;
    assert.notEqual(cookieDevice1, cookieDevice2);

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

    // (b) Fresh OTP sign-in while suspended -> 403 USER_SUSPENDED
    await clearOtpSendRateLimit(user.email);
    const sendWhileSusp = await authOtpSendRoute.POST(
      makeRequest("/api/v1/auth/otp/send", {
        method: "POST",
        ip: "203.0.113.82",
        json: { email: user.email, turnstileToken: makeMockTurnstileToken() },
      })
    );
    assert.equal(sendWhileSusp.status, 200);
    const suspOtp = await readLatestOtpForEmail(user.email);

    const suspendedVerify = await authOtpVerifyRoute.POST(
      makeRequest("/api/v1/auth/otp/verify", {
        method: "POST",
        ip: "203.0.113.82",
        json: { email: user.email, otp: suspOtp },
      })
    );
    assert.equal(suspendedVerify.status, 403);
    assert.equal((await suspendedVerify.json()).code, "USER_SUSPENDED");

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

    // Fresh OTP sign-in succeeds after unsuspend, and sign-out revokes it
    const fresh = await signInWithOtp({
      email: user.email,
      ip: "203.0.113.84",
      resetCooldown: true,
    });
    const meFresh = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: fresh.cookie })
    );
    assert.equal(meFresh.status, 200);

    const signOutRes = await authSignOutRoute.POST(
      makeRequest("/api/v1/auth/sign-out", {
        method: "POST",
        cookie: fresh.cookie,
      })
    );
    assert.equal(signOutRes.status, 200);
    assertPrivateNoStore(signOutRes, "sign-out");

    const meAfterSignOut = await authMeRoute.GET(
      makeRequest("/api/v1/auth/me", { cookie: fresh.cookie })
    );
    assert.equal(meAfterSignOut.status, 401);
  });

  it("closes OTP login-vs-suspend and suspend+unsuspend ABA session races via monotonic session_epoch and blocks suspended in-flight tenancy writes (Blocker 6)", async () => {
    const racer = await signInWithOtp({
      email: "session-epoch-racer@example.test",
      name: "Session Epoch Racer",
      ip: "203.0.113.180",
    });

    const userMeta = await db
      .prepare("SELECT auth_subject, session_epoch FROM users WHERE id = ?")
      .bind(racer.userId)
      .first();
    assert.ok(userMeta && userMeta.session_epoch >= 1);

    await db
      .prepare("DELETE FROM auth_session WHERE userId = ?")
      .bind(userMeta.auth_subject)
      .run();

    // Helper to issue a fresh OTP for racer
    async function issueFreshOtpForRacer() {
      await clearOtpSendRateLimit(racer.email);
      const sendRes = await authOtpSendRoute.POST(
        makeRequest("/api/v1/auth/otp/send", {
          method: "POST",
          ip: "203.0.113.185",
          json: { email: racer.email, turnstileToken: makeMockTurnstileToken() },
        })
      );
      assert.equal(sendRes.status, 200);
      return readLatestOtpForEmail(racer.email);
    }

    function createInterceptingDb(onSessionInsert) {
      let fired = false;
      return {
        wasTriggered: () => fired,
        dbProxy: {
          prepare(sql) {
            const stmt = db.prepare(sql);
            if (/INSERT\s+INTO\s+["'`]?auth_session["'`]?/i.test(sql)) {
              const wrapStmt = (targetStmt) => ({
                bind(...args) {
                  return wrapStmt(targetStmt.bind(...args));
                },
                async run() {
                  if (!fired) {
                    fired = true;
                    await onSessionInsert();
                  }
                  return targetStmt.run();
                },
                async first(col) {
                  if (!fired) {
                    fired = true;
                    await onSessionInsert();
                  }
                  return targetStmt.first(col);
                },
                async all() {
                  if (!fired) {
                    fired = true;
                    await onSessionInsert();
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
        },
      };
    }

    // (a1) Deterministic login-vs-suspend race during OTP sign-in
    const raceOtp = await issueFreshOtpForRacer();
    const suspendRace = createInterceptingDb(async () => {
      await suspendUserAtomic(db, {
        userId: racer.userId,
        reason: "deterministic session-create race",
      });
    });

    const racingAuth = createV1Auth({ ...bindings, db: suspendRace.dbProxy });
    const raceSigninRes = await racingAuth.handler(
      makeRequest("/api/auth/sign-in/email-otp", {
        method: "POST",
        json: { email: racer.email, otp: raceOtp },
      })
    );
    assert.equal(suspendRace.wasTriggered(), true);
    assert.equal(raceSigninRes.status, 403);
    assert.equal((await raceSigninRes.json()).code, "USER_SUSPENDED");

    const lingeringAfterSuspendRace = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_session WHERE userId = ?")
      .bind(userMeta.auth_subject)
      .first();
    assert.equal(lingeringAfterSuspendRace.cnt, 0);

    // (a2) ABA race: suspend + unsuspend between before() and INSERT -> session_epoch moved
    await unsuspendUserAtomic(db, { userId: racer.userId, reason: "reset for ABA test" });
    const abaOtp = await issueFreshOtpForRacer();
    const abaRace = createInterceptingDb(async () => {
      await suspendUserAtomic(db, { userId: racer.userId, reason: "ABA suspend" });
      await unsuspendUserAtomic(db, { userId: racer.userId, reason: "ABA unsuspend" });
    });

    const abaAuth = createV1Auth({ ...bindings, db: abaRace.dbProxy });
    const abaRes = await abaAuth.handler(
      makeRequest("/api/auth/sign-in/email-otp", {
        method: "POST",
        json: { email: racer.email, otp: abaOtp },
      })
    );
    assert.equal(abaRace.wasTriggered(), true);
    assert.equal(abaRes.status, 403);
    assert.equal((await abaRes.json()).code, "USER_SUSPENDED");

    const lingeringAfterAba = await db
      .prepare("SELECT COUNT(*) AS cnt FROM auth_session WHERE userId = ?")
      .bind(userMeta.auth_subject)
      .first();
    assert.equal(lingeringAfterAba.cnt, 0);

    // (b) In-flight tenancy guarded writes by a suspended owner must commit 0 mutations
    const freshOwner = await signInWithOtp({
      email: racer.email,
      ip: "203.0.113.181",
      resetCooldown: true,
    });
    const peer = await signInWithOtp({
      email: "tenancy-guard-peer@example.test",
      name: "Tenancy Guard Peer",
      ip: "203.0.113.182",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: freshOwner.cookie,
        json: { name: "Suspend Guard Team" },
      })
    );
    assert.equal(teamRes.status, 201);
    const wsId = (await teamRes.json()).workspace.id;

    const nowMs = Date.now();
    await db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
         VALUES (?, ?, 'manager', 'active', ?, ?, ?, 1)`
      )
      .bind(wsId, peer.userId, nowMs, nowMs, nowMs)
      .run();

    const preSuspendOwnerScope = await resolveScope(
      new Headers({ Cookie: freshOwner.cookie }),
      wsId,
      { bindings }
    );

    await suspendUserAtomic(db, { userId: racer.userId, reason: "suspend before write" });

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

describe("U02b — Workspaces, Invites (SEC20), Personal Isolation (SEC07), Removal & Concurrent Write (SEC08), CSRF (SEC26), HTTPS Secure Cookie", () => {
  it("runs complete Team tenancy, invites, owner transfer, removal + concurrent write, and CSRF/cache security matrix", async () => {
    const owner = await signInWithOtp({
      email: "team-owner@example.test",
      name: "Team Owner",
      ip: "203.0.113.90",
    });
    const kol = await signInWithOtp({
      email: "invited-kol@example.test",
      name: "Invited KOL",
      ip: "203.0.113.91",
    });
    const outsider = await signInWithOtp({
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
    const personalInviteRes = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${owner.personalWorkspaceId}/invites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { email: kol.email, role: "kol" },
      }),
      { params: Promise.resolve({ workspaceId: owner.personalWorkspaceId }) }
    );
    assert.equal(personalInviteRes.status, 403);

    const ownerRoleTamper = await workspaceInvitesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/invites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { email: kol.email, role: "owner" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(ownerRoleTamper.status, 422);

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
    assert.equal(inviteBody.invite.token, undefined);

    const kolEmails = await readLocalMockEmailsForRecipient(db, kol.email);
    const inviteEmail = kolEmails.find((e) => e.kind === "workspace_invite");
    assert.ok(inviteEmail);
    assert.ok(inviteEmail.url.startsWith(`${BASE_URL}/invites/accept?token=`));
    const rawInviteToken = extractTokenFromUrl(inviteEmail.url);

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

    // Revoked invite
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

    // Expired invite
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
    const expToken = extractTokenFromUrl(
      outsiderEmails2.filter((e) => e.kind === "workspace_invite").at(-1).url
    );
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

    // Concurrent accept -> strictly 1 success (200), 1 replay conflict (409)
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
    assert.deepEqual([acceptA.status, acceptB.status].sort((a, b) => a - b), [200, 409]);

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

    // SEC07: Personal workspace isolation
    const ownerTriesKolPersonal = await workspaceContextRoute.GET(
      makeRequest(`/api/v1/workspaces/${kol.personalWorkspaceId}/context`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: kol.personalWorkspaceId }) }
    );
    assert.equal(ownerTriesKolPersonal.status, 404);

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

    const promoteToManager = await workspaceMemberRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/members/${kol.userId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { role: "manager" },
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId, userId: kol.userId }) }
    );
    assert.equal(promoteToManager.status, 200);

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

    // 7) SEC08: Member removal -> immediate denial + concurrent guarded write 0 mutation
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

    const removedCtxRes = await workspaceContextRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWorkspaceId}/context`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWorkspaceId }) }
    );
    assert.equal(removedCtxRes.status, 404);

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
        authOtpSendRoute.POST(
          makeRequest("/api/v1/auth/otp/send", {
            method: "POST",
            origin: "https://evil.example",
            json: {
              email: "csrf-otp@example.test",
              turnstileToken: makeMockTurnstileToken(),
            },
          })
        ),
      () =>
        authGoogleRoute.POST(
          makeRequest("/api/v1/auth/google", {
            method: "POST",
            origin: "https://evil.example",
            json: { callbackURL: "/v1" },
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

  it("normalizes uppercase/mixed-case HTTPS:// runtime URLs and enforces Secure + HttpOnly cookies on OTP sign-in while rejecting HTTP:// outside local/test", async () => {
    for (const cpEnv of ["preview", "production", undefined]) {
      const badHttp = validateRuntimeBindings({
        DB: proxy.env.DB,
        FLAGS_KV: proxy.env.FLAGS_KV,
        MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
        BETTER_AUTH_SECRET: bindings.betterAuthSecret,
        BETTER_AUTH_URL: "HTTP://gridq-dev.costudio.live",
        CP_ENV: cpEnv,
      });
      assert.equal(badHttp.ok, false);
      if (!badHttp.ok) {
        assert.ok(badHttp.missing.includes("BETTER_AUTH_URL"));
      }
    }

    const validated = validateRuntimeBindings({
      DB: proxy.env.DB,
      FLAGS_KV: proxy.env.FLAGS_KV,
      MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
      BETTER_AUTH_SECRET: bindings.betterAuthSecret,
      BETTER_AUTH_URL: "HTTPS://gridq-dev.costudio.live/",
      TRUSTED_ORIGINS: "HtTpS://gridq-dev.apirach-n13.workers.dev/extra",
      CP_ENV: "preview",
    });
    assert.equal(validated.ok, true);
    if (!validated.ok) {
      throw new Error("Expected uppercase HTTPS bindings to validate");
    }
    assert.equal(validated.bindings.betterAuthUrl, "https://gridq-dev.costudio.live");
    assert.deepEqual(validated.bindings.trustedOrigins, [
      "https://gridq-dev.costudio.live",
      "https://gridq-dev.apirach-n13.workers.dev",
    ]);

    const userEmail = "https-case-otp@example.test";
    const mockAdapter = new LocalMockEmailAdapter({
      cpEnv: "local",
      allowLocalMockProviders: true,
      db,
    });

    const authConfigs = [
      { label: "validated-normalized", cfg: validated.bindings },
      {
        label: "direct-mixed-case-https",
        cfg: {
          ...validated.bindings,
          betterAuthUrl: "HtTpS://gridq-dev.costudio.live",
          trustedOrigins: ["HTTPS://gridq-dev.costudio.live"],
        },
      },
    ];

    for (const { label, cfg } of authConfigs) {
      const httpsAuth = createV1Auth(cfg, { emailAdapter: mockAdapter });

      const sendRes = await httpsAuth.handler(
        new Request("https://gridq-dev.costudio.live/api/auth/email-otp/send-verification-otp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://gridq-dev.costudio.live",
          },
          body: JSON.stringify({ email: userEmail, type: "sign-in" }),
        })
      );
      assert.equal(sendRes.status, 200, `HTTPS OTP send failed (${label})`);
      const otp = await readLatestOtpForEmail(userEmail);

      const signInRes = await httpsAuth.handler(
        new Request("https://gridq-dev.costudio.live/api/auth/sign-in/email-otp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://gridq-dev.costudio.live",
          },
          body: JSON.stringify({
            email: userEmail,
            otp,
            name: "HTTPS OTP User",
          }),
        })
      );
      assert.equal(signInRes.status, 200, `HTTPS OTP sign-in failed (${label})`);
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

describe("U02b — Minimal /v1/login Page (Sanitization, Fail-Closed Unavailable & Auth States)", () => {
  it("sanitizes next and error query params strictly and resolves unavailable, unauthenticated, and authenticated login states", async () => {
    // 1) next parameter sanitization: allow only single-slash /v1 relative paths
    const rejectedNextValues = [
      undefined,
      "",
      "   ",
      "//evil.example",
      "//evil.example/v1",
      "https://evil.example/v1/runtime-spike",
      "http://127.0.0.1:8787/v1",
      "/\\evil.example",
      "/v1\\evil",
      "/v1evil",
      "/th/planner",
      "/old",
      "/old/th/planner",
      "/login",
      "/v1/runtime-spike\nSet-Cookie: a=1",
      "javascript:alert(1)",
    ];
    for (const badNext of rejectedNextValues) {
      assert.equal(
        sanitizeV1LoginNext(badNext),
        DEFAULT_V1_LOGIN_NEXT,
        `Expected rejected next value ${JSON.stringify(badNext)} to fall back to ${DEFAULT_V1_LOGIN_NEXT}`
      );
    }

    assert.equal(sanitizeV1LoginNext("/"), "/");
    assert.equal(sanitizeV1LoginNext("/playground"), "/playground");
    assert.equal(sanitizeV1LoginNext("/th/w/ws-1/planner"), "/th/w/ws-1/planner");
    assert.equal(
      sanitizeV1LoginNext("/invites/accept?token=abc123"),
      "/invites/accept?token=abc123"
    );
    assert.equal(sanitizeV1LoginNext("/v1"), "/v1");
    assert.equal(sanitizeV1LoginNext("/v1/runtime-spike"), "/v1/runtime-spike");
    assert.equal(
      sanitizeV1LoginNext("/v1/invites/accept?token=abc123"),
      "/v1/invites/accept?token=abc123"
    );
    assert.equal(
      sanitizeV1LoginNext(["/invites/accept?token=first", "//evil.example"]),
      "/invites/accept?token=first"
    );

    // 2) error parameter allowlist sanitization (never echo untrusted text/HTML)
    assert.equal(sanitizeV1LoginError("turnstile_failed"), "TURNSTILE_FAILED");
    assert.equal(sanitizeV1LoginError("account_not_linked"), "ACCOUNT_NOT_LINKED");
    assert.equal(sanitizeV1LoginError("rate-limited"), "RATE_LIMITED");
    assert.equal(sanitizeV1LoginError("<script>alert(1)</script>"), null);
    assert.equal(sanitizeV1LoginError("arbitrary_untrusted_msg"), null);
    assert.equal(sanitizeV1LoginError(undefined), null);

    // 3) Missing runtime bindings -> fail closed unavailable state
    const unavailableState = await resolveV1LoginPageState({
      requestHeaders: new Headers(),
      bindingResult: {
        ok: false,
        code: "RUNTIME_BINDING_MISSING",
        missing: ["BETTER_AUTH_SECRET", "BETTER_AUTH_URL"],
      },
    });
    assert.deepEqual(unavailableState, {
      kind: "unavailable",
      code: "RUNTIME_BINDING_MISSING",
    });

    // 4) Unauthenticated state sanitizes next/error and exposes only non-secret config props
    const unauthState = await resolveV1LoginPageState({
      requestHeaders: new Headers(),
      rawNext: "//evil.example",
      rawError: "<script>alert(1)</script>",
      bindingResult: {
        ok: true,
        bindings: {
          ...bindings,
          turnstileSiteKey: "0x4AAAAAAHBCQ6eMI9XlSfuc",
        },
      },
    });
    assert.equal(unauthState.kind, "unauthenticated");
    if (unauthState.kind === "unauthenticated") {
      assert.equal(unauthState.turnstileSiteKey, "0x4AAAAAAHBCQ6eMI9XlSfuc");
      assert.equal(unauthState.isLocalMock, true);
      assert.equal(unauthState.googleEnabled, false);
      assert.equal(unauthState.initialError, null);
      assert.equal(unauthState.nextPath, "/");
      assert.equal("turnstileSecretKey" in unauthState, false);
      assert.equal("betterAuthSecret" in unauthState, false);
    }

    // 5) Authenticated active user resolves to authenticated state with email + sanitized nextPath
    const loginUser = await signInWithOtp({
      email: "login-page-state@example.test",
      name: "Login Page Tester",
      ip: "203.0.113.210",
    });
    const authState = await resolveV1LoginPageState({
      requestHeaders: new Headers({ Cookie: loginUser.cookie }),
      rawNext: "/v1/invites/accept?token=secret-preview-token",
      bindingResult: { ok: true, bindings },
    });
    assert.equal(authState.kind, "authenticated");
    if (authState.kind === "authenticated") {
      assert.equal(authState.email, loginUser.email);
      assert.equal(
        authState.nextPath,
        "/v1/invites/accept?token=secret-preview-token"
      );
    }
  });
});
