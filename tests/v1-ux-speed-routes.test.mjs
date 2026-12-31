import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  DEFAULT_V1_LOGIN_NEXT,
  sanitizeV1LoginNext,
} from "../src/lib/v1/auth/login-page.ts";
import {
  buildRedirectQuerySuffix,
  buildWorkspacePath,
  replaceLocaleInV1Path,
} from "../src/lib/v1/i18n.ts";
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from "../src/lib/v1/dal/query.ts";
import { buildSafeWorkspaceNextPath } from "../src/lib/v1/shell/workspace-page-guard.ts";
import {
  buildBillingSubTabUrl,
  DEFAULT_UI_PAGE_SIZE,
  parseBillingSubTab,
  parseUiPageSize,
} from "../src/lib/v1/ui/pagination.ts";
import {
  buildPreloadPlan,
  buildUrlWithoutDetailParam,
  buildWorkspaceCacheKey,
  createWorkspaceMemoryCache,
  DEFAULT_CACHE_TTL_MS,
  isWorkspaceAccessLossStatus,
  MAX_WORKSPACE_CACHE_ENTRIES,
} from "../src/lib/v1/shell/workspace-cache.ts";

test("buildWorkspacePath produces root-promoted /{locale}/w/{workspaceId}/{section} URLs", () => {
  assert.equal(buildWorkspacePath("th", "ws_123"), "/th/w/ws_123/planner");
  assert.equal(
    buildWorkspacePath("en", "ws_123", "finance"),
    "/en/w/ws_123/finance"
  );
  assert.equal(
    buildWorkspacePath("th", "ws/special id", "settings"),
    "/th/w/ws%2Fspecial%20id/settings"
  );
});

test("replaceLocaleInV1Path swaps locale on primary and legacy /v1 paths while preserving query", () => {
  assert.equal(
    replaceLocaleInV1Path("/th/w/ws_1/planner", "en", "?view=kanban&page=2"),
    "/en/w/ws_1/planner?view=kanban&page=2"
  );
  assert.equal(
    replaceLocaleInV1Path("/en/w/ws_1/finance", "th", "tab=documents"),
    "/th/w/ws_1/finance?tab=documents"
  );
  assert.equal(
    replaceLocaleInV1Path("/v1/th/w/ws_1/tasks", "en"),
    "/en/w/ws_1/tasks"
  );
  assert.equal(replaceLocaleInV1Path("/", "en"), "/en");
});

test("sanitizeV1LoginNext allows root v1 routes and rejects /old, /login, and external redirects", () => {
  assert.equal(DEFAULT_V1_LOGIN_NEXT, "/");
  assert.equal(sanitizeV1LoginNext(undefined), "/");
  assert.equal(sanitizeV1LoginNext("/"), "/");
  assert.equal(
    sanitizeV1LoginNext("/th/w/ws_1/planner?view=card"),
    "/th/w/ws_1/planner?view=card"
  );
  assert.equal(
    sanitizeV1LoginNext("/invites/accept?token=abc"),
    "/invites/accept?token=abc"
  );
  assert.equal(
    sanitizeV1LoginNext("/v1/en/w/ws_1/summary"),
    "/v1/en/w/ws_1/summary"
  );

  // Blocked paths and open-redirect attempts
  assert.equal(sanitizeV1LoginNext("/old"), "/");
  assert.equal(sanitizeV1LoginNext("/old/th/dashboard"), "/");
  assert.equal(sanitizeV1LoginNext("/login"), "/");
  assert.equal(sanitizeV1LoginNext("/v1/login"), "/");
  assert.equal(sanitizeV1LoginNext("https://evil.example/phish"), "/");
  assert.equal(sanitizeV1LoginNext("//evil.example/phish"), "/");
  assert.equal(sanitizeV1LoginNext("/\\evil.example"), "/");
  assert.equal(sanitizeV1LoginNext("/unknown-route"), "/");
});

