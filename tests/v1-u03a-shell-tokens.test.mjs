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
import * as userPreferencesRoute from "@/app/api/v1/preferences/route";
import * as workspaceMemberPreferencesRoute from "@/app/api/v1/workspaces/[workspaceId]/preferences/route";
import * as workspaceSearchRoute from "@/app/api/v1/workspaces/[workspaceId]/search/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";
import {
  getStatusShapeName,
  resolveCanonicalStatus,
} from "@/lib/v1/ui/status";
import { MOCK_TURNSTILE_VALID_PREFIX } from "@/lib/v1/auth/turnstile";
import { DalError, listScopedTasks } from "@/lib/v1/dal/index";
import { listReauthorizedFavourites } from "@/lib/v1/dal/preferences";
import { resolveScope } from "@/lib/v1/dal/scope";
import { readLocalMockEmailsForRecipient } from "@/lib/v1/email/index";
import {
  buildWorkspacePath,
  getV1Messages,
  replaceLocaleInV1Path,
} from "@/lib/v1/i18n";
import { validateRuntimeBindings } from "@/lib/v1/runtime/cloudflare";
import {
  buildDraftStorageKey,
  isDraftKeyOwnedByUser,
  purgeAllDraftKeys,
  purgeForeignUserDraftKeys,
  readUserWorkspaceDrafts,
  writeUserWorkspaceDrafts,
} from "@/lib/v1/shell/draft-storage";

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

