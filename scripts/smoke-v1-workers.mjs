import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import jpeg from "jpeg-js";

const REPO_ROOT = process.cwd();
const DEV_VARS_PATH = resolve(REPO_ROOT, ".dev.vars");
const SERVER_REF_MANIFEST_PATH = resolve(
  REPO_ROOT,
  ".next/server/server-reference-manifest.json"
);

let activeChild = null;
let createdDevVars = false;
let tempPersistDir = null;

function cleanupAll() {
  if (activeChild && !activeChild.killed) {
    try {
      process.kill(-activeChild.pid, "SIGTERM");
    } catch {
      try {
        activeChild.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    try {
      process.kill(-activeChild.pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  activeChild = null;
  if (createdDevVars) {
    try {
      rmSync(DEV_VARS_PATH, { force: true });
    } catch {
      // ignore
    }
    createdDevVars = false;
  }
  if (tempPersistDir) {
    try {
      rmSync(tempPersistDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    tempPersistDir = null;
  }
}

process.on("SIGINT", () => {
  cleanupAll();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanupAll();
  process.exit(143);
});

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Could not determine free port"));
        return;
      }
      const { port } = addr;
      server.close(() => resolvePort(port));
    });
    server.on("error", reject);
  });
}

function runWranglerSync(args) {
  const res = spawnSync("npx", ["wrangler", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      WRANGLER_HIDE_BANNER: "true",
      CI: "true",
    },
  });
  if (res.status !== 0) {
    throw new Error(
      `wrangler ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`
    );
  }
  return res.stdout;
}

async function startWorker(port, persistDir) {
  const logs = [];
  const child = spawn(
    "npx",
    [
      "wrangler",
      "dev",
      "--local",
      "--persist-to",
      persistDir,
      "--port",
      String(port),
      "--ip",
      "127.0.0.1",
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        WRANGLER_HIDE_BANNER: "true",
        CI: "true",
      },
    }
  );
  activeChild = child;

  child.stdout.on("data", (chunk) => logs.push(chunk.toString()));
  child.stderr.on("data", (chunk) => logs.push(chunk.toString()));

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `wrangler dev exited early with code ${child.exitCode}:\n${logs.join("")}`
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/v1/runtime-spike`, {
        redirect: "manual",
      });
      if (res.status >= 200 && res.status <= 599) {
        return { baseUrl, child, logs };
      }
    } catch {
      // Wait for workerd HTTP listener
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `Timed out waiting for local Worker on ${baseUrl}:\n${logs.join("")}`
  );
}

async function stopWorker(child) {
  if (!child) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // ignore
      }
      resolveStop();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
  });
  if (activeChild === child) {
    activeChild = null;
  }
}

function getRunRuntimeSpikeActionId() {
  assert.ok(
    existsSync(SERVER_REF_MANIFEST_PATH),
    "Missing .next/server/server-reference-manifest.json; run npm run cf:build first"
  );
  const manifest = JSON.parse(readFileSync(SERVER_REF_MANIFEST_PATH, "utf8"));
  for (const [id, entry] of Object.entries(manifest.node ?? {})) {
    if (entry.exportedName === "runRuntimeSpikeAction") {
      return id;
    }
  }
  throw new Error("Could not find runRuntimeSpikeAction in server-reference-manifest.json");
}

async function invokeSpikeServerAction(baseUrl, actionId, cookieHeader) {
  const form = new FormData();
  form.append("1_probe", "1");
  form.append("0", JSON.stringify([{ status: "idle" }, "$K1"]));

  const headers = {
    Accept: "text/x-component",
    "Next-Action": actionId,
    Origin: baseUrl,
  };
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }

  const res = await fetch(`${baseUrl}/v1/runtime-spike`, {
    method: "POST",
    headers,
    body: form,
    redirect: "manual",
  });
  const text = await res.text();
  return { status: res.status, text };
}

function extractCookieHeader(response) {
  const setCookies = response.headers.getSetCookie
    ? response.headers.getSetCookie()
    : [];
  assert.ok(setCookies.length > 0, "Expected Set-Cookie header from sign-in");
  return setCookies.map((c) => c.split(";")[0]).join("; ");
}

function queryLocalD1Json(persistDir, sql) {
  const rawOut = runWranglerSync([
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persistDir,
    "--json",
    "--command",
    sql,
  ]);
  const parsed = JSON.parse(rawOut);
  return parsed?.[0]?.results ?? [];
}

function readLatestMockEmail(persistDir, recipient, kind) {
  const rows = queryLocalD1Json(
    persistDir,
    `SELECT value FROM auth_verification WHERE identifier = 'v1:local-mock-email:${recipient}' ORDER BY createdAt ASC;`
  );
  const matches = rows
    .map((r) => {
      try {
        return JSON.parse(r.value);
      } catch {
        return null;
      }
    })
    .filter((e) => e && e.to === recipient && e.kind === kind);
  assert.ok(matches.length > 0, `Expected mock email (${kind}) for ${recipient}`);
  return matches[matches.length - 1];
}

async function otpSignInOnWorker(baseUrl, persistDir, email, name) {
  const sendStart = Date.now();
  const sendRes = await fetch(`${baseUrl}/api/v1/auth/otp/send`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
    },
    body: JSON.stringify({
      email,
      turnstileToken: `mock-turnstile-ok-${randomUUID()}`,
    }),
  });
  const sendMs = Date.now() - sendStart;
  assert.equal(sendRes.status, 200, `OTP send failed for ${email}: ${await sendRes.clone().text()}`);
  assert.equal(sendRes.headers.get("cache-control"), "private, no-store");
  const sendBody = await sendRes.json();
  assert.equal(sendBody.ok, true);
  assert.equal(sendBody.sent, true);
  assert.equal(sendBody.otp, undefined, "OTP must never be returned in HTTP response");

  const otpRecord = readLatestMockEmail(persistDir, email.trim().toLowerCase(), "otp");
  assert.match(otpRecord.otp, /^\d{6}$/);

  // Confirm stored OTP in D1 is hashed (never plaintext)
  const storedRows = queryLocalD1Json(
    persistDir,
    `SELECT value FROM auth_verification WHERE identifier = 'sign-in-otp-${email.trim().toLowerCase()}';`
  );
  assert.ok(storedRows.length >= 1, "Expected stored hashed OTP row in auth_verification");
  assert.equal(
    String(storedRows[0].value).includes(otpRecord.otp),
    false,
    "Stored OTP in D1 must be hashed, never plaintext"
  );

  const verifyStart = Date.now();
  const verifyRes = await fetch(`${baseUrl}/api/v1/auth/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
    },
    body: JSON.stringify({
      email,
      otp: otpRecord.otp,
      name,
    }),
  });
  const verifyMs = Date.now() - verifyStart;
  assert.equal(verifyRes.status, 200, `OTP verify failed for ${email}: ${await verifyRes.clone().text()}`);
  assert.equal(verifyRes.headers.get("cache-control"), "private, no-store");
  const cookie = extractCookieHeader(verifyRes);
  const verifyBody = await verifyRes.json();
  assert.equal(verifyBody.ok, true);
  assert.ok(verifyBody.domainUserId);
  assert.ok(verifyBody.personalWorkspaceId);
  assert.ok(verifyBody.user?.id);

  return {
    sendMs,
    verifyMs,
    cookie,
    authUserId: verifyBody.user.id,
    domainUserId: verifyBody.domainUserId,
    personalWorkspaceId: verifyBody.personalWorkspaceId,
  };
}