test("buildRedirectQuerySuffix preserves extra parameters and multi-value keys", () => {
  assert.equal(buildRedirectQuerySuffix(undefined), "");
  assert.equal(buildRedirectQuerySuffix({}), "");
  assert.equal(buildRedirectQuerySuffix({ mode: "dark" }), "?mode=dark");
  assert.equal(
    buildRedirectQuerySuffix({ q: ["alpha", "beta"], tab: "documents" }),
    "?q=alpha&q=beta&tab=documents"
  );
  assert.equal(
    buildRedirectQuerySuffix({ token: "tok123", src: "email", empty: undefined }),
    "?token=tok123&src=email"
  );
});

test("buildSafeWorkspaceNextPath preserves deep-link section and query and clamps oversized queries", () => {
  assert.equal(
    buildSafeWorkspaceNextPath("th", "ws_123", "finance", {
      tab: "documents",
      page: "2",
    }),
    "/th/w/ws_123/finance?tab=documents&page=2"
  );
  assert.equal(
    buildSafeWorkspaceNextPath("en", "ws_123", "planner", {
      q: ["alpha", "beta"],
    }),
    "/en/w/ws_123/planner?q=alpha&q=beta"
  );
  // Query exceeding 512-char sanitizer limit safely falls back to the base workspace section path
  const huge = "x".repeat(600);
  assert.equal(
    buildSafeWorkspaceNextPath("th", "ws_123", "finance", { tab: huge }),
    "/th/w/ws_123/finance"
  );
});

test("workspace memory cache enforces composite key isolation across userId, workspaceId, and role", () => {
  const cache = createWorkspaceMemoryCache();
  const ownerWs1 = { userId: "u1", workspaceId: "ws1", role: "owner" };
  const viewerWs1 = { userId: "u1", workspaceId: "ws1", role: "viewer" };
  const ownerWs2 = { userId: "u1", workspaceId: "ws2", role: "owner" };
  const otherUserWs1 = { userId: "u2", workspaceId: "ws1", role: "owner" };

  assert.equal(
    buildWorkspaceCacheKey(ownerWs1, "finance:default"),
    "u1:ws1:owner:finance:default"
  );

  cache.writeCache(ownerWs1, "finance:default", { secret: 100 }, 60_000, 1000);

  assert.deepEqual(
    cache.readCache(ownerWs1, "finance:default", 1500),
    { secret: 100 }
  );
  assert.equal(cache.readCache(viewerWs1, "finance:default", 1500), null);
  assert.equal(cache.readCache(ownerWs2, "finance:default", 1500), null);
  assert.equal(cache.readCache(otherUserWs1, "finance:default", 1500), null);
});

test("workspace memory cache expires entries at TTL boundary and enforces LRU max 40 cap", () => {
  assert.equal(DEFAULT_CACHE_TTL_MS, 60_000);
  assert.equal(MAX_WORKSPACE_CACHE_ENTRIES, 40);

  const cache = createWorkspaceMemoryCache();
  const scope = { userId: "u1", workspaceId: "ws1", role: "owner" };

  cache.writeCache(scope, "item:ttl", { ok: true }, 60_000, 10_000);
  assert.deepEqual(cache.readCache(scope, "item:ttl", 69_999), { ok: true });
  assert.equal(cache.readCache(scope, "item:ttl", 70_000), null);

  // Fill to max 40 entries (keys k:0 .. k:39)
  for (let i = 0; i < MAX_WORKSPACE_CACHE_ENTRIES; i += 1) {
    cache.writeCache(scope, `k:${i}`, i, 60_000, 100_000 + i);
  }
  assert.equal(cache.size(), 40);

  // Touch k:0 so it becomes most recently used, making k:1 the oldest
  assert.equal(cache.readCache(scope, "k:0", 100_100), 0);

  // Insert 41st entry; k:1 must be evicted while k:0 remains
  cache.writeCache(scope, "k:40", 40, 60_000, 100_200);
  assert.equal(cache.size(), 40);
  assert.equal(cache.readCache(scope, "k:1", 100_250), null);
  assert.equal(cache.readCache(scope, "k:0", 100_250), 0);
  assert.equal(cache.readCache(scope, "k:40", 100_250), 40);
});

