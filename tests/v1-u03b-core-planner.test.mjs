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
import * as searchRoute from "@/app/api/v1/workspaces/[workspaceId]/search/route";
import * as settingsRoute from "@/app/api/v1/workspaces/[workspaceId]/settings/route";
import * as taskItemRoute from "@/app/api/v1/workspaces/[workspaceId]/tasks/[taskId]/route";
import * as tasksRoute from "@/app/api/v1/workspaces/[workspaceId]/tasks/route";
import * as templateApplyRoute from "@/app/api/v1/workspaces/[workspaceId]/templates/[templateId]/apply/route";
import * as templateItemRoute from "@/app/api/v1/workspaces/[workspaceId]/templates/[templateId]/route";
import * as templatesRoute from "@/app/api/v1/workspaces/[workspaceId]/templates/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";
import { MOCK_TURNSTILE_VALID_PREFIX } from "@/lib/v1/auth/turnstile";
import {
  createScopedContentItem,
  getScopedContentDetail,
  listContentItemsFiltered,
  updateScopedContentItem,
} from "@/lib/v1/dal/content";
import { listScopedContentItems } from "@/lib/v1/dal/query";
import { resolveScope } from "@/lib/v1/dal/scope";
import { createScopedTask, updateScopedTask } from "@/lib/v1/dal/tasks";
import { applyScopedTemplate } from "@/lib/v1/dal/views-templates";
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

  it("T-013: redacts internal notes from Viewer & KOL DTOs and blocks notes-based search leakage", async () => {
    const owner = await signInWithOtp({
      email: "t013-owner@example.test",
      name: "T013 Owner",
      ip: "203.0.113.131",
    });
    const secretary = await signInWithOtp({
      email: "t013-sec@example.test",
      name: "T013 Secretary",
      ip: "203.0.113.132",
    });
    const kol = await signInWithOtp({
      email: "t013-kol@example.test",
      name: "T013 KOL",
      ip: "203.0.113.133",
    });
    const viewer = await signInWithOtp({
      email: "t013-viewer@example.test",
      name: "T013 Viewer",
      ip: "203.0.113.134",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "T013 Notes Isolation Team" },
      })
    );
    assert.equal(teamRes.status, 201);
    const teamWsId = (await teamRes.json()).workspace.id;
    const now = Date.now();
    for (const [u, r] of [
      [secretary, "secretary"],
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

    const jobId = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO jobs (id, workspace_id, code, title, budget_satang, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'J26-013', 'Secret Note Job', 250000, 'accepted', ?, ?, ?, 1)`
        )
        .bind(jobId, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (id, workspace_id, job_id, user_id, fee_satang, state, assigned_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 50000, 'active', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, jobId, kol.userId, owner.userId, now, now),
    ]);

    const secretNote = "INTERNAL_CONFIDENTIAL_MARGIN_TOKEN_7741";
    const createRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Campaign Clip Alpha",
          status: "scheduled",
          publishDate: "2026-12-28",
          jobId,
          assignedTo: kol.userId,
          hook: "Visible intro hook",
          notes: secretNote,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).item;
    assert.equal(created.notes, secretNote);

    // Staff (Secretary) can see notes and search by notes
    const secList = await (
      await contentRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamWsId}/content?q=${secretNote}`, {
          cookie: secretary.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamWsId }) }
      )
    ).json();
    assert.equal(secList.items.length, 1);
    assert.equal(secList.items[0].notes, secretNote);

    // Viewer & KOL must NEVER receive `notes` in list, detail, calendar, keyset list, or search
    for (const actor of [
      { label: "viewer", user: viewer, role: "viewer" },
      { label: "kol", user: kol, role: "kol" },
    ]) {
      const listBody = await (
        await contentRoute.GET(
          makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
            cookie: actor.user.cookie,
          }),
          { params: Promise.resolve({ workspaceId: teamWsId }) }
        )
      ).json();
      assert.equal(listBody.items.length, 1, `${actor.label} list count`);
      assert.equal(
        Object.prototype.hasOwnProperty.call(listBody.items[0], "notes"),
        false,
        `${actor.label} list must omit notes key`
      );

      const detailBody = await (
        await contentItemRoute.GET(
          makeRequest(`/api/v1/workspaces/${teamWsId}/content/${created.id}`, {
            cookie: actor.user.cookie,
          }),
          { params: Promise.resolve({ workspaceId: teamWsId, contentId: created.id }) }
        )
      ).json();
      assert.equal(
        Object.prototype.hasOwnProperty.call(detailBody.item, "notes"),
        false,
        `${actor.label} detail must omit notes key`
      );

      const calBody = await (
        await calendarRoute.GET(
          makeRequest(
            `/api/v1/workspaces/${teamWsId}/calendar?startDate=2026-12-01&endDate=2026-12-31`,
            { cookie: actor.user.cookie }
          ),
          { params: Promise.resolve({ workspaceId: teamWsId }) }
        )
      ).json();
      assert.equal(calBody.items.length, 1);
      assert.equal(
        Object.prototype.hasOwnProperty.call(calBody.items[0], "notes"),
        false,
        `${actor.label} calendar must omit notes key`
      );

      const plannerNoteSearch = await (
        await contentRoute.GET(
          makeRequest(`/api/v1/workspaces/${teamWsId}/content?q=${secretNote}`, {
            cookie: actor.user.cookie,
          }),
          { params: Promise.resolve({ workspaceId: teamWsId }) }
        )
      ).json();
      assert.equal(
        plannerNoteSearch.items.length,
        0,
        `${actor.label} planner search by secret note must return 0`
      );

      const globalNoteSearch = await (
        await searchRoute.GET(
          makeRequest(`/api/v1/workspaces/${teamWsId}/search?q=${secretNote}`, {
            cookie: actor.user.cookie,
          }),
          { params: Promise.resolve({ workspaceId: teamWsId }) }
        )
      ).json();
      assert.equal(
        globalNoteSearch.items.length,
        0,
        `${actor.label} workspace search by secret note must return 0`
      );

      const directScope = await resolveScope(
        new Headers({ cookie: actor.user.cookie }),
        teamWsId
      );
      const keysetRes = await listScopedContentItems(directScope, { limit: 25 });
      assert.equal(keysetRes.items.length, 1);
      assert.equal(
        Object.prototype.hasOwnProperty.call(keysetRes.items[0], "notes"),
        false,
        `${actor.label} listScopedContentItems must omit notes key`
      );
    }

    // KOL cannot write `notes` (403), and editing allowed `hook` preserves Owner's internal `notes`
    const kolNoteWrite = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${created.id}`, {
        method: "PATCH",
        cookie: kol.cookie,
        json: { expectedVersion: 1, notes: "Tampered by KOL" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: created.id }) }
    );
    assert.equal(kolNoteWrite.status, 403);

    const kolHookEdit = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${created.id}`, {
        method: "PATCH",
        cookie: kol.cookie,
        json: { expectedVersion: 1, hook: "Updated KOL hook" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: created.id }) }
    );
    assert.equal(kolHookEdit.status, 200);
    const kolHookBody = await kolHookEdit.json();
    assert.equal(Object.prototype.hasOwnProperty.call(kolHookBody.item, "notes"), false);

    const ownerAfterKolEdit = await (
      await contentItemRoute.GET(
        makeRequest(`/api/v1/workspaces/${teamWsId}/content/${created.id}`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: teamWsId, contentId: created.id }) }
      )
    ).json();
    assert.equal(ownerAfterKolEdit.item.hook, "Updated KOL hook");
    assert.equal(ownerAfterKolEdit.item.notes, secretNote);
  });

  it("T-014 & T-015: supports Planner SSR filter/deep-link outside page 1 and Tasks 52-item 25/page pagination & clamp", async () => {
    const owner = await signInWithOtp({
      email: "t014-t015-owner@example.test",
      name: "Pagination Owner",
      ip: "203.0.113.141",
    });
    const other = await signInWithOtp({
      email: "t014-t015-other@example.test",
      name: "Other Tenant",
      ip: "203.0.113.142",
    });
    const wsId = owner.personalWorkspaceId;
    const now = Date.now();

    // Seed 28 content items so oldest item falls on page 2 (25/page, created_at desc)
    let page2ContentId = "";
    for (let i = 1; i <= 28; i += 1) {
      const id = randomUUID();
      if (i === 1) page2ContentId = id;
      await db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 'idea', ?, ?, ?, 1)`
        )
        .bind(
          id,
          wsId,
          `CT26D${String(i).padStart(3, "0")}`,
          i === 1 ? "DeepLink PageTwo Target" : `Planner Row ${String(i).padStart(2, "0")}`,
          owner.userId,
          now + i * 1000,
          now + i * 1000
        )
        .run();
    }

    const ownerScope = await resolveScope(
      new Headers({ cookie: owner.cookie }),
      wsId
    );

    // Page 1 has 25 items and does NOT contain page2ContentId
    const p1 = await listContentItemsFiltered(ownerScope, { page: 1, limit: 25 });
    assert.equal(p1.items.length, 25);
    assert.equal(p1.totalPages, 2);
    assert.equal(p1.items.some((i) => i.id === page2ContentId), false);

    // SSR deep-link helper resolves page2ContentId directly via Scoped DAL
    const deepDetail = await getScopedContentDetail(ownerScope, page2ContentId);
    assert.equal(deepDetail.item.id, page2ContentId);
    assert.equal(deepDetail.item.title, "DeepLink PageTwo Target");

    // SSR filtered list with ?q=DeepLink returns only the matching row
    const qRes = await listContentItemsFiltered(ownerScope, {
      search: "DeepLink PageTwo Target",
      page: 1,
      limit: 25,
    });
    assert.equal(qRes.totalCount, 1);
    assert.equal(qRes.items[0].id, page2ContentId);

    // Cross-tenant deep link fails closed with 404
    const otherScope = await resolveScope(
      new Headers({ cookie: other.cookie }),
      other.personalWorkspaceId
    );
    await assert.rejects(
      () => getScopedContentDetail(otherScope, page2ContentId),
      (err) => err?.status === 404
    );

    // T-015: Seed 52 tasks -> default 10/page (6 pages: 10,..,10,2; page=99 clamps to 6) + explicit limit=25 (3 pages: 25,25,2; page=99 clamps to 3)
    for (let i = 1; i <= 52; i += 1) {
      await db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, title, status, priority, due_date, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, 'not_started', ?, ?, ?, ?, ?, 1)`
        )
        .bind(
          randomUUID(),
          wsId,
          `Task Batch ${String(i).padStart(2, "0")}`,
          i <= 3 ? "high" : "low",
          `2026-12-${String(((i - 1) % 28) + 1).padStart(2, "0")}`,
          owner.userId,
          now + i,
          now + i
        )
        .run();
    }

    const tp1Default = await (
      await tasksRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/tasks?page=1`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(tp1Default.pageSize, 10);
    assert.equal(tp1Default.totalCount, 52);
    assert.equal(tp1Default.totalPages, 6);
    assert.equal(tp1Default.page, 1);
    assert.equal(tp1Default.items.length, 10);

    const tp6Default = await (
      await tasksRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/tasks?page=6`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(tp6Default.page, 6);
    assert.equal(tp6Default.items.length, 2);

    const tp99Default = await (
      await tasksRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/tasks?page=99`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(tp99Default.page, 6);
    assert.equal(tp99Default.totalPages, 6);
    assert.equal(tp99Default.items.length, 2);

    const tp1 = await (
      await tasksRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/tasks?page=1&limit=25`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(tp1.pageSize, 25);
    assert.equal(tp1.totalCount, 52);
    assert.equal(tp1.totalPages, 3);
    assert.equal(tp1.page, 1);
    assert.equal(tp1.items.length, 25);

    const tp2 = await (
      await tasksRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/tasks?page=2&limit=25`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(tp2.page, 2);
    assert.equal(tp2.items.length, 25);

    const tp3 = await (
      await tasksRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/tasks?page=3&limit=25`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(tp3.page, 3);
    assert.equal(tp3.items.length, 2);

    const tp99 = await (
      await tasksRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/tasks?page=99&limit=25`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(tp99.page, 3);
    assert.equal(tp99.totalPages, 3);
    assert.equal(tp99.items.length, 2);

    // Filter shrinking total pages clamps page=3 -> page=1
    const tpFiltered = await (
      await tasksRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/tasks?priority=high&page=3`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(tpFiltered.totalCount, 3);
    assert.equal(tpFiltered.totalPages, 1);
    assert.equal(tpFiltered.page, 1);
    assert.equal(tpFiltered.items.length, 3);

    // Static check: planner/page.tsx reads searchParams + getScopedContentDetail; tasks/page.tsx uses parseUiPageSize + V1PaginationBar
    const plannerPageSrc = readFileSync(
      resolve(process.cwd(), "src/app/(v1)/[locale]/w/[workspaceId]/planner/page.tsx"),
      "utf8"
    );
    assert.match(plannerPageSrc, /searchParams/);
    assert.match(plannerPageSrc, /getScopedContentDetail/);

    const tasksPageSrc = readFileSync(
      resolve(process.cwd(), "src/app/(v1)/[locale]/w/[workspaceId]/tasks/page.tsx"),
      "utf8"
    );
    assert.match(tasksPageSrc, /searchParams/);
    assert.match(tasksPageSrc, /parseUiPageSize/);
    assert.equal(tasksPageSrc.includes("limit: 50"), false);

    const tasksClientSrc = readFileSync(
      resolve(process.cwd(), "src/components/v1/tasks/TasksWorkspaceClient.tsx"),
      "utf8"
    );
    assert.equal(tasksClientSrc.includes('qs.set("limit", "50")'), false);
    assert.match(tasksClientSrc, /V1PaginationBar/);
    assert.match(tasksClientSrc, /qs\.set\("limit", String\(/);
  });

  it("T-016: enforces Secretary published review gate on create, template apply, update, and atomic SQL batch race", async () => {
    const owner = await signInWithOtp({
      email: "t016-owner@example.test",
      name: "T016 Owner",
      ip: "203.0.113.151",
    });
    const manager = await signInWithOtp({
      email: "t016-manager@example.test",
      name: "T016 Manager",
      ip: "203.0.113.152",
    });
    const secretary = await signInWithOtp({
      email: "t016-secretary@example.test",
      name: "T016 Secretary",
      ip: "203.0.113.153",
    });
    const kol = await signInWithOtp({
      email: "t016-kol@example.test",
      name: "T016 KOL",
      ip: "203.0.113.154",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "T016 Review Gate Team" },
      })
    );
    const teamWsId = (await teamRes.json()).workspace.id;
    const now = Date.now();
    for (const [u, r] of [
      [manager, "manager"],
      [secretary, "secretary"],
      [kol, "kol"],
    ]) {
      await db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
           VALUES (?, ?, ?, 'active', ?, ?, ?, 1)`
        )
        .bind(teamWsId, u.userId, r, now, now, now)
        .run();
    }

    // 1) Secretary create with status='published' -> 403
    const secCreatePub = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { title: "Bypass Publish", status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(secCreatePub.status, 403);

    // 2) Secretary apply template with status='published' override -> 403 (and status default in template rejected -> 422)
    const badPubTplRes = await templatesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/templates`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          moduleKey: "content",
          audience: "secretary",
          name: "Direct Publish Tpl",
          defaults: { status: "published" },
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(badPubTplRes.status, 422);

    const safeTplRes = await templatesRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/templates`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          moduleKey: "content",
          audience: "secretary",
          name: "Secretary Safe Tpl",
          defaults: { platforms: ["tiktok"], format: "short" },
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(safeTplRes.status, 201);
    const safeTplId = (await safeTplRes.json()).template.id;

    const secApplyPubTpl = await templateApplyRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/templates/${safeTplId}/apply`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { title: "Template Bypass", status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, templateId: safeTplId }) }
    );
    assert.equal(secApplyPubTpl.status, 403);

    // Owner and Manager CAN still publish directly
    const mgrCreatePub = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: manager.cookie,
        json: { title: "Manager Direct Publish", status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(mgrCreatePub.status, 201);

    // 3) Create reviewing item for Secretary update tests
    const itemRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { title: "Needs Review Clip", status: "reviewing" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(itemRes.status, 201);
    const item = (await itemRes.json()).item;

    // Without submission -> 403
    const secNoSub = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${item.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 1, status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: item.id }) }
    );
    assert.equal(secNoSub.status, 403);

    // Submission rev 1 with changes_requested -> 403
    const sub1Id = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
           VALUES (?, ?, ?, 1, 1, 'https://example.com/v1', ?, ?)`
        )
        .bind(sub1Id, teamWsId, item.id, secretary.userId, now),
      db
        .prepare(
          `INSERT INTO review_decisions (id, workspace_id, submission_id, decision, comment, reviewer_id, decided_at)
           VALUES (?, ?, ?, 'changes_requested', 'Fix intro', ?, ?)`
        )
        .bind(randomUUID(), teamWsId, sub1Id, manager.userId, now + 1),
    ]);

    const secChangesReq = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${item.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 1, status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: item.id }) }
    );
    assert.equal(secChangesReq.status, 403);

    // Approved rev 2 on version 1, then content edited to version 2 -> stale approval -> 403
    const sub2Id = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
           VALUES (?, ?, ?, 2, 1, 'https://example.com/v2', ?, ?)`
        )
        .bind(sub2Id, teamWsId, item.id, secretary.userId, now + 2),
      db
        .prepare(
          `INSERT INTO review_decisions (id, workspace_id, submission_id, decision, reviewer_id, decided_at)
           VALUES (?, ?, ?, 'approved', ?, ?)`
        )
        .bind(randomUUID(), teamWsId, sub2Id, manager.userId, now + 3),
    ]);

    const bumpVer = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${item.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 1, hook: "Changed after approval" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: item.id }) }
    );
    assert.equal(bumpVer.status, 200);

    const secStaleApproval = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${item.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 2, status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: item.id }) }
    );
    assert.equal(secStaleApproval.status, 403);

    // Approved rev 3 for version 2, PLUS newer unapproved rev 4 -> latest is unapproved -> 403
    const sub3Id = randomUUID();
    const sub4Id = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
           VALUES (?, ?, ?, 3, 2, 'https://example.com/v3', ?, ?)`
        )
        .bind(sub3Id, teamWsId, item.id, secretary.userId, now + 4),
      db
        .prepare(
          `INSERT INTO review_decisions (id, workspace_id, submission_id, decision, reviewer_id, decided_at)
           VALUES (?, ?, ?, 'approved', ?, ?)`
        )
        .bind(randomUUID(), teamWsId, sub3Id, manager.userId, now + 5),
      db
        .prepare(
          `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
           VALUES (?, ?, ?, 4, 2, 'https://example.com/v4', ?, ?)`
        )
        .bind(sub4Id, teamWsId, item.id, secretary.userId, now + 6),
    ]);

    const secNewerUnapproved = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${item.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 2, status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: item.id }) }
    );
    assert.equal(secNewerUnapproved.status, 403);

    // Approve latest rev 4 (matching version 2)
    await db
      .prepare(
        `INSERT INTO review_decisions (id, workspace_id, submission_id, decision, reviewer_id, decided_at)
         VALUES (?, ?, ?, 'approved', ?, ?)`
      )
      .bind(randomUUID(), teamWsId, sub4Id, owner.userId, now + 7)
      .run();

    // Secretary with approved latest review but 0 published links -> 422 INVALID_INPUT, DB unchanged
    const secNoPubLink = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${item.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 2, status: "published" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: item.id }) }
    );
    assert.equal(secNoPubLink.status, 422);
    assert.equal((await secNoPubLink.json()).code, "INVALID_INPUT");
    const itemAfterNoPubLink = await db
      .prepare("SELECT status, version FROM content_items WHERE id = ?")
      .bind(item.id)
      .first();
    assert.equal(itemAfterNoPubLink.status, "reviewing");
    assert.equal(itemAfterNoPubLink.version, 2);

    // Secretary with approved latest review + published link -> 200 & D1 has >= 1 published link
    const secApprovedPub = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${item.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          expectedVersion: 2,
          status: "published",
          links: [
            {
              linkType: "published",
              platform: "tiktok",
              url: "https://example.com/approved-live-v2",
              label: "Published Post",
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: item.id }) }
    );
    assert.equal(secApprovedPub.status, 200);
    assert.equal((await secApprovedPub.json()).item.status, "published");
    const itemPubLinksCnt = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM content_links WHERE workspace_id = ? AND content_id = ? AND link_type = 'published'"
      )
      .bind(teamWsId, item.id)
      .first();
    assert.ok(Number(itemPubLinksCnt.cnt) >= 1);

    // 4) Atomic SQL WHERE race guard: new unapproved revision arrives BETWEEN pre-check and batch()
    const raceItemRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { title: "Race Review Clip", status: "reviewing" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    const raceItem = (await raceItemRes.json()).item;
    const raceSub1 = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
           VALUES (?, ?, ?, 1, 1, 'https://example.com/r1', ?, ?)`
        )
        .bind(raceSub1, teamWsId, raceItem.id, secretary.userId, now + 10),
      db
        .prepare(
          `INSERT INTO review_decisions (id, workspace_id, submission_id, decision, reviewer_id, decided_at)
           VALUES (?, ?, ?, 'approved', ?, ?)`
        )
        .bind(randomUUID(), teamWsId, raceSub1, manager.userId, now + 11),
    ]);

    let armed = false;
    let injectedRace = false;
    const raceDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts) => {
            if (armed && !injectedRace) {
              injectedRace = true;
              await target
                .prepare(
                  `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
                   VALUES (?, ?, ?, 2, 1, 'https://example.com/r2-unapproved', ?, ?)`
                )
                .bind(randomUUID(), teamWsId, raceItem.id, secretary.userId, now + 12)
                .run();
            }
            return target.batch(stmts);
          };
        }
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const raceIdemKey = `sec-race-${randomUUID()}`;
    const originalDb = globalThis[CF_CONTEXT_SYMBOL].env.DB;
    globalThis[CF_CONTEXT_SYMBOL].env.DB = raceDb;
    try {
      const secRaceScope = await resolveScope(
        new Headers({ cookie: secretary.cookie }),
        teamWsId
      );
      armed = true;
      await assert.rejects(
        () =>
          updateScopedContentItem(
            secRaceScope,
            raceItem.id,
            {
              expectedVersion: 1,
              status: "published",
              links: [
                {
                  linkType: "published",
                  platform: "tiktok",
                  url: "https://example.com/race-live-url",
                },
              ],
            },
            { idempotencyKey: raceIdemKey }
          ),
        (err) => err?.status === 409 && err?.code === "VERSION_CONFLICT"
      );
      assert.equal(injectedRace, true, "Expected race hook to fire right before batch()");
    } finally {
      globalThis[CF_CONTEXT_SYMBOL].env.DB = originalDb;
    }

    const raceAfter = await db
      .prepare("SELECT status, version FROM content_items WHERE id = ?")
      .bind(raceItem.id)
      .first();
    assert.equal(raceAfter.status, "reviewing");
    assert.equal(raceAfter.version, 1);
    const raceLinksAfter = await db
      .prepare("SELECT COUNT(*) AS cnt FROM content_links WHERE workspace_id = ? AND content_id = ?")
      .bind(teamWsId, raceItem.id)
      .first();
    assert.equal(Number(raceLinksAfter.cnt), 0);
    const raceAudit = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM audit_events WHERE entity_id = ? AND action = 'content.update'"
      )
      .bind(raceItem.id)
      .first();
    assert.equal(Number(raceAudit.cnt), 0);
    const raceIdem = await db
      .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
      .bind(raceIdemKey)
      .first();
    assert.equal(Number(raceIdem.cnt), 0);

    // Helper for T-016 atomic role-demotion race tests (runs SQL right before D1 batch())
    const runWithDemotionRace = async (cookie, onBeforeBatch, fn) => {
      let armedRace = false;
      let firedRace = false;
      const demoteDb = new Proxy(db, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts) => {
              if (armedRace && !firedRace) {
                firedRace = true;
                await onBeforeBatch(target);
              }
              return target.batch(stmts);
            };
          }
          const val = target[prop];
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      const prevDb = globalThis[CF_CONTEXT_SYMBOL].env.DB;
      globalThis[CF_CONTEXT_SYMBOL].env.DB = demoteDb;
      try {
        const scope = await resolveScope(new Headers({ cookie }), teamWsId);
        armedRace = true;
        const result = await fn(scope);
        assert.equal(firedRace, true, "Expected demotion race hook to fire before batch()");
        return result;
      } finally {
        globalThis[CF_CONTEXT_SYMBOL].env.DB = prevDb;
      }
    };

    // (a) Manager demoted to Secretary before batch() on createScopedContentItem & applyScopedTemplate with status='published' -> 0 row, full batch rollback
    const demoteCreateKey = `t016-a-create-${randomUUID()}`;
    let demoteCreateReqId = "";
    await runWithDemotionRace(
      manager.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
          .bind(teamWsId, manager.userId)
          .run();
      },
      async (scope) => {
        demoteCreateReqId = scope.requestId;
        await assert.rejects(
          () =>
            createScopedContentItem(
              scope,
              {
                title: "Demoted Manager Create Published",
                status: "published",
                links: [{ linkType: "published", url: "https://example.com/should-rollback" }],
              },
              { idempotencyKey: demoteCreateKey }
            ),
          (err) => err?.status === 403 && err?.code === "FORBIDDEN"
        );
      }
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM content_items WHERE workspace_id = ? AND title = 'Demoted Manager Create Published'")
            .bind(teamWsId)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM content_links WHERE workspace_id = ? AND url = 'https://example.com/should-rollback'")
            .bind(teamWsId)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?")
            .bind(demoteCreateReqId)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
            .bind(demoteCreateKey)
            .first()
        ).cnt
      ),
      0
    );

    // Restore Manager role for template apply race test
    await db
      .prepare("UPDATE workspace_members SET role = 'manager' WHERE workspace_id = ? AND user_id = ?")
      .bind(teamWsId, manager.userId)
      .run();

    const demoteTplKey = `t016-a-tpl-${randomUUID()}`;
    let demoteTplReqId = "";
    await runWithDemotionRace(
      manager.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
          .bind(teamWsId, manager.userId)
          .run();
      },
      async (scope) => {
        demoteTplReqId = scope.requestId;
        await assert.rejects(
          () =>
            applyScopedTemplate(
              scope,
              safeTplId,
              {
                title: "Demoted Manager Template Published",
                status: "published",
                links: [{ linkType: "published", url: "https://example.com/tpl-rollback" }],
              },
              { idempotencyKey: demoteTplKey }
            ),
          (err) => err?.status === 403 && err?.code === "FORBIDDEN"
        );
      }
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM content_items WHERE workspace_id = ? AND title = 'Demoted Manager Template Published'")
            .bind(teamWsId)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM content_links WHERE workspace_id = ? AND url = 'https://example.com/tpl-rollback'")
            .bind(teamWsId)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?")
            .bind(demoteTplReqId)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
            .bind(demoteTplKey)
            .first()
        ).cnt
      ),
      0
    );

    // (b) Manager demoted to Secretary before batch() on updateScopedContentItem with status='published' (no approved review) -> 0 row, full rollback
    await db
      .prepare("UPDATE workspace_members SET role = 'manager' WHERE workspace_id = ? AND user_id = ?")
      .bind(teamWsId, manager.userId)
      .run();

    const unreviewedRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Unreviewed Demote Update Clip", status: "reviewing" },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(unreviewedRes.status, 201);
    const unreviewedItem = (await unreviewedRes.json()).item;

    const demoteUpdKey = `t016-b-update-${randomUUID()}`;
    let demoteUpdReqId = "";
    await runWithDemotionRace(
      manager.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
          .bind(teamWsId, manager.userId)
          .run();
      },
      async (scope) => {
        demoteUpdReqId = scope.requestId;
        await assert.rejects(
          () =>
            updateScopedContentItem(
              scope,
              unreviewedItem.id,
              { expectedVersion: 1, status: "published" },
              { idempotencyKey: demoteUpdKey }
            ),
          (err) => err?.status === 409 && err?.code === "VERSION_CONFLICT"
        );
      }
    );
    const unreviewedAfter = await db
      .prepare("SELECT status, version FROM content_items WHERE id = ?")
      .bind(unreviewedItem.id)
      .first();
    assert.equal(unreviewedAfter.status, "reviewing");
    assert.equal(unreviewedAfter.version, 1);
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?")
            .bind(demoteUpdReqId)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
            .bind(demoteUpdKey)
            .first()
        ).cnt
      ),
      0
    );

    // Restore Manager role for remaining tests
    await db
      .prepare("UPDATE workspace_members SET role = 'manager' WHERE workspace_id = ? AND user_id = ?")
      .bind(teamWsId, manager.userId)
      .run();

    // (c) & (d) Secretary publish separation from reviewed production fields/links (§3.3 #2)
    const revSepRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Approved Clip For Secretary",
          status: "reviewing",
          hook: "Approved Hook",
          caption: "Approved Caption",
          links: [
            {
              linkType: "asset",
              platform: "tiktok",
              url: "https://example.com/final-asset",
              label: "Approved Final Cut",
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(revSepRes.status, 201);
    const revSepItem = (await revSepRes.json()).item;
    const revSepSubId = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
           VALUES (?, ?, ?, 1, 1, 'https://example.com/sub-sep', ?, ?)`
        )
        .bind(revSepSubId, teamWsId, revSepItem.id, secretary.userId, now + 20),
      db
        .prepare(
          `INSERT INTO review_decisions (id, workspace_id, submission_id, decision, reviewer_id, decided_at)
           VALUES (?, ?, ?, 'approved', ?, ?)`
        )
        .bind(randomUUID(), teamWsId, revSepSubId, manager.userId, now + 21),
    ]);

    // (c1) Secretary PATCH status='published' + caption edit -> 403 FORBIDDEN, DB unchanged
    const secPubWithCaption = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${revSepItem.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          expectedVersion: 1,
          status: "published",
          caption: "Unreviewed Sneaky Caption",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: revSepItem.id }) }
    );
    assert.equal(secPubWithCaption.status, 403);

    // (c2) Secretary PATCH status='published' + modified non-published asset link -> 403 FORBIDDEN, DB unchanged
    const secPubWithAssetLinkEdit = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${revSepItem.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          expectedVersion: 1,
          status: "published",
          links: [
            {
              linkType: "asset",
              platform: "tiktok",
              url: "https://example.com/tampered-asset",
              label: "Tampered Cut",
            },
            {
              linkType: "published",
              platform: "tiktok",
              url: "https://example.com/live-post",
              label: "Live URL",
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: revSepItem.id }) }
    );
    assert.equal(secPubWithAssetLinkEdit.status, 403);

    const revSepBeforeOk = await db
      .prepare("SELECT status, caption, version FROM content_items WHERE id = ?")
      .bind(revSepItem.id)
      .first();
    assert.equal(revSepBeforeOk.status, "reviewing");
    assert.equal(revSepBeforeOk.caption, "Approved Caption");
    assert.equal(revSepBeforeOk.version, 1);

    // Snapshot existing non-published asset link row in D1 before Secretary publish
    const assetLinkBefore = await db
      .prepare(
        `SELECT id, link_type, url, sort_order, created_by, created_at, updated_at, version
         FROM content_links
         WHERE workspace_id = ? AND content_id = ? AND link_type = 'asset'`
      )
      .bind(teamWsId, revSepItem.id)
      .first();
    assert.ok(assetLinkBefore, "Expected pre-existing asset link row in D1");
    assert.equal(assetLinkBefore.created_by, owner.userId);

    // (d) Secretary PATCH status='published' with publish-record fields + new published link (keeping existing non-published link row untouched in D1) -> 200
    const secPubRecordOk = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${revSepItem.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          expectedVersion: 1,
          status: "published",
          publishDate: "2026-12-28",
          progress: 100,
          notes: "Posted on schedule by secretary",
          links: [
            {
              linkType: "asset",
              platform: "tiktok",
              url: "https://example.com/final-asset",
              label: "Approved Final Cut",
            },
            {
              linkType: "published",
              platform: "tiktok",
              url: "https://example.com/live-post",
              label: "Live URL",
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: revSepItem.id }) }
    );
    assert.equal(secPubRecordOk.status, 200);
    const secPubRecordBody = await secPubRecordOk.json();
    assert.equal(secPubRecordBody.item.status, "published");
    assert.equal(secPubRecordBody.item.publishDate, "2026-12-28");
    assert.equal(secPubRecordBody.item.progress, 100);
    assert.equal(secPubRecordBody.item.notes, "Posted on schedule by secretary");
    assert.equal(secPubRecordBody.item.version, 2);
    assert.equal(secPubRecordBody.links.length, 2);
    assert.equal(secPubRecordBody.links[0].linkType, "asset");
    assert.equal(secPubRecordBody.links[1].linkType, "published");

    // Verify D1 preserved original non-published row metadata & created published row under secretary
    const linksAfterSecPub = (
      await db
        .prepare(
          `SELECT id, link_type, url, sort_order, created_by, created_at, updated_at, version
           FROM content_links
           WHERE workspace_id = ? AND content_id = ?
           ORDER BY sort_order ASC, id ASC`
        )
        .bind(teamWsId, revSepItem.id)
        .all()
    ).results;
    assert.equal(linksAfterSecPub.length, 2);
    const assetLinkAfter = linksAfterSecPub.find((l) => l.link_type === "asset");
    const publishedLinkAfter = linksAfterSecPub.find((l) => l.link_type === "published");
    assert.ok(assetLinkAfter);
    assert.equal(assetLinkAfter.id, assetLinkBefore.id);
    assert.equal(assetLinkAfter.created_by, owner.userId);
    assert.equal(assetLinkAfter.created_at, assetLinkBefore.created_at);
    assert.equal(assetLinkAfter.updated_at, assetLinkBefore.updated_at);
    assert.equal(assetLinkAfter.version, assetLinkBefore.version);
    assert.equal(assetLinkAfter.sort_order, assetLinkBefore.sort_order);
    assert.equal(assetLinkAfter.url, assetLinkBefore.url);
    assert.ok(publishedLinkAfter);
    assert.equal(publishedLinkAfter.created_by, secretary.userId);
    assert.equal(publishedLinkAfter.sort_order, Number(assetLinkBefore.sort_order) + 1);

    // Secretary cannot remove the last published link while item stays published -> 422 INVALID_INPUT
    const secRemoveLastPubLink = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${revSepItem.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          expectedVersion: 2,
          links: [
            {
              linkType: "asset",
              platform: "tiktok",
              url: "https://example.com/final-asset",
              label: "Approved Final Cut",
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: revSepItem.id }) }
    );
    assert.equal(secRemoveLastPubLink.status, 422);
    assert.equal((await secRemoveLastPubLink.json()).code, "INVALID_INPUT");
    const revSepAfterRemoveAttempt = await db
      .prepare("SELECT status, version FROM content_items WHERE id = ?")
      .bind(revSepItem.id)
      .first();
    assert.equal(revSepAfterRemoveAttempt.status, "published");
    assert.equal(revSepAfterRemoveAttempt.version, 2);
    const pubLinksStillPresent = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM content_links WHERE workspace_id = ? AND content_id = ? AND link_type = 'published'"
      )
      .bind(teamWsId, revSepItem.id)
      .first();
    assert.equal(Number(pubLinksStillPresent.cnt), 1);

    // Also verify Secretary cannot edit production fields while item stays published -> 403
    const secEditWhilePublished = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content/${revSepItem.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          expectedVersion: 2,
          hook: "Post-Publish Tamper Hook",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId, contentId: revSepItem.id }) }
    );
    assert.equal(secEditWhilePublished.status, 403);

    // (e) Manager demoted to Secretary before batch() on updateScopedContentItem with status='published' + production field edit (EVEN WITH approved latest review) -> blocked by CONTENT_DIRECT_PUBLISH_ROLES SQL guard & 0-row rollback
    const demoteEditRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Approved Clip For Demoted Manager",
          status: "reviewing",
          caption: "Original Approved Caption",
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(demoteEditRes.status, 201);
    const demoteEditItem = (await demoteEditRes.json()).item;
    const demoteEditSubId = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO submissions (id, workspace_id, content_id, revision, content_version, url, submitted_by, submitted_at)
           VALUES (?, ?, ?, 1, 1, 'https://example.com/sub-e', ?, ?)`
        )
        .bind(demoteEditSubId, teamWsId, demoteEditItem.id, secretary.userId, now + 30),
      db
        .prepare(
          `INSERT INTO review_decisions (id, workspace_id, submission_id, decision, reviewer_id, decided_at)
           VALUES (?, ?, ?, 'approved', ?, ?)`
        )
        .bind(randomUUID(), teamWsId, demoteEditSubId, owner.userId, now + 31),
    ]);

    const demoteEditKey = `t016-e-edit-${randomUUID()}`;
    let demoteEditReqId = "";
    await runWithDemotionRace(
      manager.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
          .bind(teamWsId, manager.userId)
          .run();
      },
      async (scope) => {
        demoteEditReqId = scope.requestId;
        await assert.rejects(
          () =>
            updateScopedContentItem(
              scope,
              demoteEditItem.id,
              {
                expectedVersion: 1,
                status: "published",
                caption: "Sneaky Demoted Manager Caption",
              },
              { idempotencyKey: demoteEditKey }
            ),
          (err) => err?.status === 409 && err?.code === "VERSION_CONFLICT"
        );
      }
    );

    const demoteEditAfter = await db
      .prepare("SELECT status, caption, version FROM content_items WHERE id = ?")
      .bind(demoteEditItem.id)
      .first();
    assert.equal(demoteEditAfter.status, "reviewing");
    assert.equal(demoteEditAfter.caption, "Original Approved Caption");
    assert.equal(demoteEditAfter.version, 1);
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?")
            .bind(demoteEditReqId)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
            .bind(demoteEditKey)
            .first()
        ).cnt
      ),
      0
    );

    // (f) Manager demoted to Secretary before batch() on approved item with 0 published links -> 0-row rollback across both !replaceLinks (HAS_EXISTING_PUBLISHED_LINK_SQL) and replaceLinks=[] (CONTENT_DIRECT_PUBLISH_ROLES)
    await db
      .prepare("UPDATE workspace_members SET role = 'manager' WHERE workspace_id = ? AND user_id = ?")
      .bind(teamWsId, manager.userId)
      .run();

    const demoteNoLinkKey1 = `t016-f-nolink-keep-${randomUUID()}`;
    let demoteNoLinkReqId1 = "";
    await runWithDemotionRace(
      manager.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
          .bind(teamWsId, manager.userId)
          .run();
      },
      async (scope) => {
        demoteNoLinkReqId1 = scope.requestId;
        await assert.rejects(
          () =>
            updateScopedContentItem(
              scope,
              demoteEditItem.id,
              { expectedVersion: 1, status: "published" },
              { idempotencyKey: demoteNoLinkKey1 }
            ),
          (err) => err?.status === 409 && err?.code === "VERSION_CONFLICT"
        );
      }
    );

    const demoteNoLinkAfter1 = await db
      .prepare("SELECT status, version FROM content_items WHERE id = ?")
      .bind(demoteEditItem.id)
      .first();
    assert.equal(demoteNoLinkAfter1.status, "reviewing");
    assert.equal(demoteNoLinkAfter1.version, 1);
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?")
            .bind(demoteNoLinkReqId1)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
            .bind(demoteNoLinkKey1)
            .first()
        ).cnt
      ),
      0
    );

    // Also test replaceLinks=[] (0 published links) when Manager is demoted to Secretary before batch()
    await db
      .prepare("UPDATE workspace_members SET role = 'manager' WHERE workspace_id = ? AND user_id = ?")
      .bind(teamWsId, manager.userId)
      .run();

    const demoteNoLinkKey2 = `t016-f-nolink-replace-${randomUUID()}`;
    let demoteNoLinkReqId2 = "";
    await runWithDemotionRace(
      manager.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
          .bind(teamWsId, manager.userId)
          .run();
      },
      async (scope) => {
        demoteNoLinkReqId2 = scope.requestId;
        await assert.rejects(
          () =>
            updateScopedContentItem(
              scope,
              demoteEditItem.id,
              { expectedVersion: 1, status: "published", links: [] },
              { idempotencyKey: demoteNoLinkKey2 }
            ),
          (err) => err?.status === 409 && err?.code === "VERSION_CONFLICT"
        );
      }
    );

    const demoteNoLinkAfter2 = await db
      .prepare("SELECT status, version FROM content_items WHERE id = ?")
      .bind(demoteEditItem.id)
      .first();
    assert.equal(demoteNoLinkAfter2.status, "reviewing");
    assert.equal(demoteNoLinkAfter2.version, 1);
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?")
            .bind(demoteNoLinkReqId2)
            .first()
        ).cnt
      ),
      0
    );
    assert.equal(
      Number(
        (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
            .bind(demoteNoLinkKey2)
            .first()
        ).cnt
      ),
      0
    );
  });

  it("T-017: enforces atomic SQL guards in createScopedTask and updateScopedTask with zero-row batch rollback", async () => {
    const owner = await signInWithOtp({
      email: "t017-owner@example.test",
      name: "T017 Owner",
      ip: "203.0.113.161",
    });
    const kol = await signInWithOtp({
      email: "t017-kol@example.test",
      name: "T017 KOL",
      ip: "203.0.113.162",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "T017 Atomic Guard Team" },
      })
    );
    const teamWsId = (await teamRes.json()).workspace.id;
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
         VALUES (?, ?, 'kol', 'active', ?, ?, ?, 1)`
      )
      .bind(teamWsId, kol.userId, now, now, now)
      .run();

    const jobId = randomUUID();
    const assignmentId = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO jobs (id, workspace_id, code, title, budget_satang, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'J26-017', 'Guard Job', 100000, 'accepted', ?, ?, ?, 1)`
        )
        .bind(jobId, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (id, workspace_id, job_id, user_id, fee_satang, state, assigned_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 30000, 'active', ?, ?, ?, 1)`
        )
        .bind(assignmentId, teamWsId, jobId, kol.userId, owner.userId, now, now),
    ]);

    const content1Res = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Parent Content One",
          status: "editing",
          jobId,
          assignedTo: kol.userId,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    const content1Id = (await content1Res.json()).item.id;

    const content2Res = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "Parent Content Two",
          status: "editing",
          jobId,
          assignedTo: kol.userId,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    const content2Id = (await content2Res.json()).item.id;

    const runWithRaceScope = async (cookie, onBeforeBatch, fn) => {
      let armed = false;
      let triggered = false;
      const raceDb = new Proxy(db, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts) => {
              if (armed && !triggered) {
                triggered = true;
                await onBeforeBatch(target);
              }
              return target.batch(stmts);
            };
          }
          const val = target[prop];
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      const prevDb = globalThis[CF_CONTEXT_SYMBOL].env.DB;
      globalThis[CF_CONTEXT_SYMBOL].env.DB = raceDb;
      try {
        const scope = await resolveScope(new Headers({ cookie }), teamWsId);
        armed = true;
        const result = await fn(scope);
        assert.equal(triggered, true, "Expected race hook to fire right before batch()");
        return result;
      } finally {
        globalThis[CF_CONTEXT_SYMBOL].env.DB = prevDb;
      }
    };

    // 1) createScopedTask: parent archived between pre-check and batch -> zero-row rollback
    const createParentRaceKey = `t017-create-parent-${randomUUID()}`;
    let createParentReqId = "";
    await runWithRaceScope(
      owner.cookie,
      async (d) => {
        await d
          .prepare("UPDATE content_items SET archived_at = ? WHERE id = ?")
          .bind(now + 100, content1Id)
          .run();
      },
      async (scope) => {
        createParentReqId = scope.requestId;
        await assert.rejects(
          () =>
            createScopedTask(
              scope,
              { title: "Should Rollback Create", contentId: content1Id },
              { idempotencyKey: createParentRaceKey }
            ),
          (err) => err?.status === 403 && err?.code === "FORBIDDEN"
        );
      }
    );
    const createdRows1 = await db
      .prepare("SELECT COUNT(*) AS cnt FROM production_tasks WHERE title = 'Should Rollback Create'")
      .first();
    assert.equal(Number(createdRows1.cnt), 0);
    const createAudit1 = await db
      .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?")
      .bind(createParentReqId)
      .first();
    assert.equal(Number(createAudit1.cnt), 0);
    const createIdem1 = await db
      .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
      .bind(createParentRaceKey)
      .first();
    assert.equal(Number(createIdem1.cnt), 0);

    // 2) updateScopedTask: KOL job_assignment revoked between pre-check and batch -> zero-row rollback
    const linkedTaskRes = await tasksRoute.POST(
      makeRequest(`/api/v1/workspaces/${teamWsId}/tasks`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          title: "KOL Linked Production Task",
          contentId: content2Id,
          assignedTo: kol.userId,
        },
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(linkedTaskRes.status, 201);
    const linkedTask = (await linkedTaskRes.json()).task;

    const kolRaceKey = `t017-kol-revoke-${randomUUID()}`;
    let kolRaceReqId = "";
    await runWithRaceScope(
      kol.cookie,
      async (d) => {
        await d
          .prepare("UPDATE job_assignments SET state = 'removed' WHERE id = ?")
          .bind(assignmentId)
          .run();
      },
      async (scope) => {
        kolRaceReqId = scope.requestId;
        await assert.rejects(
          () =>
            updateScopedTask(
              scope,
              linkedTask.id,
              { expectedVersion: 1, status: "done" },
              { idempotencyKey: kolRaceKey }
            ),
          (err) => err?.status === 409 && err?.code === "VERSION_CONFLICT"
        );
      }
    );

    const taskAfterKolRace = await db
      .prepare("SELECT status, version FROM production_tasks WHERE id = ?")
      .bind(linkedTask.id)
      .first();
    assert.equal(taskAfterKolRace.status, "not_started");
    assert.equal(taskAfterKolRace.version, 1);
    const kolAudit = await db
      .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?")
      .bind(kolRaceReqId)
      .first();
    assert.equal(Number(kolAudit.cnt), 0);
    const kolIdem = await db
      .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
      .bind(kolRaceKey)
      .first();
    assert.equal(Number(kolIdem.cnt), 0);

    // 3) updateScopedTask: parent archived before/during write -> zero-row rollback even for Owner
    const ownerParentRaceKey = `t017-update-parent-${randomUUID()}`;
    await runWithRaceScope(
      owner.cookie,
      async (d) => {
        await d
          .prepare("UPDATE content_items SET archived_at = ? WHERE id = ?")
          .bind(now + 200, content2Id)
          .run();
      },
      async (scope) => {
        await assert.rejects(
          () =>
            updateScopedTask(
              scope,
              linkedTask.id,
              { expectedVersion: 1, status: "done" },
              { idempotencyKey: ownerParentRaceKey }
            ),
          (err) => err?.status === 409 && err?.code === "VERSION_CONFLICT"
        );
      }
    );
    const taskAfterOwnerRace = await db
      .prepare("SELECT status, version FROM production_tasks WHERE id = ?")
      .bind(linkedTask.id)
      .first();
    assert.equal(taskAfterOwnerRace.status, "not_started");
    assert.equal(taskAfterOwnerRace.version, 1);
    const ownerIdem = await db
      .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
      .bind(ownerParentRaceKey)
      .first();
    assert.equal(Number(ownerIdem.cnt), 0);

    // 4) createScopedTask: assignee removed between pre-check and batch -> zero-row rollback
    const assigneeRaceKey = `t017-assignee-removed-${randomUUID()}`;
    await runWithRaceScope(
      owner.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET state = 'removed' WHERE workspace_id = ? AND user_id = ?")
          .bind(teamWsId, kol.userId)
          .run();
      },
      async (scope) => {
        await assert.rejects(
          () =>
            createScopedTask(
              scope,
              { title: "Removed Assignee Task", assignedTo: kol.userId },
              { idempotencyKey: assigneeRaceKey }
            ),
          (err) => err?.status === 403 && err?.code === "FORBIDDEN"
        );
      }
    );
    const assigneeRows = await db
      .prepare("SELECT COUNT(*) AS cnt FROM production_tasks WHERE title = 'Removed Assignee Task'")
      .first();
    assert.equal(Number(assigneeRows.cnt), 0);
    const assigneeIdem = await db
      .prepare("SELECT COUNT(*) AS cnt FROM mutation_requests WHERE request_key = ?")
      .bind(assigneeRaceKey)
      .first();
    assert.equal(Number(assigneeIdem.cnt), 0);
  });
});
