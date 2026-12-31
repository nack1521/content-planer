import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import jpeg from "jpeg-js";
import { getPlatformProxy } from "wrangler";

import * as authOtpSendRoute from "@/app/api/v1/auth/otp/send/route";
import * as authOtpVerifyRoute from "@/app/api/v1/auth/otp/verify/route";
import * as fileDownloadTokenRoute from "@/app/api/v1/files/download/[token]/route";
import * as fileUploadTokenRoute from "@/app/api/v1/files/upload/[token]/route";
import * as approvalSlotsRoute from "@/app/api/v1/workspaces/[workspaceId]/approval-slots/route";
import * as contentItemItemsRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/items/route";
import * as contentReviewsRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/reviews/route";
import * as contentItemRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/route";
import * as contentSubmissionsRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/submissions/route";
import * as contentRoute from "@/app/api/v1/workspaces/[workspaceId]/content/route";
import * as dashboardRoute from "@/app/api/v1/workspaces/[workspaceId]/dashboard/route";
import * as expenseApprovalsRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/approvals/route";
import * as expenseMarkPaidRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/mark-paid/route";
import * as expenseResetRevisionRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/reset-revision/route";
import * as expenseDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/route";
import * as expenseSubmitRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/submit/route";
import * as expenseVoidRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/[expenseId]/void/route";
import * as expensesRoute from "@/app/api/v1/workspaces/[workspaceId]/expenses/route";
import * as fileDownloadUrlRoute from "@/app/api/v1/workspaces/[workspaceId]/files/[fileId]/download-url/route";
import * as fileFinalizeRoute from "@/app/api/v1/workspaces/[workspaceId]/files/[fileId]/finalize/route";
import * as fileUploadUrlRoute from "@/app/api/v1/workspaces/[workspaceId]/files/upload-url/route";
import * as financeReceiptVoidRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/[financeId]/receipts/[receiptId]/void/route";
import * as financeReceiptsRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/[financeId]/receipts/route";
import * as financeDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/[financeId]/route";
import * as financesRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/route";
import * as itemsRoute from "@/app/api/v1/workspaces/[workspaceId]/items/route";
import * as jobAssignRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/assignments/route";
import * as jobDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/route";
import * as jobsRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/route";
import * as memberRoute from "@/app/api/v1/workspaces/[workspaceId]/members/[userId]/route";
import * as searchRoute from "@/app/api/v1/workspaces/[workspaceId]/search/route";
import * as tasksRoute from "@/app/api/v1/workspaces/[workspaceId]/tasks/route";
import * as templatesRoute from "@/app/api/v1/workspaces/[workspaceId]/templates/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";

import { MOCK_TURNSTILE_VALID_PREFIX } from "@/lib/v1/auth/turnstile";
import {
  computePeriodDeltaPct,
  getScopedDashboard,
  resolveBangkokDashboardPeriod,
} from "@/lib/v1/dal/dashboard";
import { decideScopedExpenseApproval } from "@/lib/v1/dal/expenses";
import { computeFinanceNumbers } from "@/lib/v1/dal/finances";
import { getEffectiveKvFlags } from "@/lib/v1/dal/flags";
import { resolveScope } from "@/lib/v1/dal/scope";
import { readLocalMockEmailsForRecipient } from "@/lib/v1/email/index";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";
import {
  computeFinancePreview,
  parseThbToSatang,
  satangToThbInput,
} from "@/lib/v1/ui/money";
import {
  getStatusShapeName,
  resolveCanonicalStatus,
} from "@/lib/v1/ui/status";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
const BASE_URL = "http://127.0.0.1:8787";

let persistRoot;
let proxy;
let db;
let flagsKv;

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
  const w = 64;
  const h = 48;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      rgba[idx] = (x * 4 + seed * 37) & 0xff;
      rgba[idx + 1] = (y * 5 + seed * 19) & 0xff;
      rgba[idx + 2] = (seed * 73) & 0xff;
      rgba[idx + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data: rgba, width: w, height: h }, 75).data);
}