async function main() {
  assert.ok(
    existsSync(resolve(REPO_ROOT, ".open-next/worker.js")),
    "Missing .open-next/worker.js; run npm run cf:build first"
  );
  if (existsSync(DEV_VARS_PATH)) {
    throw new Error(
      "Refusing to overwrite existing .dev.vars; remove or back it up before running smoke test"
    );
  }

  const actionId = getRunRuntimeSpikeActionId();

  // Use an isolated temporary Wrangler persistence directory (never wipe repo .wrangler)
  tempPersistDir = mkdtempSync(join(tmpdir(), "cp-v1-smoke-"));
  console.log("=== Setup: Apply D1 migrations into isolated temp --persist-to state ===");
  runWranglerSync([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--local",
    "--persist-to",
    tempPersistDir,
    "-y",
  ]);

  // ---------------------------------------------------------------------------
  // Case (a): Missing binding / missing .dev.vars -> 503 RUNTIME_BINDING_MISSING
  // ---------------------------------------------------------------------------
  console.log("=== Case (a): Missing .dev.vars / bindings -> 503 RUNTIME_BINDING_MISSING ===");
  const portA = await getFreePort();
  const workerA = await startWorker(portA, tempPersistDir);
  try {
    const apiRes = await fetch(`${workerA.baseUrl}/api/v1/runtime-spike`);
    assert.equal(apiRes.status, 503);
    assert.equal(apiRes.headers.get("cache-control"), "private, no-store");
    const apiBody = await apiRes.json();
    assert.equal(apiBody.ok, false);
    assert.equal(apiBody.code, "RUNTIME_BINDING_MISSING");
    assert.ok(apiBody.missing.includes("BETTER_AUTH_SECRET"));
    assert.ok(apiBody.missing.includes("BETTER_AUTH_URL"));

    const authRes = await fetch(`${workerA.baseUrl}/api/auth/get-session`);
    assert.equal(authRes.status, 503);
    const authBody = await authRes.json();
    assert.equal(authBody.error, "RUNTIME_BINDING_MISSING");

    const ssrRes = await fetch(`${workerA.baseUrl}/v1/runtime-spike`);
    const ssrHtml = await ssrRes.text();
    assert.match(ssrHtml, /data-runtime-spike-state="denied"/);
    assert.match(ssrHtml, /data-runtime-spike-status="503"/);
    assert.match(ssrHtml, /data-runtime-spike-code="RUNTIME_BINDING_MISSING"/);

    const loginUnavailableRes = await fetch(`${workerA.baseUrl}/login`);
    assert.equal(loginUnavailableRes.status, 200);
    assert.equal(
      loginUnavailableRes.headers.get("cache-control"),
      "private, no-store"
    );
    assert.equal(loginUnavailableRes.headers.get("referrer-policy"), "no-referrer");
    const loginUnavailableHtml = await loginUnavailableRes.text();
    assert.match(loginUnavailableHtml, /data-v1-page="login"/);
    assert.match(loginUnavailableHtml, /data-v1-login-state="unavailable"/);
    assert.match(
      loginUnavailableHtml,
      /data-v1-login-code="RUNTIME_BINDING_MISSING"/
    );
    assert.doesNotMatch(loginUnavailableHtml, /data-v1-login-form=/);

    const legacyLoginRedirect = await fetch(`${workerA.baseUrl}/v1/login?next=/playground`, {
      redirect: "manual",
    });
    assert.equal(legacyLoginRedirect.status, 307);
    assert.equal(
      legacyLoginRedirect.headers.get("location"),
      "/login?next=%2Fplayground"
    );

    const actionMissing = await invokeSpikeServerAction(workerA.baseUrl, actionId, null);
    assert.equal(actionMissing.status, 200);
    assert.match(actionMissing.text, /"httpStatus":503/);
    assert.match(actionMissing.text, /"code":"RUNTIME_BINDING_MISSING"/);
    console.log("PASS Case (a): 503 RUNTIME_BINDING_MISSING verified on API, auth, SSR, and Server Action.");
  } finally {
    await stopWorker(workerA.child);
  }

  // ---------------------------------------------------------------------------
  // Cases (b)-(f): Worker with temporary .dev.vars (auto-cleaned on exit)
  // ---------------------------------------------------------------------------
  const portB = await getFreePort();
  const baseUrlB = `http://127.0.0.1:${portB}`;
  const ephemeralSecret = randomBytes(32).toString("hex");
  writeFileSync(
    DEV_VARS_PATH,
    `BETTER_AUTH_SECRET=${ephemeralSecret}\nBETTER_AUTH_URL=${baseUrlB}\nV1_ALLOW_LOCAL_MOCK_PROVIDERS=1\n`,
    { mode: 0o600 }
  );
  createdDevVars = true;

  const workerB = await startWorker(portB, tempPersistDir);
  try {
    // Case (b): No session -> 401 UNAUTHENTICATED + disabled password routes 410 + Google unconfigured 503
    console.log("=== Case (b): Unauthenticated -> 401 + Password Auth Disabled -> 410 + Google Unconfigured -> 503 ===");
    const unauthGet = await fetch(`${baseUrlB}/api/v1/runtime-spike`);
    assert.equal(unauthGet.status, 401);
    assert.equal(unauthGet.headers.get("cache-control"), "private, no-store");
    assert.equal((await unauthGet.json()).code, "UNAUTHENTICATED");

    const unauthPost = await fetch(`${baseUrlB}/api/v1/runtime-spike`, { method: "POST" });
    assert.equal(unauthPost.status, 401);
    assert.equal((await unauthPost.json()).code, "UNAUTHENTICATED");

    const unauthSsr = await fetch(`${baseUrlB}/v1/runtime-spike`);
    const unauthHtml = await unauthSsr.text();
    assert.match(unauthHtml, /data-runtime-spike-state="denied"/);
    assert.match(unauthHtml, /data-runtime-spike-status="401"/);
    assert.match(unauthHtml, /data-runtime-spike-code="UNAUTHENTICATED"/);

    const rootUnauthRes = await fetch(`${baseUrlB}/`, { redirect: "manual" });
    assert.equal(rootUnauthRes.status, 307);
    assert.ok(
      (rootUnauthRes.headers.get("location") ?? "").startsWith("/login?next="),
      `Expected / to redirect 307 to /login, got ${rootUnauthRes.headers.get("location")}`
    );
    assert.equal(rootUnauthRes.headers.get("cache-control"), "private, no-store");
    assert.equal(rootUnauthRes.headers.get("referrer-policy"), "no-referrer");

    const loginUnauthRes = await fetch(
      `${baseUrlB}/login?next=//evil.example&error=%3Cscript%3Ealert(1)%3C/script%3E`
    );
    assert.equal(loginUnauthRes.status, 200);
    assert.equal(
      loginUnauthRes.headers.get("cache-control"),
      "private, no-store"
    );
    assert.equal(loginUnauthRes.headers.get("referrer-policy"), "no-referrer");
    const loginUnauthHtml = await loginUnauthRes.text();
    assert.match(loginUnauthHtml, /data-v1-page="login"/);
    assert.match(loginUnauthHtml, /data-v1-login-state="unauthenticated"/);
    assert.doesNotMatch(loginUnauthHtml, /<script>alert\(1\)<\/script>/i);
    assert.doesNotMatch(loginUnauthHtml, /data-v1-google-state="disabled"/);

    const unauthAction = await invokeSpikeServerAction(baseUrlB, actionId, null);
    assert.equal(unauthAction.status, 200);
    assert.match(unauthAction.text, /"httpStatus":401/);
    assert.match(unauthAction.text, /"code":"UNAUTHENTICATED"/);

    for (const disabledPath of ["/api/auth/sign-up/email", "/api/auth/sign-in/email"]) {
      const disabledRes = await fetch(`${baseUrlB}${disabledPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrlB },
        body: JSON.stringify({ email: "disabled@example.test", password: "Password!2026" }),
      });
      assert.equal(disabledRes.status, 410, `Expected 410 on ${disabledPath}`);
      assert.equal(disabledRes.headers.get("cache-control"), "private, no-store");
      assert.equal((await disabledRes.json()).code, "PASSWORD_AUTH_DISABLED");
    }

    const unconfiguredGoogle = await fetch(`${baseUrlB}/api/v1/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrlB },
      body: JSON.stringify({ callbackURL: "/" }),
    });
    assert.equal(unconfiguredGoogle.status, 503);
    assert.equal(unconfiguredGoogle.headers.get("cache-control"), "private, no-store");
    assert.equal((await unconfiguredGoogle.json()).code, "PROVIDER_NOT_CONFIGURED");
    console.log("PASS Case (b): 401 UNAUTHENTICATED, 410 PASSWORD_AUTH_DISABLED, and 503 PROVIDER_NOT_CONFIGURED verified.");

    // Case (c): Turnstile-guarded Email OTP (hashed SHA-256, zero scrypt) + EMAIL_UNVERIFIED guard
    console.log("=== Case (c): Turnstile-guarded 6-digit Email OTP (hashed) + EMAIL_UNVERIFIED guard ===");
    const testEmail = "gridq-smoke@example.test";
    const bypassRes = await fetch(`${baseUrlB}/api/v1/auth/otp/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrlB },
      body: JSON.stringify({ email: "turnstile-bypass@example.test" }),
    });
    assert.equal(bypassRes.status, 403);
    assert.equal((await bypassRes.json()).code, "TURNSTILE_FAILED");

    const signedIn = await otpSignInOnWorker(
      baseUrlB,
      tempPersistDir,
      testEmail,
      "gridQ Smoke Tester"
    );
    const { cookie: sessionCookie, authUserId, domainUserId } = signedIn;
    console.log(
      `  Passwordless Email OTP (hashed SHA-256 + D1) succeeded: send=${signedIn.sendMs}ms, verify=${signedIn.verifyMs}ms.`
    );

    // Flip emailVerified to 0 temporarily to confirm fail-closed 403 EMAIL_UNVERIFIED on active session
    runWranglerSync([
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      tempPersistDir,
      "--command",
      `UPDATE auth_user SET emailVerified = 0 WHERE id = '${authUserId}';`,
    ]);
    const unverifiedApi = await fetch(`${baseUrlB}/api/v1/runtime-spike`, {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(unverifiedApi.status, 403);
    assert.equal((await unverifiedApi.json()).code, "EMAIL_UNVERIFIED");

    const unverifiedSsr = await fetch(`${baseUrlB}/v1/runtime-spike`, {
      headers: { Cookie: sessionCookie },
    });
    const unverifiedHtml = await unverifiedSsr.text();
    assert.match(unverifiedHtml, /data-runtime-spike-status="403"/);
    assert.match(unverifiedHtml, /data-runtime-spike-code="EMAIL_UNVERIFIED"/);

    // Restore emailVerified = 1
    runWranglerSync([
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      tempPersistDir,
      "--command",
      `UPDATE auth_user SET emailVerified = 1 WHERE id = '${authUserId}';`,
    ]);
    console.log("PASS Case (c): Turnstile-guarded Email OTP sign-in and 403 EMAIL_UNVERIFIED guard verified.");

    // Case (d): Verified user -> 200 SSR, GET/POST API (D1 batch + KV + R2), Server Action
    console.log("=== Case (d): Verified user -> 200 SSR, GET/POST API (D1/KV/R2), Server Action ===");
    const verifiedGet = await fetch(`${baseUrlB}/api/v1/runtime-spike`, {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(verifiedGet.status, 200);
    assert.equal(verifiedGet.headers.get("cache-control"), "private, no-store");
    const verifiedGetBody = await verifiedGet.json();
    assert.equal(verifiedGetBody.ok, true);
    assert.equal(verifiedGetBody.identity.issuer, "better-auth");
    assert.equal(verifiedGetBody.identity.subject, authUserId);
    assert.equal(verifiedGetBody.identity.domainUserId, domainUserId);
    assert.equal(verifiedGetBody.identity.emailVerified, true);

    const verifiedPost = await fetch(`${baseUrlB}/api/v1/runtime-spike`, {
      method: "POST",
      headers: { Cookie: sessionCookie },
    });
    assert.equal(verifiedPost.status, 200);
    const verifiedPostBody = await verifiedPost.json();
    assert.equal(verifiedPostBody.ok, true);
    assert.equal(verifiedPostBody.probe.d1Ok, true);
    assert.equal(verifiedPostBody.probe.kvOk, true);
    assert.equal(verifiedPostBody.probe.r2Ok, true);
    assert.deepEqual(verifiedPostBody.probe.d1Tables, [
      "auth_account",
      "auth_session",
      "auth_user",
      "auth_verification",
      "users",
    ]);

    const verifiedSsr = await fetch(`${baseUrlB}/v1/runtime-spike`, {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(verifiedSsr.status, 200);
    const verifiedHtml = await verifiedSsr.text();
    assert.match(verifiedHtml, /data-runtime-spike-state="verified"/);
    assert.match(verifiedHtml, new RegExp(testEmail));

    const loginAuthNext = "/invites/accept?token=secret-preview-token";
    const loginAuthRes = await fetch(
      `${baseUrlB}/login?next=${encodeURIComponent(loginAuthNext)}`,
      {
        headers: { Cookie: sessionCookie },
      }
    );
    assert.equal(loginAuthRes.status, 200);
    assert.equal(
      loginAuthRes.headers.get("cache-control"),
      "private, no-store"
    );
    assert.equal(loginAuthRes.headers.get("referrer-policy"), "no-referrer");
    const loginAuthHtml = await loginAuthRes.text();
    assert.match(loginAuthHtml, /data-v1-page="login"/);
    assert.match(loginAuthHtml, /data-v1-login-state="authenticated"/);
    assert.match(loginAuthHtml, new RegExp(testEmail));
    const continueLinkMatch = loginAuthHtml.match(
      /<a\b[^>]*href="\/invites\/accept\?token=secret-preview-token"[^>]*>([\s\S]*?)<\/a>/
    );
    assert.ok(
      continueLinkMatch,
      "Expected Continue link to preserve href=/invites/accept?token=secret-preview-token"
    );
    const continueLinkText = continueLinkMatch[1]
      .replace(/<[^>]+>/g, "")
      .trim();
    assert.equal(
      continueLinkText,
      "ดำเนินการต่อ",
      `Expected Continue link label to be strictly 'ดำเนินการต่อ', got ${JSON.stringify(continueLinkText)}`
    );
    assert.equal(
      continueLinkText.includes("secret-preview-token"),
      false,
      "Continue link visible text must not expose raw invite tokens"
    );

    const verifiedAction = await invokeSpikeServerAction(
      baseUrlB,
      actionId,
      sessionCookie
    );
    assert.equal(verifiedAction.status, 200);
    assert.match(verifiedAction.text, /"httpStatus":200/);
    assert.match(verifiedAction.text, /"d1Ok":true/);
    assert.match(verifiedAction.text, /"kvOk":true/);
    assert.match(verifiedAction.text, /"r2Ok":true/);
    console.log("PASS Case (d): Verified SSR, GET/POST API (D1 batch + KV + R2), and Server Action all returned 200 OK.");

    // Case (e): Suspended user in `users` table -> 403 USER_SUSPENDED
    // Note: first verified OTP sign-in already auto-provisioned the `users` row,
    // so suspend via UPDATE (not duplicate INSERT).
    console.log("=== Case (e): Suspended user in users table -> 403 USER_SUSPENDED ===");
    runWranglerSync([
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      tempPersistDir,
      "--command",
      `UPDATE users SET state = 'suspended', session_epoch = session_epoch + 1 WHERE id = '${domainUserId}';`,
    ]);

    const suspendedApi = await fetch(`${baseUrlB}/api/v1/runtime-spike`, {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(suspendedApi.status, 403);
    assert.equal((await suspendedApi.json()).code, "USER_SUSPENDED");

    const suspendedSsr = await fetch(`${baseUrlB}/v1/runtime-spike`, {
      headers: { Cookie: sessionCookie },
    });
    const suspendedHtml = await suspendedSsr.text();
    assert.match(suspendedHtml, /data-runtime-spike-status="403"/);
    assert.match(suspendedHtml, /data-runtime-spike-code="USER_SUSPENDED"/);

    const suspendedAction = await invokeSpikeServerAction(
      baseUrlB,
      actionId,
      sessionCookie
    );
    assert.equal(suspendedAction.status, 200);
    assert.match(suspendedAction.text, /"httpStatus":403/);
    assert.match(suspendedAction.text, /"code":"USER_SUSPENDED"/);

    // Re-activate user and verify domainUserId resolves cleanly
    runWranglerSync([
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      tempPersistDir,
      "--command",
      `UPDATE users SET state = 'active' WHERE id = '${domainUserId}';`,
    ]);
    const activeApi = await fetch(`${baseUrlB}/api/v1/runtime-spike`, {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(activeApi.status, 200);
    const activeBody = await activeApi.json();
    assert.equal(activeBody.identity.domainUserId, domainUserId);
    console.log("PASS Case (e): Suspended user blocked (403 USER_SUSPENDED) across API, SSR, and Server Action; active user resolved.");

    // Case (f): Workspace invite landing page on wrangler dev (scanner-safe GET 200 + POST accept)
    console.log("=== Case (f): Invite landing page on local wrangler dev (scanner-safe GET 200 + POST flow) ===");
    const ownerEmail = "smoke-owner@example.test";
    const inviteeEmail = "smoke-invitee@example.test";

    const ownerSession = await otpSignInOnWorker(
      baseUrlB,
      tempPersistDir,
      ownerEmail,
      "Smoke Owner"
    );
    const inviteeSession = await otpSignInOnWorker(
      baseUrlB,
      tempPersistDir,
      inviteeEmail,
      "Smoke Invitee"
    );

    const createTeamRes = await fetch(`${baseUrlB}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: ownerSession.cookie,
      },
      body: JSON.stringify({ name: "gridQ Smoke Team" }),
    });
    assert.equal(createTeamRes.status, 201);
    const smokeTeamId = (await createTeamRes.json()).workspace.id;

    const createInviteRes = await fetch(
      `${baseUrlB}/api/v1/workspaces/${smokeTeamId}/invites`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: baseUrlB,
          Cookie: ownerSession.cookie,
        },
        body: JSON.stringify({ email: inviteeEmail, role: "kol" }),
      }
    );
    assert.equal(createInviteRes.status, 201);

    const inviteEmail = readLatestMockEmail(
      tempPersistDir,
      inviteeEmail,
      "workspace_invite"
    );
    assert.ok(
      inviteEmail.url.startsWith(`${baseUrlB}/invites/accept?token=`),
      `Unexpected invite URL: ${inviteEmail.url}`
    );
    const inviteToken = new URL(inviteEmail.url).searchParams.get("token");
    assert.ok(inviteToken);

    const getInvitePage = await fetch(inviteEmail.url, {
      headers: { Cookie: inviteeSession.cookie },
    });
    assert.equal(getInvitePage.status, 200, "GET invite email URL must return 200");
    assert.equal(
      getInvitePage.headers.get("cache-control"),
      "private, no-store",
      "Invite page must return Cache-Control: private, no-store"
    );
    const inviteHtml = await getInvitePage.text();
    assert.match(inviteHtml, /data-v1-page="accept-invite"/);
    assert.match(inviteHtml, /data-v1-has-token="true"/);

    // Scanner-safe guarantee: GET did NOT accept the invite (context still 404)
    const preAcceptCtx = await fetch(
      `${baseUrlB}/api/v1/workspaces/${smokeTeamId}/context`,
      { headers: { Cookie: inviteeSession.cookie } }
    );
    assert.equal(preAcceptCtx.status, 404);

    // POST /api/v1/invites/accept finishes the flow
    const postAccept = await fetch(`${baseUrlB}/api/v1/invites/accept`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: inviteeSession.cookie,
      },
      body: JSON.stringify({ token: inviteToken }),
    });
    assert.equal(postAccept.status, 200);
    assert.equal((await postAccept.json()).workspaceId, smokeTeamId);

    const postAcceptCtx = await fetch(
      `${baseUrlB}/api/v1/workspaces/${smokeTeamId}/context`,
      { headers: { Cookie: inviteeSession.cookie } }
    );
    assert.equal(postAcceptCtx.status, 200);
    assert.equal((await postAcceptCtx.json()).role, "kol");
    console.log("PASS Case (f): Invite App Router page returned 200 (scanner-safe) and completed POST flow.");

    // Case (g): U04 Real workerd Image Processing (EXIF JPEG 2400x1200 -> WebP 2048x1024 + WebP->WebP + Private R2 Signed URLs)
    console.log("=== Case (g): U04 Real workerd Image Processing (EXIF strip + <=2048px WebP + Private R2) ===");
    const createItemRes = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/items`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: ownerSession.cookie,
      },
      body: JSON.stringify({ name: "Smoke Camera Lens", brand: "Sony", status: "available" }),
    });
    assert.equal(createItemRes.status, 201, `Create item failed: ${await createItemRes.clone().text()}`);
    assert.equal(createItemRes.headers.get("cache-control"), "private, no-store");
    assert.equal(createItemRes.headers.get("referrer-policy"), "no-referrer");
    const smokeItem = (await createItemRes.json()).item;
    assert.match(smokeItem.code, /^IT\d{4,}$/);

    // Construct a real 2400x1200 JPEG with embedded EXIF APP1 secret marker
    const w = 2400;
    const h = 1200;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * w + x) * 4;
        rgba[idx] = (x * 255) / w;
        rgba[idx + 1] = (y * 255) / h;
        rgba[idx + 2] = 160;
        rgba[idx + 3] = 255;
      }
    }
    const rawJpg = jpeg.encode({ data: rgba, width: w, height: h }, 70).data;
    const exifPayload = Buffer.from("Exif\0\0MM\0*\0\0\0\x08SECRET_EXIF_SMOKE_GPS_BANGKOK", "binary");
    const app1Len = exifPayload.length + 2;
    const app1Header = Buffer.from([0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff]);
    const exifJpegBytes = Buffer.concat([rawJpg.subarray(0, 2), app1Header, exifPayload, rawJpg.subarray(2)]);
    assert.equal(exifJpegBytes.includes(Buffer.from("SECRET_EXIF_SMOKE_GPS")), true);

    // 1) Initiate upload-url (atomic quota reserve + signed PUT <= 120s)
    const initUpRes = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/files/upload-url`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: ownerSession.cookie,
      },
      body: JSON.stringify({
        purpose: "item_image",
        targetId: smokeItem.id,
        originalName: "lens-exif.jpg",
        declaredMime: "image/jpeg",
        sizeBytes: exifJpegBytes.byteLength,
      }),
    });
    assert.equal(initUpRes.status, 201, `upload-url failed: ${await initUpRes.clone().text()}`);
    const initUp = await initUpRes.json();
    assert.ok(initUp.uploadUrl.includes("/api/v1/files/upload/"));

    // 2) Signed PUT to quarantine
    const putRes = await fetch(initUp.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg" },
      body: exifJpegBytes,
    });
    assert.equal(putRes.status, 200, `signed PUT failed: ${await putRes.clone().text()}`);

    // 3) Finalize on workerd: real JPEG decode -> EXIF strip -> resize <= 2048px -> WebP WASM encode
    const finStart = Date.now();
    const finRes = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/files/${initUp.file.id}/finalize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: ownerSession.cookie,
      },
      body: JSON.stringify({ targetId: smokeItem.id, attachToTarget: true }),
    });
    const finMs = Date.now() - finStart;
    assert.equal(finRes.status, 200, `finalize on workerd failed: ${await finRes.clone().text()}`);
    const finBody = await finRes.json();
    assert.equal(finBody.file.state, "ready");
    assert.equal(finBody.file.mime, "image/webp");
    assert.equal(finBody.dimensions.originalWidth, 2400);
    assert.equal(finBody.dimensions.originalHeight, 1200);
    assert.equal(finBody.dimensions.width, 2048);
    assert.equal(finBody.dimensions.height, 1024);

    // 4) Request signed GET (<= 60s) and verify WebP bytes + EXIF stripped + private headers
    const dlUrlRes = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/files/${initUp.file.id}/download-url`, {
      headers: { Cookie: ownerSession.cookie },
    });
    assert.equal(dlUrlRes.status, 200);
    const dlUrlBody = await dlUrlRes.json();

    // Unassigned KOL denied download-url (404)
    const kolDeniedDl = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/files/${initUp.file.id}/download-url`, {
      headers: { Cookie: inviteeSession.cookie },
    });
    assert.equal(kolDeniedDl.status, 404);

    // Anonymous tampered download URL denied (401)
    const tamperedDl = await fetch(`${dlUrlBody.url}tampered`);
    assert.equal(tamperedDl.status, 401);

    const dlRes = await fetch(dlUrlBody.url);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("content-type"), "image/webp");
    assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(dlRes.headers.get("cache-control"), "private, no-store");
    assert.equal(dlRes.headers.get("referrer-policy"), "no-referrer");
    const webpBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(webpBuf.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(webpBuf.subarray(8, 12).toString("ascii"), "WEBP");
    assert.equal(webpBuf.includes(Buffer.from("SECRET_EXIF_SMOKE_GPS")), false, "EXIF must be stripped on workerd");
    assert.equal(webpBuf.includes(Buffer.from("EXIF")), false, "No EXIF chunk allowed in output WebP");

    // 5) Re-upload the WebP bytes back to workerd to verify WebP WASM decoder runs on workerd too
    const initWebpRes = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/files/upload-url`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: ownerSession.cookie,
      },
      body: JSON.stringify({
        purpose: "item_image",
        targetId: smokeItem.id,
        originalName: "reupload.webp",
        declaredMime: "image/webp",
        sizeBytes: webpBuf.byteLength,
      }),
    });
    assert.equal(initWebpRes.status, 201);
    const initWebp = await initWebpRes.json();
    const putWebpRes = await fetch(initWebp.uploadUrl, { method: "PUT", body: webpBuf });
    assert.equal(putWebpRes.status, 200);
    const finWebpRes = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/files/${initWebp.file.id}/finalize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: ownerSession.cookie,
      },
      body: JSON.stringify({ targetId: smokeItem.id }),
    });
    assert.equal(finWebpRes.status, 200, `WebP->WebP finalize on workerd failed: ${await finWebpRes.clone().text()}`);
    const finWebpBody = await finWebpRes.json();
    assert.equal(finWebpBody.dimensions.width, 2048);
    assert.equal(finWebpBody.dimensions.height, 1024);

    // 6) Forged SVG claiming image/jpeg rejected (422)
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const initSvgRes = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/files/upload-url`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: ownerSession.cookie,
      },
      body: JSON.stringify({
        purpose: "item_image",
        targetId: smokeItem.id,
        originalName: "fake.jpg",
        declaredMime: "image/jpeg",
        sizeBytes: svgBytes.byteLength,
      }),
    });
    assert.equal(initSvgRes.status, 201);
    const initSvg = await initSvgRes.json();
    assert.equal((await fetch(initSvg.uploadUrl, { method: "PUT", body: svgBytes })).status, 200);
    const finSvgRes = await fetch(`${baseUrlB}/api/v1/workspaces/${smokeTeamId}/files/${initSvg.file.id}/finalize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
        Cookie: ownerSession.cookie,
      },
      body: JSON.stringify({ targetId: smokeItem.id }),
    });
    assert.equal(finSvgRes.status, 422);
    console.log(`PASS Case (g): workerd real image pipeline verified (${finMs}ms, 2400x1200 EXIF JPEG -> 2048x1024 WebP ${webpBuf.byteLength}B, WebP->WebP ok, EXIF stripped, forged SVG 422, KOL/tampered denied).`);

    // Case (h): U04 UI routes (/jobs, /items) auth redirect + private headers + SSR render
    console.log("=== Case (h): U04 /jobs and /items SSR + unauthenticated 307 redirect ===");
    for (const section of ["jobs", "items"]) {
      const unauthPage = await fetch(
        `${baseUrlB}/th/w/${smokeTeamId}/${section}`,
        { redirect: "manual" }
      );
      assert.equal(
        unauthPage.status,
        307,
        `Unauthenticated /${section} must redirect 307 to /login`
      );
      const loc = unauthPage.headers.get("location") ?? "";
      assert.ok(
        loc.includes("/login"),
        `Expected /login redirect on /${section}, got ${loc}`
      );
      assert.equal(unauthPage.headers.get("cache-control"), "private, no-store");
      assert.equal(unauthPage.headers.get("referrer-policy"), "no-referrer");

      const authPage = await fetch(
        `${baseUrlB}/th/w/${smokeTeamId}/${section}`,
        { headers: { Cookie: ownerSession.cookie }, redirect: "manual" }
      );
      assert.equal(authPage.status, 200, `Authenticated /${section} must return 200`);
      assert.equal(authPage.headers.get("cache-control"), "private, no-store");
      assert.equal(authPage.headers.get("referrer-policy"), "no-referrer");
      const html = await authPage.text();
      assert.match(
        html,
        new RegExp(`data-v1-${section}-workspace="true"`),
        `Expected ${section} workspace marker in SSR HTML`
      );
    }
    console.log("PASS Case (h): /jobs and /items verified (unauth 307 + auth 200 SSR + private headers).");

    // Case (i): U05 API routes unauthenticated 401 + security headers + authenticated dashboard/expenses/finances smoke
    console.log("=== Case (i): U05 API routes (unauth 401 + auth 200 + private headers) ===");
    for (const apiPath of [
      `/api/v1/workspaces/${smokeTeamId}/approval-slots`,
      `/api/v1/workspaces/${smokeTeamId}/expenses`,
      `/api/v1/workspaces/${smokeTeamId}/finances`,
      `/api/v1/workspaces/${smokeTeamId}/dashboard`,
    ]) {
      const unauthRes = await fetch(`${baseUrlB}${apiPath}`, {
        redirect: "manual",
      });
      assert.equal(
        unauthRes.status,
        401,
        `Unauthenticated GET ${apiPath} must return 401`
      );
      assert.equal(unauthRes.headers.get("cache-control"), "private, no-store");
      assert.equal(unauthRes.headers.get("referrer-policy"), "no-referrer");
      assert.equal(unauthRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal((await unauthRes.json()).code, "UNAUTHENTICATED");

      const authRes = await fetch(`${baseUrlB}${apiPath}`, {
        headers: { Cookie: ownerSession.cookie },
        redirect: "manual",
      });
      assert.equal(
        authRes.status,
        200,
        `Authenticated owner GET ${apiPath} must return 200`
      );
      assert.equal(authRes.headers.get("cache-control"), "private, no-store");
      assert.equal(authRes.headers.get("referrer-policy"), "no-referrer");
      assert.equal(authRes.headers.get("x-content-type-options"), "nosniff");
    }

    // KOL denied expenses & finances (403), gets role-safe dashboard (no financials key)
    const kolExp = await fetch(
      `${baseUrlB}/api/v1/workspaces/${smokeTeamId}/expenses`,
      { headers: { Cookie: inviteeSession.cookie } }
    );
    assert.equal(kolExp.status, 403);
    const kolFin = await fetch(
      `${baseUrlB}/api/v1/workspaces/${smokeTeamId}/finances`,
      { headers: { Cookie: inviteeSession.cookie } }
    );
    assert.equal(kolFin.status, 403);
    const kolDash = await fetch(
      `${baseUrlB}/api/v1/workspaces/${smokeTeamId}/dashboard`,
      { headers: { Cookie: inviteeSession.cookie } }
    );
    assert.equal(kolDash.status, 200);
    const kolDashBody = await kolDash.json();
    assert.equal("financials" in kolDashBody.dashboard, false);
    assert.ok(kolDashBody.dashboard.myAgreedFee);
    console.log("PASS Case (i): U05 API routes verified on local workerd (unauth 401, owner 200, KOL 403/redacted).");

    // Case (j): U05 SSR pages (/expenses, /finance, /summary) unauth 307 + owner 200 + KOL restricted SSR
    console.log("=== Case (j): U05 SSR routes (/expenses, /finance, /summary) ===");
    const u05PageMarkers = [
      { section: "expenses", marker: 'data-v1-expenses-workspace="true"' },
      { section: "finance", marker: 'data-v1-finance-workspace="true"' },
      { section: "summary", marker: 'data-v1-summary-dashboard="true"' },
    ];
    for (const { section, marker } of u05PageMarkers) {
      const unauthPage = await fetch(
        `${baseUrlB}/th/w/${smokeTeamId}/${section}`,
        { redirect: "manual" }
      );
      assert.equal(
        unauthPage.status,
        307,
        `Unauthenticated /${section} must redirect 307 to /login`
      );
      assert.ok(
        (unauthPage.headers.get("location") ?? "").includes("/login"),
        `Expected /login redirect on /${section}`
      );
      assert.equal(unauthPage.headers.get("cache-control"), "private, no-store");
      assert.equal(unauthPage.headers.get("referrer-policy"), "no-referrer");

      const ownerPage = await fetch(
        `${baseUrlB}/th/w/${smokeTeamId}/${section}`,
        { headers: { Cookie: ownerSession.cookie }, redirect: "manual" }
      );
      assert.equal(ownerPage.status, 200, `Owner /${section} must return 200`);
      assert.equal(ownerPage.headers.get("cache-control"), "private, no-store");
      assert.equal(ownerPage.headers.get("referrer-policy"), "no-referrer");
      const ownerHtml = await ownerPage.text();
      assert.ok(
        ownerHtml.includes(marker),
        `Expected ${marker} in owner SSR HTML for /${section}`
      );
    }

    // KOL direct URL access to /expenses and /finance -> restricted notice, zero financial workspace HTML
    for (const section of ["expenses", "finance"]) {
      const kolPage = await fetch(
        `${baseUrlB}/th/w/${smokeTeamId}/${section}`,
        { headers: { Cookie: inviteeSession.cookie }, redirect: "manual" }
      );
      assert.equal(kolPage.status, 200);
      const kolHtml = await kolPage.text();
      assert.ok(
        kolHtml.includes('data-v1-restricted="true"'),
        `KOL /${section} must render restricted notice`
      );
      assert.equal(
        kolHtml.includes(`data-v1-${section}-workspace="true"`),
        false,
        `KOL /${section} must not render financial workspace`
      );
    }

    // KOL /summary renders My agreed fee + exact disclaimer and no received/outstanding KPI
    const kolSummaryRes = await fetch(
      `${baseUrlB}/th/w/${smokeTeamId}/summary`,
      { headers: { Cookie: inviteeSession.cookie }, redirect: "manual" }
    );
    assert.equal(kolSummaryRes.status, 200);
    const kolSummaryHtml = await kolSummaryRes.text();
    assert.ok(
      kolSummaryHtml.includes('data-v1-kpi="my-agreed-fee"'),
      "KOL summary must render my-agreed-fee KPI"
    );
    assert.ok(
      kolSummaryHtml.includes("ค่าตัวที่ตกลง ไม่ใช่ยอดรับเงินจริง"),
      "KOL summary must include mandatory agreed-fee disclaimer"
    );
    assert.equal(
      kolSummaryHtml.includes('data-v1-kpi="received"'),
      false,
      "KOL summary must not render received KPI"
    );
    assert.equal(
      kolSummaryHtml.includes('data-v1-kpi="outstanding"'),
      false,
      "KOL summary must not render outstanding KPI"
    );
    console.log("PASS Case (j): U05 SSR pages verified (unauth 307, owner 200, KOL restricted & summary disclaimer).");

    // Case (k): T-032 Disabled U05 modules return real HTTP 404 on direct SSR URLs
    console.log("=== Case (k): T-032 Disabled U05 modules return real HTTP 404 on SSR ===");
    runWranglerSync([
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      tempPersistDir,
      "--command",
      `UPDATE workspace_modules SET enabled = 0 WHERE workspace_id = '${smokeTeamId}' AND module_key IN ('expenses', 'finance', 'summary');`,
    ]);
    for (const section of ["expenses", "finance", "summary"]) {
      const disabledSsrRes = await fetch(
        `${baseUrlB}/th/w/${smokeTeamId}/${section}`,
        { headers: { Cookie: ownerSession.cookie }, redirect: "manual" }
      );
      assert.equal(
        disabledSsrRes.status,
        404,
        `Disabled module /${section} SSR must return HTTP 404, got ${disabledSsrRes.status}`
      );
      const disabledCc = disabledSsrRes.headers.get("cache-control") ?? "";
      assert.ok(
        disabledCc.includes("private") && disabledCc.includes("no-store"),
        `Disabled module /${section} 404 must include private and no-store, got ${disabledCc}`
      );
      assert.equal(
        disabledSsrRes.headers.get("referrer-policy"),
        "no-referrer"
      );
      const disabledHtml = await disabledSsrRes.text();
      assert.ok(
        disabledHtml.includes('name="robots" content="noindex"') ||
          disabledHtml.includes('data-v1-not-found="true"'),
        `Disabled module /${section} 404 response must include noindex/not-found markup`
      );
      assert.equal(
        disabledHtml.includes(`data-v1-${section}-workspace="true"`),
        false,
        `Disabled module /${section} must not leak workspace HTML`
      );
      assert.equal(
        disabledHtml.includes('data-v1-summary-dashboard="true"'),
        false,
        `Disabled module /${section} must not leak summary dashboard HTML`
      );
    }
    runWranglerSync([
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      tempPersistDir,
      "--command",
      `UPDATE workspace_modules SET enabled = 1 WHERE workspace_id = '${smokeTeamId}' AND module_key IN ('expenses', 'finance', 'summary');`,
    ]);
    console.log("PASS Case (k): Disabled /expenses, /finance, /summary SSR routes all returned real HTTP 404.");

    // Case (l): Legacy /v1/* 307 redirects + unauth deep-link preservation + /old v0 isolation
    const legacyChecks = [
      { from: "/v1", to: "/" },
      { from: "/v1?foo=1&foo=2", to: "/?foo=1&foo=2" },
      { from: "/v1/playground", to: "/playground" },
      { from: "/v1/playground?mode=dark", to: "/playground?mode=dark" },
      { from: "/v1/th?src=ref", to: "/th?src=ref" },
      { from: "/v1/login?next=%2F&extra=1", to: "/login?next=%2F&extra=1" },
      {
        from: "/v1/invites/accept?token=tok123&src=email",
        to: "/invites/accept?token=tok123&src=email",
      },
      {
        from: `/v1/th/w/${smokeTeamId}/finance?tab=documents`,
        to: `/th/w/${smokeTeamId}/finance?tab=documents`,
      },
    ];
    for (const { from, to } of legacyChecks) {
      const r = await fetch(`${baseUrlB}${from}`, { redirect: "manual" });
      assert.equal(r.status, 307, `Expected 307 on legacy ${from}, got ${r.status}`);
      assert.equal(r.headers.get("location"), to, `Expected ${from} -> ${to}`);
    }

    // Unauthenticated workspace deep-link must preserve both section and query string on HTTP 307
    const unauthFinanceDeepLink = await fetch(
      `${baseUrlB}/th/w/${smokeTeamId}/finance?tab=documents`,
      { redirect: "manual" }
    );
    assert.equal(
      unauthFinanceDeepLink.status,
      307,
      `Expected HTTP 307 on unauthenticated deep-link, got ${unauthFinanceDeepLink.status}`
    );
    const expectedNext = encodeURIComponent(
      `/th/w/${smokeTeamId}/finance?tab=documents`
    );
    assert.equal(
      unauthFinanceDeepLink.headers.get("location"),
      `/login?next=${expectedNext}`,
      `Unauthenticated deep-link must preserve section + query in next param`
    );

    const oldRoot = await fetch(`${baseUrlB}/old`, { redirect: "manual" });
    assert.equal(oldRoot.status, 307);
    assert.equal(oldRoot.headers.get("location"), "/old/th/planner");

    const legacyLogin = await fetch(`${baseUrlB}/old/th/login`, { redirect: "manual" });
    assert.equal(legacyLogin.status, 200);
    console.log("PASS Case (l): Legacy /v1/* 307 query preservation, unauth deep-link 307, and /old/th/login isolation verified.");
  } finally {
    await stopWorker(workerB.child);
    if (createdDevVars) {
      rmSync(DEV_VARS_PATH, { force: true });
      createdDevVars = false;
    }
    if (tempPersistDir) {
      rmSync(tempPersistDir, { recursive: true, force: true });
      tempPersistDir = null;
    }
  }

  assert.equal(existsSync(DEV_VARS_PATH), false, ".dev.vars must be cleaned up after test");
  console.log("=== ALL LOCAL WORKERS SMOKE CASES PASSED ===");
}

main().catch((err) => {
  cleanupAll();
  console.error("Smoke test failed:", err);
  process.exit(1);
});
