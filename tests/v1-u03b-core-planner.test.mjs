import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { getPlatformProxy } from "wrangler";
import * as authOtpSendRoute from "@/app/api/v1/auth/otp/send/route";
import * as authOtpVerifyRoute from "@/app/api/v1/auth/otp/verify/route";
import * as calendarRoute from "@/app/api/v1/workspaces/[workspaceId]/calendar/route";
import * as contentDuplicateRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/duplicate/route";
import * as contentItemRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/route";
import * as contentRoute from "@/app/api/v1/workspaces/[workspaceId]/content/route";
import * as favouritesRoute from "@/app/api/v1/workspaces/[workspaceId]/favourites/route";
import * as pillarItemRoute from "@/app/api/v1/workspaces/[workspaceId]/pillars/[pillarId]/route";
import * as pillarsRoute from "@/app/api/v1/workspaces/[workspaceId]/pillars/route";
import * as referenceItemRoute from "@/app/api/v1/workspaces/[workspaceId]/references/[referenceId]/route";
import * as referencesRoute from "@/app/api/v1/workspaces/[workspaceId]/references/route";
import * as savedViewItemRoute from "@/app/api/v1/workspaces/[workspaceId]/saved-views/[viewId]/route";
import * as savedViewsRoute from "@/app/api/v1/workspaces/[workspaceId]/saved-views/route";
import * as settingsRoute from "@/app/api/v1/workspaces/[workspaceId]/settings/route";
import * as taskItemRoute from "@/app/api/v1/workspaces/[workspaceId]/tasks/[taskId]/route";
import * as tasksRoute from "@/app/api/v1/workspaces/[workspaceId]/tasks/route";
import * as templateApplyRoute from "@/app/api/v1/workspaces/[workspaceId]/templates/[templateId]/apply/route";
import * as templateItemRoute from "@/app/api/v1/workspaces/[workspaceId]/templates/[templateId]/route";
import * as templatesRoute from "@/app/api/v1/workspaces/[workspaceId]/templates/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";
import { MOCK_TURNSTILE_VALID_PREFIX } from "@/lib/v1/auth/turnstile";
import {
  getBangkokDateOnly,
  isValidDateOnly,
  parseBangkokDateTimeToUtcMs,
  validatePublishSchedule,
} from "@/lib/v1/dal/validation";
import { readLocalMockEmailsForRecipient } from "@/lib/v1/email/index";
import { getV1Messages } from "@/lib/v1/i18n";
import { validateRuntimeBindings } from "@/lib/v1/runtime/cloudflare";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
const BASE_URL = "http://127.0.0.1:8787";

let persistRoot;
let proxy;
let db;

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
  return new Request(`${BASE_URL}${path}`, { method, headers, body });
}

function extractCookieHeader(response) {
  const setCookies = response.headers.getSetCookie
    ? response.headers.getSetCookie()
    : [];
  assert.ok(setCookies.length > 0, "Expected Set-Cookie header");
  return setCookies.map((c) => c.split(";")[0]).join("; ");
}

function assertPrivateNoStore(response, label) {
  assert.equal(
    response.headers.get("cache-control"),
    "private, no-store",
    `Expected private, no-store on ${label}`
  );
}

function flattenKeys(obj, prefix = "") {
  const result = {};
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(result, flattenKeys(v, path));
    } else {
      result[path] = v;
    }
  }
  return result;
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

async function signInWithOtp({ email, name, ip }) {
  const sendRes = await authOtpSendRoute.POST(
    makeRequest("/api/v1/auth/otp/send", {
      method: "POST",
      ip,
      json: { email, turnstileToken: makeMockTurnstileToken() },
    })
  );
  assert.equal(sendRes.status, 200, `OTP send failed for ${email}`);
  const emails = await readLocalMockEmailsForRecipient(
    db,
    email.trim().toLowerCase()
  );
  const otp = emails.filter((e) => e.kind === "otp").pop()?.otp;
  assert.match(otp, /^\d{6}$/);

  const verifyRes = await authOtpVerifyRoute.POST(
    makeRequest("/api/v1/auth/otp/verify", {
      method: "POST",
      ip,
      json: { email, otp, name },
    })
  );
  assert.equal(verifyRes.status, 200, `OTP verify failed for ${email}`);
  const body = await verifyRes.json();
  return {
    email: email.trim().toLowerCase(),
    userId: body.domainUserId,
    personalWorkspaceId: body.personalWorkspaceId,
    cookie: extractCookieHeader(verifyRes),
  };
}