function relativeLuminance(hex) {
  const clean = hex.replace("#", "");
  const rgb = [0, 2, 4].map((offset) => {
    const c = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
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
  persistRoot = mkdtempSync(join(tmpdir(), "cp-v1-u03a-"));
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
  bindings = validated.bindings;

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

describe("U03a — Dictionaries, Design Tokens, Contrast & Status Shapes", () => {
  it("enforces 100% TH/EN dictionary key parity, non-empty strings, zero em dashes, and locale path helpers", () => {
    const thFlat = flattenKeys(getV1Messages("th"));
    const enFlat = flattenKeys(getV1Messages("en"));
    const thKeys = Object.keys(thFlat).sort();
    const enKeys = Object.keys(enFlat).sort();

    assert.deepEqual(thKeys, enKeys, "th.json and en.json keys must match 100%");
    assert.ok(thKeys.length >= 60, "Expected comprehensive U03a dictionary keys");

    for (const key of thKeys) {
      for (const [locale, value] of [
        ["th", thFlat[key]],
        ["en", enFlat[key]],
      ]) {
        assert.equal(
          typeof value,
          "string",
          `Expected string at ${locale}.${key}`
        );
        assert.ok(
          value.trim().length > 0,
          `Expected non-empty string at ${locale}.${key}`
        );
        assert.equal(
          value.includes("\u2014"),
          false,
          `Forbidden em dash found at ${locale}.${key}: ${value}`
        );
      }
    }

    assert.equal(
      buildWorkspacePath("th", "ws-1", "planner"),
      "/th/w/ws-1/planner"
    );
    assert.equal(
      replaceLocaleInV1Path("/th/w/ws-1/planner", "en", "detail=new"),
      "/en/w/ws-1/planner?detail=new"
    );
    assert.equal(
      replaceLocaleInV1Path("/v1/th/w/ws-1/planner", "en", "detail=new"),
      "/en/w/ws-1/planner?detail=new"
    );
    assert.equal(
      replaceLocaleInV1Path("/en/w/ws-1/settings", "th"),
      "/th/w/ws-1/settings"
    );
  });

  it("defines exact P0-P1-SPEC §7.1 Light/Dark tokens, WCAG AA contrast, self-hosted Sarabun, and 5 distinct status shapes", () => {
    const css = readFileSync(resolve(process.cwd(), "src/app/v1/v1.css"), "utf8");
    const layout = readFileSync(
      resolve(process.cwd(), "src/app/v1/layout.tsx"),
      "utf8"
    );

    const requiredHexTokens = [
      "#F7F8FA",
      "#FFFFFF",
      "#17212F",
      "#526174",
      "#D8DEE8",
      "#1D4ED8",
      "#E9EDF3",
      "#166534",
      "#854D0E",
      "#B91C1C",
      "#111827",
      "#182230",
      "#202D3E",
      "#F3F4F6",
      "#B6C2D1",
      "#3E4C61",
      "#93C5FD",
      "#28364B",
      "#86EFAC",
      "#FDE047",
      "#FCA5A5",
    ];
    for (const hex of requiredHexTokens) {
      assert.ok(css.includes(hex), `Missing spec token ${hex} in src/app/v1/v1.css`);
    }

    // Verify self-hosted Sarabun via next/font/google (zero external runtime stylesheet link)
    assert.match(layout, /import\s+\{\s*Sarabun\s*\}\s+from\s+"next\/font\/google"/);
    assert.equal(layout.includes("fonts.googleapis.com"), false);

    // WCAG AA verification for Light and Dark pairs
    const textPairs = [
      ["#17212F", "#F7F8FA"],
      ["#17212F", "#FFFFFF"],
      ["#526174", "#F7F8FA"],
      ["#526174", "#FFFFFF"],
      ["#FFFFFF", "#1D4ED8"],
      ["#17212F", "#E9EDF3"],
      ["#166534", "#F1FAF5"],
      ["#854D0E", "#FEFCE8"],
      ["#B91C1C", "#FFF5F5"],
      ["#F3F4F6", "#111827"],
      ["#F3F4F6", "#182230"],
      ["#B6C2D1", "#182230"],
      ["#111827", "#93C5FD"],
      ["#F3F4F6", "#28364B"],
      ["#86EFAC", "#10281E"],
      ["#FDE047", "#2A230D"],
      ["#FCA5A5", "#2E1619"],
    ];
    for (const [fg, bg] of textPairs) {
      assert.ok(
        contrastRatio(fg, bg) >= 4.5,
        `Expected >= 4.5:1 for ${fg} on ${bg}, got ${contrastRatio(fg, bg).toFixed(2)}`
      );
    }

    const nonTextPairs = [
      ["#768396", "#FFFFFF"],
      ["#1D4ED8", "#FFFFFF"],
      ["#7C8FA8", "#182230"],
      ["#93C5FD", "#182230"],
    ];
    for (const [fg, bg] of nonTextPairs) {
      assert.ok(
        contrastRatio(fg, bg) >= 3.0,
        `Expected >= 3.0:1 for ${fg} on ${bg}, got ${contrastRatio(fg, bg).toFixed(2)}`
      );
    }

    // Status shapes: color never sole signal
    assert.equal(getStatusShapeName(resolveCanonicalStatus("idea")), "hollow-circle");
    assert.equal(getStatusShapeName(resolveCanonicalStatus("editing")), "half-circle");
    assert.equal(getStatusShapeName(resolveCanonicalStatus("reviewing")), "diamond");
    assert.equal(getStatusShapeName(resolveCanonicalStatus("published")), "check");
    assert.equal(getStatusShapeName(resolveCanonicalStatus("blocked")), "warning-triangle");
  });
});

describe("U03a — Preferences APIs, Scoped Search (SEC02/03/05/07/08/10/21) & Favourites Reauthorization", () => {
  it("validates GET/PATCH /api/v1/preferences and PATCH /api/v1/workspaces/[id]/preferences with CSRF, SEC06, SEC02, SEC07", async () => {
    const ownerA = await signInWithOtp({
      email: "u03a-owner-a@example.test",
      name: "Owner A",
      ip: "203.0.113.10",
    });
    const outsiderX = await signInWithOtp({
      email: "u03a-outsider-x@example.test",
      name: "Outsider X",
      ip: "203.0.113.11",
    });

    // Unauthenticated -> 401 private, no-store
    const unauthGet = await userPreferencesRoute.GET(
      makeRequest("/api/v1/preferences")
    );
    assert.equal(unauthGet.status, 401);
    assertPrivateNoStore(unauthGet, "unauth GET preferences");

    // Default preferences
    const initialGet = await userPreferencesRoute.GET(
      makeRequest("/api/v1/preferences", { cookie: ownerA.cookie })
    );
    assert.equal(initialGet.status, 200);
    assertPrivateNoStore(initialGet, "GET preferences");
    const initialBody = await initialGet.json();
    assert.equal(initialBody.preferences.locale, "th");
    assert.equal(initialBody.preferences.theme, "light");

    // CSRF origin missing -> 403
    const csrfFail = await userPreferencesRoute.PATCH(
      makeRequest("/api/v1/preferences", {
        method: "PATCH",
        cookie: ownerA.cookie,
        omitOrigin: true,
        json: { theme: "dark" },
      })
    );
    assert.equal(csrfFail.status, 403);
    assert.equal((await csrfFail.json()).code, "CSRF_ORIGIN_DENIED");

    // SEC06 mass assignment -> 422
    const massAssign = await userPreferencesRoute.PATCH(
      makeRequest("/api/v1/preferences", {
        method: "PATCH",
        cookie: ownerA.cookie,
        json: { theme: "dark", role: "owner", userId: outsiderX.userId },
      })
    );
    assert.equal(massAssign.status, 422);
    assert.equal((await massAssign.json()).code, "MASS_ASSIGNMENT_REJECTED");

    // Unknown field -> 422
    const unknownField = await userPreferencesRoute.PATCH(
      makeRequest("/api/v1/preferences", {
        method: "PATCH",
        cookie: ownerA.cookie,
        json: { theme: "dark", extraFlag: true },
      })
    );
    assert.equal(unknownField.status, 422);

    // Valid user preferences update
    const patchOk = await userPreferencesRoute.PATCH(
      makeRequest("/api/v1/preferences", {
        method: "PATCH",
        cookie: ownerA.cookie,
        json: {
          locale: "en",
          theme: "dark",
          defaultPlatforms: ["tiktok", "instagram", "tiktok"],
        },
      })
    );
    assert.equal(patchOk.status, 200);
    assertPrivateNoStore(patchOk, "PATCH preferences");
    const patchBody = await patchOk.json();
    assert.equal(patchBody.preferences.locale, "en");
    assert.equal(patchBody.preferences.theme, "dark");
    assert.deepEqual(patchBody.preferences.defaultPlatforms, [
      "tiktok",
      "instagram",
    ]);

    // Member sidebar preference update on own Personal workspace
    const memberPatchOk = await workspaceMemberPreferencesRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${ownerA.personalWorkspaceId}/preferences`, {
        method: "PATCH",
        cookie: ownerA.cookie,
        json: { sidebarCollapsed: true },
      }),
      { params: Promise.resolve({ workspaceId: ownerA.personalWorkspaceId }) }
    );
    assert.equal(memberPatchOk.status, 200);
    assertPrivateNoStore(memberPatchOk, "PATCH member preferences");
    assert.equal((await memberPatchOk.json()).preferences.sidebarCollapsed, true);

    // Member preference mass assignment rejected with 422
    const memberMassAssign = await workspaceMemberPreferencesRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${ownerA.personalWorkspaceId}/preferences`, {
        method: "PATCH",
        cookie: ownerA.cookie,
        json: { sidebarCollapsed: false, role: "owner" },
      }),
      { params: Promise.resolve({ workspaceId: ownerA.personalWorkspaceId }) }
    );
    assert.equal(memberMassAssign.status, 422);

    // SEC02/SEC07: Outsider cannot update Owner A's Personal workspace preferences -> 404
    const crossTenantPref = await workspaceMemberPreferencesRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${ownerA.personalWorkspaceId}/preferences`, {
        method: "PATCH",
        cookie: outsiderX.cookie,
        json: { sidebarCollapsed: false },
      }),
      { params: Promise.resolve({ workspaceId: ownerA.personalWorkspaceId }) }
    );
    assert.equal(crossTenantPref.status, 404);
    assert.equal((await crossTenantPref.json()).code, "NOT_FOUND");
  });

  it("enforces workspace isolation, KOL visibility, module guards, max-20 cap, and revocation on scoped search & favourites", async () => {
    const owner = await signInWithOtp({
      email: "u03a-team-owner@example.test",
      name: "Team Owner",
      ip: "203.0.113.20",
    });
    const kol1 = await signInWithOtp({
      email: "u03a-kol1@example.test",
      name: "KOL One",
      ip: "203.0.113.21",
    });
    const kol2 = await signInWithOtp({
      email: "u03a-kol2@example.test",
      name: "KOL Two",
      ip: "203.0.113.22",
    });
    const outsider = await signInWithOtp({
      email: "u03a-search-outsider@example.test",
      name: "Outsider",
      ip: "203.0.113.23",
    });

    // Create Team workspace via API
    const createTeamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Alpha KOL Agency" },
      })
    );
    assert.equal(createTeamRes.status, 201);
    const teamWsId = (await createTeamRes.json()).workspace.id;
    const now = Date.now();

    // Add KOL1 & KOL2 as active members of Team workspace
    for (const kol of [kol1, kol2]) {
      await db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
           VALUES (?, ?, 'kol', 'active', ?, ?, ?, 1)`
        )
        .bind(teamWsId, kol.userId, now, now, now)
        .run();
    }

    // Seed Job J1 (assigned to KOL1 & KOL2), Job J2 (unassigned), Content C1 (KOL1), Content C2 (KOL2),
    // Personal secret content in owner's Personal workspace, Tasks, Items, and Favourites.
    const j1 = randomUUID();
    const j2 = randomUUID();
    const c1 = randomUUID();
    const c2 = randomUUID();
    const cArchived = randomUUID();
    const cPersonalSecret = randomUUID();
    const tKol1 = randomUUID();
    const tKol2 = randomUUID();
    const itemLinkedKol1 = randomUUID();
    const itemUnlinked = randomUUID();
    const viewSharedPlanner = randomUUID();
    const viewSharedIdeas = randomUUID();
    const viewOwnerPrivate = randomUUID();

    await db.batch([
      db
        .prepare(
          `INSERT INTO jobs (id, workspace_id, code, title, budget_satang, private_notes, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'J26-001', 'Alpha Serum Campaign', 999900, 'TOP_SECRET_MARGIN', 'accepted', ?, ?, ?, 1)`
        )
        .bind(j1, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO jobs (id, workspace_id, code, title, budget_satang, private_notes, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'J26-002', 'Alpha Hidden Unassigned', 500000, 'SECRET_NOTE', 'new', ?, ?, ?, 1)`
        )
        .bind(j2, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (id, workspace_id, job_id, user_id, fee_satang, state, assigned_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 150000, 'active', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, j1, kol1.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (id, workspace_id, job_id, user_id, fee_satang, state, assigned_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 200000, 'active', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, j1, kol2.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, job_id, assigned_to, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'CT26-001', ?, ?, 'Alpha KOL1 Video', 'editing', ?, ?, ?, 1)`
        )
        .bind(c1, teamWsId, j1, kol1.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, job_id, assigned_to, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'CT26-002', ?, ?, 'Alpha KOL2 Secret Clip', 'recording', ?, ?, ?, 1)`
        )
        .bind(c2, teamWsId, j1, kol2.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, job_id, assigned_to, title, status, created_by, archived_at, created_at, updated_at, version)
           VALUES (?, ?, 'CT26-003', ?, ?, 'Alpha Archived Clip', 'idea', ?, ?, ?, ?, 1)`
        )
        .bind(cArchived, teamWsId, j1, kol1.userId, owner.userId, now, now, now),
      db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'CT26-999', 'Alpha Owner Personal Secret', 'idea', ?, ?, ?, 1)`
        )
        .bind(cPersonalSecret, owner.personalWorkspaceId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, assigned_to, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 'Alpha KOL1 Edit Task', 'in_progress', ?, ?, ?, 1)`
        )
        .bind(tKol1, teamWsId, c1, kol1.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, assigned_to, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 'Alpha KOL2 Other Task', 'not_started', ?, ?, ?, 1)`
        )
        .bind(tKol2, teamWsId, c2, kol2.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO items (id, workspace_id, code, name, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, '0001', 'Alpha Serum Bottle', 'available', ?, ?, ?, 1)`
        )
        .bind(itemLinkedKol1, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO items (id, workspace_id, code, name, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, '0002', 'Alpha Unlinked Prop', 'available', ?, ?, ?, 1)`
        )
        .bind(itemUnlinked, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO content_items_items (workspace_id, content_id, item_id, quantity)
           VALUES (?, ?, ?, 1)`
        )
        .bind(teamWsId, c1, itemLinkedKol1),
      db
        .prepare(
          `INSERT INTO saved_views (id, workspace_id, module_key, visibility, name, view_type, config_json, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'planner', 'workspace', 'Team Planner View', 'table', '{}', ?, ?, ?, 1)`
        )
        .bind(viewSharedPlanner, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO saved_views (id, workspace_id, module_key, visibility, name, view_type, config_json, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'ideas', 'workspace', 'Team Ideas View', 'card', '{}', ?, ?, ?, 1)`
        )
        .bind(viewSharedIdeas, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO saved_views (id, workspace_id, module_key, owner_user_id, visibility, name, view_type, config_json, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'planner', ?, 'private', 'Owner Private View', 'table', '{}', ?, ?, ?, 1)`
        )
        .bind(viewOwnerPrivate, teamWsId, owner.userId, owner.userId, now, now),
    ]);

    // 1) Outsider searching Team workspace -> 404 (SEC02)
    const outsiderRes = await workspaceSearchRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/search?q=Alpha`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(outsiderRes.status, 404);
    assertPrivateNoStore(outsiderRes, "outsider search");

    // 2) Limit > 20 -> 422
    const badLimit = await workspaceSearchRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/search?q=Alpha&limit=25`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(badLimit.status, 422);

    // 3) KOL1 scoped search (SEC05 / SEC07): sees ONLY own J1, C1, tKol1, itemLinkedKol1;
    //    never sees J2, C2, cArchived, tKol2, itemUnlinked, Owner Personal Secret, or budget/private notes.
    const kolSearchRes = await workspaceSearchRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/search?q=Alpha`, {
        cookie: kol1.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(kolSearchRes.status, 200);
    assertPrivateNoStore(kolSearchRes, "kol1 search");
    const kolBody = await kolSearchRes.json();
    const kolIds = new Set(kolBody.items.map((item) => item.id));
    assert.equal(kolIds.has(j1), true);
    assert.equal(kolIds.has(c1), true);
    assert.equal(kolIds.has(tKol1), true);
    assert.equal(kolIds.has(itemLinkedKol1), true);

    assert.equal(kolIds.has(j2), false, "KOL must not see unassigned job");
    assert.equal(kolIds.has(c2), false, "KOL must not see other KOL content");
    assert.equal(kolIds.has(cArchived), false, "Archived content excluded");
    assert.equal(kolIds.has(cPersonalSecret), false, "Owner personal isolated");
    assert.equal(kolIds.has(tKol2), false, "KOL must not see other KOL task");
    assert.equal(kolIds.has(itemUnlinked), false, "KOL must not see unlinked item");

    const kolSerialized = JSON.stringify(kolBody);
    assert.equal(kolSerialized.includes("TOP_SECRET_MARGIN"), false);
    assert.equal(kolSerialized.includes("999900"), false);

    // 4) Favourites reauthorization for KOL1:
    //    Seed valid (c1, j1, viewSharedPlanner) + unauthorized/dangling (c2, cArchived, j2, viewSharedIdeas, viewOwnerPrivate, nonexistent).
    await db.batch([
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'content', ?, 1)")
        .bind(teamWsId, kol1.userId, c1),
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'content', ?, 2)")
        .bind(teamWsId, kol1.userId, c2),
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'content', ?, 3)")
        .bind(teamWsId, kol1.userId, cArchived),
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'job', ?, 4)")
        .bind(teamWsId, kol1.userId, j1),
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'job', ?, 5)")
        .bind(teamWsId, kol1.userId, j2),
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'view', ?, 6)")
        .bind(teamWsId, kol1.userId, viewSharedPlanner),
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'view', ?, 7)")
        .bind(teamWsId, kol1.userId, viewSharedIdeas),
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'view', ?, 8)")
        .bind(teamWsId, kol1.userId, viewOwnerPrivate),
      db
        .prepare("INSERT INTO favourites (workspace_id, user_id, target_type, target_id, sort_order) VALUES (?, ?, 'content', 'dangling-id', 9)")
        .bind(teamWsId, kol1.userId),
    ]);

    const kolScope = await resolveScope(
      new Headers({ cookie: kol1.cookie }),
      teamWsId,
      { bindings }
    );
    const kolFavs = await listReauthorizedFavourites(kolScope);
    assert.deepEqual(
      kolFavs.map((f) => `${f.targetType}:${f.targetId}`),
      [`content:${c1}`, `job:${j1}`, `view:${viewSharedPlanner}`],
      "Favourites must silently omit dangling, archived, and unauthorized targets"
    );

    // 5) SEC21: Disable 'tasks' module -> tasks disappear from search results
    await db
      .prepare(
        "UPDATE workspace_modules SET enabled = 0, updated_at = ?, version = version + 1 WHERE workspace_id = ? AND module_key = 'tasks'"
      )
      .bind(now + 1, teamWsId)
      .run();

    const afterDisableRes = await workspaceSearchRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/search?q=Alpha`, {
        cookie: kol1.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(afterDisableRes.status, 200);
    const afterDisableIds = new Set(
      (await afterDisableRes.json()).items.map((item) => item.id)
    );
    assert.equal(
      afterDisableIds.has(tKol1),
      false,
      "Disabled tasks module must be excluded from search (SEC21)"
    );

    // 6) SEC08/SEC10: Revoke KOL1 membership -> next search immediately returns 404
    await db
      .prepare(
        "UPDATE workspace_members SET state = 'removed', updated_at = ?, version = version + 1 WHERE workspace_id = ? AND user_id = ?"
      )
      .bind(now + 2, teamWsId, kol1.userId)
      .run();

    const revokedSearchRes = await workspaceSearchRoute.GET(
      makeRequest(`/api/v1/workspaces/${teamWsId}/search?q=Alpha`, {
        cookie: kol1.cookie,
      }),
      { params: Promise.resolve({ workspaceId: teamWsId }) }
    );
    assert.equal(revokedSearchRes.status, 404);
    assert.equal((await revokedSearchRes.json()).code, "NOT_FOUND");
  });

  it("enforces Scoped DAL listScopedTasks (SEC02, SEC05, SEC07, field allowlist) and zero direct DB calls in src/app/v1/", async () => {
    // Static guard: no SSR page/layout/component under src/app/v1/ may touch bindings.db or .prepare(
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

    const v1AppFiles = [
      ...walkFiles(resolve(process.cwd(), "src/app/v1")),
      ...walkFiles(resolve(process.cwd(), "src/app/(v1)")),
    ];
    assert.ok(v1AppFiles.length > 0, "Expected files under src/app/v1");
    for (const filePath of v1AppFiles) {
      const source = readFileSync(filePath, "utf8");
      assert.equal(
        /bindings\.db|\.prepare\(/.test(source),
        false,
        `Forbidden direct DB access found in ${filePath}`
      );
    }

    const owner = await signInWithOtp({
      email: "u03a-tasks-owner@example.test",
      name: "Tasks Owner",
      ip: "203.0.113.30",
    });
    const kolA = await signInWithOtp({
      email: "u03a-tasks-kola@example.test",
      name: "Tasks KOL A",
      ip: "203.0.113.31",
    });
    const kolB = await signInWithOtp({
      email: "u03a-tasks-kolb@example.test",
      name: "Tasks KOL B",
      ip: "203.0.113.32",
    });

    const createTeamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Scoped Tasks Agency" },
      })
    );
    assert.equal(createTeamRes.status, 201);
    const teamWsId = (await createTeamRes.json()).workspace.id;
    const now = Date.now();

    for (const kol of [kolA, kolB]) {
      await db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
           VALUES (?, ?, 'kol', 'active', ?, ?, ?, 1)`
        )
        .bind(teamWsId, kol.userId, now, now, now)
        .run();
    }

    const jobActive = randomUUID();
    const jobEnded = randomUUID();
    const contentKolA = randomUUID();
    const contentKolAEnded = randomUUID();
    const contentKolB = randomUUID();
    const taskKolALinked = randomUUID();
    const taskKolAStandalone = randomUUID();
    const taskKolAEndedJob = randomUUID();
    const taskKolAArchived = randomUUID();
    const taskKolB = randomUUID();
    const taskPersonal = randomUUID();

    await db.batch([
      db
        .prepare(
          `INSERT INTO jobs (id, workspace_id, code, title, budget_satang, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'J26-101', 'Active Job', 100000, 'accepted', ?, ?, ?, 1)`
        )
        .bind(jobActive, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO jobs (id, workspace_id, code, title, budget_satang, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'J26-102', 'Ended Job', 100000, 'accepted', ?, ?, ?, 1)`
        )
        .bind(jobEnded, teamWsId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (id, workspace_id, job_id, user_id, fee_satang, state, assigned_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 50000, 'active', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, jobActive, kolA.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (id, workspace_id, job_id, user_id, fee_satang, state, assigned_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 50000, 'removed', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, jobEnded, kolA.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (id, workspace_id, job_id, user_id, fee_satang, state, assigned_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 50000, 'active', ?, ?, ?, 1)`
        )
        .bind(randomUUID(), teamWsId, jobActive, kolB.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, job_id, assigned_to, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'CT26-101', ?, ?, 'KOL A Active Content', 'editing', ?, ?, ?, 1)`
        )
        .bind(contentKolA, teamWsId, jobActive, kolA.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, job_id, assigned_to, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'CT26-102', ?, ?, 'KOL A Ended Job Content', 'editing', ?, ?, ?, 1)`
        )
        .bind(contentKolAEnded, teamWsId, jobEnded, kolA.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO content_items (id, workspace_id, code, job_id, assigned_to, title, status, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'CT26-103', ?, ?, 'KOL B Content', 'recording', ?, ?, ?, 1)`
        )
        .bind(contentKolB, teamWsId, jobActive, kolB.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, assigned_to, title, status, due_date, priority, task_type, description, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 'KOL A Linked Task', 'in_progress', '2026-12-28', 'high', 'video', 'PRIVATE_INTERNAL_DESC', ?, ?, ?, 1)`
        )
        .bind(taskKolALinked, teamWsId, contentKolA, kolA.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, assigned_to, title, status, due_date, created_by, created_at, updated_at, version)
           VALUES (?, ?, NULL, ?, 'KOL A Standalone Task', 'not_started', '2026-12-29', ?, ?, ?, 1)`
        )
        .bind(taskKolAStandalone, teamWsId, kolA.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, assigned_to, title, status, due_date, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 'KOL A Ended Job Task', 'not_started', '2026-12-27', ?, ?, ?, 1)`
        )
        .bind(taskKolAEndedJob, teamWsId, contentKolAEnded, kolA.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, assigned_to, title, status, archived_at, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 'KOL A Archived Task', 'done', ?, ?, ?, ?, 1)`
        )
        .bind(taskKolAArchived, teamWsId, contentKolA, kolA.userId, now, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, assigned_to, title, status, due_date, created_by, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 'KOL B Private Task', 'in_progress', '2026-12-26', ?, ?, ?, 1)`
        )
        .bind(taskKolB, teamWsId, contentKolB, kolB.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO production_tasks (id, workspace_id, content_id, assigned_to, title, status, due_date, created_by, created_at, updated_at, version)
           VALUES (?, ?, NULL, ?, 'Owner Personal Only Task', 'not_started', '2026-12-25', ?, ?, ?, 1)`
        )
        .bind(taskPersonal, owner.personalWorkspaceId, owner.userId, owner.userId, now, now),
    ]);

    const ownerTeamScope = await resolveScope(
      new Headers({ cookie: owner.cookie }),
      teamWsId,
      { bindings }
    );
    const ownerPersonalScope = await resolveScope(
      new Headers({ cookie: owner.cookie }),
      owner.personalWorkspaceId,
      { bindings }
    );
    const kolAScope = await resolveScope(
      new Headers({ cookie: kolA.cookie }),
      teamWsId,
      { bindings }
    );

    // Owner on Team sees all non-archived Team tasks, never Personal task (SEC02 / SEC07)
    const ownerTeamTasks = await listScopedTasks(ownerTeamScope, { limit: 25 });
    const ownerTeamIds = new Set(ownerTeamTasks.map((t) => t.id));
    assert.equal(ownerTeamIds.has(taskKolALinked), true);
    assert.equal(ownerTeamIds.has(taskKolAStandalone), true);
    assert.equal(ownerTeamIds.has(taskKolAEndedJob), true);
    assert.equal(ownerTeamIds.has(taskKolB), true);
    assert.equal(ownerTeamIds.has(taskKolAArchived), false);
    assert.equal(ownerTeamIds.has(taskPersonal), false);

    // Owner on Personal sees ONLY Personal task (SEC07)
    const ownerPersonalTasks = await listScopedTasks(ownerPersonalScope, {
      limit: 25,
    });
    assert.deepEqual(
      ownerPersonalTasks.map((t) => t.id),
      [taskPersonal]
    );

    // KOL A sees ONLY own linked task on active job + own standalone task (SEC05)
    const kolATasks = await listScopedTasks(kolAScope, { limit: 25 });
    assert.deepEqual(
      kolATasks.map((t) => t.id),
      [taskKolALinked, taskKolAStandalone]
    );

    // Strict DTO field allowlist check (no description, assigned_to, created_by, archived_at)
    const sample = kolATasks[0];
    assert.deepEqual(Object.keys(sample).sort(), [
      "contentId",
      "dueDate",
      "id",
      "priority",
      "status",
      "taskType",
      "title",
      "updatedAt",
      "version",
      "workspaceId",
    ]);
    assert.equal(
      JSON.stringify(kolATasks).includes("PRIVATE_INTERNAL_DESC"),
      false
    );

    // Invalid limit rejected with 422
    await assert.rejects(
      () => listScopedTasks(kolAScope, { limit: 500 }),
      (err) => err instanceof DalError && err.status === 422
    );
  });

  it("isolates sessionStorage drafts by userId + workspaceId and purges foreign/legacy keys (T-008)", () => {
    function createMockStorage(initialEntries = {}) {
      const store = new Map(Object.entries(initialEntries));
      return {
        get length() {
          return store.size;
        },
        key(index) {
          return Array.from(store.keys())[index] ?? null;
        },
        getItem(k) {
          return store.has(k) ? store.get(k) : null;
        },
        setItem(k, v) {
          store.set(k, String(v));
        },
        removeItem(k) {
          store.delete(k);
        },
        keys() {
          return Array.from(store.keys()).sort();
        },
      };
    }

    const keyA = buildDraftStorageKey("user-a", "ws-team-1");
    const keyB = buildDraftStorageKey("user-b", "ws-team-1");
    assert.equal(keyA, "gridq:v1:drafts:user-a:ws-team-1");
    assert.equal(keyB, "gridq:v1:drafts:user-b:ws-team-1");
    assert.throws(() => buildDraftStorageKey("", "ws-team-1"));
    assert.throws(() => buildDraftStorageKey("user-a", " "));

    assert.equal(isDraftKeyOwnedByUser(keyA, "user-a"), true);
    assert.equal(isDraftKeyOwnedByUser(keyA, "user-b"), false);
    assert.equal(isDraftKeyOwnedByUser("gridq:v1:drafts:user-a2:ws-team-1", "user-a"), false);
    assert.equal(isDraftKeyOwnedByUser("gridq:v1:drafts:ws-team-1", "user-a"), false);
    assert.equal(isDraftKeyOwnedByUser("gridq:v1:drafts:user-a", "user-a"), false);

    const storage = createMockStorage({
      "unrelated:key": "keep-me",
      "gridq:v1:drafts:ws-team-1": JSON.stringify({ new: { title: "Legacy Unscoped Draft" } }),
    });

    // User A saves a draft on Team workspace
    writeUserWorkspaceDrafts(storage, "user-a", "ws-team-1", {
      new: { title: "User A Secret Draft", notes: "Confidential" },
    });
    assert.equal(
      readUserWorkspaceDrafts(storage, "user-a", "ws-team-1").new?.title,
      "User A Secret Draft"
    );
    // User B cannot read User A's draft even before purge
    assert.deepEqual(
      readUserWorkspaceDrafts(storage, "user-b", "ws-team-1"),
      {}
    );

    // When User B mounts on the same tab, purgeForeignUserDraftKeys removes User A + legacy keys
    const removedForB = purgeForeignUserDraftKeys(storage, "user-b");
    assert.deepEqual(removedForB.sort(), [
      "gridq:v1:drafts:user-a:ws-team-1",
      "gridq:v1:drafts:ws-team-1",
    ]);
    assert.deepEqual(storage.keys(), ["unrelated:key"]);

    // User B writes drafts on two workspaces, then signs out -> purgeAllDraftKeys removes all draft keys
    writeUserWorkspaceDrafts(storage, "user-b", "ws-team-1", {
      new: { title: "User B Team Draft" },
    });
    writeUserWorkspaceDrafts(storage, "user-b", "ws-personal-b", {
      new: { title: "User B Personal Draft" },
    });
    const removedOnSignOut = purgeAllDraftKeys(storage);
    assert.deepEqual(removedOnSignOut.sort(), [
      "gridq:v1:drafts:user-b:ws-personal-b",
      "gridq:v1:drafts:user-b:ws-team-1",
    ]);
    assert.deepEqual(storage.keys(), ["unrelated:key"]);
  });
});