test("workspace memory cache invalidatePrefix, clearWorkspace, and clearAll scope accurately", () => {
  const cache = createWorkspaceMemoryCache();
  const ws1Owner = { userId: "u1", workspaceId: "ws1", role: "owner" };
  const ws1Manager = { userId: "u1", workspaceId: "ws1", role: "manager" };
  const ws2Owner = { userId: "u1", workspaceId: "ws2", role: "owner" };

  cache.writeCache(ws1Owner, "planner:p1", [1], 60_000, 1000);
  cache.writeCache(ws1Owner, "planner:p2", [2], 60_000, 1000);
  cache.writeCache(ws1Owner, "tasks:p1", [3], 60_000, 1000);
  cache.writeCache(ws1Manager, "planner:p1", [4], 60_000, 1000);
  cache.writeCache(ws2Owner, "planner:p1", [5], 60_000, 1000);

  cache.invalidatePrefix(ws1Owner, "planner:");
  assert.equal(cache.readCache(ws1Owner, "planner:p1", 1500), null);
  assert.equal(cache.readCache(ws1Owner, "planner:p2", 1500), null);
  assert.deepEqual(cache.readCache(ws1Owner, "tasks:p1", 1500), [3]);
  assert.deepEqual(cache.readCache(ws1Manager, "planner:p1", 1500), [4]);
  assert.deepEqual(cache.readCache(ws2Owner, "planner:p1", 1500), [5]);

  cache.clearWorkspace("u1", "ws1");
  assert.equal(cache.readCache(ws1Owner, "tasks:p1", 1500), null);
  assert.equal(cache.readCache(ws1Manager, "planner:p1", 1500), null);
  assert.deepEqual(cache.readCache(ws2Owner, "planner:p1", 1500), [5]);

  cache.clearAll();
  assert.equal(cache.size(), 0);
});

test("buildPreloadPlan enforces role, module, flag gating and skips activeSection", () => {
  const allModulesOn = {
    planner: true,
    summary: true,
    tasks: true,
    calendar: true,
    ideas: true,
    jobs: true,
    items: true,
    expenses: true,
    finance: true,
  };
  const allFlagsOn = {
    jobs: true,
    items: true,
    expenses: true,
    finance: true,
    kanban: true,
    uploads: true,
  };

  // Owner on planner gets all other sections including financial ones, never planner itself
  const ownerPlan = buildPreloadPlan({
    workspaceId: "ws_1",
    role: "owner",
    modules: allModulesOn,
    flags: allFlagsOn,
    activeSection: "planner",
  });
  const ownerSections = ownerPlan.map((p) => p.section);
  assert.ok(!ownerSections.includes("planner"));
  assert.ok(ownerSections.includes("tasks"));
  assert.ok(ownerSections.includes("summary"));
  assert.ok(ownerSections.includes("ideas"));
  assert.ok(ownerSections.includes("jobs"));
  assert.ok(ownerSections.includes("items"));
  assert.ok(ownerSections.includes("expenses"));
  assert.ok(ownerSections.includes("finance"));

  // KOL never preloads ideas, expenses, or finance
  const kolPlan = buildPreloadPlan({
    workspaceId: "ws_1",
    role: "kol",
    modules: allModulesOn,
    flags: allFlagsOn,
    activeSection: "planner",
  });
  const kolSections = kolPlan.map((p) => p.section);
  assert.ok(!kolSections.includes("ideas"));
  assert.ok(!kolSections.includes("expenses"));
  assert.ok(!kolSections.includes("finance"));
  assert.ok(kolSections.includes("tasks"));
  assert.ok(kolSections.includes("jobs"));

  // Viewer never preloads expenses or finance
  const viewerPlan = buildPreloadPlan({
    workspaceId: "ws_1",
    role: "viewer",
    modules: allModulesOn,
    flags: allFlagsOn,
    activeSection: "summary",
  });
  const viewerSections = viewerPlan.map((p) => p.section);
  assert.ok(!viewerSections.includes("summary"));
  assert.ok(!viewerSections.includes("expenses"));
  assert.ok(!viewerSections.includes("finance"));

  // Disabled modules and disabled flags are excluded even for owner
  const gatedPlan = buildPreloadPlan({
    workspaceId: "ws_1",
    role: "owner",
    modules: { ...allModulesOn, tasks: false, finance: false },
    flags: { ...allFlagsOn, jobs: false, expenses: false },
    activeSection: "planner",
  });
  const gatedSections = gatedPlan.map((p) => p.section);
  assert.ok(!gatedSections.includes("tasks"));
  assert.ok(!gatedSections.includes("finance"));
  assert.ok(!gatedSections.includes("jobs"));
  assert.ok(!gatedSections.includes("expenses"));
  assert.ok(gatedSections.includes("items"));
});