before(async () => {
  persistRoot = mkdtempSync(join(tmpdir(), "cp-v1-u03b-"));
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
  if (migrate.status !== 0) {
    throw new Error(`D1 migration failed: ${migrate.stderr || migrate.stdout}`);
  }

  proxy = await getPlatformProxy({
    configPath: "wrangler.jsonc",
    persist: { path: join(persistRoot, "v3") },
  });
  db = proxy.env.DB;

  const baseEnv = {
    DB: proxy.env.DB,
    FLAGS_KV: proxy.env.FLAGS_KV,
    MEDIA_BUCKET: proxy.env.MEDIA_BUCKET,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: BASE_URL,
    CP_ENV: "local",
    V1_ALLOW_LOCAL_MOCK_PROVIDERS: "1",
  };
  const validated = validateRuntimeBindings(baseEnv);
  assert.equal(validated.ok, true);

  globalThis[CF_CONTEXT_SYMBOL] = {
    env: baseEnv,
    cf: {},
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} },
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

describe("U03b — Static §5 DAL Boundary, TH/EN Dictionary Parity & Bangkok Date-Only Rules", () => {
  it("enforces zero direct bindings.db / .prepare( in src/app/v1/ and src/app/api/v1/workspaces/", () => {
    const appV1Files = walkFiles(resolve(process.cwd(), "src/app/v1"));
    const apiWsFiles = walkFiles(
      resolve(process.cwd(), "src/app/api/v1/workspaces")
    );
    assert.ok(appV1Files.length > 0);
    assert.ok(apiWsFiles.length >= 15);

    for (const filePath of [...appV1Files, ...apiWsFiles]) {
      const source = readFileSync(filePath, "utf8");
      assert.equal(
        /bindings\.db|\.prepare\(/.test(source),
        false,
        `Forbidden direct DB access in ${filePath}`
      );
    }
  });

  it("enforces 100% TH/EN dictionary key parity, non-empty strings, and zero em dashes", () => {
    const thFlat = flattenKeys(getV1Messages("th"));
    const enFlat = flattenKeys(getV1Messages("en"));
    assert.deepEqual(
      Object.keys(thFlat).sort(),
      Object.keys(enFlat).sort(),
      "th.json and en.json must have identical keys"
    );
    for (const [k, v] of [...Object.entries(thFlat), ...Object.entries(enFlat)]) {
      assert.equal(typeof v, "string", `Expected string for ${k}`);
      assert.ok(v.trim().length > 0, `Empty value for ${k}`);
      assert.equal(v.includes("\u2014"), false, `Forbidden em dash in ${k}: ${v}`);
    }
  });

  it("validates Asia/Bangkok date-only rollover (23:59 -> 00:00) and schedule invariants without timezone drift", () => {
    assert.equal(isValidDateOnly("2026-12-31"), true);
    assert.equal(isValidDateOnly("2024-02-29"), true);
    assert.equal(isValidDateOnly("2026-02-29"), false);
    assert.equal(isValidDateOnly("2026-02-30"), false);

    // 2026-12-31 23:59 Bangkok = 2026-12-31T16:59:00Z
    const bkk2359 = parseBangkokDateTimeToUtcMs("2026-12-31", "23:59");
    assert.equal(getBangkokDateOnly(bkk2359), "2026-12-31");
    // +1 minute -> 2027-01-01 00:00 Bangkok
    assert.equal(getBangkokDateOnly(bkk2359 + 60_000), "2027-01-01");

    // scheduled without publishDate -> 422
    assert.throws(() =>
      validatePublishSchedule(
        { status: "scheduled", publishDate: null, publishAt: null, publishTimeKnown: false },
        "req-1"
      )
    );
    // publishTimeKnown=false with publishAt non-null -> 422
    assert.throws(() =>
      validatePublishSchedule(
        { status: "scheduled", publishDate: "2026-12-31", publishAt: bkk2359, publishTimeKnown: false },
        "req-2"
      )
    );
    // publishTimeKnown=true with mismatched Bangkok date -> 422
    assert.throws(() =>
      validatePublishSchedule(
        { status: "scheduled", publishDate: "2026-12-30", publishAt: bkk2359, publishTimeKnown: true },
        "req-3"
      )
    );
    // Valid Bangkok date + time
    const ok = validatePublishSchedule(
      { status: "scheduled", publishDate: "2026-12-31", publishAt: bkk2359, publishTimeKnown: true },
      "req-4"
    );
    assert.equal(ok.publishDate, "2026-12-31");
    assert.equal(ok.publishAt, bkk2359);
    assert.equal(ok.publishTimeKnown, true);
  });
});

describe("U03b — Core Planner Parity, Tasks, Calendar, Ideas/References, Settings & Views/Templates", () => {
  it("runs complete Planner, Calendar, Duplicate, Pagination, Version Race, Idempotency & Role Matrix", async () => {
    const owner = await signInWithOtp({
      email: "u03b-owner@example.test",
      name: "Agency Owner",
      ip: "203.0.113.101",
    });
    const manager = await signInWithOtp({
      email: "u03b-manager@example.test",
      name: "Agency Manager",
      ip: "203.0.113.102",
    });
    const kol = await signInWithOtp({
      email: "u03b-kol@example.test",
      name: "Creator KOL",
      ip: "203.0.113.103",
    });
    const viewer = await signInWithOtp({
      email: "u03b-viewer@example.test",
      name: "Client Viewer",
      ip: "203.0.113.104",
    });
    const outsider = await signInWithOtp({
      email: "u03b-outsider@example.test",
      name: "Other Tenant",
      ip: "203.0.113.105",
    });

    // Create Team workspace
    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Parity Agency Team" },
      })
    );
    assert.equal(teamRes.status, 201);
    const teamWsId = (await teamRes.json()).workspace.id;
    const now = Date.now();

    for (const [u, r] of [
      [manager, "manager"],
      [kol, "kol"],
      [viewer, "viewer"],
    ]) {
      await db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
           VALUES (?, ?, ?, 'active', ?, ?, ?, 1)`
        )
        .bind(teamWsId, u.userId, r, now, now, now)
        .run();
    }

    // 1) CSRF missing Origin -> 403 (SEC26)
    const csrfFail = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        omitOrigin: true,
        json: { title: "Blocked CSRF" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(csrfFail.status, 403);
    assert.equal((await csrfFail.json()).code, "CSRF_ORIGIN_DENIED");

    // 2) Mass assignment -> 422 (SEC06)
    const massAssign = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Bad", role: "owner", approved: true },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(massAssign.status, 422);
    assert.equal((await massAssign.json()).code, "MASS_ASSIGNMENT_REJECTED");

    // 3) Malicious javascript: link URL rejected -> 422 (SEC26)
    const badUrl = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Bad Link",
          links: [{ linkType: "asset", url: "javascript:alert(1)" }],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(badUrl.status, 422);

    // 4) Viewer create -> 403 (SEC11), Outsider -> 404 (SEC02)
    const viewerCreate = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: viewer.cookie,
        json: { title: "Viewer Forbidden" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(viewerCreate.status, 403);

    const outsiderRead = await contentRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(outsiderRead.status, 404);

    // 5) Create Content with atomic CT26xxx counter + links + Idempotency (SEC15)
    const createKey = `idem-create-${randomUUID()}`;
    const createPayload = {
      title: "Serum Launch Reel",
      status: "editing",
      platforms: ["tiktok", "instagram"],
      format: "short",
      goal: "conversion",
      hook: "3-second glow check",
      hashtags: ["skincare", "#serum"],
      links: [
        { linkType: "idea_source", platform: "tiktok", url: "https://example.com/ref-1", label: "Ref Clip" },
        { linkType: "published", platform: "tiktok", url: "https://example.com/live-1", label: "Live Post" },
      ],
    };

    const createRes1 = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: createKey,
        json: createPayload,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(createRes1.status, 201);
    assertPrivateNoStore(createRes1, "POST content");
    const created1 = await createRes1.json();
    assert.match(created1.item.code, /^CT\d{2}\d{3,}$/);
    assert.equal(created1.item.version, 1);
    assert.equal(created1.links.length, 2);

    // Replay same idempotency key + same payload -> 200 replayed, same ID & code
    const createResReplay = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: createKey,
        json: createPayload,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(createResReplay.status, 200);
    const replayed = await createResReplay.json();
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.item.id, created1.item.id);
    assert.equal(replayed.item.code, created1.item.code);

    // Same idempotency key + different payload -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH (SEC15)
    const createResMismatch = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: createKey,
        json: { ...createPayload, title: "Different Title" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(createResMismatch.status, 409);
    assert.equal((await createResMismatch.json()).code, "IDEMPOTENCY_PAYLOAD_MISMATCH");

    // 6) Schedule on 2026-12-28 (Bangkok date-only) -> verify Calendar range query
    const schedRes = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${created1.item.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          expectedVersion: 1,
          status: "scheduled",
          publishDate: "2026-12-28",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: created1.item.id }) }
    );
    assert.equal(schedRes.status, 200);
    const scheduled = await schedRes.json();
    assert.equal(scheduled.item.publishDate, "2026-12-28");
    assert.equal(scheduled.item.publishTimeKnown, false);
    assert.equal(scheduled.item.publishAt, null);
    assert.equal(scheduled.item.version, 2);

    // Calendar range query returns item for Dec 2026, rejects >62 day scan (§5.9)
    const calDecRes = await calendarRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${teamWsId}/calendar?startDate=2026-12-01&endDate=2026-12-31`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(calDecRes.status, 200);
    assertPrivateNoStore(calDecRes, "GET calendar");
    const calDec = await calDecRes.json();
    assert.deepEqual(
      calDec.items.map((i) => i.id),
      [created1.item.id]
    );

    const calTooWide = await calendarRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${teamWsId}/calendar?startDate=2026-01-01&endDate=2026-12-31`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(calTooWide.status, 422);

    // 7) Optimistic version conflict race -> 409 VERSION_CONFLICT
    const stalePatch = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${created1.item.id}`, {
        method: "PATCH",
        cookie: manager.cookie,
        json: { expectedVersion: 1, title: "Stale Overwrite" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: created1.item.id }) }
    );
    assert.equal(stalePatch.status, 409);
    assert.equal((await stalePatch.json()).code, "VERSION_CONFLICT");

    // 8) Clear publishDate -> Calendar range returns 0 items
    const clearDateRes = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${created1.item.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: 2, publishDate: null },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: created1.item.id }) }
    );
    assert.equal(clearDateRes.status, 200);
    const cleared = await clearDateRes.json();
    assert.equal(cleared.item.publishDate, null);
    assert.equal(cleared.item.status, "editing");
    assert.equal(cleared.item.version, 3);

    const calAfterClear = await calendarRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${teamWsId}/calendar?startDate=2026-12-01&endDate=2026-12-31`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal((await calAfterClear.json()).items.length, 0);

    // 9) Duplicate published content with finance/expense/submission/review -> resets & NEVER copies sensitive records
    const jobId = randomUUID();
    const subId = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO jobs (id, workspace_id, code, title, budget_satang, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'J26-001', 'Brand Job', 500000, 'accepted', ?, ?, ?, 1)`
        )
        .bind(jobId, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (id, workspace_id, job_id, user_id, fee_satang, state, assigned_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 100000, 'active', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, jobId, kol.userId, owner.userId, now, now),
      db
        .prepare(
          `UPDATE content_items SET status = 'published', progress = 100, publish_date = '2026-12-28', job_id = ?, assigned_to = ?, version = 4 WHERE workspace_id = ? AND id = ?`
        )
        .bind(jobId, kol.userId, teamWsId, created1.item.id),
      db
        .prepare(
          `INSERT INTO finances (id, workspace_id, content_id, fee_satang, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, 120000, ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, created1.item.id, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO expenses (id, workspace_id, content_id, category, requester_id, amount_satang, payee, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, 'item', ?, 25000, 'Prop Shop', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, created1.item.id, owner.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
           VALUES (?, ?, ?, 1, 4, 'https://example.com/draft1', ?, ?)`
        )
        .bind(subId, teamWsId, created1.item.id, kol.userId, now),
      db
        .prepare(
          `INSERT INTO review_decisions (id, workspace_id, submission_id, decision, reviewer_id, decided_at)
           VALUES (?, ?, ?, 'approved', ?, ?)`
        )
        .bind(randomUUID(), teamWsId, subId, owner.userId, now),
    ]);

    // Also test KOL cannot mark published (SEC11)
    const kolPublishDenied = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${created1.item.id}`, {
        method: "PATCH",
        cookie: kol.cookie,
        json: { expectedVersion: 4, status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: created1.item.id }) }
    );
    assert.equal(kolPublishDenied.status, 403);

    const dupRes = await contentDuplicateRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${teamWsId}/content/${created1.item.id}/duplicate`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: created1.item.id }) }
    );
    assert.equal(dupRes.status, 201);
    const dup = await dupRes.json();
    assert.notEqual(dup.item.id, created1.item.id);
    assert.notEqual(dup.item.code, created1.item.code);
    assert.match(dup.item.code, /^CT\d{2}\d{3,}$/);
    assert.equal(dup.item.status, "idea");
    assert.equal(dup.item.progress, 0);
    assert.equal(dup.item.publishDate, null);
    assert.equal(dup.item.publishAt, null);
    assert.equal(dup.item.publishTimeKnown, false);
    assert.equal(dup.item.jobId, null);
    assert.equal(dup.item.assignedTo, null);
    // Copied non-published links only
    assert.equal(dup.links.length, 1);
    assert.equal(dup.links[0].linkType, "idea_source");

    const [finCnt, expCnt, subCnt] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS c FROM finances WHERE content_id = ?").bind(dup.item.id).first(),
      db.prepare("SELECT COUNT(*) AS c FROM expenses WHERE content_id = ?").bind(dup.item.id).first(),
      db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE content_id = ?").bind(dup.item.id).first(),
    ]);
    assert.equal(Number(finCnt.c), 0);
    assert.equal(Number(expCnt.c), 0);
    assert.equal(Number(subCnt.c), 0);

    // 10) Archive duplicated item -> excluded from active list
    const archRes = await contentItemRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${dup.item.id}`, {
        method: "DELETE",
        cookie: owner.cookie,
        json: { expectedVersion: dup.item.version },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: dup.item.id }) }
    );
    assert.equal(archRes.status, 200);

    // 11) Sort & Filter BEFORE 25/page pagination (seed 27 items in personal workspace)
    for (let i = 1; i <= 27; i += 1) {
      const code = `CT26P${String(i).padStart(3, "0")}`;
      const title = `Batch Item ${String(i).padStart(2, "0")}`;
      await db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .bind(
          randomUUID(),
          owner.personalWorkspaceId,
          code,
          title,
          i <= 26 ? "scripting" : "idea",
          owner.userId,
          now + i,
          now + i
        )
        .run();
    }

    const page1Res = await contentRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${owner.personalWorkspaceId}/content?status=scripting&sortField=title&sortDirection=asc&page=1&limit=25`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: owner.personalWorkspaceId }) }
    );
    assert.equal(page1Res.status, 200);
    const page1 = await page1Res.json();
    assert.equal(page1.totalCount, 26);
    assert.equal(page1.items.length, 25);
    assert.equal(page1.items[0].title, "Batch Item 01");
    assert.equal(page1.items[24].title, "Batch Item 25");

    const page2Res = await contentRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${owner.personalWorkspaceId}/content?status=scripting&sortField=title&sortDirection=asc&page=2&limit=25`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: owner.personalWorkspaceId }) }
    );
    const page2 = await page2Res.json();
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0].title, "Batch Item 26");

    // Out-of-bounds page clamps cleanly to last valid page
    const page99Res = await contentRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${owner.personalWorkspaceId}/content?status=scripting&page=99&limit=25`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: owner.personalWorkspaceId }) }
    );
    const page99 = await page99Res.json();
    assert.equal(page99.page, 2);

    // SEC07: Manager in Team cannot read Owner's Personal workspace content -> 404
    const crossPersonal = await contentRoute.GET(
      makeRequest(`/api/v1/workspaces/${owner.personalWorkspaceId}/content`, {
        cookie: manager.cookie,
      }),
      { params: Promise.resolve({ workspaceId: owner.personalWorkspaceId }) }
    );
    assert.equal(crossPersonal.status, 404);
  });

  it("enforces Tasks Parity (standalone, linked, SEC04 cross-tenant contentId, no auto-publish) & Ideas/References KOL denial", async () => {
    const owner = await signInWithOtp({
      email: "u03b-t-owner@example.test",
      name: "Tasks Owner",
      ip: "203.0.113.111",
    });
    const kol = await signInWithOtp({
      email: "u03b-t-kol@example.test",
      name: "Tasks KOL",
      ip: "203.0.113.112",
    });
    const viewer = await signInWithOtp({
      email: "u03b-t-viewer@example.test",
      name: "Tasks Viewer",
      ip: "203.0.113.113",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Tasks & Ideas Team" },
      })
    );
    const teamWsId = (await teamRes.json()).workspace.id;
    const now = Date.now();
    for (const [u, r] of [
      [kol, "kol"],
      [viewer, "viewer"],
    ]) {
      await db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
           VALUES (?, ?, ?, 'active', ?, ?, ?, 1)`
        )
        .bind(teamWsId, u.userId, r, now, now, now)
        .run();
    }

    // Create content in Team workspace and another content in Owner's Personal workspace
    const teamContentRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Team Video", status: "editing" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    const teamContentId = (await teamContentRes.json()).item.id;

    const personalContentRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${owner.personalWorkspaceId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Owner Personal Secret Content", status: "idea" },
      }),
      { params: Promise.resolve({ workspaceId: owner.personalWorkspaceId }) }
    );
    const personalContentId = (await personalContentRes.json()).item.id;

    // 1) Standalone task assigned to KOL
    const standaloneRes = await tasksRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/tasks`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Standalone Lighting Setup",
          assignedTo: kol.userId,
          priority: "high",
          taskType: "video",
          dueDate: "2026-12-29",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(standaloneRes.status, 201);
    const standaloneTask = (await standaloneRes.json()).task;

    // 2) Content-linked task
    const linkedRes = await tasksRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/tasks`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Color Grade Team Video",
          contentId: teamContentId,
          priority: "medium",
          dueDate: "2026-12-30",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(linkedRes.status, 201);
    const linkedTask = (await linkedRes.json()).task;
    assert.equal(linkedTask.contentId, teamContentId);

    // 3) SEC04: Cross-tenant content_id rejected by API (404) AND by DB composite FK
    const crossTenantTaskRes = await tasksRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/tasks`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Cross Tenant Link", contentId: personalContentId },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(crossTenantTaskRes.status, 404);

    await assert.rejects(() =>
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, title, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, 'Direct FK Violation', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, personalContentId, owner.userId, now, now)
        .run()
    );

    // 4) Toggle linked task to 'done' -> NEVER auto-publishes content_items (§3.3)
    const doneRes = await taskItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/tasks/${linkedTask.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: linkedTask.version, status: "done" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, taskId: linkedTask.id }) }
    );
    assert.equal(doneRes.status, 200);
    const contentAfterDone = await (
      await contentItemRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamWsId}/content/${teamContentId}`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamWsId, contentId: teamContentId }) }
      )
    ).json();
    assert.equal(
      contentAfterDone.item.status,
      "editing",
      "Marking task done must NEVER auto-publish linked content (§3.3)"
    );

    // 5) KOL can toggle own standalone task status, cannot edit title (403)
    const kolToggle = await taskItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/tasks/${standaloneTask.id}`, {
        method: "PATCH",
        cookie: kol.cookie,
        json: { expectedVersion: standaloneTask.version, status: "done" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, taskId: standaloneTask.id }) }
    );
    assert.equal(kolToggle.status, 200);

    const kolEditTitle = await taskItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/tasks/${standaloneTask.id}`, {
        method: "PATCH",
        cookie: kol.cookie,
        json: { expectedVersion: 2, title: "KOL Title Tamper" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, taskId: standaloneTask.id }) }
    );
    assert.equal(kolEditTitle.status, 403);

    // 6) Reference Accounts CRUD + KOL denied general team ideas & references (403)
    const refCreateRes = await referencesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/references`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          platform: "tiktok",
          accountLabel: "@inspo_creator",
          url: "https://www.tiktok.com/@inspo_creator",
          notes: "Great pacing",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(refCreateRes.status, 201);
    const createdRef = (await refCreateRes.json()).reference;

    const refBadUrl = await referencesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/references`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          platform: "tiktok",
          accountLabel: "XSS",
          url: "javascript:alert(1)",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(refBadUrl.status, 422);

    const refUpdate = await referenceItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/references/${createdRef.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: 1, notes: "Updated hook notes" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, referenceId: createdRef.id }) }
    );
    assert.equal(refUpdate.status, 200);

    // KOL denied team unscheduled ideas and reference accounts (403)
    const kolIdeasDenied = await contentRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content?unscheduled=1`, {
        cookie: kol.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(kolIdeasDenied.status, 403);

    const kolRefsDenied = await referencesRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/references`, {
        cookie: kol.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(kolRefsDenied.status, 403);

    // Viewer can read references, cannot write (403)
    const viewerRefsRead = await referencesRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/references`, {
        cookie: viewer.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(viewerRefsRead.status, 200);

    const viewerRefWrite = await referencesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/references`, {
        method: "POST",
        cookie: viewer.cookie,
        json: { platform: "instagram", accountLabel: "@v", url: "https://instagram.com/v" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(viewerRefWrite.status, 403);

    const refArchive = await referenceItemRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${teamWsId}/references/${createdRef.id}`, {
        method: "DELETE",
        cookie: owner.cookie,
        json: { expectedVersion: 2 },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, referenceId: createdRef.id }) }
    );
    assert.equal(refArchive.status, 200);
  });

  it("enforces Workspace Settings, Module Dependencies (SEC21), Pillars, Saved Views (SEC09), Favourites & Templates (SEC06/09)", async () => {
    const owner = await signInWithOtp({
      email: "u03b-s-owner@example.test",
      name: "Settings Owner",
      ip: "203.0.113.121",
    });
    const manager = await signInWithOtp({
      email: "u03b-s-manager@example.test",
      name: "Settings Manager",
      ip: "203.0.113.122",
    });
    const secretary = await signInWithOtp({
      email: "u03b-s-secretary@example.test",
      name: "Settings Secretary",
      ip: "203.0.113.123",
    });
    const otherOwner = await signInWithOtp({
      email: "u03b-s-other@example.test",
      name: "Other Tenant Owner",
      ip: "203.0.113.124",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Settings Agency" },
      })
    );
    const teamWsId = (await teamRes.json()).workspace.id;
    const now = Date.now();
    for (const [u, r] of [
      [manager, "manager"],
      [secretary, "secretary"],
    ]) {
      await db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
           VALUES (?, ?, ?, 'active', ?, ?, ?, 1)`
        )
        .bind(teamWsId, u.userId, r, now, now, now)
        .run();
    }

    // 1) Workspace Settings: Manager denied (403); Owner module dependency checks (§4.2)
    const mgrSettingsDenied = await settingsRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/settings`, {
        method: "PATCH",
        cookie: manager.cookie,
        json: { name: "Hacked Name" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(mgrSettingsDenied.status, 403);

    // Disabling planner while calendar/ideas/jobs/finance enabled -> 422
    const depViolation1 = await settingsRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/settings`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { modules: { planner: false } },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(depViolation1.status, 422);

    // Disabling expenses while finance enabled -> 422
    const depViolation2 = await settingsRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/settings`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { modules: { expenses: false } },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(depViolation2.status, 422);

    // Valid disable of calendar -> direct calendar API returns 404 MODULE_DISABLED (SEC21)
    const disableCal = await settingsRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/settings`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { name: "Settings Agency Renamed", expectedVersion: 1, modules: { calendar: false } },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(disableCal.status, 200);

    const calDisabledRes = await calendarRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${teamWsId}/calendar?startDate=2026-12-01&endDate=2026-12-31`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(calDisabledRes.status, 404);
    assert.equal((await calDisabledRes.json()).code, "MODULE_DISABLED");

    // 2) Content Pillars CRUD + uniqueness + role guard
    const pillarRes = await pillarsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/pillars`, {
        method: "POST",
        cookie: manager.cookie,
        json: { nameTh: "ความรู้", nameEn: "Education", colorToken: "blue" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(pillarRes.status, 201);
    const pillar = (await pillarRes.json()).pillar;

    // Foreign pillar in otherOwner's Personal workspace (used to test SEC09)
    const foreignPillarRes = await pillarsRoute.POST(
      makeRequest(`/api/v1/workspaces/${otherOwner.personalWorkspaceId}/pillars`, {
        method: "POST",
        cookie: otherOwner.cookie,
        json: { nameTh: "ต่างทีม", nameEn: "Foreign", colorToken: "red" },
      }),
      { params: Promise.resolve({ workspaceId: otherOwner.personalWorkspaceId }) }
    );
    const foreignPillarId = (await foreignPillarRes.json()).pillar.id;

    // Duplicate pillar -> 409; Secretary cannot create pillar -> 403
    const dupPillar = await pillarsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/pillars`, {
        method: "POST",
        cookie: owner.cookie,
        json: { nameTh: "ความรู้", nameEn: "Education 2" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(dupPillar.status, 409);

    const secPillar = await pillarsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/pillars`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { nameTh: "ห้าม", nameEn: "Denied" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(secPillar.status, 403);

    const archPillar = await pillarItemRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${teamWsId}/pillars/${pillar.id}`, {
        method: "DELETE",
        cookie: manager.cookie,
        json: { expectedVersion: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, pillarId: pillar.id }) }
    );
    assert.equal(archPillar.status, 200);

    // 3) Saved Views (SEC09): reject SQL, unknown column, foreign pillarId; private view isolation
    const sqlView = await savedViewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/saved-views`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          moduleKey: "planner",
          visibility: "private",
          name: "SQL Inject",
          viewType: "table",
          config: { search: "a; DROP TABLE content_items--" },
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(sqlView.status, 422);

    const badColView = await savedViewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/saved-views`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          moduleKey: "planner",
          visibility: "private",
          name: "Bad Col",
          viewType: "table",
          config: { columns: ["budget_satang"] },
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(badColView.status, 422);

    const foreignPillarView = await savedViewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/saved-views`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          moduleKey: "planner",
          visibility: "private",
          name: "Foreign Pillar",
          viewType: "table",
          config: { pillarId: foreignPillarId },
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(foreignPillarView.status, 422);

    // Valid private view by Owner -> Manager gets 404 (SEC09)
    const privViewRes = await savedViewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/saved-views`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          moduleKey: "planner",
          visibility: "private",
          name: "Owner Only Editing",
          viewType: "kanban",
          config: { status: "editing", sortField: "title", sortDirection: "asc" },
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(privViewRes.status, 201);
    const privView = (await privViewRes.json()).view;

    const mgrReadPriv = await savedViewItemRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/saved-views/${privView.id}`, {
        cookie: manager.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, viewId: privView.id }) }
    );
    assert.equal(mgrReadPriv.status, 404);

    // Manager cannot favourite Owner's private view -> 404
    const mgrFavPriv = await favouritesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/favourites`, {
        method: "POST",
        cookie: manager.cookie,
        json: { action: "add", targetType: "view", targetId: privView.id },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(mgrFavPriv.status, 404);

    // Owner CAN favourite own private view
    const ownerFav = await favouritesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/favourites`, {
        method: "POST",
        cookie: owner.cookie,
        json: { action: "add", targetType: "view", targetId: privView.id },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(ownerFav.status, 200);
    assert.equal((await ownerFav.json()).favourites.length, 1);

    // Secretary cannot create workspace shared view -> 403
    const secSharedView = await savedViewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/saved-views`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          moduleKey: "planner",
          visibility: "workspace",
          name: "Shared By Sec",
          viewType: "table",
          config: {},
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(secSharedView.status, 403);

    // 4) Templates (SEC06 / SEC09): reject forbidden defaults; valid template applies through DAL
    for (const badDefaults of [
      { id: "forged-id" },
      { workspace_id: "other-ws" },
      { role: "owner" },
      { created_by: owner.userId },
      { approved: true },
      { paid: true },
      { feeSatang: 99999 },
      { assignedTo: secretary.userId },
    ]) {
      const badTpl = await templatesRoute.POST(
        makeRequest(`/api/v1/workspaces/${teamWsId}/templates`, {
          method: "POST",
          cookie: owner.cookie,
          json: {
            moduleKey: "content",
            audience: "creator",
            name: "Bad Template",
            defaults: badDefaults,
          },
        }),
        { params: Promise.resolve({ workspaceId: teamWsId }) }
      );
      assert.equal(
        badTpl.status,
        422,
        `Expected 422 for forbidden template default ${JSON.stringify(badDefaults)}`
      );
    }

    const okTplRes = await templatesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/templates`, {
        method: "POST",
        cookie: manager.cookie,
        json: {
          moduleKey: "content",
          audience: "creator",
          name: "TikTok Short Kit",
          defaults: {
            titlePrefix: "[TT]",
            platforms: ["tiktok"],
            format: "short",
            goal: "growth",
            hashtags: ["fyp"],
          },
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(okTplRes.status, 201);
    const tpl = (await okTplRes.json()).template;

    // Apply template through Content DAL -> creates CT26xxx content with merged safe defaults
    const applyRes = await templateApplyRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/templates/${tpl.id}/apply`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { title: "[TT] Morning Routine" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, templateId: tpl.id }) }
    );
    assert.equal(applyRes.status, 201);
    const applied = await applyRes.json();
    assert.equal(applied.kind, "content");
    assert.equal(applied.item.title, "[TT] Morning Routine");
    assert.deepEqual(applied.item.platforms, ["tiktok"]);
    assert.equal(applied.item.format, "short");
    assert.match(applied.item.code, /^CT\d{2}\d{3,}$/);

    const archTpl = await templateItemRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${teamWsId}/templates/${tpl.id}`, {
        method: "DELETE",
        cookie: manager.cookie,
        json: { expectedVersion: 1 },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, templateId: tpl.id }) }
    );
    assert.equal(archTpl.status, 200);
  });
});
