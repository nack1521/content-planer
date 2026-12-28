import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import jpeg from "jpeg-js";
import { getPlatformProxy } from "wrangler";

import * as authOtpSendRoute from "@/app/api/v1/auth/otp/send/route";
import * as authOtpVerifyRoute from "@/app/api/v1/auth/otp/verify/route";
import * as fileUploadTokenRoute from "@/app/api/v1/files/upload/[token]/route";
import * as approvalSlotsRoute from "@/app/api/v1/workspaces/[workspaceId]/approval-slots/route";
import * as calendarRoute from "@/app/api/v1/workspaces/[workspaceId]/calendar/route";
import * as contentDupRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/duplicate/route";
import * as contentDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/route";
import * as contentRoute from "@/app/api/v1/workspaces/[workspaceId]/content/route";
import * as expenseApprovalsRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/approvals/route";
import * as expenseMarkPaidRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/mark-paid/route";
import * as expenseDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/route";
import * as expenseSubmitRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/submit/route";
import * as expenseVoidRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/void/route";
import * as expensesRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/route";
import * as fileFinalizeRoute from "@/app/api/v1/workspaces/[workspaceId]/files/[fileId]/finalize/route";
import * as fileUploadUrlRoute from "@/app/api/v1/workspaces/[workspaceId]/files/upload-url/route";
import * as financeReceiptVoidRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/[financeId]/receipts/[receiptId]/void/route";
import * as financeReceiptsRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/[financeId]/receipts/route";
import * as financesRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/route";
import * as jobDeliverablesRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/deliverables/route";
import * as jobDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/route";
import * as jobsRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/route";
import * as memberRoute from "@/app/api/v1/workspaces/[workspaceId]/members/[userId]/route";
import * as settingsRoute from "@/app/api/v1/workspaces/[workspaceId]/settings/route";
import * as stakeholderDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/stakeholders/[stakeholderId]/route";
import * as stakeholdersRoute from "@/app/api/v1/workspaces/[workspaceId]/stakeholders/route";
import * as transactionDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/transactions/[transactionId]/route";
import * as transactionVoidRoute from "@/app/api/v1/workspaces/[workspaceId]/transactions/[transactionId]/void/route";
import * as transactionsRoute from "@/app/api/v1/workspaces/[workspaceId]/transactions/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";

import { MOCK_TURNSTILE_VALID_PREFIX } from "@/lib/v1/auth/turnstile";
import { getTodayBangkokDateOnly } from "@/lib/v1/dal/validation";
import { readLocalMockEmailsForRecipient } from "@/lib/v1/email/index";
import { buildTransactionsCsv, sanitizeCsvCell } from "@/lib/v1/ui/csv";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
const BASE_URL = "http://127.0.0.1:8787";

let persistRoot;
let proxy;
let db;
let flagsKv;
let otpIpCounter = 50;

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
  let body = options.body;
  if (options.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.json);
  }
  return new Request(`${BASE_URL}${path}`, { method, headers, body });
}

function extractCookieHeader(response) {
  const setCookies = response.headers.getSetCookie
    ? response.headers.getSetCookie()
    : [];
  assert.ok(setCookies.length > 0, "Expected Set-Cookie header");
  return setCookies.map((c) => c.split(";")[0]).join("; ");
}

function assertPrivateSecurityHeaders(response, label) {
  assert.equal(
    response.headers.get("cache-control"),
    "private, no-store",
    `Expected private, no-store on ${label}`
  );
  assert.equal(
    response.headers.get("referrer-policy"),
    "no-referrer",
    `Expected Referrer-Policy: no-referrer on ${label}`
  );
  assert.equal(
    response.headers.get("x-content-type-options"),
    "nosniff",
    `Expected X-Content-Type-Options: nosniff on ${label}`
  );
}

function makeTestJpeg(seed = 1) {
  const w = 48;
  const h = 48;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      rgba[idx] = (x * 5 + seed * 31) & 0xff;
      rgba[idx + 1] = (y * 3 + seed * 17) & 0xff;
      rgba[idx + 2] = (seed * 67) & 0xff;
      rgba[idx + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data: rgba, width: w, height: h }, 75).data);
}

async function signInWithOtp({ email, name }) {
  otpIpCounter += 1;
  const ip = `198.51.100.${otpIpCounter}`;
  const normalized = email.trim().toLowerCase();
  const sendRes = await authOtpSendRoute.POST(
    makeRequest("/api/v1/auth/otp/send", {
      method: "POST",
      ip,
      json: { email: normalized, turnstileToken: makeMockTurnstileToken() },
    })
  );
  assert.equal(sendRes.status, 200);
  const emails = await readLocalMockEmailsForRecipient(db, normalized);
  const otps = emails.filter((e) => e.kind === "otp");
  const otp = otps[otps.length - 1].otp;

  const verifyRes = await authOtpVerifyRoute.POST(
    makeRequest("/api/v1/auth/otp/verify", {
      method: "POST",
      ip,
      json: { email: normalized, otp, name },
    })
  );
  assert.equal(verifyRes.status, 200);
  const cookie = extractCookieHeader(verifyRes);
  const body = await verifyRes.json();
  return {
    email: normalized,
    cookie,
    userId: body.domainUserId,
    personalWorkspaceId: body.personalWorkspaceId,
  };
}

async function createTeamWorkspace(owner, name) {
  const res = await workspacesRoute.POST(
    makeRequest("/api/v1/workspaces", {
      method: "POST",
      cookie: owner.cookie,
      json: { name },
    })
  );
  assert.equal(res.status, 201);
  return (await res.json()).workspace.id;
}