function makeTestPdf(label = "INV-2026-001") {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n% ${label}\n%%EOF\n`,
    "utf8"
  );
}

function walkFiles(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

let otpIpCounter = 10;

async function signInWithOtp({ email, name, ip }) {
  otpIpCounter += 1;
  const resolvedIp = ip ?? `198.51.100.${otpIpCounter}`;
  const normalized = email.trim().toLowerCase();
  const sendRes = await authOtpSendRoute.POST(
    makeRequest("/api/v1/auth/otp/send", {
      method: "POST",
      ip: resolvedIp,
      json: { email: normalized, turnstileToken: makeMockTurnstileToken() },
    })
  );
  assert.equal(sendRes.status, 200, `OTP send failed for ${normalized}: ${await sendRes.clone().text()}`);
  const emails = await readLocalMockEmailsForRecipient(db, normalized);
  const otpRecords = emails.filter((e) => e.kind === "otp");
  assert.ok(otpRecords.length > 0, `Missing OTP mock email for ${normalized}`);
  const otp = otpRecords[otpRecords.length - 1].otp;

  const verifyRes = await authOtpVerifyRoute.POST(
    makeRequest("/api/v1/auth/otp/verify", {
      method: "POST",
      ip: resolvedIp,
      json: { email: normalized, otp, name },
    })
  );
  assert.equal(verifyRes.status, 200, `OTP verify failed for ${normalized}`);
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

async function uploadAndFinalizeFile({
  cookie,
  workspaceId,
  purpose,
  targetId,
  originalName,
  declaredMime,
  bytes,
}) {
  const initRes = await fileUploadUrlRoute.POST(
    makeRequest(`/api/v1/workspaces/${workspaceId}/files/upload-url`, {
      method: "POST",
      cookie,
      json: {
        purpose,
        targetId,
        originalName,
        declaredMime,
        sizeBytes: bytes.byteLength,
      },
    }),
    { params: Promise.resolve({ workspaceId }) }
  );
  assert.equal(
    initRes.status,
    201,
    `upload-url failed (${purpose}): ${await initRes.clone().text()}`
  );
  const initBody = await initRes.json();
  const token = initBody.uploadUrl.split("/api/v1/files/upload/")[1];
  assert.ok(token);

  const putRes = await fileUploadTokenRoute.PUT(
    new Request(`${BASE_URL}/api/v1/files/upload/${token}`, {
      method: "PUT",
      headers: { "content-type": declaredMime },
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
    {
      params: Promise.resolve({ workspaceId, fileId: initBody.file.id }),
    }
  );
  return { fileId: initBody.file.id, finRes };
}

before(async () => {
  persistRoot = mkdtempSync(join(tmpdir(), "cp-v1-u05-test-"));
  const mig = spawnSync(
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
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true", CI: "true" },
    }
  );
  assert.equal(mig.status, 0, `D1 migration failed: ${mig.stderr || mig.stdout}`);

  proxy = await getPlatformProxy({
    configPath: "wrangler.jsonc",
    persist: { path: join(persistRoot, "v3") },
  });
  db = proxy.env.DB;
  flagsKv = proxy.env.FLAGS_KV;

  globalThis[CF_CONTEXT_SYMBOL] = {
    env: {
      DB: db,
      FLAGS_KV: flagsKv,
      MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: BASE_URL,
      CP_ENV: "local",
      V1_ALLOW_LOCAL_MOCK_PROVIDERS: "1",
    },
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} },
    cf: {},
  };
});

after(async () => {
  if (proxy) {
    await proxy.dispose();
  }
  if (persistRoot) {
    rmSync(persistRoot, { recursive: true, force: true });
  }
});

describe("U05 Part 1 — Pure Satang Math (§4.4), Bangkok Rollover & KV/Module Guards (SEC21)", () => {
  it("verifies §4.4 exact satang fixture, round-half-up boundary, and 0-denominator comparison", () => {
    // §4.4 canonical fixture: fee=100000, commission=20000, basis=fee, bps=300 -> wh=3000, net=117000
    const base = computeFinanceNumbers({
      feeSatang: 100000,
      commissionIncomeSatang: 20000,
      withholdingBps: 300,
      withholdingBase: "fee",
      receivedSatang: 0,
    });
    assert.equal(base.grossSatang, 120000);
    assert.equal(base.withholdingBaseSatang, 100000);
    assert.equal(base.withholdingSatang, 3000);
    assert.equal(base.expectedNetSatang, 117000);
    assert.equal(base.outstandingSatang, 117000);
    assert.equal(base.derivedStatus, "unpaid");

    // Partial receipt 50000 -> outstanding 67000, partial
    const partial = computeFinanceNumbers({
      feeSatang: 100000,
      commissionIncomeSatang: 20000,
      withholdingBps: 300,
      withholdingBase: "fee",
      receivedSatang: 50000,
    });
    assert.equal(partial.outstandingSatang, 67000);
    assert.equal(partial.derivedStatus, "partial");

    // Full receipt 117000 -> outstanding 0, received
    const full = computeFinanceNumbers({
      feeSatang: 100000,
      commissionIncomeSatang: 20000,
      withholdingBps: 300,
      withholdingBase: "fee",
      receivedSatang: 117000,
    });
    assert.equal(full.outstandingSatang, 0);
    assert.equal(full.derivedStatus, "received");

    // 0% withholding -> net 120000
    const zeroWh = computeFinanceNumbers({
      feeSatang: 100000,
      commissionIncomeSatang: 20000,
      withholdingBps: 0,
      withholdingBase: "fee",
      receivedSatang: 0,
    });
    assert.equal(zeroWh.withholdingSatang, 0);
    assert.equal(zeroWh.expectedNetSatang, 120000);

    // fee_and_commission basis: 120000 * 3% = 3600 -> net 116400
    const grossBasis = computeFinanceNumbers({
      feeSatang: 100000,
      commissionIncomeSatang: 20000,
      withholdingBps: 300,
      withholdingBase: "fee_and_commission",
      receivedSatang: 0,
    });
    assert.equal(grossBasis.withholdingSatang, 3600);
    assert.equal(grossBasis.expectedNetSatang, 116400);

    // Round-half-up boundary: 50 * 300 = 15000 -> 1.5 -> rounds UP to 2; 16 * 300 = 4800 -> 0.48 -> 0
    assert.equal(
      computeFinanceNumbers({
        feeSatang: 50,
        commissionIncomeSatang: 0,
        withholdingBps: 300,
        withholdingBase: "fee",
        receivedSatang: 0,
      }).withholdingSatang,
      2
    );
    assert.equal(
      computeFinanceNumbers({
        feeSatang: 16,
        commissionIncomeSatang: 0,
        withholdingBps: 300,
        withholdingBase: "fee",
        receivedSatang: 0,
      }).withholdingSatang,
      0
    );

    // Prior-period comparison: denominator 0 MUST return null (never fake %)
    assert.equal(computePeriodDeltaPct(500, 0), null);
    assert.equal(computePeriodDeltaPct(0, 0), null);
    assert.equal(computePeriodDeltaPct(150, 100), 50);

    // Bangkok 23:59 -> 00:00 month & year rollover
    // 2026-12-31 23:59:59+07:00 == 2026-12-31T16:59:59.000Z
    const beforeMidnight = resolveBangkokDashboardPeriod({
      nowMs: Date.parse("2026-12-31T16:59:59.000Z"),
    });
    assert.equal(beforeMidnight.today, "2026-12-31");
    assert.equal(beforeMidnight.from, "2026-12-01");
    assert.equal(beforeMidnight.to, "2026-12-31");
    assert.equal(beforeMidnight.priorFrom, "2026-11-01");
    assert.equal(beforeMidnight.priorTo, "2026-11-30");

    // 2027-01-01 00:00:00+07:00 == 2026-12-31T17:00:00.000Z
    const atMidnight = resolveBangkokDashboardPeriod({
      nowMs: Date.parse("2026-12-31T17:00:00.000Z"),
    });
    assert.equal(atMidnight.today, "2027-01-01");
    assert.equal(atMidnight.from, "2027-01-01");
    assert.equal(atMidnight.to, "2027-01-31");
    assert.equal(atMidnight.priorFrom, "2026-12-01");
    assert.equal(atMidnight.priorTo, "2026-12-31");
  });

  it("enforces KV unset defaults, fail-closed KV outage, and D1+KV module guards on files and APIs (SEC21)", async () => {
    const owner = await signInWithOtp({
      email: "u05-flags-owner@example.test",
      name: "Flags Owner",
    });
    const kol = await signInWithOtp({
      email: "u05-flags-kol@example.test",
      name: "Flags KOL",
    });
    const viewer = await signInWithOtp({
      email: "u05-flags-viewer@example.test",
      name: "Flags Viewer",
    });
    const teamId = await createTeamWorkspace(owner, "U05 Flags Team");
    await addWorkspaceMember(teamId, kol.userId, "kol");
    await addWorkspaceMember(teamId, viewer.userId, "viewer");

    const scope = await resolveScope(new Headers({ cookie: owner.cookie }), teamId);
    const unset = await getEffectiveKvFlags(scope);
    assert.equal(unset.degraded, false);
    assert.equal(unset.flags.expenses, true);
    assert.equal(unset.flags.finance, true);

    // Create content + finance + expense + upload slip & invoice
    const cRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Flag Guard Content" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(cRes.status, 201);
    const contentId = (await cRes.json()).item.id;

    const expRes = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          contentId,
          category: "item",
          amountSatang: 50000,
          payee: "Flag Vendor",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(expRes.status, 201);
    assertPrivateSecurityHeaders(expRes, "POST /expenses");
    const expenseId = (await expRes.json()).expense.id;

    const finRes = await financesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          contentId,
          feeSatang: 100000,
          commissionIncomeSatang: 20000,
          withholdingBps: 300,
          withholdingBase: "fee",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(finRes.status, 201);
    assertPrivateSecurityHeaders(finRes, "POST /finances");
    const financeId = (await finRes.json()).finance.id;

    const slipUp = await uploadAndFinalizeFile({
      cookie: owner.cookie,
      workspaceId: teamId,
      purpose: "expense_slip",
      targetId: expenseId,
      originalName: "flag-slip.jpg",
      declaredMime: "image/jpeg",
      bytes: makeTestJpeg(10),
    });
    assert.equal(slipUp.finRes.status, 200);

    const invUp = await uploadAndFinalizeFile({
      cookie: owner.cookie,
      workspaceId: teamId,
      purpose: "invoice",
      targetId: financeId,
      originalName: "flag-inv.pdf",
      declaredMime: "application/pdf",
      bytes: makeTestPdf("INV-FLAG"),
    });
    assert.equal(invUp.finRes.status, 200);

    // KOL & Viewer denied 403 on expense_slip & invoice download-url (SEC16)
    for (const actor of [kol, viewer]) {
      for (const fileId of [slipUp.fileId, invUp.fileId]) {
        const dlRes = await fileDownloadUrlRoute.GET(
          makeRequest(`/api/v1/workspaces/${teamId}/files/${fileId}/download-url`, {
            cookie: actor.cookie,
          }),
          { params: Promise.resolve({ workspaceId: teamId, fileId }) }
        );
        assert.equal(dlRes.status, 403);
      }
    }

    // Disable D1 finance module (KV still true) -> finance API + invoice download-url & upload-url return 404 MODULE_DISABLED
    await db
      .prepare(
        `UPDATE workspace_modules SET enabled = 0 WHERE workspace_id = ? AND module_key = 'finance'`
      )
      .bind(teamId)
      .run();

    const finDisabledApi = await financesRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/finances`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(finDisabledApi.status, 404);
    assert.equal((await finDisabledApi.json()).code, "MODULE_DISABLED");

    const invDlDisabled = await fileDownloadUrlRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/files/${invUp.fileId}/download-url`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId, fileId: invUp.fileId }) }
    );
    assert.equal(invDlDisabled.status, 404);
    assert.equal((await invDlDisabled.json()).code, "MODULE_DISABLED");

    const invUpDisabled = await fileUploadUrlRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/files/upload-url`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          purpose: "invoice",
          targetId: financeId,
          originalName: "inv2.pdf",
          declaredMime: "application/pdf",
          sizeBytes: 120,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(invUpDisabled.status, 404);
    assert.equal((await invUpDisabled.json()).code, "MODULE_DISABLED");

    // Disable D1 expenses module -> expenses API + expense_slip download-url return 404 MODULE_DISABLED
    await db
      .prepare(
        `UPDATE workspace_modules SET enabled = 0 WHERE workspace_id = ? AND module_key = 'expenses'`
      )
      .bind(teamId)
      .run();

    const expDisabledApi = await expensesRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(expDisabledApi.status, 404);
    assert.equal((await expDisabledApi.json()).code, "MODULE_DISABLED");

    const slipDlDisabled = await fileDownloadUrlRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/files/${slipUp.fileId}/download-url`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId, fileId: slipUp.fileId }) }
    );
    assert.equal(slipDlDisabled.status, 404);
    assert.equal((await slipDlDisabled.json()).code, "MODULE_DISABLED");

    // Re-enable D1 modules and test KV global kill-switch & KV read outage fail-closed
    await db
      .prepare(
        `UPDATE workspace_modules SET enabled = 1 WHERE workspace_id = ? AND module_key IN ('expenses', 'finance')`
      )
      .bind(teamId)
      .run();

    await flagsKv.put(
      "flags:v1:global",
      JSON.stringify({ schemaVersion: 1, revision: 1, flags: { expenses: false, finance: false } })
    );
    const kvOffExp = await expensesRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(kvOffExp.status, 404);
    assert.equal((await kvOffExp.json()).code, "MODULE_DISABLED");
    await flagsKv.delete("flags:v1:global");

    const prevKv = globalThis[CF_CONTEXT_SYMBOL].env.FLAGS_KV;
    globalThis[CF_CONTEXT_SYMBOL].env.FLAGS_KV = {
      get: async () => {
        throw new Error("Simulated KV read error");
      },
      put: async () => {},
      delete: async () => {},
    };
    try {
      const brokenScope = await resolveScope(new Headers({ cookie: owner.cookie }), teamId);
      const degraded = await getEffectiveKvFlags(brokenScope);
      assert.equal(degraded.degraded, true);
      assert.equal(degraded.flags.expenses, false);
      assert.equal(degraded.flags.finance, false);
      assert.equal(degraded.flags.uploads, false);

      const outageFin = await financesRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/finances`, { cookie: owner.cookie }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(outageFin.status, 404);
      assert.equal((await outageFin.json()).code, "MODULE_DISABLED");
    } finally {
      globalThis[CF_CONTEXT_SYMBOL].env.FLAGS_KV = prevKv;
    }
  });
});