test("pagination defaults use 10/page (max 100) and preload list targets use limit=10 (T-060)", () => {
  assert.equal(DEFAULT_PAGE_SIZE, 10);
  assert.equal(MAX_PAGE_SIZE, 100);
  assert.equal(DEFAULT_UI_PAGE_SIZE, 10);

  assert.equal(parseUiPageSize(undefined), 10);
  assert.equal(parseUiPageSize(null), 10);
  assert.equal(parseUiPageSize(""), 10);
  assert.equal(parseUiPageSize("10"), 10);
  assert.equal(parseUiPageSize(10), 10);
  assert.equal(parseUiPageSize("25"), 25);
  assert.equal(parseUiPageSize(25), 25);
  assert.equal(parseUiPageSize("50"), 10);
  assert.equal(parseUiPageSize(0), 10);
  assert.equal(parseUiPageSize("invalid"), 10);

  const plan = buildPreloadPlan({
    workspaceId: "ws_1",
    role: "owner",
    modules: {
      planner: true,
      summary: true,
      tasks: true,
      calendar: true,
      ideas: true,
      jobs: true,
      items: true,
      expenses: true,
      finance: true,
    },
    flags: {
      jobs: true,
      items: true,
      expenses: true,
      finance: true,
      kanban: true,
      uploads: true,
    },
    activeSection: "calendar",
  });

  const listTargets = plan.filter((t) => t.section !== "summary");
  assert.ok(listTargets.length > 0);
  for (const target of listTargets) {
    assert.match(target.url, /[?&]limit=10(?:&|$)/);
    assert.match(target.resourceKey, /limit=10(?:&|$)/);
    assert.equal(target.url.includes("limit=25"), false);
    assert.equal(target.url.includes("limit=50"), false);
  }
});

test("isWorkspaceAccessLossStatus matches only 401/403/404 (T-059)", () => {
  assert.equal(isWorkspaceAccessLossStatus(401), true);
  assert.equal(isWorkspaceAccessLossStatus(403), true);
  assert.equal(isWorkspaceAccessLossStatus(404), true);

  for (const status of [200, 201, 400, 409, 422, 429, 500, 503]) {
    assert.equal(isWorkspaceAccessLossStatus(status), false);
  }
});

test("parseBillingSubTab and buildBillingSubTabUrl preserve subtab and limit across reloads (T-060)", () => {
  assert.equal(parseBillingSubTab(undefined), "documents");
  assert.equal(parseBillingSubTab(null), "documents");
  assert.equal(parseBillingSubTab(""), "documents");
  assert.equal(parseBillingSubTab("documents"), "documents");
  assert.equal(parseBillingSubTab("clients"), "clients");
  assert.equal(parseBillingSubTab("issuer"), "issuer");
  assert.equal(parseBillingSubTab("invalid"), "documents");

  const base = "/en/w/ws_1/finance";
  assert.equal(
    buildBillingSubTabUrl(base, { subTab: "documents", limit: 10 }),
    "/en/w/ws_1/finance?tab=documents"
  );
  assert.equal(
    buildBillingSubTabUrl(base, { subTab: "documents", limit: 25 }),
    "/en/w/ws_1/finance?tab=documents&limit=25"
  );
  assert.equal(
    buildBillingSubTabUrl(base, { subTab: "clients", limit: 10 }),
    "/en/w/ws_1/finance?tab=documents&subtab=clients"
  );
  assert.equal(
    buildBillingSubTabUrl(base, { subTab: "clients", limit: 25 }),
    "/en/w/ws_1/finance?tab=documents&subtab=clients&limit=25"
  );
  assert.equal(
    buildBillingSubTabUrl(base, { subTab: "issuer", limit: 25 }),
    "/en/w/ws_1/finance?tab=documents&subtab=issuer"
  );

  assert.equal(
    buildSafeWorkspaceNextPath("en", "ws_1", "finance", {
      tab: "documents",
      subtab: "clients",
      limit: "25",
    }),
    "/en/w/ws_1/finance?tab=documents&subtab=clients&limit=25"
  );
});