async function addWorkspaceMember(workspaceId, userId, role) {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
       VALUES (?, ?, ?, 'active', ?, ?, ?, 1)`
    )
    .bind(workspaceId, userId, role, now, now, now)
    .run();
}

async function uploadReadyExpenseSlip({ cookie, workspaceId, targetId, seed }) {
  const bytes = makeTestJpeg(seed);
  const uploadUrlRes = await fileUploadUrlRoute.POST(
    makeRequest(`/api/v1/workspaces/${workspaceId}/files/upload-url`, {
      method: "POST",
      cookie,
      json: {
        purpose: "expense_slip",
        targetId,
        originalName: `slip-${seed}.jpg`,
        declaredMime: "image/jpeg",
        sizeBytes: bytes.byteLength,
      },
    }),
    { params: Promise.resolve({ workspaceId }) }
  );
  assert.equal(uploadUrlRes.status, 201);
  const initBody = await uploadUrlRes.json();
  const token = initBody.uploadUrl.split("/api/v1/files/upload/")[1];
  assert.ok(token);

  const putRes = await fileUploadTokenRoute.PUT(
    new Request(`${BASE_URL}/api/v1/files/upload/${token}`, {
      method: "PUT",
      headers: { "content-type": "image/jpeg" },
      body: bytes,
    }),
    { params: Promise.resolve({ token }) }
  );
  assert.equal(putRes.status, 200);

  const finRes = await fileFinalizeRoute.POST(
    makeRequest(
      `/api/v1/workspaces/${workspaceId}/files/${initBody.file.id}/finalize`,
      {
        method: "POST",
        cookie,
        json: { targetId },
      }
    ),
    { params: Promise.resolve({ workspaceId, fileId: initBody.file.id }) }
  );
  assert.equal(finRes.status, 200);
  return initBody.file.id;
}

before(async () => {
  persistRoot = mkdtempSync(join(tmpdir(), "cp-v1-u05-5-"));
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
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true", CI: "true" },
    }
  );
  assert.equal(
    migrate.status,
    0,
    `Migration failed:\n${migrate.stderr || migrate.stdout}`
  );

  proxy = await getPlatformProxy({
    configPath: "./wrangler.jsonc",
    persist: { path: join(persistRoot, "v3") },
  });
  db = proxy.env.DB;
  flagsKv = proxy.env.FLAGS_KV;

  globalThis[CF_CONTEXT_SYMBOL] = {
    env: {
      DB: db,
      FLAGS_KV: flagsKv,
      MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
      CP_ENV: "local",
      BETTER_AUTH_URL: BASE_URL,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      V1_ALLOW_LOCAL_MOCK_PROVIDERS: "1",
    },
    ctx: { waitUntil() {}, passThroughOnException() {} },
    cf: {},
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

describe("U05.5 — Stakeholders, Payer Transactions, 4-Date Workflow & P2 Regression", () => {
  it("1. Enforces Stakeholder CRUD, case-insensitive duplicate guard, RBAC, snapshot preservation, and archive/restore", async () => {
    const owner = await signInWithOtp({
      email: "u055-stk-owner@example.test",
      name: "Owner One",
    });
    const kol = await signInWithOtp({
      email: "u055-stk-kol@example.test",
      name: "KOL One",
    });
    const viewer = await signInWithOtp({
      email: "u055-stk-viewer@example.test",
      name: "Viewer One",
    });
    const otherOwner = await signInWithOtp({
      email: "u055-stk-other@example.test",
      name: "Foreign Owner",
    });

    const teamId = await createTeamWorkspace(owner, "U05.5 Agency");
    await addWorkspaceMember(teamId, kol.userId, "kol");
    await addWorkspaceMember(teamId, viewer.userId, "viewer");

    // Create with idempotency key
    const idemKey = randomUUID();
    const createRes = await stakeholdersRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: idemKey,
        json: { name: "Nack", roleLabel: "อินฟลูฯ", note: "บัญชีหลัก" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(createRes.status, 201);
    assertPrivateSecurityHeaders(createRes, "POST /stakeholders");
    const created = (await createRes.json()).stakeholder;
    assert.equal(created.name, "Nack");
    assert.equal(created.roleLabel, "อินฟลูฯ");

    // Idempotent replay
    const replayRes = await stakeholdersRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: idemKey,
        json: { name: "Nack", roleLabel: "อินฟลูฯ", note: "บัญชีหลัก" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.replayed, true);
    assert.equal(replayBody.stakeholder.id, created.id);

    // Case-insensitive + trimmed duplicate -> 409 CONFLICT
    const dupRes = await stakeholdersRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "  nack  " },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(dupRes.status, 409);

    // SEC06 mass assignment rejected -> 422
    const massRes = await stakeholdersRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Evil", role: "owner" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(massRes.status, 422);

    // RBAC: KOL & Viewer -> 403; cross-tenant -> 404
    for (const actor of [kol, viewer]) {
      const g = await stakeholdersRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
          cookie: actor.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(g.status, 403);
      const p = await stakeholdersRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
          method: "POST",
          cookie: actor.cookie,
          json: { name: "Blocked" },
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(p.status, 403);
    }

    const foreignRes = await stakeholdersRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
        cookie: otherOwner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(foreignRes.status, 404);

    // Works even when finance module is disabled
    const wsBefore = await db
      .prepare("SELECT version FROM workspaces WHERE id = ?")
      .bind(teamId)
      .first();
    const disableFin = await settingsRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/settings`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: wsBefore.version, modules: { finance: false } },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(disableFin.status, 200);

    const listWhileFinOff = await stakeholdersRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(listWhileFinOff.status, 200);
    assertPrivateSecurityHeaders(listWhileFinOff, "GET /stakeholders");

    // Re-enable finance
    const wsAfter = await db
      .prepare("SELECT version FROM workspaces WHERE id = ?")
      .bind(teamId)
      .first();
    await settingsRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/settings`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: wsAfter.version, modules: { finance: true } },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    // Create personal stakeholder + expense to verify snapshot preservation after rename & archive
    const pWs = owner.personalWorkspaceId;
    const pStkRes = await stakeholdersRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/stakeholders`, {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Mint", roleLabel: "ผู้จัดการ" },
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal(pStkRes.status, 201);
    const pStk = (await pStkRes.json()).stakeholder;

    const pExpRes = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          category: "item",
          amountSatang: 35000,
          payee: "Studio Prop",
          payerStakeholderId: pStk.id,
          expenseDate: "2026-12-20",
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal(pExpRes.status, 201);
    const pExp = (await pExpRes.json()).expense;
    assert.equal(pExp.payerNameSnapshot, "Mint");

    // Rename stakeholder -> historical snapshot on expense & transaction remains "Mint"
    const renameRes = await stakeholderDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/stakeholders/${pStk.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: pStk.version, name: "Mint Renamed" },
      }),
      { params: Promise.resolve({ workspaceId: pWs, stakeholderId: pStk.id }) }
    );
    assert.equal(renameRes.status, 200);
    const renamed = (await renameRes.json()).stakeholder;
    assert.equal(renamed.name, "Mint Renamed");

    const expCheck = await expenseDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses/${pExp.id}`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: pWs, expenseId: pExp.id }) }
    );
    assert.equal((await expCheck.json()).expense.payerNameSnapshot, "Mint");

    // Soft-archive & restore
    const archRes = await stakeholderDetailRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${pWs}/stakeholders/${pStk.id}`, {
        method: "DELETE",
        cookie: owner.cookie,
        json: { expectedVersion: renamed.version },
      }),
      { params: Promise.resolve({ workspaceId: pWs, stakeholderId: pStk.id }) }
    );
    assert.equal(archRes.status, 200);
    const archived = (await archRes.json()).stakeholder;
    assert.ok(archived.archivedAt !== null);

    const activeList = await stakeholdersRoute.GET(
      makeRequest(`/api/v1/workspaces/${pWs}/stakeholders`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal((await activeList.json()).stakeholders.length, 0);

    const allList = await stakeholdersRoute.GET(
      makeRequest(`/api/v1/workspaces/${pWs}/stakeholders?includeArchived=1`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal((await allList.json()).stakeholders.length, 1);

    const restoreRes = await stakeholderDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/stakeholders/${pStk.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: archived.version, restore: true },
      }),
      { params: Promise.resolve({ workspaceId: pWs, stakeholderId: pStk.id }) }
    );
    assert.equal(restoreRes.status, 200);
    assert.equal((await restoreRes.json()).stakeholder.archivedAt, null);
  });

  it("2. Syncs Personal & Team expenses, Finance receipts, Manual transactions, Payer settlement math, and enforces RBAC & Module Gating", async () => {
    const owner = await signInWithOtp({
      email: "u055-tx-owner@example.test",
      name: "Tx Owner",
    });
    const manager = await signInWithOtp({
      email: "u055-tx-mgr@example.test",
      name: "Tx Manager",
    });
    const secretary = await signInWithOtp({
      email: "u055-tx-sec@example.test",
      name: "Tx Secretary",
    });
    const kol = await signInWithOtp({
      email: "u055-tx-kol@example.test",
      name: "Tx KOL",
    });
    const viewer = await signInWithOtp({
      email: "u055-tx-viewer@example.test",
      name: "Tx Viewer",
    });

    // === PERSONAL WORKSPACE ===
    const pWs = owner.personalWorkspaceId;
    const stk1 = (
      await (
        await stakeholdersRoute.POST(
          makeRequest(`/api/v1/workspaces/${pWs}/stakeholders`, {
            method: "POST",
            cookie: owner.cookie,
            json: { name: "Nack", roleLabel: "อินฟลูฯ" },
          }),
          { params: Promise.resolve({ workspaceId: pWs }) }
        )
      ).json()
    ).stakeholder;

    const stk2 = (
      await (
        await stakeholdersRoute.POST(
          makeRequest(`/api/v1/workspaces/${pWs}/stakeholders`, {
            method: "POST",
            cookie: owner.cookie,
            json: { name: "June", roleLabel: "ผู้จัดการ" },
          }),
          { params: Promise.resolve({ workspaceId: pWs }) }
        )
      ).json()
    ).stakeholder;

    // Personal expense keeps status='draft' AND syncs outflow unsettled transaction atomically
    const pExp1Res = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          category: "item",
          amountSatang: 50000,
          payee: "Camera Rental",
          payerStakeholderId: stk1.id,
          expenseDate: "2026-12-10",
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal(pExp1Res.status, 201);
    const pExp1 = (await pExp1Res.json()).expense;
    assert.equal(pExp1.status, "draft");
    assert.equal(pExp1.payerStakeholderId, stk1.id);
    assert.equal(pExp1.expenseDate, "2026-12-10");

    // Personal still returns 403 on team dual-approval routes
    const submitBlocked = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses/${pExp1.id}/submit`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: pExp1.version },
      }),
      { params: Promise.resolve({ workspaceId: pWs, expenseId: pExp1.id }) }
    );
    assert.equal(submitBlocked.status, 403);

    // Update personal expense -> linked transaction updates atomically
    const pExp1Upd = await expenseDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses/${pExp1.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          expectedVersion: pExp1.version,
          amountSatang: 65000,
          payee: "Camera Rental Updated",
          expenseDate: "2026-12-11",
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs, expenseId: pExp1.id }) }
    );
    assert.equal(pExp1Upd.status, 200);
    const pExp1AfterUpd = (await pExp1Upd.json()).expense;

    // Create a second personal expense without payer (defaults to settled)
    const pExp2 = (
      await (
        await expensesRoute.POST(
          makeRequest(`/api/v1/workspaces/${pWs}/expenses`, {
            method: "POST",
            cookie: owner.cookie,
            json: {
              category: "other",
              amountSatang: 20000,
              payee: "Studio Coffee",
              expenseDate: "2026-12-12",
            },
          }),
          { params: Promise.resolve({ workspaceId: pWs }) }
        )
      ).json()
    ).expense;

    // Filter expenses by payerStakeholderId
    const expByPayer = await expensesRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${pWs}/expenses?payerStakeholderId=${stk1.id}`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal((await expByPayer.json()).items.length, 1);

    const expNoPayer = await expensesRoute.GET(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses?payerStakeholderId=none`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal((await expNoPayer.json()).items.length, 1);

    // Create Content + Finance + Receipt (inflow auto-syncs into workspace_transactions)
    const pContent = (
      await (
        await contentRoute.POST(
          makeRequest(`/api/v1/workspaces/${pWs}/content`, {
            method: "POST",
            cookie: owner.cookie,
            json: { title: "Brand Review Clip", status: "editing" },
          }),
          { params: Promise.resolve({ workspaceId: pWs }) }
        )
      ).json()
    ).item;

    const pFin = (
      await (
        await financesRoute.POST(
          makeRequest(`/api/v1/workspaces/${pWs}/finances`, {
            method: "POST",
            cookie: owner.cookie,
            json: {
              contentId: pContent.id,
              feeSatang: 200000,
              commissionIncomeSatang: 0,
              withholdingBps: 0,
              withholdingBase: "fee",
            },
          }),
          { params: Promise.resolve({ workspaceId: pWs }) }
        )
      ).json()
    ).finance;

    const rcptRes = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/finances/${pFin.id}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          amountSatang: 150000,
          receivedDate: "2026-12-13",
          payerStakeholderId: stk2.id,
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs, financeId: pFin.id }) }
    );
    assert.equal(rcptRes.status, 201);
    const rcpt = (await rcptRes.json()).receipt;
    assert.equal(rcpt.payerStakeholderId, stk2.id);
    assert.equal(rcpt.payerNameSnapshot, "June");

    // Create manual transaction with idempotency
    const manualIdem = randomUUID();
    const manualRes = await transactionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/transactions`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: manualIdem,
        json: {
          direction: "outflow",
          amountSatang: 15000,
          transactionDate: "2026-12-14",
          title: "Taxi to set",
          payerStakeholderId: stk1.id,
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal(manualRes.status, 201);
    assertPrivateSecurityHeaders(manualRes, "POST /transactions");
    const manualTx = (await manualRes.json()).transaction;
    assert.equal(manualTx.sourceType, "manual");
    assert.equal(manualTx.settlementStatus, "unsettled");

    const manualReplay = await transactionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/transactions`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: manualIdem,
        json: {
          direction: "outflow",
          amountSatang: 15000,
          transactionDate: "2026-12-14",
          title: "Taxi to set",
          payerStakeholderId: stk1.id,
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal(manualReplay.status, 200);
    assert.equal((await manualReplay.json()).replayed, true);

    // Check summary independent of pagination (limit=1)
    const txListRes = await transactionsRoute.GET(
      makeRequest(`/api/v1/workspaces/${pWs}/transactions?limit=1&page=1`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal(txListRes.status, 200);
    assertPrivateSecurityHeaders(txListRes, "GET /transactions");
    const txList = await txListRes.json();
    assert.equal(txList.items.length, 1);
    assert.equal(txList.total, 4);
    assert.equal(txList.summary.totalInflowSatang, 150000);
    assert.equal(txList.summary.totalOutflowSatang, 65000 + 20000 + 15000);
    assert.equal(txList.summary.netCashflowSatang, 50000);

    const nackSummary = txList.summary.byStakeholder.find(
      (s) => s.stakeholderId === stk1.id
    );
    assert.ok(nackSummary);
    assert.equal(nackSummary.outflowSatang, 80000);
    assert.equal(nackSummary.unsettledOutflowSatang, 80000);
    assert.equal(nackSummary.settledOutflowSatang, 0);

    const unassignedSummary = txList.summary.byStakeholder.find(
      (s) => s.stakeholderId === null
    );
    assert.ok(unassignedSummary);
    assert.equal(unassignedSummary.outflowSatang, 20000);
    assert.equal(unassignedSummary.settledOutflowSatang, 20000);

    // Linked transaction: cannot edit source fields (409), CAN toggle settlementStatus
    const expTxId = `tx-exp-${pExp1.id}`;
    const linkedTxRow = await db
      .prepare("SELECT version FROM workspace_transactions WHERE id = ?")
      .bind(expTxId)
      .first();

    const badLinkedPatch = await transactionDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/transactions/${expTxId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: linkedTxRow.version, amountSatang: 99999 },
      }),
      { params: Promise.resolve({ workspaceId: pWs, transactionId: expTxId }) }
    );
    assert.equal(badLinkedPatch.status, 409);

    const badLinkedVoid = await transactionVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/transactions/${expTxId}/void`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: linkedTxRow.version, voidReason: "Nope" },
      }),
      { params: Promise.resolve({ workspaceId: pWs, transactionId: expTxId }) }
    );
    assert.equal(badLinkedVoid.status, 409);

    const settleRes = await transactionDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/transactions/${expTxId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: linkedTxRow.version, settlementStatus: "settled" },
      }),
      { params: Promise.resolve({ workspaceId: pWs, transactionId: expTxId }) }
    );
    assert.equal(settleRes.status, 200);
    const settledTx = (await settleRes.json()).transaction;
    assert.equal(settledTx.settlementStatus, "settled");
    assert.ok(settledTx.settledAt !== null);

    // Void manual transaction -> removed from active summary
    const voidManual = await transactionVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/transactions/${manualTx.id}/void`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: manualTx.version, voidReason: "Duplicate taxi" },
      }),
      { params: Promise.resolve({ workspaceId: pWs, transactionId: manualTx.id }) }
    );
    assert.equal(voidManual.status, 200);

    // Void personal expense -> linked transaction voided atomically
    const voidPersonalExp = await expenseVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses/${pExp1.id}/void`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          expectedVersion: pExp1AfterUpd.version,
          voidReason: "Cancelled shoot",
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs, expenseId: pExp1.id }) }
    );
    assert.equal(voidPersonalExp.status, 200);

    // Void finance receipt -> linked inflow transaction voided atomically
    const voidReceipt = await financeReceiptVoidRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${pWs}/finances/${pFin.id}/receipts/${rcpt.id}/void`,
        {
          method: "POST",
          cookie: owner.cookie,
          json: { voidReason: "Transfer bounced" },
        }
      ),
      {
        params: Promise.resolve({
          workspaceId: pWs,
          financeId: pFin.id,
          receiptId: rcpt.id,
        }),
      }
    );
    assert.equal(voidReceipt.status, 200);

    // Only pExp2 (20,000 outflow) remains active!
    const afterVoids = await (
      await transactionsRoute.GET(
        makeRequest(`/api/v1/workspaces/${pWs}/transactions`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: pWs }) }
      )
    ).json();
    assert.equal(afterVoids.total, 1);
    assert.equal(afterVoids.items[0].sourceId, pExp2.id);
    assert.equal(afterVoids.summary.totalInflowSatang, 0);
    assert.equal(afterVoids.summary.totalOutflowSatang, 20000);

    // === TEAM WORKSPACE: markPaid sync + void + RBAC + Module Gating ===
    const teamId = await createTeamWorkspace(owner, "Team Tx Agency");
    await addWorkspaceMember(teamId, manager.userId, "manager");
    await addWorkspaceMember(teamId, secretary.userId, "secretary");
    await addWorkspaceMember(teamId, kol.userId, "kol");
    await addWorkspaceMember(teamId, viewer.userId, "viewer");

    const teamStk = (
      await (
        await stakeholdersRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
            method: "POST",
            cookie: owner.cookie,
            json: { name: "Central Account", roleLabel: "บัญชีกลาง" },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).stakeholder;

    await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId, backupUserId: null },
            { slot: 2, primaryUserId: manager.userId, backupUserId: null },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    const tExp = (
      await (
        await expensesRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
            method: "POST",
            cookie: secretary.cookie,
            json: {
              category: "management",
              amountSatang: 88000,
              payee: "Studio Rent",
              payerStakeholderId: teamStk.id,
              expenseDate: "2026-12-15",
            },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).expense;

    // Draft team expense is NOT yet in workspace_transactions
    const beforePaid = await (
      await transactionsRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/transactions`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      )
    ).json();
    assert.equal(beforePaid.total, 0);

    const sub = (
      await (
        await expenseSubmitRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/submit`, {
            method: "POST",
            cookie: secretary.cookie,
            json: { expectedVersion: tExp.version },
          }),
          { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
        )
      ).json()
    ).expense;

    await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: sub.revision },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
    );
    const app2 = (
      await (
        await expenseApprovalsRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/approvals`, {
            method: "POST",
            cookie: manager.cookie,
            json: { decision: "approved", expectedRevision: sub.revision },
          }),
          { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
        )
      ).json()
    ).expense;

    const slipId = await uploadReadyExpenseSlip({
      cookie: owner.cookie,
      workspaceId: teamId,
      targetId: tExp.id,
      seed: 11,
    });

    const paidRes = await expenseMarkPaidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/mark-paid`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: app2.version, slipFileId: slipId },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
    );
    assert.equal(paidRes.status, 200);
    const paidExp = (await paidRes.json()).expense;

    // Now team expense appears in workspace_transactions!
    const afterPaid = await (
      await transactionsRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/transactions`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      )
    ).json();
    assert.equal(afterPaid.total, 1);
    assert.equal(afterPaid.items[0].amountSatang, 88000);
    assert.equal(afterPaid.items[0].payerNameSnapshot, "Central Account");
    assert.equal(afterPaid.items[0].settlementStatus, "unsettled");

    // Void paid team expense -> transaction voided atomically
    await expenseVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/void`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: paidExp.version, voidReason: "Refunded rent" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
    );
    const afterTeamVoid = await (
      await transactionsRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/transactions`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      )
    ).json();
    assert.equal(afterTeamVoid.total, 0);

    // RBAC on /transactions: KOL & Viewer -> 403
    for (const actor of [kol, viewer]) {
      const r = await transactionsRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/transactions`, {
          cookie: actor.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(r.status, 403);
    }

    // Module gating on /transactions: KV finance=false -> 404; D1 finance=0 -> 404
    await flagsKv.put(
      `flags:v1:workspace:${teamId}`,
      JSON.stringify({ schemaVersion: 1, revision: 1, flags: { finance: false } })
    );
    const kvBlocked = await transactionsRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/transactions`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(kvBlocked.status, 404);
    await flagsKv.delete(`flags:v1:workspace:${teamId}`);

    const wsVer = await db
      .prepare("SELECT version FROM workspaces WHERE id = ?")
      .bind(teamId)
      .first();
    await settingsRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/settings`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: wsVer.version, modules: { finance: false } },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const d1Blocked = await transactionsRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/transactions`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(d1Blocked.status, 404);
  });

  it("3. Supports 4-Date Workflow on Jobs, Deliverables inheritance, Content, and Calendar dateKinds", async () => {
    const owner = await signInWithOtp({
      email: "u055-dates-owner@example.test",
      name: "Dates Owner",
    });
    const wsId = owner.personalWorkspaceId;

    // Create Job with shoot/edit/publish dates but no acceptedDate yet
    const jobCreate = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "SkinCare Q4 Campaign",
          brand: "GlowLab",
          shootDate: "2026-12-05",
          editDate: "2026-12-08",
          publishDate: "2026-12-12",
          deadlineDate: "2026-12-15",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(jobCreate.status, 201);
    const job = (await jobCreate.json()).job;
    assert.equal(job.acceptedDate, null);
    assert.equal(job.shootDate, "2026-12-05");
    assert.equal(job.editDate, "2026-12-08");
    assert.equal(job.publishDate, "2026-12-12");

    // Transition to accepted -> defaults acceptedDate to today Bangkok
    const todayBkk = getTodayBangkokDateOnly();
    const jobAccept = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: job.version, status: "accepted" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
    );
    assert.equal(jobAccept.status, 200);
    const acceptedJob = (await jobAccept.json()).job;
    assert.equal(acceptedJob.acceptedDate, todayBkk);

    // Override acceptedDate explicitly before creating deliverables
    const jobUpdateDate = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: acceptedJob.version, acceptedDate: "2026-12-02" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
    );
    assert.equal(jobUpdateDate.status, 200);
    assert.equal((await jobUpdateDate.json()).job.acceptedDate, "2026-12-02");

    // Generate deliverables -> inherits all 4 dates from parent job
    const delivRes = await jobDeliverablesRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}/deliverables`, {
        method: "POST",
        cookie: owner.cookie,
        json: { count: 1 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
    );
    assert.equal(delivRes.status, 201);
    const delivItem = (await delivRes.json()).items[0];
    assert.equal(delivItem.acceptedDate, "2026-12-02");
    assert.equal(delivItem.shootDate, "2026-12-05");
    assert.equal(delivItem.editDate, "2026-12-08");
    assert.equal(delivItem.publishDate, "2026-12-12");

    // Duplicate content clears all 4 dates
    const dupRes = await contentDupRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${delivItem.id}/duplicate`, {
        method: "POST",
        cookie: owner.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: delivItem.id }) }
    );
    assert.equal(dupRes.status, 201);
    const dupItem = (await dupRes.json()).item;
    assert.equal(dupItem.acceptedDate, null);
    assert.equal(dupItem.shootDate, null);
    assert.equal(dupItem.editDate, null);
    assert.equal(dupItem.publishDate, null);

    // Calendar dateKinds: default (omitted) matches publishDate only!
    // delivItem has accepted=Dec 02, shoot=Dec 05, edit=Dec 08, publish=Dec 12
    const calDefaultOnly = await (
      await calendarRoute.GET(
        makeRequest(
          `/api/v1/workspaces/${wsId}/calendar?startDate=2026-12-01&endDate=2026-12-06`,
          { cookie: owner.cookie }
        ),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(
      calDefaultOnly.items.length,
      0,
      "Default calendar without dateKinds must only match publishDate"
    );

    // With dateKinds=accepted,shoot,edit,publish -> matches accepted/shoot in Dec 01..06 with no duplicate IDs
    const calAllKinds = await (
      await calendarRoute.GET(
        makeRequest(
          `/api/v1/workspaces/${wsId}/calendar?startDate=2026-12-01&endDate=2026-12-06&dateKinds=accepted,shoot,edit,publish`,
          { cookie: owner.cookie }
        ),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(calAllKinds.items.length, 1);
    assert.equal(calAllKinds.items[0].id, delivItem.id);

    // Update content acceptedDate directly
    const updContent = await contentDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${delivItem.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: delivItem.version, acceptedDate: "2026-12-03" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: delivItem.id }) }
    );
    assert.equal(updContent.status, 200);
    assert.equal((await updContent.json()).item.acceptedDate, "2026-12-03");

    // Invalid dateKinds -> 422
    const badCal = await calendarRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${wsId}/calendar?startDate=2026-12-01&endDate=2026-12-06&dateKinds=invalid`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(badCal.status, 422);
  });

  it("4. T-033: Exposes canCurrentUserReject=true when needsRevisionReset disables Approve, and allows Reject", async () => {
    const owner = await signInWithOtp({
      email: "u055-t033-owner@example.test",
      name: "T033 Owner",
    });
    const manager = await signInWithOtp({
      email: "u055-t033-mgr@example.test",
      name: "T033 Manager",
    });
    const secretary = await signInWithOtp({
      email: "u055-t033-sec@example.test",
      name: "T033 Secretary",
    });

    const teamId = await createTeamWorkspace(owner, "T033 Agency");
    await addWorkspaceMember(teamId, manager.userId, "manager");
    await addWorkspaceMember(teamId, secretary.userId, "secretary");

    // Slot 1: {Owner, Manager}, Slot 2: {Owner, null}
    await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId, backupUserId: manager.userId },
            { slot: 2, primaryUserId: owner.userId, backupUserId: null },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    const exp = (
      await (
        await expensesRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
            method: "POST",
            cookie: secretary.cookie,
            json: {
              category: "other",
              amountSatang: 45000,
              payee: "Deadlock Vendor",
            },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).expense;

    const sub = (
      await (
        await expenseSubmitRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp.id}/submit`, {
            method: "POST",
            cookie: secretary.cookie,
            json: { expectedVersion: exp.version },
          }),
          { params: Promise.resolve({ workspaceId: teamId, expenseId: exp.id }) }
        )
      ).json()
    ).expense;

    // Demote Manager to viewer -> now only Owner remains active in both slots -> deadlock!
    const mgrMember = await db
      .prepare(
        "SELECT version FROM workspace_members WHERE workspace_id = ? AND user_id = ?"
      )
      .bind(teamId, manager.userId)
      .first();
    const demoteRes = await memberRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/members/${manager.userId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { role: "viewer", expectedVersion: mgrMember.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, userId: manager.userId }) }
    );
    assert.equal(demoteRes.status, 200);

    const detail = await (
      await expenseDetailRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp.id}`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: exp.id }) }
      )
    ).json();

    assert.equal(detail.needsRevisionReset, true);
    assert.equal(detail.canCurrentUserApprove, false);
    assert.equal(detail.canCurrentUserReject, true);
    assert.ok(detail.eligibleRejectSlotsForCurrentUser.length > 0);

    // Owner can reject directly via API even while Approve is disabled
    const rejRes = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          decision: "rejected",
          comment: "Slot approver changed; please revise",
          expectedRevision: sub.revision,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp.id }) }
    );
    assert.equal(rejRes.status, 201);
    assert.equal((await rejRes.json()).expense.status, "rejected");
  });

  it("5. Neutralizes CSV formula injection and outputs UTF-8 BOM CSV", () => {
    assert.equal(sanitizeCsvCell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
    assert.equal(sanitizeCsvCell("+cmd|' /C calc'!A0"), `'+cmd|' /C calc'!A0`);
    assert.equal(sanitizeCsvCell("-10+20"), "'-10+20");
    assert.equal(sanitizeCsvCell("@HYPERLINK"), "'@HYPERLINK");
    assert.equal(sanitizeCsvCell("\t=1+1"), "'\t=1+1");
    assert.equal(sanitizeCsvCell(`Hello, "World"`), `"Hello, ""World"""`);
    assert.equal(sanitizeCsvCell("Plain text"), "Plain text");

    const csv = buildTransactionsCsv(
      [
        {
          id: "tx-1",
          workspaceId: "ws-1",
          direction: "outflow",
          sourceType: "manual",
          sourceId: null,
          contentId: null,
          contentCode: null,
          contentTitle: null,
          amountSatang: 125050,
          currency: "THB",
          transactionDate: "2026-12-20",
          title: "=EVIL()",
          counterparty: "+Vendor",
          category: "other",
          payerStakeholderId: "stk-1",
          payerNameSnapshot: "@Nack",
          settlementStatus: "unsettled",
          settledAt: null,
          note: "Line 1, note",
          voidedAt: null,
          voidReason: null,
          createdBy: "u-1",
          createdAt: 1,
          updatedAt: 1,
          version: 1,
        },
      ],
      {
        headers: {
          date: "Date",
          direction: "Direction",
          sourceType: "Source",
          title: "Title",
          counterparty: "Counterparty",
          category: "Category",
          payer: "Payer",
          settlementStatus: "Settlement",
          amountThb: "Amount (THB)",
          note: "Note",
          voidReason: "Void Reason",
        },
        directionLabels: { inflow: "Inflow", outflow: "Outflow" },
        sourceLabels: { expense: "Expense", receipt: "Receipt", manual: "Manual" },
        settlementLabels: { unsettled: "Unsettled", settled: "Settled" },
        unassignedPayer: "Unassigned",
      }
    );

    assert.ok(csv.startsWith("\uFEFFDate,Direction,"));
    assert.ok(csv.includes("'=EVIL()"));
    assert.ok(csv.includes("'+Vendor"));
    assert.ok(csv.includes("'@Nack"));
    assert.ok(csv.includes("1250.50"));
    assert.ok(csv.includes(`"Line 1, note"`));
  });

  it("6. T-035: Preserves ledger payer & note on Personal expense edit and syncs payer from ledger to expenses", async () => {
    const owner = await signInWithOtp({
      email: "u055-t035-owner@example.test",
      name: "T035 Owner",
    });
    const manager = await signInWithOtp({
      email: "u055-t035-mgr@example.test",
      name: "T035 Manager",
    });
    const secretary = await signInWithOtp({
      email: "u055-t035-sec@example.test",
      name: "T035 Secretary",
    });

    // (a) Personal expense created with payer = A, description = null
    const pWs = owner.personalWorkspaceId;
    const stkA = (
      await (
        await stakeholdersRoute.POST(
          makeRequest(`/api/v1/workspaces/${pWs}/stakeholders`, {
            method: "POST",
            cookie: owner.cookie,
            json: { name: "Payer A" },
          }),
          { params: Promise.resolve({ workspaceId: pWs }) }
        )
      ).json()
    ).stakeholder;
    const stkB = (
      await (
        await stakeholdersRoute.POST(
          makeRequest(`/api/v1/workspaces/${pWs}/stakeholders`, {
            method: "POST",
            cookie: owner.cookie,
            json: { name: "Payer B" },
          }),
          { params: Promise.resolve({ workspaceId: pWs }) }
        )
      ).json()
    ).stakeholder;

    const pExpCreate = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          category: "item",
          amountSatang: 40000,
          payee: "Studio Prop Shop",
          payerStakeholderId: stkA.id,
          description: null,
          expenseDate: "2026-12-21",
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs }) }
    );
    assert.equal(pExpCreate.status, 201);
    const pExp = (await pExpCreate.json()).expense;
    const pTxId = `tx-exp-${pExp.id}`;

    const txRow1 = await db
      .prepare("SELECT version FROM workspace_transactions WHERE id = ?")
      .bind(pTxId)
      .first();

    // Update payer to B and ledger note via PATCH /transactions/tx-exp-<id>
    const txPatch = await transactionDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/transactions/${pTxId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          expectedVersion: txRow1.version,
          payerStakeholderId: stkB.id,
          note: "จ่ายแทนชั่วคราว",
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs, transactionId: pTxId }) }
    );
    assert.equal(txPatch.status, 200);

    // Verify GET /expenses/<id> reflects payer B and version stayed unchanged
    const expAfterTxPatch = (
      await (
        await expenseDetailRoute.GET(
          makeRequest(`/api/v1/workspaces/${pWs}/expenses/${pExp.id}`, {
            cookie: owner.cookie,
          }),
          { params: Promise.resolve({ workspaceId: pWs, expenseId: pExp.id }) }
        )
      ).json()
    ).expense;
    assert.equal(expAfterTxPatch.payerStakeholderId, stkB.id);
    assert.equal(expAfterTxPatch.payerNameSnapshot, "Payer B");
    assert.equal(expAfterTxPatch.version, pExp.version);

    // PATCH /expenses/<id> with ONLY { expectedVersion, amountSatang }
    const expAmtPatch = await expenseDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses/${pExp.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          expectedVersion: pExp.version,
          amountSatang: 55000,
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs, expenseId: pExp.id }) }
    );
    assert.equal(expAmtPatch.status, 200);
    const expAmtBody = await expAmtPatch.json();
    // T-038: PATCH /expenses/[id] returns full ExpenseDetailDto contract alongside revisionReset (Personal)
    assert.equal(expAmtBody.revisionReset, false);
    assert.ok(Array.isArray(expAmtBody.currentRevisionSlots));
    assert.ok(Array.isArray(expAmtBody.approvals));
    assert.ok(Array.isArray(expAmtBody.eligibleSlotsForCurrentUser));
    assert.ok(Array.isArray(expAmtBody.eligibleRejectSlotsForCurrentUser));
    assert.equal(typeof expAmtBody.canCurrentUserApprove, "boolean");
    assert.equal(typeof expAmtBody.canCurrentUserReject, "boolean");
    assert.equal(typeof expAmtBody.needsRevisionReset, "boolean");
    const expAfterAmt = expAmtBody.expense;
    assert.equal(expAfterAmt.amountSatang, 55000);
    assert.equal(expAfterAmt.payerStakeholderId, stkB.id);
    assert.equal(expAfterAmt.payerNameSnapshot, "Payer B");

    // Verify D1 & GET /transactions preserved payer = B, snapshot = 'Payer B', note = 'จ่ายแทนชั่วคราว'
    const txDbRow = await db
      .prepare(
        "SELECT amount_satang, payer_stakeholder_id, payer_name_snapshot, note FROM workspace_transactions WHERE workspace_id = ? AND id = ?"
      )
      .bind(pWs, pTxId)
      .first();
    assert.equal(Number(txDbRow.amount_satang), 55000);
    assert.equal(txDbRow.payer_stakeholder_id, stkB.id);
    assert.equal(txDbRow.payer_name_snapshot, "Payer B");
    assert.equal(txDbRow.note, "จ่ายแทนชั่วคราว");

    const txApiList = await (
      await transactionsRoute.GET(
        makeRequest(`/api/v1/workspaces/${pWs}/transactions`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: pWs }) }
      )
    ).json();
    const matchedTx = txApiList.items.find((t) => t.id === pTxId);
    assert.ok(matchedTx);
    assert.equal(matchedTx.amountSatang, 55000);
    assert.equal(matchedTx.payerStakeholderId, stkB.id);
    assert.equal(matchedTx.payerNameSnapshot, "Payer B");
    assert.equal(matchedTx.note, "จ่ายแทนชั่วคราว");

    // (b) Explicit PATCH /expenses/<id> changing payerStakeholderId (B -> A, then A -> null)
    // updates both expenses and workspace_transactions while preserving workspace_transactions.note
    const expToARes = await expenseDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses/${pExp.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          expectedVersion: expAfterAmt.version,
          payerStakeholderId: stkA.id,
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs, expenseId: pExp.id }) }
    );
    assert.equal(expToARes.status, 200);
    const expAfterA = (await expToARes.json()).expense;
    assert.equal(expAfterA.payerStakeholderId, stkA.id);
    assert.equal(expAfterA.payerNameSnapshot, "Payer A");

    const txAfterA = await db
      .prepare(
        "SELECT payer_stakeholder_id, payer_name_snapshot, note FROM workspace_transactions WHERE workspace_id = ? AND id = ?"
      )
      .bind(pWs, pTxId)
      .first();
    assert.equal(txAfterA.payer_stakeholder_id, stkA.id);
    assert.equal(txAfterA.payer_name_snapshot, "Payer A");
    assert.equal(txAfterA.note, "จ่ายแทนชั่วคราว");

    const expToNullRes = await expenseDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${pWs}/expenses/${pExp.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          expectedVersion: expAfterA.version,
          payerStakeholderId: null,
        },
      }),
      { params: Promise.resolve({ workspaceId: pWs, expenseId: pExp.id }) }
    );
    assert.equal(expToNullRes.status, 200);
    const expAfterNull = (await expToNullRes.json()).expense;
    assert.equal(expAfterNull.payerStakeholderId, null);
    assert.equal(expAfterNull.payerNameSnapshot, null);

    const txAfterNull = await db
      .prepare(
        "SELECT payer_stakeholder_id, payer_name_snapshot, note FROM workspace_transactions WHERE workspace_id = ? AND id = ?"
      )
      .bind(pWs, pTxId)
      .first();
    assert.equal(txAfterNull.payer_stakeholder_id, null);
    assert.equal(txAfterNull.payer_name_snapshot, null);
    assert.equal(txAfterNull.note, "จ่ายแทนชั่วคราว");

    // (c) Paid Team expense: PATCH /transactions/tx-exp-<id> changing payer syncs expenses without breaking expectedVersion
    const teamId = await createTeamWorkspace(owner, "T035 Team Agency");
    await addWorkspaceMember(teamId, manager.userId, "manager");
    await addWorkspaceMember(teamId, secretary.userId, "secretary");

    const tStkA = (
      await (
        await stakeholdersRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
            method: "POST",
            cookie: owner.cookie,
            json: { name: "Team Payer A" },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).stakeholder;
    const tStkB = (
      await (
        await stakeholdersRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/stakeholders`, {
            method: "POST",
            cookie: owner.cookie,
            json: { name: "Team Payer B" },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).stakeholder;

    await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId, backupUserId: null },
            { slot: 2, primaryUserId: manager.userId, backupUserId: null },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    const tExp = (
      await (
        await expensesRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
            method: "POST",
            cookie: secretary.cookie,
            json: {
              category: "management",
              amountSatang: 92000,
              payee: "Lighting Rig",
              payerStakeholderId: tStkA.id,
              expenseDate: "2026-12-22",
            },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).expense;

    // T-038: PATCH /expenses/[id] returns full ExpenseDetailDto contract alongside revisionReset (Team)
    const tExpPatchRes = await expenseDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          expectedVersion: tExp.version,
          payee: "Lighting Rig Pro",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
    );
    assert.equal(tExpPatchRes.status, 200);
    const tExpPatchBody = await tExpPatchRes.json();
    assert.equal(tExpPatchBody.revisionReset, false);
    assert.ok(Array.isArray(tExpPatchBody.currentRevisionSlots));
    assert.ok(Array.isArray(tExpPatchBody.approvals));
    assert.ok(Array.isArray(tExpPatchBody.eligibleSlotsForCurrentUser));
    assert.ok(Array.isArray(tExpPatchBody.eligibleRejectSlotsForCurrentUser));
    assert.equal(typeof tExpPatchBody.canCurrentUserApprove, "boolean");
    assert.equal(typeof tExpPatchBody.canCurrentUserReject, "boolean");
    assert.equal(typeof tExpPatchBody.needsRevisionReset, "boolean");
    assert.equal(tExpPatchBody.expense.payee, "Lighting Rig Pro");

    const tSub = (
      await (
        await expenseSubmitRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/submit`, {
            method: "POST",
            cookie: secretary.cookie,
            json: { expectedVersion: tExpPatchBody.expense.version },
          }),
          { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
        )
      ).json()
    ).expense;

    await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: tSub.revision },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
    );
    const tApp2 = (
      await (
        await expenseApprovalsRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/approvals`, {
            method: "POST",
            cookie: manager.cookie,
            json: { decision: "approved", expectedRevision: tSub.revision },
          }),
          { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
        )
      ).json()
    ).expense;

    const tSlipId = await uploadReadyExpenseSlip({
      cookie: owner.cookie,
      workspaceId: teamId,
      targetId: tExp.id,
      seed: 22,
    });
    const tPaid = (
      await (
        await expenseMarkPaidRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/mark-paid`, {
            method: "POST",
            cookie: owner.cookie,
            json: { expectedVersion: tApp2.version, slipFileId: tSlipId },
          }),
          { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
        )
      ).json()
    ).expense;
    assert.equal(tPaid.status, "paid");

    const tTxId = `tx-exp-${tExp.id}`;
    const tTxRow = await db
      .prepare("SELECT version FROM workspace_transactions WHERE id = ?")
      .bind(tTxId)
      .first();

    const tTxPatch = await transactionDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/transactions/${tTxId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          expectedVersion: tTxRow.version,
          payerStakeholderId: tStkB.id,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, transactionId: tTxId }) }
    );
    assert.equal(tTxPatch.status, 200);

    // Paid team expense reflects Team Payer B and retains tPaid.version
    const tExpAfter = (
      await (
        await expenseDetailRoute.GET(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}`, {
            cookie: owner.cookie,
          }),
          { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
        )
      ).json()
    ).expense;
    assert.equal(tExpAfter.payerStakeholderId, tStkB.id);
    assert.equal(tExpAfter.payerNameSnapshot, "Team Payer B");
    assert.equal(tExpAfter.version, tPaid.version);

    // Caller holding tPaid.version can still void without 409 conflict
    const tVoidRes = await expenseVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${tExp.id}/void`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: tPaid.version, voidReason: "Cancelled after payer sync" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: tExp.id }) }
    );
    assert.equal(tVoidRes.status, 200);
  });
});