describe("U05 Part 1 — Expenses Dual Approval, Races, Slip Claims & Role Removal (SEC12/13/14/19/27)", () => {
  it("enforces Personal draft-only, 2-distinct-approver dual workflow, primary/backup race, edit reset, SEC27 removal, and SEC19 slip claims", async () => {
    const owner = await signInWithOtp({
      email: "u05-exp-owner@example.test",
      name: "Exp Owner",
    });
    const manager1 = await signInWithOtp({
      email: "u05-exp-mgr1@example.test",
      name: "Exp Manager 1",
    });
    const manager2 = await signInWithOtp({
      email: "u05-exp-mgr2@example.test",
      name: "Exp Manager 2",
    });
    const secretary = await signInWithOtp({
      email: "u05-exp-sec@example.test",
      name: "Exp Secretary",
    });
    const kol = await signInWithOtp({
      email: "u05-exp-kol@example.test",
      name: "Exp KOL",
    });
    const viewer = await signInWithOtp({
      email: "u05-exp-viewer@example.test",
      name: "Exp Viewer",
    });
    const otherOwner = await signInWithOtp({
      email: "u05-exp-other@example.test",
      name: "Other Tenant Owner",
    });

    const teamId = await createTeamWorkspace(owner, "U05 Expense Team");
    await addWorkspaceMember(teamId, manager1.userId, "manager");
    await addWorkspaceMember(teamId, manager2.userId, "manager");
    await addWorkspaceMember(teamId, secretary.userId, "secretary");
    await addWorkspaceMember(teamId, kol.userId, "kol");
    await addWorkspaceMember(teamId, viewer.userId, "viewer");
    const team2Id = await createTeamWorkspace(otherOwner, "U05 Tenant 2");

    // 1) Personal workspace: owner can draft, CANNOT submit or configure approval slots (403)
    const pDraftRes = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${owner.personalWorkspaceId}/expenses`, {
        method: "POST",
        cookie: owner.cookie,
        json: { category: "other", amountSatang: 25000, payee: "Personal Cafe" },
      }),
      { params: Promise.resolve({ workspaceId: owner.personalWorkspaceId }) }
    );
    assert.equal(pDraftRes.status, 201);
    const pExp = (await pDraftRes.json()).expense;

    const pSubmitRes = await expenseSubmitRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${owner.personalWorkspaceId}/expenses/${pExp.id}/submit`,
        {
          method: "POST",
          cookie: owner.cookie,
          json: { expectedVersion: pExp.version },
        }
      ),
      {
        params: Promise.resolve({
          workspaceId: owner.personalWorkspaceId,
          expenseId: pExp.id,
        }),
      }
    );
    assert.equal(pSubmitRes.status, 403);

    // 2) KOL, Viewer, and cross-tenant denied (403 / 404) + mass assignment blocked (SEC06)
    for (const actor of [kol, viewer]) {
      const denied = await expensesRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses`, { cookie: actor.cookie }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(denied.status, 403);
    }
    const crossTenant = await expensesRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, { cookie: otherOwner.cookie }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(crossTenant.status, 404);

    const massAssign = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          category: "item",
          amountSatang: 10000,
          payee: "Forged",
          status: "approved",
          approved: true,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(massAssign.status, 422);

    // 3) Approval slots: non-owner denied (403), primary == backup denied (422), KOL member denied (422)
    const mgrSlotDenied = await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: manager1.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId },
            { slot: 2, primaryUserId: manager1.userId },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(mgrSlotDenied.status, 403);

    const samePrimaryBackup = await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId, backupUserId: owner.userId },
            { slot: 2, primaryUserId: manager1.userId },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(samePrimaryBackup.status, 422);

    const kolAsApprover = await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId },
            { slot: 2, primaryUserId: kol.userId },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(kolAsApprover.status, 422);

    // Valid team approval slots:
    // Slot 1: primary=manager1, backup=manager2
    // Slot 2: primary=owner, backup=manager1 (tests same-person two-slot block!)
    const setSlotsRes = await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: manager1.userId, backupUserId: manager2.userId },
            { slot: 2, primaryUserId: owner.userId, backupUserId: manager1.userId },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(setSlotsRes.status, 200);
    assertPrivateSecurityHeaders(setSlotsRes, "PUT /approval-slots");

    // 4) Secretary creates expense (idempotent create SEC15) and submits
    const createKey = `exp-create-${randomUUID()}`;
    const createBody = {
      category: "item",
      amountSatang: 85000,
      payee: "Studio Props Co.",
      description: "Lighting backdrop",
    };
    const c1 = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: createKey,
        json: createBody,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(c1.status, 201);
    const exp1 = (await c1.json()).expense;

    const c1Replay = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: createKey,
        json: createBody,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(c1Replay.status, 200);
    assert.equal((await c1Replay.json()).expense.id, exp1.id);

    // Manager1 creates an expense and tries to submit while manager1 is in approval_slots -> 422 (requester cannot be in slots)
    const mgrDraftRes = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: manager1.cookie,
        json: { category: "other", amountSatang: 10000, payee: "Self Approver Test" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const mgrDraft = (await mgrDraftRes.json()).expense;
    const selfSlotSubmit = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${mgrDraft.id}/submit`, {
        method: "POST",
        cookie: manager1.cookie,
        json: { expectedVersion: mgrDraft.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: mgrDraft.id }) }
    );
    assert.equal(selfSlotSubmit.status, 422);

    // Secretary submits exp1 -> pending + snapshot slots
    const subRes = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/submit`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: exp1.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(subRes.status, 200);
    const submitted = await subRes.json();
    assert.equal(submitted.expense.status, "pending");
    assert.equal(submitted.currentRevisionSlots.length, 2);

    // Search must NOT leak expense payee to KOL or Viewer
    const kolSearch = await searchRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/search?q=Studio`, {
        cookie: kol.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(kolSearch.status, 200);
    assert.equal((await kolSearch.json()).items.length, 0);

    // 5) SEC12: Requester self-approve denied (403)
    const selfApprove = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { decision: "approved", expectedRevision: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(selfApprove.status, 403);

    // 6) SEC12: Primary (manager1) and Backup (manager2) race on Slot 1 -> exactly 1 winner, 1 gets 409!
    const [raceA, raceB] = await Promise.all([
      expenseApprovalsRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
          method: "POST",
          cookie: manager1.cookie,
          json: { decision: "approved", expectedRevision: 1, slot: 1 },
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
      ),
      expenseApprovalsRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
          method: "POST",
          cookie: manager2.cookie,
          json: { decision: "approved", expectedRevision: 1, slot: 1 },
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
      ),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [201, 409]);

    // Check who won Slot 1; if manager1 won Slot 1, verify manager1 CANNOT also approve Slot 2 (SEC12!)
    const winnerBody = raceA.status === 201 ? await raceA.json() : await raceB.json();
    assert.equal(winnerBody.expense.status, "pending");
    assert.equal(winnerBody.expense.approvalsCount, 1);

    if (winnerBody.approval.approverId === manager1.userId) {
      const samePersonSlot2 = await expenseApprovalsRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
          method: "POST",
          cookie: manager1.cookie,
          json: { decision: "approved", expectedRevision: 1, slot: 2 },
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
      );
      assert.equal(samePersonSlot2.status, 409);
    }

    // Cannot mark paid while still pending (SEC14)
    const slipBytes = makeTestJpeg(42);
    const slip1 = await uploadAndFinalizeFile({
      cookie: secretary.cookie,
      workspaceId: teamId,
      purpose: "expense_slip",
      targetId: exp1.id,
      originalName: "slip-1.jpg",
      declaredMime: "image/jpeg",
      bytes: slipBytes,
    });
    assert.equal(slip1.finRes.status, 200);

    const paidWhilePending = await expenseMarkPaidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/mark-paid`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: winnerBody.expense.version, slipFileId: slip1.fileId },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(paidWhilePending.status, 409);

    // Owner approves Slot 2 -> reaches 2 distinct approvals -> status = 'approved'
    const slot2Approve = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: 1, slot: 2 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(slot2Approve.status, 201);
    const approvedBody = await slot2Approve.json();
    assert.equal(approvedBody.expense.status, "approved");
    assert.equal(approvedBody.expense.approvalsCount, 2);

    // 7) SEC13 & SEC14: Editing amount_satang after approval bumps revision -> 2 and resets to draft!
    const editAfterApprove = await expenseDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          amountSatang: 90000,
          expectedVersion: approvedBody.expense.version,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(editAfterApprove.status, 200);
    const resetBody = await editAfterApprove.json();
    assert.equal(resetBody.revisionReset, true);
    assert.equal(resetBody.expense.status, "draft");
    assert.equal(resetBody.expense.revision, 2);
    assert.equal(resetBody.expense.approvalsCount, 0);

    // Old revision 1 approval cannot authorize revision 2; re-submit revision 2
    const sub2 = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/submit`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: resetBody.expense.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(sub2.status, 200);
    const sub2Body = await sub2.json();
    assert.equal(sub2Body.expense.revision, 2);

    // Replay stale revision 1 approval -> 409 VERSION_CONFLICT (SEC13)
    const staleRevApprove = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: 1, slot: 2 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(staleRevApprove.status, 409);

    // Concurrent approve vs edit race on a dedicated pending expense (SEC13):
    // strictly one serialized outcome, never a stale 'approved' with altered amount!
    const raceCreateRes = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { category: "item", amountSatang: 30000, payee: "Race Vendor" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const raceExp = (await raceCreateRes.json()).expense;
    const raceSubRes = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${raceExp.id}/submit`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: raceExp.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: raceExp.id }) }
    );
    assert.equal(raceSubRes.status, 200);
    const raceSlot1Res = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${raceExp.id}/approvals`, {
        method: "POST",
        cookie: manager1.cookie,
        json: { decision: "approved", expectedRevision: 1, slot: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: raceExp.id }) }
    );
    const raceAfterS1 = (await raceSlot1Res.json()).expense;

    const [concurrentApprove, concurrentEdit] = await Promise.all([
      expenseApprovalsRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${raceExp.id}/approvals`, {
          method: "POST",
          cookie: owner.cookie,
          json: {
            decision: "approved",
            expectedRevision: 1,
            expectedVersion: raceAfterS1.version,
            slot: 2,
          },
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: raceExp.id }) }
      ),
      expenseDetailRoute.PATCH(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${raceExp.id}`, {
          method: "PATCH",
          cookie: secretary.cookie,
          json: {
            amountSatang: 45000,
            expectedVersion: raceAfterS1.version,
          },
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: raceExp.id }) }
      ),
    ]);
    const racePair = [concurrentApprove.status, concurrentEdit.status];
    assert.ok(
      (racePair[0] === 201 && racePair[1] === 409) ||
        (racePair[0] === 409 && racePair[1] === 200),
      `Expected serialized approve-vs-edit race ([201,409] or [409,200]), got ${JSON.stringify(racePair)}`
    );
    const raceFinalRes = await expenseDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${raceExp.id}`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: raceExp.id }) }
    );
    const raceFinal = (await raceFinalRes.json()).expense;
    assert.equal(
      raceFinal.status === "approved" && raceFinal.amountSatang === 45000,
      false,
      "Must never commit stale approved state on edited amount"
    );

    // 8) SEC27: Remove backup manager2 from approval_slots after submit -> manager2 CANNOT approve;
    //    AND demote manager1 to viewer -> stale Scope/fresh request CANNOT approve; owner MUST reset revision!
    const removeM2Slot = await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: manager1.userId, backupUserId: null },
            { slot: 2, primaryUserId: owner.userId, backupUserId: null },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(removeM2Slot.status, 200);

    const m2Denied = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: manager2.cookie,
        json: { decision: "approved", expectedRevision: 2, slot: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(m2Denied.status, 403);

    // Capture manager1 Scope BEFORE demoting manager1 to viewer, then demote!
    const staleM1Scope = await resolveScope(
      new Headers({ cookie: manager1.cookie }),
      teamId
    );
    const m1Row = await db
      .prepare(
        `SELECT version FROM workspace_members WHERE workspace_id = ? AND user_id = ?`
      )
      .bind(teamId, manager1.userId)
      .first();
    const demoteRes = await memberRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/members/${manager1.userId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { role: "viewer", expectedVersion: m1Row.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, userId: manager1.userId }) }
    );
    assert.equal(demoteRes.status, 200);

    // Stale pre-demotion Scope calling DAL directly MUST fail closed (403 FORBIDDEN)
    await assert.rejects(
      () =>
        decideScopedExpenseApproval(staleM1Scope, exp1.id, {
          decision: "approved",
          expectedRevision: 2,
          slot: 1,
        }),
      (err) => err.status === 403
    );

    // Detail flags needsRevisionReset = true
    const detailAfterDemote = await expenseDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    const detBody = await detailAfterDemote.json();
    assert.equal(detBody.needsRevisionReset, true);

    // Non-owner cannot reset pending revision (403); owner resets revision -> draft rev 3
    const secResetDenied = await expenseResetRevisionRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/reset-revision`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: detBody.expense.version, reason: "Try bypass" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(secResetDenied.status, 403);

    const ownerReset = await expenseResetRevisionRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/reset-revision`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: detBody.expense.version, reason: "Approver demoted" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(ownerReset.status, 200);
    const resetRev3 = await ownerReset.json();
    assert.equal(resetRev3.expense.revision, 3);
    assert.equal(resetRev3.expense.status, "draft");

    // Reconfigure slots to manager2 + owner, re-submit rev 3, reject with mandatory comment, return to draft rev 4, re-submit & approve rev 4!
    await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: manager2.userId, backupUserId: null },
            { slot: 2, primaryUserId: owner.userId, backupUserId: null },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    const sub3 = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/submit`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: resetRev3.expense.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(sub3.status, 200);

    // Reject without comment -> 422; reject with comment -> status = 'rejected'
    const rejectNoComment = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: manager2.cookie,
        json: { decision: "rejected", expectedRevision: 3, slot: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(rejectNoComment.status, 422);

    const rejectOk = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: manager2.cookie,
        json: {
          decision: "rejected",
          comment: "Please attach receipt note",
          expectedRevision: 3,
          slot: 1,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(rejectOk.status, 201);
    const rejectedBody = await rejectOk.json();
    assert.equal(rejectedBody.expense.status, "rejected");

    // Edit rejected expense -> moves back to draft rev 4
    const editRej = await expenseDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          description: "Lighting backdrop + receipt note",
          expectedVersion: rejectedBody.expense.version,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(editRej.status, 200);
    const rev4Draft = await editRej.json();
    assert.equal(rev4Draft.expense.status, "draft");
    assert.equal(rev4Draft.expense.revision, 4);

    // Submit rev 4 + approve by manager2 (slot 1) and owner (slot 2)
    const sub4 = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/submit`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: rev4Draft.expense.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(sub4.status, 200);

    const app4S1 = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: manager2.cookie,
        json: { decision: "approved", expectedRevision: 4, slot: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(app4S1.status, 201);

    const app4S2 = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: 4, slot: 2 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(app4S2.status, 201);
    const approvedRev4 = await app4S2.json();
    assert.equal(approvedRev4.expense.status, "approved");

    // 9) Mark paid without slip -> 422; mark paid with ready slip -> paid + paid_at + slip_claims!
    const paidNoSlip = await expenseMarkPaidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/mark-paid`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: approvedRev4.expense.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(paidNoSlip.status, 422);

    const paidOk = await expenseMarkPaidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/mark-paid`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          expectedVersion: approvedRev4.expense.version,
          slipFileId: slip1.fileId,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(paidOk.status, 200);
    assertPrivateSecurityHeaders(paidOk, "POST /mark-paid");
    const paidBody = await paidOk.json();
    assert.equal(paidBody.expense.status, "paid");
    assert.ok(paidBody.expense.paidAt > 0);

    // Paid expense cannot be edited (409)
    const editPaid = await expenseDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { payee: "Tampered", expectedVersion: paidBody.expense.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(editPaid.status, 409);

    // Void without reason -> 422; void with reason -> terminal 'void', slip_claims STILL preserved (SEC19)
    const voidNoReason = await expenseVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/void`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: paidBody.expense.version, voidReason: "   " },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(voidNoReason.status, 422);

    const voidOk = await expenseVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/void`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          expectedVersion: paidBody.expense.version,
          voidReason: "Paid wrong amount; replacing",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(voidOk.status, 200);
    assert.equal((await voidOk.json()).expense.status, "void");

    // 10) SEC19: Same slip bytes on DIFFERENT expense in SAME tenant -> 409 DUPLICATE_SLIP even after void!
    const exp2Res = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          category: "item",
          amountSatang: 90000,
          payee: "Studio Props Co.",
          replacementOf: exp1.id,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(exp2Res.status, 201);
    const exp2 = (await exp2Res.json()).expense;
    assert.equal(exp2.replacementOf, exp1.id);

    const dupUpload = await uploadAndFinalizeFile({
      cookie: secretary.cookie,
      workspaceId: teamId,
      purpose: "expense_slip",
      targetId: exp2.id,
      originalName: "dup-slip.jpg",
      declaredMime: "image/jpeg",
      bytes: slipBytes,
    });
    assert.equal(dupUpload.finRes.status, 409);
    assert.equal((await dupUpload.finRes.json()).code, "DUPLICATE_SLIP");

    // Even attempting markPaid on approved exp2 reusing slip1.fileId -> 409 DUPLICATE_SLIP!
    const s2Sub = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp2.id}/submit`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: exp2.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp2.id }) }
    );
    assert.equal(s2Sub.status, 200);
    await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp2.id}/approvals`, {
        method: "POST",
        cookie: manager2.cookie,
        json: { decision: "approved", expectedRevision: 1, slot: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp2.id }) }
    );
    const s2App2 = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp2.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: 1, slot: 2 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp2.id }) }
    );
    const exp2Approved = (await s2App2.json()).expense;

    const dupMarkPaid = await expenseMarkPaidRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp2.id}/mark-paid`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: exp2Approved.version, slipFileId: slip1.fileId },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp2.id }) }
    );
    assert.equal(dupMarkPaid.status, 409);
    assert.equal((await dupMarkPaid.json()).code, "DUPLICATE_SLIP");

    // Same slip bytes in Tenant 2 -> ALLOWED without disclosing Tenant 1 (SEC19)
    const t2ExpRes = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${team2Id}/expenses`, {
        method: "POST",
        cookie: otherOwner.cookie,
        json: { category: "other", amountSatang: 50000, payee: "Tenant 2 Vendor" },
      }),
      { params: Promise.resolve({ workspaceId: team2Id }) }
    );
    const t2ExpId = (await t2ExpRes.json()).expense.id;
    const t2Slip = await uploadAndFinalizeFile({
      cookie: otherOwner.cookie,
      workspaceId: team2Id,
      purpose: "expense_slip",
      targetId: t2ExpId,
      originalName: "same-bytes-t2.jpg",
      declaredMime: "image/jpeg",
      bytes: slipBytes,
    });
    assert.equal(t2Slip.finRes.status, 200);
  });
});

describe("U05 Part 1 — Finance, Multi-Receipts, Anti-Multiplication Rollups (SEC22) & Invoice PDF", () => {
  it("runs §4.4 finance fixture, multi-receipt overpay/void recalculation, anti-multiplication rollup with 2 items + 2 receipts, and sandboxed PDF invoice", async () => {
    const owner = await signInWithOtp({
      email: "u05-fin-owner@example.test",
      name: "Fin Owner",
    });
    const manager = await signInWithOtp({
      email: "u05-fin-mgr@example.test",
      name: "Fin Manager",
    });
    const secretary = await signInWithOtp({
      email: "u05-fin-sec@example.test",
      name: "Fin Secretary",
    });
    const kol = await signInWithOtp({
      email: "u05-fin-kol@example.test",
      name: "Fin KOL",
    });
    const viewer = await signInWithOtp({
      email: "u05-fin-viewer@example.test",
      name: "Fin Viewer",
    });

    const teamId = await createTeamWorkspace(owner, "U05 Finance Team");
    await addWorkspaceMember(teamId, manager.userId, "manager");
    await addWorkspaceMember(teamId, secretary.userId, "secretary");
    await addWorkspaceMember(teamId, kol.userId, "kol");
    await addWorkspaceMember(teamId, viewer.userId, "viewer");

    // Configure approval slots: manager + owner (secretary creates expenses)
    await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: manager.userId },
            { slot: 2, primaryUserId: owner.userId },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    // Create 1 content item and attach 2 items to it (tests SEC22 anti-multiplication!)
    const contentRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Finance Campaign Video", publishDate: "2026-12-15" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const contentId = (await contentRes.json()).item.id;

    for (const itemName of ["Camera Rig", "Key Light"]) {
      const itRes = await itemsRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/items`, {
          method: "POST",
          cookie: owner.cookie,
          json: { name: itemName, status: "available" },
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      const itemId = (await itRes.json()).item.id;
      const linkRes = await contentItemItemsRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/content/${contentId}/items`, {
          method: "POST",
          cookie: owner.cookie,
          json: { itemId, quantity: 1 },
        }),
        { params: Promise.resolve({ workspaceId: teamId, contentId }) }
      );
      assert.equal(linkRes.status, 200);
    }

    // Create Finance (§4.4 fixture: fee=100000, commission=20000, bps=300, base='fee' -> net=117000)
    // Client attempting to set status='received' must fail 422 (SEC06)
    const statusTamper = await financesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances`, {
        method: "POST",
        cookie: owner.cookie,
        json: { contentId, feeSatang: 100000, status: "received" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(statusTamper.status, 422);

    const createFinRes = await financesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          contentId,
          feeSatang: 100000,
          commissionIncomeSatang: 20000,
          withholdingBps: 300,
          withholdingBase: "fee",
          dueDate: "2026-12-20",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(createFinRes.status, 201);
    const fin = (await createFinRes.json()).finance;
    assert.equal(fin.grossSatang, 120000);
    assert.equal(fin.withholdingSatang, 3000);
    assert.equal(fin.expectedNetSatang, 117000);
    assert.equal(fin.derivedStatus, "unpaid");

    // Upload invoice PDF & attach -> verify Content-Disposition: attachment + sandbox CSP
    const invUp = await uploadAndFinalizeFile({
      cookie: owner.cookie,
      workspaceId: teamId,
      purpose: "invoice",
      targetId: fin.id,
      originalName: "campaign-invoice.pdf",
      declaredMime: "application/pdf",
      bytes: makeTestPdf("INV-FIN-01"),
    });
    assert.equal(invUp.finRes.status, 200);

    const patchInv = await financeDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/finances/${fin.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { invoiceFileId: invUp.fileId, expectedVersion: fin.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, financeId: fin.id }) }
    );
    assert.equal(patchInv.status, 200);

    const invUrlRes = await fileDownloadUrlRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/files/${invUp.fileId}/download-url`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId, fileId: invUp.fileId }) }
    );
    assert.equal(invUrlRes.status, 200);
    const invToken = (await invUrlRes.json()).url.split("/api/v1/files/download/")[1];
    const pdfRes = await fileDownloadTokenRoute.GET(
      new Request(`${BASE_URL}/api/v1/files/download/${invToken}`),
      { params: Promise.resolve({ token: invToken }) }
    );
    assert.equal(pdfRes.status, 200);
    assert.match(pdfRes.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.match(pdfRes.headers.get("content-security-policy") ?? "", /sandbox/);

    // Upload receive slip & record 2 partial receipts (50000 + 67000 = 117000)
    const recFile = await uploadAndFinalizeFile({
      cookie: secretary.cookie,
      workspaceId: teamId,
      purpose: "receive",
      targetId: fin.id,
      originalName: "receive-1.jpg",
      declaredMime: "image/jpeg",
      bytes: makeTestJpeg(77),
    });
    assert.equal(recFile.finRes.status, 200);

    const r1Res = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances/${fin.id}/receipts`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          amountSatang: 50000,
          receivedDate: "2026-12-18",
          receiveFileId: recFile.fileId,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, financeId: fin.id }) }
    );
    assert.equal(r1Res.status, 201);
    assertPrivateSecurityHeaders(r1Res, "POST /receipts");
    const r1Body = await r1Res.json();
    assert.equal(r1Body.finance.receivedSatang, 50000);
    assert.equal(r1Body.finance.outstandingSatang, 67000);
    assert.equal(r1Body.finance.derivedStatus, "partial");

    // Over-receipt rejected (50000 + 67001 > 117000 -> 422)
    const overRec = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances/${fin.id}/receipts`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { amountSatang: 67001, receivedDate: "2026-12-19" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, financeId: fin.id }) }
    );
    assert.equal(overRec.status, 422);

    // Second receipt completes 117000 -> status 'received'
    const r2Res = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances/${fin.id}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        json: { amountSatang: 67000, receivedDate: "2026-12-19" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, financeId: fin.id }) }
    );
    assert.equal(r2Res.status, 201);
    const r2Body = await r2Res.json();
    assert.equal(r2Body.finance.receivedSatang, 117000);
    assert.equal(r2Body.finance.outstandingSatang, 0);
    assert.equal(r2Body.finance.derivedStatus, "received");

    // Create 1 content-linked approved+paid expense (15000), 1 content-linked approved-only expense (5000),
    // 1 content-linked draft expense (99999 - excluded), and 1 workspace overhead (content_id NULL) approved expense (25000)
    async function createAndApproveExpense({ linkedContentId, amountSatang, markPaid, seed }) {
      const cr = await expensesRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
          method: "POST",
          cookie: secretary.cookie,
          json: {
            contentId: linkedContentId,
            category: "management",
            amountSatang,
            payee: `Vendor-${seed}`,
          },
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      const e = (await cr.json()).expense;
      const sub = await expenseSubmitRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${e.id}/submit`, {
          method: "POST",
          cookie: secretary.cookie,
          json: { expectedVersion: e.version },
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: e.id }) }
      );
      assert.equal(sub.status, 200);
      await expenseApprovalsRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${e.id}/approvals`, {
          method: "POST",
          cookie: manager.cookie,
          json: { decision: "approved", expectedRevision: 1, slot: 1 },
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: e.id }) }
      );
      const app2 = await expenseApprovalsRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/expenses/${e.id}/approvals`, {
          method: "POST",
          cookie: owner.cookie,
          json: { decision: "approved", expectedRevision: 1, slot: 2 },
        }),
        { params: Promise.resolve({ workspaceId: teamId, expenseId: e.id }) }
      );
      const approvedExp = (await app2.json()).expense;
      if (markPaid) {
        const up = await uploadAndFinalizeFile({
          cookie: secretary.cookie,
          workspaceId: teamId,
          purpose: "expense_slip",
          targetId: e.id,
          originalName: `slip-${seed}.jpg`,
          declaredMime: "image/jpeg",
          bytes: makeTestJpeg(seed),
        });
        assert.equal(up.finRes.status, 200);
        const mp = await expenseMarkPaidRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/expenses/${e.id}/mark-paid`, {
            method: "POST",
            cookie: owner.cookie,
            json: { expectedVersion: approvedExp.version, slipFileId: up.fileId },
          }),
          { params: Promise.resolve({ workspaceId: teamId, expenseId: e.id }) }
        );
        assert.equal(mp.status, 200);
      }
      return e.id;
    }

    await createAndApproveExpense({ linkedContentId: contentId, amountSatang: 15000, markPaid: true, seed: 101 });
    await createAndApproveExpense({ linkedContentId: contentId, amountSatang: 5000, markPaid: false, seed: 102 });
    await createAndApproveExpense({ linkedContentId: null, amountSatang: 25000, markPaid: false, seed: 103 });
    // Draft expense should NOT be included in rollups
    await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { contentId, category: "other", amountSatang: 99999, payee: "Draft Only" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    // SEC22: With 2 linked items + 2 receipts, verify ZERO SUM multiplication!
    const listFinRes = await financesRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/finances`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(listFinRes.status, 200);
    assertPrivateSecurityHeaders(listFinRes, "GET /finances");
    const listFin = await listFinRes.json();
    assert.equal(listFin.items.length, 1);

    const row = listFin.items[0];
    assert.equal(row.expectedNetSatang, 117000, "expected_net must never be altered by expenses");
    assert.equal(row.receivedSatang, 117000, "2 receipts summed exactly once (no multiplication)");
    assert.equal(row.contentApprovedExpensesSatang, 20000, "15000 paid + 5000 approved = 20000 (NULL overhead excluded)");
    assert.equal(row.contentPaidExpensesSatang, 15000, "only paid content-linked expense counted");
    assert.equal(row.netAfterApprovedExpensesSatang, 97000, "117000 - 20000 = 97000");

    // Workspace summary includes NULL-content overhead expense (25000)
    assert.equal(listFin.summary.contentLinkedApprovedExpensesSatang, 20000);
    assert.equal(listFin.summary.unlinkedApprovedExpensesSatang, 25000);
    assert.equal(listFin.summary.workspaceApprovedExpensesSatang, 45000);
    assert.equal(listFin.summary.workspacePaidExpensesSatang, 15000);
    assert.equal(listFin.summary.workspaceNetAfterApprovedExpensesSatang, 72000);

    // Void receipt #2 (67000) -> row preserved (never deleted), derivedStatus recalculates to 'partial' (outstanding 67000)!
    const voidRecRes = await financeReceiptVoidRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${teamId}/finances/${fin.id}/receipts/${r2Body.receipt.id}/void`,
        {
          method: "POST",
          cookie: owner.cookie,
          json: { voidReason: "Bank transfer reversed" },
        }
      ),
      {
        params: Promise.resolve({
          workspaceId: teamId,
          financeId: fin.id,
          receiptId: r2Body.receipt.id,
        }),
      }
    );
    assert.equal(voidRecRes.status, 200);
    const afterVoid = await voidRecRes.json();
    assert.equal(afterVoid.finance.receivedSatang, 50000);
    assert.equal(afterVoid.finance.outstandingSatang, 67000);
    assert.equal(afterVoid.finance.derivedStatus, "partial");
    assert.equal(afterVoid.receipts.length, 2, "Voided receipt row must remain in append-only history");
    assert.ok(
      afterVoid.receipts.find((r) => r.id === r2Body.receipt.id && r.voidedAt !== null && r.voidReason === "Bank transfer reversed")
    );

    // KOL & Viewer denied 403 on all Finance routes (SEC11 / SEC22)
    for (const actor of [kol, viewer]) {
      const deniedList = await financesRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/finances`, { cookie: actor.cookie }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(deniedList.status, 403);
      const deniedDetail = await financeDetailRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/finances/${fin.id}`, { cookie: actor.cookie }),
        { params: Promise.resolve({ workspaceId: teamId, financeId: fin.id }) }
      );
      assert.equal(deniedDetail.status, 403);
    }
  });
});

describe("U05 Part 1 — Role-Based Dashboard A1 (§7.3), Template Security (SEC06/SEC09) & Static Audit", () => {
  it("computes exact role-scoped Dashboard cards without leaking KOL/Viewer financials, separates content/tasks, handles Personal workspace, and enforces template guards", async () => {
    const owner = await signInWithOtp({
      email: "u05-dash-owner@example.test",
      name: "Dash Owner",
    });
    const manager = await signInWithOtp({
      email: "u05-dash-mgr@example.test",
      name: "Dash Manager",
    });
    const secretary = await signInWithOtp({
      email: "u05-dash-sec@example.test",
      name: "Dash Secretary",
    });
    const kol1 = await signInWithOtp({
      email: "u05-dash-kol1@example.test",
      name: "Dash KOL 1",
    });
    const kol2 = await signInWithOtp({
      email: "u05-dash-kol2@example.test",
      name: "Dash KOL 2",
    });
    const viewer = await signInWithOtp({
      email: "u05-dash-viewer@example.test",
      name: "Dash Viewer",
    });

    const teamId = await createTeamWorkspace(owner, "U05 Dashboard Team");
    await addWorkspaceMember(teamId, manager.userId, "manager");
    await addWorkspaceMember(teamId, secretary.userId, "secretary");
    await addWorkspaceMember(teamId, kol1.userId, "kol");
    await addWorkspaceMember(teamId, kol2.userId, "kol");
    await addWorkspaceMember(teamId, viewer.userId, "viewer");

    // Approval slots for pending approvals action list
    await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: manager.userId },
            { slot: 2, primaryUserId: owner.userId },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    // Create 2 jobs: J1 accepted (assign kol1 300000, kol2 500000), J2 accepted (assign kol2 400000 only)
    const j1Res = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Summer Promo J1", budgetSatang: 1000000, mode: "online" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const j1 = (await j1Res.json()).job;
    await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/jobs/${j1.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { status: "accepted", expectedVersion: j1.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, jobId: j1.id }) }
    );
    await jobAssignRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/jobs/${j1.id}/assignments`, {
        method: "POST",
        cookie: owner.cookie,
        json: { assigneeUserId: kol1.userId, feeSatang: 300000 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, jobId: j1.id }) }
    );
    await jobAssignRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/jobs/${j1.id}/assignments`, {
        method: "POST",
        cookie: owner.cookie,
        json: { assigneeUserId: kol2.userId, feeSatang: 500000 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, jobId: j1.id }) }
    );

    const j2Res = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Winter Promo J2", budgetSatang: 800000, mode: "online" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const j2 = (await j2Res.json()).job;
    await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/jobs/${j2.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { status: "accepted", expectedVersion: j2.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, jobId: j2.id }) }
    );
    await jobAssignRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/jobs/${j2.id}/assignments`, {
        method: "POST",
        cookie: owner.cookie,
        json: { assigneeUserId: kol2.userId, feeSatang: 400000 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, jobId: j2.id }) }
    );

    // Set fixed received_at in Dec 2026 Bangkok for deterministic period assertion
    const dec10Utc = Date.parse("2026-12-10T05:00:00.000Z"); // 12:00 Bangkok
    await db
      .prepare(`UPDATE jobs SET received_at = ? WHERE workspace_id = ?`)
      .bind(dec10Utc, teamId)
      .run();

    // Create contents for fixed "today" = 2026-12-15 Bangkok:
    // C1 (kol1): due today (2026-12-15), has waiting submission
    // C2 (kol2): overdue (2026-12-10), has changes_requested
    // C3 (owner standalone): published (2026-12-14)
    const c1Res = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "KOL1 Due Today Video",
          jobId: j1.id,
          assignedTo: kol1.userId,
          status: "reviewing",
          publishDate: "2026-12-15",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const c1 = (await c1Res.json()).item;
    await contentSubmissionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content/${c1.id}/submissions`, {
        method: "POST",
        cookie: kol1.cookie,
        json: { url: "https://example.test/draft-kol1", note: "Ready for review" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, contentId: c1.id }) }
    );

    const c2Res = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "KOL2 Overdue Video",
          jobId: j1.id,
          assignedTo: kol2.userId,
          status: "editing",
          publishDate: "2026-12-10",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const c2 = (await c2Res.json()).item;
    const c2Sub = await contentSubmissionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content/${c2.id}/submissions`, {
        method: "POST",
        cookie: kol2.cookie,
        json: { url: "https://example.test/draft-kol2" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, contentId: c2.id }) }
    );
    const c2SubId = (await c2Sub.json()).submission.id;
    await contentReviewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content/${c2.id}/reviews`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          submissionId: c2SubId,
          decision: "changes_requested",
          comment: "Fix intro hook",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, contentId: c2.id }) }
    );

    const c3Res = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Published Standalone",
          status: "editing",
          publishDate: "2026-12-14",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const c3 = (await c3Res.json()).item;
    // Add published link and mark published (standalone content without job)
    await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamId}/content/${c3.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          status: "published",
          links: [{ linkType: "published", platform: "tiktok", url: "https://tiktok.com/@test/1" }],
          expectedVersion: c3.version,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId, contentId: c3.id }) }
    );

    // Create 1 task due today (assigned to kol1) & 1 overdue task (unassigned) -> separate counts from content!
    await tasksRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/tasks`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "KOL1 Cut Clip",
          contentId: c1.id,
          assignedTo: kol1.userId,
          dueDate: "2026-12-15",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    await tasksRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/tasks`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Team Overdue Prop Check", dueDate: "2026-12-11" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    // Create finance on C1 (expectedNet=117000, due 2026-12-20, receipt 50000 on 2026-12-12)
    const finRes = await financesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          contentId: c1.id,
          feeSatang: 100000,
          commissionIncomeSatang: 20000,
          withholdingBps: 300,
          withholdingBase: "fee",
          dueDate: "2026-12-20",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const finId = (await finRes.json()).finance.id;
    await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances/${finId}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        json: { amountSatang: 50000, receivedDate: "2026-12-12" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, financeId: finId }) }
    );

    // Create & submit pending expense by secretary -> appears in manager & owner pendingExpenseApprovals
    const pExpRes = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { category: "other", amountSatang: 12000, payee: "Pending Coffee" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const pExp = (await pExpRes.json()).expense;
    await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${pExp.id}/submit`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { expectedVersion: pExp.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: pExp.id }) }
    );

    const fixedNowMs = Date.parse("2026-12-15T05:00:00.000Z"); // 2026-12-15 12:00 Bangkok

    // 1) Owner Dashboard
    const ownerScope = await resolveScope(new Headers({ cookie: owner.cookie }), teamId);
    const ownerDash = await getScopedDashboard(ownerScope, { nowMs: fixedNowMs });
    assert.equal(ownerDash.period.today, "2026-12-15");
    assert.deepEqual(ownerDash.dueToday, { contentCount: 1, taskCount: 1 });
    assert.deepEqual(ownerDash.overdue, { contentCount: 1, taskCount: 1 });
    assert.deepEqual(ownerDash.waitingReview, { count: 1 });
    assert.equal(ownerDash.acceptedJobs?.count, 2);
    assert.equal(ownerDash.acceptedJobs?.deltaPct, null, "Prior denominator 0 must yield null deltaPct");
    assert.equal(ownerDash.financials?.receivedSatang, 50000);
    assert.equal(ownerDash.financials?.outstandingSatang, 67000);
    assert.equal(ownerDash.financials?.receivedDeltaPct, null);
    assert.equal("myAgreedFee" in ownerDash, false);
    assert.equal(ownerDash.weeklyOutput.totalPublished, 1);
    assert.equal(ownerDash.actionList.pendingExpenseApprovals?.length, 1);
    assert.equal(ownerDash.actionList.changesRequested?.length, 1);

    // 2) KOL1 Dashboard: ONLY own job (J1 -> count 1), own content/tasks, own agreed fee (300000), ZERO financials or KOL2 leaks!
    const kol1Scope = await resolveScope(new Headers({ cookie: kol1.cookie }), teamId);
    const kol1Dash = await getScopedDashboard(kol1Scope, { nowMs: fixedNowMs });
    assert.deepEqual(kol1Dash.dueToday, { contentCount: 1, taskCount: 1 });
    assert.deepEqual(kol1Dash.overdue, { contentCount: 0, taskCount: 0 });
    assert.deepEqual(kol1Dash.waitingReview, { count: 1 });
    assert.equal(kol1Dash.acceptedJobs?.count, 1);
    assert.equal("financials" in kol1Dash, false, "KOL must have ZERO financials field");
    assert.equal("pendingExpenseApprovals" in kol1Dash.actionList, false);
    assert.equal(kol1Dash.myAgreedFee?.totalSatang, 300000);
    assert.equal(kol1Dash.myAgreedFee?.disclaimerCode, "AGREED_FEE_NOT_ACTUAL_RECEIPT");
    assert.equal(kol1Dash.actionList.changesRequested?.length, 0, "KOL1 must not see KOL2 changesRequested");

    // 3) Viewer Dashboard: team production counts, ZERO financials, ZERO myAgreedFee, ZERO pendingExpenseApprovals!
    const viewerScope = await resolveScope(new Headers({ cookie: viewer.cookie }), teamId);
    const viewerDash = await getScopedDashboard(viewerScope, { nowMs: fixedNowMs });
    assert.deepEqual(viewerDash.dueToday, { contentCount: 1, taskCount: 1 });
    assert.deepEqual(viewerDash.overdue, { contentCount: 1, taskCount: 1 });
    assert.equal("financials" in viewerDash, false, "Viewer must have ZERO financials field");
    assert.equal("myAgreedFee" in viewerDash, false);
    assert.equal("pendingExpenseApprovals" in viewerDash.actionList, false);

    // 4) Personal workspace Dashboard: production + ideas + tasks, NO team approval placeholder!
    const personalScope = await resolveScope(
      new Headers({ cookie: owner.cookie }),
      owner.personalWorkspaceId
    );
    const personalDash = await getScopedDashboard(personalScope, { nowMs: fixedNowMs });
    assert.equal(personalDash.workspaceKind, "personal");
    assert.equal("pendingExpenseApprovals" in personalDash.actionList, false);
    assert.ok(Array.isArray(personalDash.actionList.unscheduledIdeas));

    // 5) HTTP GET /dashboard headers + disabled summary module -> 404 MODULE_DISABLED
    const httpDash = await dashboardRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/dashboard?from=2026-12-01&to=2026-12-31`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(httpDash.status, 200);
    assertPrivateSecurityHeaders(httpDash, "GET /dashboard");

    await db
      .prepare(
        `UPDATE workspace_modules SET enabled = 0 WHERE workspace_id = ? AND module_key = 'summary'`
      )
      .bind(teamId)
      .run();
    const disabledDash = await dashboardRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/dashboard`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(disabledDash.status, 404);
    assert.equal((await disabledDash.json()).code, "MODULE_DISABLED");

    // 6) Templates SEC06 / SEC09: cannot inject approved, paid, role, or workspace_id
    for (const forbiddenDefaults of [
      { approved: true },
      { paid: true },
      { role: "owner" },
      { workspace_id: teamId },
      { status: "published" },
    ]) {
      const badTpl = await templatesRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamId}/templates`, {
          method: "POST",
          cookie: owner.cookie,
          json: {
            moduleKey: "content",
            audience: "creator",
            name: "Bad Template",
            defaults: forbiddenDefaults,
          },
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(
        badTpl.status,
        422,
        `Template must reject forbidden defaults ${JSON.stringify(forbiddenDefaults)}`
      );
    }

    // 7) Static guard: 0 direct D1 calls outside DAL in src/app/api/v1/workspaces/
    const routeFiles = walkFiles(resolve(process.cwd(), "src/app/api/v1/workspaces"));
    for (const file of routeFiles) {
      const src = readFileSync(file, "utf8");
      assert.equal(
        /bindings\.db|\.prepare\(/.test(src),
        false,
        `Direct DB access prohibited in API route: ${file}`
      );
    }
  });

  it("6) U05 Phase 2 UI contracts: status shapes, satang parser, TH/EN dictionary parity, scoped expense/finance search, and SSR guards", async () => {
    // a) Status canonical mapping & shapes
    assert.equal(resolveCanonicalStatus("unpaid"), "idea");
    assert.equal(getStatusShapeName(resolveCanonicalStatus("unpaid")), "hollow-circle");
    assert.equal(resolveCanonicalStatus("partial"), "production");
    assert.equal(getStatusShapeName(resolveCanonicalStatus("partial")), "half-circle");
    assert.equal(resolveCanonicalStatus("received"), "approved");
    assert.equal(getStatusShapeName(resolveCanonicalStatus("received")), "check");
    assert.equal(resolveCanonicalStatus("draft"), "idea");
    assert.equal(resolveCanonicalStatus("pending"), "review");
    assert.equal(resolveCanonicalStatus("approved"), "approved");
    assert.equal(resolveCanonicalStatus("paid"), "approved");
    assert.equal(resolveCanonicalStatus("rejected"), "blocked");
    assert.equal(resolveCanonicalStatus("void"), "blocked");

    // b) Pure string satang parser & client preview mirror (§4.4, zero float drift)
    assert.equal(parseThbToSatang("1000"), 100000);
    assert.equal(parseThbToSatang("1,234.56"), 123456);
    assert.equal(parseThbToSatang("19.99"), 1999);
    assert.equal(parseThbToSatang("0", { allowZero: true }), 0);
    assert.equal(parseThbToSatang("0", { allowZero: false }), null);
    assert.equal(parseThbToSatang("-50"), null);
    assert.equal(parseThbToSatang("12.345"), null);
    assert.equal(parseThbToSatang("abc"), null);
    assert.equal(satangToThbInput(123456), "1234.56");
    assert.equal(satangToThbInput(50000), "500");

    const preview = computeFinancePreview({
      feeSatang: 333333,
      commissionIncomeSatang: 100000,
      withholdingBps: 300,
      withholdingBase: "fee",
      receivedSatang: 100000,
    });
    const dalNumbers = computeFinanceNumbers({
      feeSatang: 333333,
      commissionIncomeSatang: 100000,
      withholdingBps: 300,
      withholdingBase: "fee",
      receivedSatang: 100000,
    });
    assert.deepEqual(preview, dalNumbers);

    // c) TH / EN dictionary key parity, non-empty values, zero em dashes, mandatory KOL disclaimer
    const thDict = JSON.parse(
      readFileSync(resolve(process.cwd(), "src/messages/v1/th.json"), "utf8")
    );
    const enDict = JSON.parse(
      readFileSync(resolve(process.cwd(), "src/messages/v1/en.json"), "utf8")
    );
    const collectKeys = (obj, prefix = "") => {
      const keys = [];
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === "object" && !Array.isArray(v)) {
          keys.push(...collectKeys(v, path));
        } else {
          assert.equal(typeof v, "string", `Expected string at ${path}`);
          assert.ok(v.trim().length > 0, `Empty translation string at ${path}`);
          assert.equal(
            v.includes("—"),
            false,
            `Em dash forbidden in dictionary copy at ${path}`
          );
          keys.push(path);
        }
      }
      return keys.sort();
    };
    assert.deepEqual(collectKeys(thDict), collectKeys(enDict));
    assert.equal(
      thDict.summary.myAgreedFeeDisclaimer,
      "ค่าตัวที่ตกลง ไม่ใช่ยอดรับเงินจริง"
    );
    assert.equal(
      enDict.summary.myAgreedFeeDisclaimer,
      "Agreed fee, not actual receipt"
    );

    // d) Scoped search includes expense & finance for staff, excludes for KOL & Viewer
    const owner = await signInWithOtp({
      email: "u05-p2-owner@example.com",
      name: "P2 Owner",
      ip: "203.0.113.91",
    });
    const kol = await signInWithOtp({
      email: "u05-p2-kol@example.com",
      name: "P2 KOL",
      ip: "203.0.113.92",
    });
    const viewer = await signInWithOtp({
      email: "u05-p2-viewer@example.com",
      name: "P2 Viewer",
      ip: "203.0.113.93",
    });

    const teamId = await createTeamWorkspace(owner, "U05 Phase2 Search Team");
    await addWorkspaceMember(teamId, kol.userId, "kol");
    await addWorkspaceMember(teamId, viewer.userId, "viewer");

    const contentRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "UniqueFinSearchCampaign99",
          status: "editing",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(contentRes.status, 201);
    const contentId = (await contentRes.json()).item.id;

    const expRes = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          category: "management",
          contentId,
          amountSatang: 250000,
          payee: "UniqueVendorSearch77",
          description: "Studio lighting rental",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(expRes.status, 201);

    const finRes = await financesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          contentId,
          feeSatang: 500000,
          commissionIncomeSatang: 0,
          withholdingBps: 300,
          withholdingBase: "fee",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(finRes.status, 201);

    const ownerExpSearch = await searchRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/search?q=UniqueVendorSearch77`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(ownerExpSearch.status, 200);
    const ownerExpItems = (await ownerExpSearch.json()).items;
    assert.ok(
      ownerExpItems.some(
        (i) => i.entityType === "expense" && i.section === "expenses"
      ),
      "Owner search must return matching expense"
    );

    const ownerFinSearch = await searchRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/search?q=UniqueFinSearchCampaign99`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(ownerFinSearch.status, 200);
    const ownerFinItems = (await ownerFinSearch.json()).items;
    assert.ok(
      ownerFinItems.some(
        (i) => i.entityType === "finance" && i.section === "finance"
      ),
      "Owner search must return matching finance record"
    );

    // KOL and Viewer must receive 0 expense/finance search matches
    for (const restrictedUser of [kol, viewer]) {
      const rExp = await searchRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamId}/search?q=UniqueVendorSearch77`, {
          cookie: restrictedUser.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(rExp.status, 200);
      const rExpItems = (await rExp.json()).items;
      assert.equal(
        rExpItems.some((i) => i.entityType === "expense"),
        false,
        "Restricted role must never receive expense search hits"
      );

      const rFin = await searchRoute.GET(
        makeRequest(
          `/api/v1/workspaces/${teamId}/search?q=UniqueFinSearchCampaign99`,
          { cookie: restrictedUser.cookie }
        ),
        { params: Promise.resolve({ workspaceId: teamId }) }
      );
      assert.equal(rFin.status, 200);
      const rFinItems = (await rFin.json()).items;
      assert.equal(
        rFinItems.some((i) => i.entityType === "finance"),
        false,
        "Restricted role must never receive finance search hits"
      );
    }

    // e) Static SSR page guard check: 0 direct DB calls & early restricted return in expenses/finance
    for (const relPath of [
      "src/app/(v1)/[locale]/w/[workspaceId]/expenses/page.tsx",
      "src/app/(v1)/[locale]/w/[workspaceId]/finance/page.tsx",
      "src/app/(v1)/[locale]/w/[workspaceId]/summary/page.tsx",
    ]) {
      const pageSrc = readFileSync(resolve(process.cwd(), relPath), "utf8");
      assert.equal(
        /bindings\.db|\.prepare\(/.test(pageSrc),
        false,
        `Direct DB access prohibited in SSR page ${relPath}`
      );
    }
    const expPageSrc = readFileSync(
      resolve(process.cwd(), "src/app/(v1)/[locale]/w/[workspaceId]/expenses/page.tsx"),
      "utf8"
    );
    assert.ok(
      expPageSrc.indexOf('scope.role === "kol" || scope.role === "viewer"') <
        expPageSrc.indexOf("listScopedExpenses("),
      "expenses/page.tsx must guard KOL/Viewer before calling listScopedExpenses"
    );
    const finPageSrc = readFileSync(
      resolve(process.cwd(), "src/app/(v1)/[locale]/w/[workspaceId]/finance/page.tsx"),
      "utf8"
    );
    assert.ok(
      finPageSrc.indexOf('scope.role === "kol" || scope.role === "viewer"') <
        finPageSrc.indexOf("listScopedFinances("),
      "finance/page.tsx must guard KOL/Viewer before calling listScopedFinances"
    );
  });
});

