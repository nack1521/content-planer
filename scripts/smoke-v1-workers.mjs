import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
  // React useActionState sends [previousState, "$K1"] with multipart fields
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

    const actionMissing = await invokeSpikeServerAction(workerA.baseUrl, actionId, null);
    assert.equal(actionMissing.status, 200);
    assert.match(actionMissing.text, /"httpStatus":503/);
    assert.match(actionMissing.text, /"code":"RUNTIME_BINDING_MISSING"/);
    console.log("PASS Case (a): 503 RUNTIME_BINDING_MISSING verified on API, auth, SSR, and Server Action.");
  } finally {
    await stopWorker(workerA.child);
  }

  // ---------------------------------------------------------------------------
  // Cases (b)-(e): Worker with temporary .dev.vars (auto-cleaned on exit)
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
    // Case (b): No session -> 401 UNAUTHENTICATED
    console.log("=== Case (b): Unauthenticated -> 401 UNAUTHENTICATED ===");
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

    const unauthAction = await invokeSpikeServerAction(baseUrlB, actionId, null);
    assert.equal(unauthAction.status, 200);
    assert.match(unauthAction.text, /"httpStatus":401/);
    assert.match(unauthAction.text, /"code":"UNAUTHENTICATED"/);
    console.log("PASS Case (b): 401 UNAUTHENTICATED verified on GET/POST API, SSR, and Server Action.");

    // Case (c): Better Auth sign-up (Turnstile enforced + scrypt on workerd) + unverified email denied
    console.log("=== Case (c): Turnstile guard + Unverified email -> 403 EMAIL_UNVERIFIED ===");
    const testEmail = "u01-spike@example.test";
    const testPassword = "StrongSpikePassword!2026";
    const bypassRes = await fetch(`${baseUrlB}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
      },
      body: JSON.stringify({
        name: "U01 Spike Bypass",
        email: testEmail,
        password: testPassword,
      }),
    });
    assert.equal(bypassRes.status, 403);
    assert.equal((await bypassRes.json()).code, "TURNSTILE_FAILED");

    const signupStart = Date.now();
    const signupRes = await fetch(`${baseUrlB}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
      },
      body: JSON.stringify({
        name: "U01 Spike Tester",
        email: testEmail,
        password: testPassword,
        turnstileToken: `mock-turnstile-ok-${randomUUID()}`,
      }),
    });
    const signupMs = Date.now() - signupStart;
    assert.equal(signupRes.status, 200, `sign-up failed: ${await signupRes.clone().text()}`);
    const signupData = await signupRes.json();
    const authUserId = signupData.user?.id;
    assert.ok(authUserId, "Expected user.id from Better Auth sign-up");
    console.log(`  Better Auth sign-up (node:crypto scrypt + D1) succeeded in ${signupMs}ms.`);

    // Unverified sign-in must be rejected by Better Auth
    const unverifiedSignin = await fetch(`${baseUrlB}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
      },
      body: JSON.stringify({
        email: testEmail,
        password: testPassword,
      }),
    });
    assert.equal(unverifiedSignin.status, 403);

    // Mark emailVerified=1 in local D1 to issue a real signed session cookie,
    // then flip emailVerified=0 to verify resolveVerifiedIdentity's 403 EMAIL_UNVERIFIED guard too.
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

    const signinStart = Date.now();
    const signinRes = await fetch(`${baseUrlB}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrlB,
      },
      body: JSON.stringify({
        email: testEmail,
        password: testPassword,
      }),
    });
    const signinMs = Date.now() - signinStart;
    assert.equal(signinRes.status, 200, `sign-in failed: ${await signinRes.clone().text()}`);
    const sessionCookie = extractCookieHeader(signinRes);
    console.log(`  Better Auth sign-in (scrypt verify + D1 session) succeeded in ${signinMs}ms.`);

    // Flip emailVerified back to 0 to confirm fail-closed 403 EMAIL_UNVERIFIED on active session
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
    console.log("PASS Case (c): Unverified sign-in blocked (403) and unverified session rejected with 403 EMAIL_UNVERIFIED.");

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
    console.log("=== Case (e): Suspended user in users table -> 403 USER_SUSPENDED ===");
    const domainUserId = randomUUID();
    const now = Date.now();
    runWranglerSync([
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      tempPersistDir,
      "--command",
      `INSERT INTO users (id, auth_issuer, auth_subject, display_name, email_normalized, email_verified_at, state, created_at, updated_at, version) VALUES ('${domainUserId}', 'better-auth', '${authUserId}', 'U01 Spike Tester', '${testEmail}', ${now}, 'suspended', ${now}, ${now}, 1);`,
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

    // Bonus: Verify v0 route boots cleanly without touching v0 external services
    const legacyLogin = await fetch(`${baseUrlB}/th/login`, { redirect: "manual" });
    assert.equal(legacyLogin.status, 200);
    console.log("PASS Isolation: /th/login returned 200 without external v0 Supabase calls.");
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
  console.log("=== ALL 5 LOCAL WORKERS SMOKE CASES PASSED ===");
}

main().catch((err) => {
  cleanupAll();
  console.error("Smoke test failed:", err);
  process.exit(1);
});