test("buildUrlWithoutDetailParam strips detail and item params while keeping other queries and hash (T-059)", () => {
  assert.equal(
    buildUrlWithoutDetailParam(
      "https://gridq-dev.costudio.live/en/w/ws_1/finance?tab=bills&detail=fin_1&page=2#top"
    ),
    "/en/w/ws_1/finance?tab=bills&page=2#top"
  );
  assert.equal(
    buildUrlWithoutDetailParam(
      "/th/w/ws_1/planner?view=kanban&item=cnt_9&detail=cnt_9"
    ),
    "/th/w/ws_1/planner?view=kanban"
  );
  assert.equal(
    buildUrlWithoutDetailParam("/en/w/ws_1/expenses?detail=exp_1"),
    "/en/w/ws_1/expenses"
  );
  assert.equal(
    buildUrlWithoutDetailParam("/en/w/ws_1/finance?tab=transactions"),
    "/en/w/ws_1/finance?tab=transactions"
  );
});

test("revocation cleanup clears SSR lookup props, uses history.replaceState, and distinguishes workspace 404 copy (T-059)", () => {
  const read = (rel) => readFileSync(resolve(process.cwd(), rel), "utf8");

  const finance = read("src/components/v1/finance/FinanceWorkspaceClient.tsx");
  assert.ok(finance.includes("setStakeholders([])"));
  assert.ok(finance.includes("setAvailableContentOptions([])"));
  const financeLossBlock = finance.match(
    /const handleAccessOrResourceLoss = useCallback\([\s\S]*?\n  \);/
  )?.[0];
  assert.ok(financeLossBlock, "handleAccessOrResourceLoss must exist in Finance");
  assert.ok(financeLossBlock.includes("stripDetailParamFromHistory()"));
  assert.equal(financeLossBlock.includes("router.replace("), false);

  const tx = read("src/components/v1/finance/TransactionsLedgerPanel.tsx");
  assert.ok(tx.includes("const visibleStakeholders = accessLost ? [] : stakeholders;"));
  assert.ok(tx.includes('setPayerFilter("")'));
  assert.ok(tx.includes("if (accessLostRef.current)"));

  for (const rel of [
    "src/components/v1/expenses/ExpensesWorkspaceClient.tsx",
    "src/components/v1/jobs/JobsWorkspaceClient.tsx",
    "src/components/v1/items/ItemsWorkspaceClient.tsx",
    "src/components/v1/planner/PlannerShellClient.tsx",
  ]) {
    const src = read(rel);
    assert.ok(
      src.includes("stripDetailParamFromHistory()"),
      `${rel} must use stripDetailParamFromHistory() on access loss`
    );
  }

  const shellCtx = read("src/components/v1/shell/V1ShellContext.tsx");
  assert.ok(shellCtx.includes("workspaceClearedEpoch > 0 ? [] : initial.favourites"));

  const notFound = read("src/app/(v1)/[locale]/w/[workspaceId]/not-found.tsx");
  assert.ok(notFound.includes("const isModuleDisabled = shell !== null;"));
  assert.ok(notFound.includes("messages.app.moduleDisabledTitle"));
  assert.ok(notFound.includes("messages.app.workspaceNotFoundTitle"));
  assert.ok(notFound.includes('data-v1-not-found="true"'));
});