describe("U05 QA Regression Fixes (T-028 to T-032)", () => {
  it("T-028: prevents dual-approval deadlock, auto-selects feasible slot, rejects deadlocking slot 409, and allows owner reset-revision with 1 approval present", async () => {
    const owner = await signInWithOtp({
      email: "u05-t028-owner@example.test",
      name: "T028 Owner",
    });
    const manager = await signInWithOtp({
      email: "u05-t028-mgr@example.test",
      name: "T028 Manager",
    });
    const secretary = await signInWithOtp({
      email: "u05-t028-sec@example.test",
      name: "T028 Secretary",
    });
    const manager2 = await signInWithOtp({
      email: "u05-t028-mgr2@example.test",
      name: "T028 Manager 2",
    });

    const teamId = await createTeamWorkspace(owner, "U05 T028 Deadlock Team");
    await addWorkspaceMember(teamId, manager.userId, "manager");
    await addWorkspaceMember(teamId, secretary.userId, "secretary");
    await addWorkspaceMember(teamId, manager2.userId, "manager");

    // Slot 1: { Owner, Secretary }, Slot 2: { Owner, null }
    const slotsRes = await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId, backupUserId: secretary.userId },
            { slot: 2, primaryUserId: owner.userId, backupUserId: null },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(slotsRes.status, 200);

    // Manager creates & submits expense #1
    const c1 = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: manager.cookie,
        json: { category: "item", amountSatang: 40000, payee: "T028 Props" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(c1.status, 201);
    const exp1 = (await c1.json()).expense;

    const sub1 = await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/submit`, {
        method: "POST",
        cookie: manager.cookie,
        json: { expectedVersion: exp1.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(sub1.status, 200);

    // Owner detail MUST expose ONLY slot 2 as feasible (never slot 1, which would deadlock slot 2)
    const ownerDetRes = await expenseDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(ownerDetRes.status, 200);
    const ownerDet = await ownerDetRes.json();
    assert.deepEqual(ownerDet.eligibleSlotsForCurrentUser, [2]);
    assert.equal(ownerDet.canCurrentUserApprove, true);
    assert.equal(ownerDet.needsRevisionReset, false);

    // Secretary detail exposes slot 1 as feasible
    const secDetRes = await expenseDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}`, {
        cookie: secretary.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    const secDet = await secDetRes.json();
    assert.deepEqual(secDet.eligibleSlotsForCurrentUser, [1]);
    assert.equal(secDet.canCurrentUserApprove, true);

    // Explicitly requesting deadlocking Slot 1 as Owner MUST return 409 CONFLICT
    const deadlockSlotReq = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: 1, slot: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(deadlockSlotReq.status, 409);
    assert.equal((await deadlockSlotReq.json()).code, "CONFLICT");

    // Auto-selecting slot (omitting slot) as Owner MUST choose Slot 2
    const ownerAutoApp = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(ownerAutoApp.status, 201);
    const afterOwnerApp = await ownerAutoApp.json();
    assert.equal(afterOwnerApp.approval.slot, 2);
    assert.equal(afterOwnerApp.expense.status, "pending");

    // Secretary approves Slot 1 -> expense becomes approved!
    const secApp = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp1.id}/approvals`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { decision: "approved", expectedRevision: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp1.id }) }
    );
    assert.equal(secApp.status, 201);
    const afterSecApp = await secApp.json();
    assert.equal(afterSecApp.approval.slot, 1);
    assert.equal(afterSecApp.expense.status, "approved");

    // Deadlock case with 1 existing approval:
    // Slot 1 = { Owner, Manager2 }, Slot 2 = { Owner, Secretary }
    await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId, backupUserId: manager2.userId },
            { slot: 2, primaryUserId: owner.userId, backupUserId: secretary.userId },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );

    const c2 = await expensesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses`, {
        method: "POST",
        cookie: manager.cookie,
        json: { category: "other", amountSatang: 30000, payee: "T028 Deadlock Reset" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const exp2 = (await c2.json()).expense;
    await expenseSubmitRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp2.id}/submit`, {
        method: "POST",
        cookie: manager.cookie,
        json: { expectedVersion: exp2.version },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp2.id }) }
    );

    // Owner approves Slot 1 (feasible while Secretary is active in Slot 2)
    const exp2App1 = await expenseApprovalsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp2.id}/approvals`, {
        method: "POST",
        cookie: owner.cookie,
        json: { decision: "approved", expectedRevision: 1, slot: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp2.id }) }
    );
    assert.equal(exp2App1.status, 201);

    // Owner removes Secretary from Slot 2 (leaving only Owner in Slot 2, who already decided Slot 1)
    const dropSecRes = await approvalSlotsRoute.PUT(
      makeRequest(`/api/v1/workspaces/${teamId}/approval-slots`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          slots: [
            { slot: 1, primaryUserId: owner.userId, backupUserId: manager2.userId },
            { slot: 2, primaryUserId: owner.userId, backupUserId: null },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(dropSecRes.status, 200);

    // Remaining open Slot 2 has 0 valid candidates distinct from decided approver (Owner) -> needsRevisionReset = true
    const deadlockedDetRes = await expenseDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp2.id}`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp2.id }) }
    );
    const deadlockedDet = await deadlockedDetRes.json();
    assert.equal(deadlockedDet.expense.status, "pending");
    assert.equal(deadlockedDet.expense.approvalsCount, 1);
    assert.equal(deadlockedDet.needsRevisionReset, true);
    assert.equal(deadlockedDet.canCurrentUserApprove, false);

    // Owner unlocks via reset-revision even with 1 approval present -> draft rev 2
    const resetRes = await expenseResetRevisionRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/expenses/${exp2.id}/reset-revision`, {
        method: "POST",
        cookie: owner.cookie,
        json: { expectedVersion: deadlockedDet.expense.version, reason: "Unlock deadlocked revision" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, expenseId: exp2.id }) }
    );
    assert.equal(resetRes.status, 200);
    const resetBody = await resetRes.json();
    assert.equal(resetBody.expense.status, "draft");
    assert.equal(resetBody.expense.revision, 2);
    assert.equal(resetBody.needsRevisionReset, false);
  });

  it("T-029: IdempotencyKeyManager preserves key across retries, replays 200 with 1 D1 row, and rotates on payload change or 2xx clear", async () => {
    let seq = 0;
    const manager = createIdempotencyKeyManager(() => {
      seq += 1;
      return `idem-test-key-${seq}`;
    });

    const payloadA = { amountSatang: 50000, receivedDate: "2026-12-18", receiveFileId: null };
    const payloadASameOrderDiff = { receiveFileId: null, receivedDate: "2026-12-18", amountSatang: 50000 };
    const k1 = manager.getOrCreateKey("finance:receipt:create:f1", payloadA);
    assert.equal(k1, "idem-test-key-1");

    // Retrying same payload after dropped response returns exact same key
    const k1Retry = manager.getOrCreateKey("finance:receipt:create:f1", payloadASameOrderDiff);
    assert.equal(k1Retry, k1);

    // Changing payload rotates key automatically (prevents 409 IDEMPOTENCY_PAYLOAD_MISMATCH)
    const k2 = manager.getOrCreateKey("finance:receipt:create:f1", {
      ...payloadA,
      amountSatang: 60000,
    });
    assert.equal(k2, "idem-test-key-2");

    // Clearing on confirmed 2xx allocates fresh key for next distinct submission
    manager.clear("finance:receipt:create:f1");
    assert.equal(manager.peek("finance:receipt:create:f1"), null);
    const k3 = manager.getOrCreateKey("finance:receipt:create:f1", payloadA);
    assert.equal(k3, "idem-test-key-3");

    manager.clearAll();
    assert.equal(manager.peek("finance:receipt:create:f1"), null);

    // End-to-end replay test against POST /finances/[id]/receipts
    const owner = await signInWithOtp({
      email: "u05-t029-owner@example.test",
      name: "T029 Owner",
    });
    const teamId = await createTeamWorkspace(owner, "U05 T029 Idempotency Team");
    const cRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "T029 Replay Campaign" },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const contentId = (await cRes.json()).item.id;
    const finRes = await financesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          contentId,
          feeSatang: 100000,
          commissionIncomeSatang: 0,
          withholdingBps: 0,
          withholdingBase: "fee",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const finId = (await finRes.json()).finance.id;

    const liveKey = manager.getOrCreateKey(`finance:receipt:create:${finId}`, payloadA);
    const firstTry = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances/${finId}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: liveKey,
        json: payloadA,
      }),
      { params: Promise.resolve({ workspaceId: teamId, financeId: finId }) }
    );
    assert.equal(firstTry.status, 201);

    // Simulate response drop: client retries with same manager key
    const retryKey = manager.getOrCreateKey(`finance:receipt:create:${finId}`, payloadA);
    assert.equal(retryKey, liveKey);
    const retryRes = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances/${finId}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: retryKey,
        json: payloadA,
      }),
      { params: Promise.resolve({ workspaceId: teamId, financeId: finId }) }
    );
    assert.equal(retryRes.status, 200);
    const retryBody = await retryRes.json();
    assert.equal(retryBody.replayed, true);
    assert.equal(retryBody.receipts.length, 1);

    const dbCount = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM finance_receipts WHERE workspace_id = ? AND finance_id = ?`)
      .bind(teamId, finId)
      .first();
    assert.equal(Number(dbCount.cnt), 1);
  });

  it("T-030: receivedFrom/receivedTo filters finances by non-void receipt received_date even when due_date is next month", async () => {
    const owner = await signInWithOtp({
      email: "u05-t030-owner@example.test",
      name: "T030 Owner",
    });
    const teamId = await createTeamWorkspace(owner, "U05 T030 Received Filter Team");

    const c1 = (
      await (
        await contentRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/content`, {
            method: "POST",
            cookie: owner.cookie,
            json: { title: "T030 Early Paid Next-Month Due" },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).item;

    const c2 = (
      await (
        await contentRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/content`, {
            method: "POST",
            cookie: owner.cookie,
            json: { title: "T030 Unpaid Current-Month Due" },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).item;

    // F1: due next month (2027-01-15), received this month (2026-12-20)
    const f1 = (
      await (
        await financesRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/finances`, {
            method: "POST",
            cookie: owner.cookie,
            json: {
              contentId: c1.id,
              feeSatang: 100000,
              commissionIncomeSatang: 0,
              withholdingBps: 0,
              withholdingBase: "fee",
              dueDate: "2027-01-15",
            },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).finance;

    // F2: due this month (2026-12-25), unpaid
    const f2 = (
      await (
        await financesRoute.POST(
          makeRequest(`/api/v1/workspaces/${teamId}/finances`, {
            method: "POST",
            cookie: owner.cookie,
            json: {
              contentId: c2.id,
              feeSatang: 80000,
              commissionIncomeSatang: 0,
              withholdingBps: 0,
              withholdingBase: "fee",
              dueDate: "2026-12-25",
            },
          }),
          { params: Promise.resolve({ workspaceId: teamId }) }
        )
      ).json()
    ).finance;

    const recRes = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamId}/finances/${f1.id}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        json: { amountSatang: 50000, receivedDate: "2026-12-20" },
      }),
      { params: Promise.resolve({ workspaceId: teamId, financeId: f1.id }) }
    );
    assert.equal(recRes.status, 201);
    const receiptId = (await recRes.json()).receipt.id;

    // Filtering by receivedFrom/receivedTo returns ONLY f1 (even though f1.dueDate is 2027-01-15)
    const byRecRes = await financesRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${teamId}/finances?receivedFrom=2026-12-01&receivedTo=2026-12-31`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal(byRecRes.status, 200);
    const byRec = await byRecRes.json();
    assert.deepEqual(
      byRec.items.map((x) => x.id),
      [f1.id]
    );

    // Filtering by dueFrom/dueTo returns ONLY f2
    const byDueRes = await financesRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${teamId}/finances?dueFrom=2026-12-01&dueTo=2026-12-31`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    const byDue = await byDueRes.json();
    assert.deepEqual(
      byDue.items.map((x) => x.id),
      [f2.id]
    );

    // Voiding the receipt removes f1 from receivedFrom/receivedTo filter
    const voidRes = await financeReceiptVoidRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${teamId}/finances/${f1.id}/receipts/${receiptId}/void`,
        {
          method: "POST",
          cookie: owner.cookie,
          json: { voidReason: "Reversed transfer" },
        }
      ),
      { params: Promise.resolve({ workspaceId: teamId, financeId: f1.id, receiptId }) }
    );
    assert.equal(voidRes.status, 200);

    const afterVoidRec = await financesRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${teamId}/finances?receivedFrom=2026-12-01&receivedTo=2026-12-31`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: teamId }) }
    );
    assert.equal((await afterVoidRec.json()).items.length, 0);

    // Dashboard drill-down links: received uses receivedFrom/receivedTo, outstanding uses dueFrom/dueTo
    const summarySrc = readFileSync(
      resolve(process.cwd(), "src/components/v1/summary/SummaryDashboardClient.tsx"),
      "utf8"
    );
    assert.ok(summarySrc.includes("?receivedFrom="), "Received KPI must drill with receivedFrom");
    assert.ok(summarySrc.includes("&receivedTo="), "Received KPI must drill with receivedTo");
    assert.ok(summarySrc.includes("?dueFrom="), "Outstanding KPI must drill with dueFrom");
  });

  it("T-031 & T-032: receipt draft fields guard isDirty and disabled module SSR pages call notFound()", () => {
    const finClientSrc = readFileSync(
      resolve(process.cwd(), "src/components/v1/finance/FinanceWorkspaceClient.tsx"),
      "utf8"
    );
    assert.ok(finClientSrc.includes('receiptAmountThb.trim() !== ""'));
    assert.ok(finClientSrc.includes("receiptSlipFileId !== null"));
    assert.ok(finClientSrc.includes("receiptDate !== defaultReceiptDate"));
    assert.ok(finClientSrc.includes('voidReceiptReason.trim() !== ""'));
    assert.equal(
      /crypto\.randomUUID\(/.test(finClientSrc),
      false,
      "FinanceWorkspaceClient must not generate fresh randomUUID per request"
    );

    const expClientSrc = readFileSync(
      resolve(process.cwd(), "src/components/v1/expenses/ExpensesWorkspaceClient.tsx"),
      "utf8"
    );
    assert.equal(
      /crypto\.randomUUID\(/.test(expClientSrc),
      false,
      "ExpensesWorkspaceClient must not generate fresh randomUUID per request"
    );

    for (const relPath of [
      "src/app/(v1)/[locale]/w/[workspaceId]/expenses/page.tsx",
      "src/app/(v1)/[locale]/w/[workspaceId]/finance/page.tsx",
      "src/app/(v1)/[locale]/w/[workspaceId]/summary/page.tsx",
    ]) {
      const src = readFileSync(resolve(process.cwd(), relPath), "utf8");
      assert.ok(
        src.includes('from "next/navigation"') && src.includes("notFound()"),
        `${relPath} must call notFound() when module is disabled`
      );
    }

    const notFoundSrc = readFileSync(
      resolve(process.cwd(), "src/app/(v1)/[locale]/w/[workspaceId]/not-found.tsx"),
      "utf8"
    );
    assert.ok(notFoundSrc.includes("useOptionalV1Shell"));
    assert.ok(notFoundSrc.includes('data-v1-not-found="true"'));
  });
});
