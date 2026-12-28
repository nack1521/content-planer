import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { getPlatformProxy } from "wrangler";
import { createV1Auth } from "@/lib/v1/auth/better-auth";
import { resolveVerifiedIdentity, V1_AUTH_ISSUER } from "@/lib/v1/auth/identity-adapter";
import {
  LocalMockEmailAdapter,
  readLocalMockEmailsForRecipient,
} from "@/lib/v1/email/index";
import {
  assertValidScope,
  createContentItemGuarded,
  DalError,
  listScopedContentItems,
  listScopedJobs,
  MODULE_KEYS,
  projectFinanceForScope,
  redactSensitiveData,
  resolveScope,
  updateContentItemGuarded,
} from "@/lib/v1/dal/index";

const EXPECTED_41_TABLES = [
  // 0001 bootstrap (5)
  "auth_account",
  "auth_session",
  "auth_user",
  "auth_verification",
  "users",
  // 0002 P1 schema (35 domain + 1 batch guard)
  "approval_slots",
  "audit_events",
  "batch_command_guards",
  "content_items",
  "content_items_items",
  "content_links",
  "content_pillars",
  "expense_approvals",
  "expense_revision_slots",
  "expenses",
  "favourites",
  "feature_flag_changes",
  "files",
  "finance_receipts",
  "finances",
  "items",
  "job_assignments",
  "jobs",
  "member_preferences",
  "mutation_requests",
  "number_counters",
  "ops_commands",
  "outbox_events",
  "platform_admins",
  "production_tasks",
  "reference_accounts",
  "review_decisions",
  "saved_views",
  "slip_claims",
  "submissions",
  "templates",
  "user_preferences",
  "workspace_invites",
  "workspace_members",
  "workspace_modules",
  "workspace_stakeholders",
  "workspace_transactions",
  "workspaces",
].sort();

let persistRoot;
let proxy;
let db;
let bindings;

const fixtures = {};

async function createAuthenticatedSession(email, displayName, opts = {}) {
  const normalized = email.trim().toLowerCase();
  const emailAdapter = new LocalMockEmailAdapter({
    cpEnv: "local",
    allowLocalMockProviders: true,
    db,
  });
  const auth = createV1Auth(bindings, { emailAdapter });
  const baseUrl = bindings.betterAuthUrl;

  const sendOtpRes = await auth.handler(
    new Request(`${baseUrl}/api/auth/email-otp/send-verification-otp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
      },
      body: JSON.stringify({ email: normalized, type: "sign-in" }),
    })
  );
  assert.equal(sendOtpRes.status, 200, `OTP send failed for ${email}`);

  const emails = await readLocalMockEmailsForRecipient(db, normalized);
  const otpEmail = [...emails].reverse().find((e) => e.kind === "otp" && e.otp);
  assert.ok(otpEmail?.otp, `Expected OTP email for ${email}`);

  const signinRes = await auth.handler(
    new Request(`${baseUrl}/api/auth/sign-in/email-otp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
      },
      body: JSON.stringify({
        email: normalized,
        otp: otpEmail.otp,
        name: displayName,
      }),
    })
  );
  assert.equal(signinRes.status, 200, `OTP sign-in failed for ${email}`);
  const signinBody = await signinRes.json();
  const authSubject = signinBody.user.id;
  const setCookies = signinRes.headers.getSetCookie();
  assert.ok(setCookies.length > 0);
  const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");

  const provisionedRow = await db
    .prepare(
      `SELECT u.id AS user_id, w.id AS personal_workspace_id
       FROM users u
       LEFT JOIN workspaces w ON w.personal_user_id = u.id
       WHERE u.auth_issuer = ? AND u.auth_subject = ?
       LIMIT 1`
    )
    .bind(V1_AUTH_ISSUER, authSubject)
    .first();
  assert.ok(provisionedRow?.user_id, `Expected auto-provisioned users row for ${email}`);

  let domainUserId = provisionedRow.user_id;
  let personalWorkspaceId = provisionedRow.personal_workspace_id ?? null;

  if (opts.provisionDomainUser === false) {
    // Remove auto-provisioned domain rows in FK-safe child->parent order to simulate
    // a verified auth_user without a domain users row (SEC01 strict mode check).
    const deleteStmts = [];
    if (personalWorkspaceId) {
      deleteStmts.push(
        db.prepare("DELETE FROM batch_command_guards WHERE workspace_id = ?").bind(personalWorkspaceId),
        db.prepare("DELETE FROM audit_events WHERE workspace_id = ?").bind(personalWorkspaceId),
        db.prepare("DELETE FROM workspace_modules WHERE workspace_id = ?").bind(personalWorkspaceId),
        db.prepare("DELETE FROM workspace_members WHERE workspace_id = ?").bind(personalWorkspaceId),
        db.prepare("DELETE FROM workspaces WHERE id = ?").bind(personalWorkspaceId)
      );
    }
    deleteStmts.push(
      db.prepare("DELETE FROM user_preferences WHERE user_id = ?").bind(domainUserId),
      db.prepare("DELETE FROM users WHERE id = ?").bind(domainUserId)
    );
    await db.batch(deleteStmts);
    domainUserId = null;
    personalWorkspaceId = null;
  } else if (opts.userState && opts.userState !== "active") {
    await db
      .prepare("UPDATE users SET state = ? WHERE id = ?")
      .bind(opts.userState, domainUserId)
      .run();
  }

  return {
    authSubject,
    domainUserId,
    personalWorkspaceId,
    headers: () => new Headers({ Cookie: cookieHeader }),
  };
}

async function seedWorkspace({ kind, name, ownerUserId }) {
  const workspaceId = randomUUID();
  const now = Date.now();
  const stmts = [
    db
      .prepare(
        `INSERT INTO workspaces (
           id, kind, name, personal_user_id, state, timezone, currency,
           created_at, updated_at, version
         ) VALUES (?, ?, ?, ?, 'active', 'Asia/Bangkok', 'THB', ?, ?, 1)`
      )
      .bind(
        workspaceId,
        kind,
        name,
        kind === "personal" ? ownerUserId : null,
        now,
        now
      ),
    db
      .prepare(
        `INSERT INTO workspace_members (
           workspace_id, user_id, role, state, joined_at, created_at, updated_at, version
         ) VALUES (?, ?, 'owner', 'active', ?, ?, ?, 1)`
      )
      .bind(workspaceId, ownerUserId, now, now, now),
    ...MODULE_KEYS.map((mod) =>
      db
        .prepare(
          `INSERT INTO workspace_modules (
             workspace_id, module_key, enabled, updated_by, created_at, updated_at, version
           ) VALUES (?, ?, 1, ?, ?, ?, 1)`
        )
        .bind(workspaceId, mod, ownerUserId, now, now)
    ),
  ];
  await db.batch(stmts);
  return workspaceId;
}

async function addMember(workspaceId, userId, role) {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO workspace_members (
         workspace_id, user_id, role, state, joined_at, created_at, updated_at, version
       ) VALUES (?, ?, ?, 'active', ?, ?, ?, 1)`
    )
    .bind(workspaceId, userId, role, now, now, now)
    .run();
}

describe("U02a: Full P1 D1 Schema & Scoped DAL Contract/Security Harness (Real Local D1)", () => {
  before(async () => {
    persistRoot = mkdtempSync(join(tmpdir(), "cp-v1-u02a-"));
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
    assert.equal(
      migrate.status,
      0,
      `D1 migration failed:\n${migrate.stderr || migrate.stdout}`
    );

    proxy = await getPlatformProxy({
      configPath: "./wrangler.jsonc",
      persist: { path: join(persistRoot, "v3") },
    });

    db = proxy.env.DB;
    bindings = {
      db,
      flagsKv: proxy.env.FLAGS_KV,
      mediaBucket: proxy.env.MEDIA_BUCKET,
      betterAuthSecret: randomBytes(32).toString("hex"),
      betterAuthUrl: "http://127.0.0.1:8787",
      cpEnv: "local",
      allowLocalMockProviders: true,
    };

    // Seed canonical multi-tenant fixtures (§9):
    // Team1: A (owner), M (manager), K1 (kol), K2 (kol), V (viewer)
    // Team2: X (owner)
    // Personal of M: MP
    // Unprovisioned user U (verified auth_user, no users row)
    // Suspended user Z (users.state = 'suspended')
    fixtures.A = await createAuthenticatedSession("a.owner@team1.test", "Team1 Owner");
    fixtures.M = await createAuthenticatedSession("m.manager@team1.test", "Team1 Manager");
    fixtures.K1 = await createAuthenticatedSession("k1.kol@team1.test", "KOL One");
    fixtures.K2 = await createAuthenticatedSession("k2.kol@team1.test", "KOL Two");
    fixtures.V = await createAuthenticatedSession("v.viewer@team1.test", "Team1 Viewer");
    fixtures.X = await createAuthenticatedSession("x.owner@team2.test", "Team2 Owner");
    fixtures.U = await createAuthenticatedSession("unprovisioned@team1.test", "Unprovisioned", {
      provisionDomainUser: false,
    });
    fixtures.Z = await createAuthenticatedSession("suspended@team1.test", "Suspended User", {
      userState: "suspended",
    });

    fixtures.team1 = await seedWorkspace({
      kind: "team",
      name: "Agency Team 1",
      ownerUserId: fixtures.A.domainUserId,
    });
    await addMember(fixtures.team1, fixtures.M.domainUserId, "manager");
    await addMember(fixtures.team1, fixtures.K1.domainUserId, "kol");
    await addMember(fixtures.team1, fixtures.K2.domainUserId, "kol");
    await addMember(fixtures.team1, fixtures.V.domainUserId, "viewer");

    fixtures.team2 = await seedWorkspace({
      kind: "team",
      name: "Agency Team 2",
      ownerUserId: fixtures.X.domainUserId,
    });

    fixtures.personalM = fixtures.M.personalWorkspaceId;
    assert.ok(fixtures.personalM, "Expected auto-provisioned Personal workspace for Manager M");

    // Seed jobs, assignments, content items across Team1 & Team2
    const now = Date.now();
    fixtures.j1 = randomUUID();
    fixtures.j2 = randomUUID();
    fixtures.jArchived = randomUUID();
    fixtures.jTeam2 = randomUUID();
    fixtures.c1 = randomUUID();
    fixtures.c2 = randomUUID();
    fixtures.cTeam2 = randomUUID();

    await db.batch([
      db
        .prepare(
          `INSERT INTO jobs (
             id, workspace_id, code, title, brand, mode, budget_satang,
             private_notes, status, deadline_date, created_by, created_at, updated_at, version
           ) VALUES (?, ?, 'J26001', 'Summer Skincare Launch', 'GlowCo', 'online', 500000,
             'CONFIDENTIAL_MARGIN_40PCT', 'accepted', '2026-12-30', ?, ?, ?, 1)`
        )
        .bind(fixtures.j1, fixtures.team1, fixtures.A.domainUserId, now, now),
      db
        .prepare(
          `INSERT INTO jobs (
             id, workspace_id, code, title, brand, mode, budget_satang,
             private_notes, status, deadline_date, created_by, created_at, updated_at, version
           ) VALUES (?, ?, 'J26002', 'Unassigned Winter Campaign', 'SnowCo', 'offline', 800000,
             'SECRET_CLIENT_TERMS', 'accepted', '2027-01-15', ?, ?, ?, 1)`
        )
        .bind(fixtures.j2, fixtures.team1, fixtures.A.domainUserId, now + 1, now + 1),
      db
        .prepare(
          `INSERT INTO jobs (
             id, workspace_id, code, title, mode, status, created_by,
             archived_at, created_at, updated_at, version
           ) VALUES (?, ?, 'J26003', 'Archived Campaign', 'online', 'cancelled', ?, ?, ?, ?, 1)`
        )
        .bind(fixtures.jArchived, fixtures.team1, fixtures.A.domainUserId, now, now, now),
      db
        .prepare(
          `INSERT INTO jobs (
             id, workspace_id, code, title, mode, budget_satang, status,
             created_by, created_at, updated_at, version
           ) VALUES (?, ?, 'J26001', 'Team2 Private Job', 'online', 999000, 'accepted', ?, ?, ?, 1)`
        )
        .bind(fixtures.jTeam2, fixtures.team2, fixtures.X.domainUserId, now, now),
      db
        .prepare(
          `INSERT INTO job_assignments (
             id, workspace_id, job_id, user_id, fee_satang, state, assigned_by,
             created_at, updated_at, version
           ) VALUES (?, ?, ?, ?, 120000, 'active', ?, ?, ?, 1)`
        )
        .bind(
          randomUUID(),
          fixtures.team1,
          fixtures.j1,
          fixtures.K1.domainUserId,
          fixtures.M.domainUserId,
          now,
          now
        ),
      db
        .prepare(
          `INSERT INTO job_assignments (
             id, workspace_id, job_id, user_id, fee_satang, state, assigned_by,
             created_at, updated_at, version
           ) VALUES (?, ?, ?, ?, 180000, 'active', ?, ?, ?, 1)`
        )
        .bind(
          randomUUID(),
          fixtures.team1,
          fixtures.j1,
          fixtures.K2.domainUserId,
          fixtures.M.domainUserId,
          now,
          now
        ),
      db
        .prepare(
          `INSERT INTO content_items (
             id, workspace_id, code, job_id, assigned_to, title, status,
             created_by, created_at, updated_at, version
           ) VALUES (?, ?, 'CT26001', ?, ?, 'K1 Review Reel', 'scripting', ?, ?, ?, 1)`
        )
        .bind(
          fixtures.c1,
          fixtures.team1,
          fixtures.j1,
          fixtures.K1.domainUserId,
          fixtures.M.domainUserId,
          now,
          now
        ),
      db
        .prepare(
          `INSERT INTO content_items (
             id, workspace_id, code, job_id, assigned_to, title, status,
             created_by, created_at, updated_at, version
           ) VALUES (?, ?, 'CT26002', ?, ?, 'K2 Private Draft', 'scripting', ?, ?, ?, 1)`
        )
        .bind(
          fixtures.c2,
          fixtures.team1,
          fixtures.j1,
          fixtures.K2.domainUserId,
          fixtures.M.domainUserId,
          now + 10,
          now + 10
        ),
      db
        .prepare(
          `INSERT INTO content_items (
             id, workspace_id, code, title, status, created_by, created_at, updated_at, version
           ) VALUES (?, ?, 'CT26001', 'Team2 Secret Content', 'idea', ?, ?, ?, 1)`
        )
        .bind(fixtures.cTeam2, fixtures.team2, fixtures.X.domainUserId, now, now),
    ]);
  });

  after(async () => {
    if (proxy) {
      await proxy.dispose();
    }
    if (persistRoot) {
      rmSync(persistRoot, { recursive: true, force: true });
    }
  });

  it("1. Applies 0001 + 0002 cleanly with all 41 tables, foreign_keys=1, clean foreign_key_check, and workspace-led indexes", async () => {
    const tablesRes = await db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%'
           AND name NOT LIKE '_cf_%'
           AND name != 'd1_migrations'
         ORDER BY name ASC`
      )
      .all();
    const actualTables = (tablesRes.results ?? []).map((r) => r.name);
    assert.deepEqual(actualTables, EXPECTED_41_TABLES);

    const fkPragma = await db.prepare("PRAGMA foreign_keys").first();
    assert.equal(fkPragma.foreign_keys, 1);

    const fkCheck = await db.prepare("PRAGMA foreign_key_check").all();
    assert.deepEqual(fkCheck.results ?? [], []);

    // Verify EXPLAIN QUERY PLAN uses workspace-led indexes on main filtered queries
    const planChecks = [
      {
        label: "content_items by workspace+status+publish_date",
        sql: "EXPLAIN QUERY PLAN SELECT id FROM content_items WHERE workspace_id = ? AND status = ? ORDER BY publish_date, id LIMIT 25",
        params: [fixtures.team1, "scripting"],
        expectedIndex: "idx_content_items_ws_status_pub_id",
      },
      {
        label: "jobs by workspace+status+deadline",
        sql: "EXPLAIN QUERY PLAN SELECT id FROM jobs WHERE workspace_id = ? AND status = ? ORDER BY deadline_date, id LIMIT 25",
        params: [fixtures.team1, "accepted"],
        expectedIndex: "idx_jobs_ws_status_deadline_id",
      },
      {
        label: "expenses by workspace+status+created_at",
        sql: "EXPLAIN QUERY PLAN SELECT id FROM expenses WHERE workspace_id = ? AND status = ? ORDER BY created_at, id LIMIT 25",
        params: [fixtures.team1, "pending"],
        expectedIndex: "idx_expenses_ws_status_created_id",
      },
      {
        label: "audit_events by workspace+occurred_at",
        sql: "EXPLAIN QUERY PLAN SELECT id FROM audit_events WHERE workspace_id = ? ORDER BY occurred_at, id LIMIT 25",
        params: [fixtures.team1],
        expectedIndex: "idx_audit_events_ws_occurred_id",
      },
    ];

    for (const check of planChecks) {
      const plan = await db.prepare(check.sql).bind(...check.params).all();
      const details = (plan.results ?? []).map((r) => r.detail).join(" | ");
      assert.match(
        details,
        new RegExp(check.expectedIndex),
        `Expected workspace-led index ${check.expectedIndex} for ${check.label}, got: ${details}`
      );
    }

    // Verify partial unique indexes enforce active owner & active deploy/rollback lock
    const now = Date.now();
    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO workspace_members (
               workspace_id, user_id, role, state, joined_at, created_at, updated_at, version
             ) VALUES (?, ?, 'owner', 'active', ?, ?, ?, 1)`
          )
          .bind(fixtures.team1, fixtures.X.domainUserId, now, now, now)
          .run(),
      /UNIQUE constraint failed/
    );

    const cmd1 = randomUUID();
    await db
      .prepare(
        `INSERT INTO ops_commands (
           id, environment, action, target_ref, idempotency_key,
           requested_by, state, created_at
         ) VALUES (?, 'preview', 'deploy', 'sha-1', ?, ?, 'running', ?)`
      )
      .bind(cmd1, `ops-${randomUUID()}`, fixtures.A.domainUserId, now)
      .run();

    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO ops_commands (
               id, environment, action, target_ref, idempotency_key,
               requested_by, state, created_at
             ) VALUES (?, 'preview', 'rollback', 'sha-0', ?, ?, 'queued', ?)`
          )
          .bind(randomUUID(), `ops-${randomUUID()}`, fixtures.A.domainUserId, now)
          .run(),
      /UNIQUE constraint failed/
    );

    // Verify ON DELETE RESTRICT prevents cascading deletion of business history
    await assert.rejects(
      () =>
        db.prepare("DELETE FROM jobs WHERE id = ?").bind(fixtures.j1).run(),
      /FOREIGN KEY constraint failed/
    );

    // Verify child FK indexes added for saved_views and feature_flag_changes (QA non-blockers)
    const idxRes = await db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'index'
           AND name IN (
             'idx_saved_views_ws_owner',
             'idx_saved_views_created_by',
             'idx_feature_flag_changes_actor',
             'idx_feature_flag_changes_ws'
           )
         ORDER BY name ASC`
      )
      .all();
    assert.deepEqual(
      (idxRes.results ?? []).map((r) => r.name),
      [
        "idx_feature_flag_changes_actor",
        "idx_feature_flag_changes_ws",
        "idx_saved_views_created_by",
        "idx_saved_views_ws_owner",
      ]
    );

    // Blocker 2: D1 must reject fractional REAL values (e.g. 12.5) in satang and integer columns
    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO jobs (
               id, workspace_id, code, title, mode, budget_satang,
               created_by, created_at, updated_at, version
             ) VALUES (?, ?, 'J26-REAL', 'Fractional Budget', 'online', 12.5, ?, ?, ?, 1)`
          )
          .bind(randomUUID(), fixtures.team1, fixtures.A.domainUserId, now, now)
          .run(),
      /CHECK constraint failed/
    );

    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO job_assignments (
               id, workspace_id, job_id, user_id, fee_satang, state,
               assigned_by, created_at, updated_at, version
             ) VALUES (?, ?, ?, ?, 12.5, 'active', ?, ?, ?, 1)`
          )
          .bind(
            randomUUID(),
            fixtures.team1,
            fixtures.j2,
            fixtures.K1.domainUserId,
            fixtures.A.domainUserId,
            now,
            now
          )
          .run(),
      /CHECK constraint failed/
    );

    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO expenses (
               id, workspace_id, category, requester_id, amount_satang,
               currency, payee, status, revision, created_by, created_at, updated_at, version
             ) VALUES (?, ?, 'other', ?, 12.5, 'THB', 'Decimal Payee', 'draft', 1, ?, ?, ?, 1)`
          )
          .bind(
            randomUUID(),
            fixtures.team1,
            fixtures.M.domainUserId,
            fixtures.M.domainUserId,
            now,
            now
          )
          .run(),
      /CHECK constraint failed/
    );

    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO finances (
               id, workspace_id, content_id, fee_satang, commission_income_satang,
               withholding_bps, created_by, created_at, updated_at, version
             ) VALUES (?, ?, ?, 12.5, 0, 300, ?, ?, ?, 1)`
          )
          .bind(
            randomUUID(),
            fixtures.team1,
            fixtures.c1,
            fixtures.A.domainUserId,
            now,
            now
          )
          .run(),
      /CHECK constraint failed/
    );

    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO jobs (
               id, workspace_id, code, title, mode, clip_count,
               created_by, created_at, updated_at, version
             ) VALUES (?, ?, 'J26-REAL2', 'Fractional Clips', 'online', 1.5, ?, ?, ?, 1)`
          )
          .bind(randomUUID(), fixtures.team1, fixtures.A.domainUserId, now, now)
          .run(),
      /CHECK constraint failed/
    );
  });

  it("2. SEC01: Separates D1 outage (503) from unauthenticated (401) and enforces active non-null domainUserId", async () => {
    // Missing cookie -> 401
    await assert.rejects(
      () => resolveScope(new Headers(), fixtures.team1, { bindings }),
      (err) => err instanceof DalError && err.status === 401 && err.code === "UNAUTHENTICATED"
    );

    // Simulated D1 outage -> 503 SERVICE_UNAVAILABLE (never collapsed into 401)
    const brokenDb = {
      prepare() {
        throw new Error("D1_ERROR: storage temporarily unavailable");
      },
      async batch() {
        throw new Error("D1_ERROR: storage temporarily unavailable");
      },
      async exec() {
        throw new Error("D1_ERROR: storage temporarily unavailable");
      },
    };
    const outageRes = await resolveVerifiedIdentity(fixtures.A.headers(), {
      mode: "strict",
      bindings: { ...bindings, db: brokenDb },
    });
    assert.equal(outageRes.ok, false);
    if (!outageRes.ok) {
      assert.equal(outageRes.status, 503);
      assert.equal(outageRes.code, "SERVICE_UNAVAILABLE");
    }

    // Verified auth_user with null domainUserId denied in strict mode / resolveScope
    await assert.rejects(
      () => resolveScope(fixtures.U.headers(), fixtures.team1, { bindings }),
      (err) =>
        err instanceof DalError &&
        err.status === 403 &&
        err.code === "USER_NOT_PROVISIONED"
    );

    // Suspended user denied with 403 USER_SUSPENDED
    await assert.rejects(
      () => resolveScope(fixtures.Z.headers(), fixtures.team1, { bindings }),
      (err) =>
        err instanceof DalError &&
        err.status === 403 &&
        err.code === "USER_SUSPENDED"
    );
  });

  it("3. SEC02/SEC03/SEC07: Blocks cross-tenant access, Personal workspace access, and forged Scope objects", async () => {
    // SEC02: Team2 owner X requesting Team1 workspace -> 404 NOT_FOUND
    let errForeign;
    try {
      await resolveScope(fixtures.X.headers(), fixtures.team1, { bindings });
    } catch (e) {
      errForeign = e;
    }
    assert.ok(errForeign instanceof DalError);
    assert.equal(errForeign.status, 404);
    assert.equal(errForeign.code, "NOT_FOUND");

    // Non-existent workspace returns identical status + code (no tenant existence leak)
    let errMissing;
    try {
      await resolveScope(fixtures.X.headers(), randomUUID(), { bindings });
    } catch (e) {
      errMissing = e;
    }
    assert.ok(errMissing instanceof DalError);
    assert.equal(errMissing.status, errForeign.status);
    assert.equal(errMissing.code, errForeign.code);

    // SEC07: Team1 owner A cannot open Manager M's Personal workspace -> 404 NOT_FOUND
    await assert.rejects(
      () => resolveScope(fixtures.A.headers(), fixtures.personalM, { bindings }),
      (err) => err instanceof DalError && err.status === 404 && err.code === "NOT_FOUND"
    );
    // Manager M CAN open their own Personal workspace
    const personalScope = await resolveScope(fixtures.M.headers(), fixtures.personalM, {
      bindings,
    });
    assert.equal(personalScope.workspaceKind, "personal");
    assert.equal(personalScope.role, "owner");

    // SEC03: Team1 owner cannot update Team2 content_item by ID
    const team1OwnerScope = await resolveScope(fixtures.A.headers(), fixtures.team1, {
      bindings,
    });
    await assert.rejects(
      () =>
        updateContentItemGuarded(
          team1OwnerScope,
          fixtures.cTeam2,
          { title: "Hijacked Title" },
          { expectedVersion: 1, idempotencyKey: `sec03-${randomUUID()}` }
        ),
      (err) => err instanceof DalError && err.status === 409
    );
    const team2Row = await db
      .prepare("SELECT title, version FROM content_items WHERE id = ?")
      .bind(fixtures.cTeam2)
      .first();
    assert.equal(team2Row.title, "Team2 Secret Content");
    assert.equal(team2Row.version, 1);

    // Forged plain-object Scope is rejected at runtime
    assert.throws(
      () =>
        assertValidScope({
          userId: fixtures.A.domainUserId,
          workspaceId: fixtures.team1,
          role: "owner",
          requestId: "forged",
          bindings,
        }),
      (err) => err instanceof DalError && err.status === 401
    );
  });

  it("4. SEC04: Composite tenant foreign keys reject cross-tenant inserts at the DB level", async () => {
    const now = Date.now();
    // Cross-tenant content_links: Team1 link pointing to Team2 content_item
    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO content_links (
               id, workspace_id, content_id, link_type, url, sort_order,
               created_by, created_at, updated_at, version
             ) VALUES (?, ?, ?, 'asset', 'https://example.com/a', 0, ?, ?, ?, 1)`
          )
          .bind(randomUUID(), fixtures.team1, fixtures.cTeam2, fixtures.A.domainUserId, now, now)
          .run(),
      /FOREIGN KEY constraint failed/
    );

    // Cross-tenant production_tasks: Team1 task pointing to Team2 content_item
    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO production_tasks (
               id, workspace_id, content_id, title, status, created_by,
               created_at, updated_at, version
             ) VALUES (?, ?, ?, 'Cross-tenant task', 'not_started', ?, ?, ?, 1)`
          )
          .bind(randomUUID(), fixtures.team1, fixtures.cTeam2, fixtures.A.domainUserId, now, now)
          .run(),
      /FOREIGN KEY constraint failed/
    );

    // Cross-tenant job_assignments: Team1 assignment pointing to Team2 user X
    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO job_assignments (
               id, workspace_id, job_id, user_id, fee_satang, state, assigned_by,
               created_at, updated_at, version
             ) VALUES (?, ?, ?, ?, 10000, 'active', ?, ?, ?, 1)`
          )
          .bind(
            randomUUID(),
            fixtures.team1,
            fixtures.j1,
            fixtures.X.domainUserId,
            fixtures.A.domainUserId,
            now,
            now
          )
          .run(),
      /FOREIGN KEY constraint failed/
    );

    // Nullable composite FK (expense with content_id = NULL) succeeds cleanly
    await db
      .prepare(
        `INSERT INTO expenses (
           id, workspace_id, content_id, category, requester_id, amount_satang,
           currency, payee, status, revision, created_by, created_at, updated_at, version
         ) VALUES (?, ?, NULL, 'management', ?, 25000, 'THB', 'Studio Rent', 'draft', 1, ?, ?, ?, 1)`
      )
      .bind(
        randomUUID(),
        fixtures.team1,
        fixtures.M.domainUserId,
        fixtures.M.domainUserId,
        now,
        now
      )
      .run();
  });

  it("5. SEC06: Rejects mass-assignment fields with 422 MASS_ASSIGNMENT_REJECTED and zero writes", async () => {
    const scope = await resolveScope(fixtures.M.headers(), fixtures.team1, { bindings });
    const maliciousPayloads = [
      { code: "CT26901", title: "Ok", role: "owner" },
      { code: "CT26902", title: "Ok", workspace_id: fixtures.team2 },
      { code: "CT26903", title: "Ok", created_by: fixtures.X.domainUserId },
      { code: "CT26904", title: "Ok", paid: true, approved: true },
      { code: "CT26905", title: "Ok", links: [{ linkType: "asset", url: "https://example.com", userId: fixtures.X.domainUserId }] },
    ];

    for (const payload of maliciousPayloads) {
      await assert.rejects(
        () =>
          createContentItemGuarded(scope, payload, {
            idempotencyKey: `sec06-${randomUUID()}`,
          }),
        (err) =>
          err instanceof DalError &&
          err.status === 422 &&
          err.code === "MASS_ASSIGNMENT_REJECTED"
      );
    }

    const row = await db
      .prepare("SELECT count(*) AS c FROM content_items WHERE code LIKE 'CT269%'")
      .first();
    assert.equal(row.c, 0);
  });

  it("6. SEC08: Revoked member loses next-request access and concurrent guarded write commits zero mutations", async () => {
    // Add a temporary manager who gets revoked mid-flight
    const tempMgr = await createAuthenticatedSession(
      "temp.mgr@team1.test",
      "Temp Manager"
    );
    await addMember(fixtures.team1, tempMgr.domainUserId, "manager");

    // Pre-revoke scope acquired while browser drawer is open
    const preRevokeScope = await resolveScope(tempMgr.headers(), fixtures.team1, {
      bindings,
    });

    // Revoke membership in D1
    await db
      .prepare(
        "UPDATE workspace_members SET state = 'removed', version = version + 1 WHERE workspace_id = ? AND user_id = ?"
      )
      .bind(fixtures.team1, tempMgr.domainUserId)
      .run();

    // Next resolveScope() denied immediately -> 404
    await assert.rejects(
      () => resolveScope(tempMgr.headers(), fixtures.team1, { bindings }),
      (err) => err instanceof DalError && err.status === 404 && err.code === "NOT_FOUND"
    );

    const beforeAudit = await db
      .prepare("SELECT count(*) AS c FROM audit_events WHERE actor_user_id = ?")
      .bind(tempMgr.domainUserId)
      .first();

    // Concurrent guarded update using pre-revoke scope MUST abort atomically with 0 mutations
    await assert.rejects(
      () =>
        updateContentItemGuarded(
          preRevokeScope,
          fixtures.c1,
          { title: "Post-Revoke Mutation" },
          { expectedVersion: 1, idempotencyKey: `sec08-upd-${randomUUID()}` }
        ),
      (err) => err instanceof DalError && err.status === 409
    );

    // Concurrent guarded create using pre-revoke scope MUST also abort atomically
    await assert.rejects(
      () =>
        createContentItemGuarded(
          preRevokeScope,
          { code: "CT26888", title: "Post-Revoke Create" },
          { idempotencyKey: `sec08-crt-${randomUUID()}` }
        ),
      (err) => err instanceof DalError && err.status === 403
    );

    const afterAudit = await db
      .prepare("SELECT count(*) AS c FROM audit_events WHERE actor_user_id = ?")
      .bind(tempMgr.domainUserId)
      .first();
    assert.equal(afterAudit.c, beforeAudit.c);

    const c1Row = await db
      .prepare("SELECT title, version FROM content_items WHERE id = ?")
      .bind(fixtures.c1)
      .first();
    assert.equal(c1Row.title, "K1 Review Reel");
    assert.equal(c1Row.version, 1);
  });

  it("7. SEC15: Enforces idempotency replay, 409 payload mismatch, and permission recheck on replay", async () => {
    const scope = await resolveScope(fixtures.M.headers(), fixtures.team1, { bindings });
    const reqKey = `idem-${randomUUID()}`;
    const payloadA = {
      code: "CT26101",
      title: "Idempotent Launch Video",
      links: [{ linkType: "asset", url: "https://drive.example.com/file?secret=123" }],
    };

    const first = await createContentItemGuarded(scope, payloadA, {
      idempotencyKey: reqKey,
    });
    assert.equal(first.replayed, false);

    // Same key + semantically identical payload (different key order) -> replay with 0 duplicate rows
    const replayPayload = {
      links: [{ url: "https://drive.example.com/file?secret=123", linkType: "asset" }],
      title: "Idempotent Launch Video",
      code: "CT26101",
    };
    const second = await createContentItemGuarded(scope, replayPayload, {
      idempotencyKey: reqKey,
    });
    assert.equal(second.replayed, true);
    assert.equal(second.id, first.id);

    const countRes = await db
      .prepare("SELECT count(*) AS c FROM content_items WHERE workspace_id = ? AND code = 'CT26101'")
      .bind(fixtures.team1)
      .first();
    assert.equal(countRes.c, 1);

    // Same key + different payload -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    await assert.rejects(
      () =>
        createContentItemGuarded(
          scope,
          { code: "CT26101", title: "Different Title" },
          { idempotencyKey: reqKey }
        ),
      (err) =>
        err instanceof DalError &&
        err.status === 409 &&
        err.code === "IDEMPOTENCY_PAYLOAD_MISMATCH"
    );

    // Permission recheck before replay: suspend user or disable module -> denied even with valid key
    await db
      .prepare("UPDATE workspace_modules SET enabled = 0 WHERE workspace_id = ? AND module_key = 'planner'")
      .bind(fixtures.team1)
      .run();
    await assert.rejects(
      () =>
        resolveScope(fixtures.M.headers(), fixtures.team1, {
          moduleKey: "planner",
          bindings,
        }),
      (err) => err instanceof DalError && err.status === 404 && err.code === "MODULE_DISABLED"
    );
    // Restore planner module
    await db
      .prepare("UPDATE workspace_modules SET enabled = 1 WHERE workspace_id = ? AND module_key = 'planner'")
      .bind(fixtures.team1)
      .run();
  });

  it("8. SEC21: Disabled workspace module returns 404 MODULE_DISABLED", async () => {
    await db
      .prepare(
        "UPDATE workspace_modules SET enabled = 0 WHERE workspace_id = ? AND module_key = 'finance'"
      )
      .bind(fixtures.team1)
      .run();

    await assert.rejects(
      () =>
        resolveScope(fixtures.A.headers(), fixtures.team1, {
          moduleKey: "finance",
          bindings,
        }),
      (err) => err instanceof DalError && err.status === 404 && err.code === "MODULE_DISABLED"
    );

    await db
      .prepare(
        "UPDATE workspace_modules SET enabled = 1 WHERE workspace_id = ? AND module_key = 'finance'"
      )
      .bind(fixtures.team1)
      .run();

    const okScope = await resolveScope(fixtures.A.headers(), fixtures.team1, {
      moduleKey: "finance",
      bindings,
    });
    assert.equal(okScope.workspaceId, fixtures.team1);
  });

  it("9. SEC28: Rejects archived parent linking, forged/cross-tenant cursor, and SQL sort injection", async () => {
    const team1Scope = await resolveScope(fixtures.M.headers(), fixtures.team1, {
      bindings,
    });
    const team2Scope = await resolveScope(fixtures.X.headers(), fixtures.team2, {
      bindings,
    });

    // Archived parent linking -> 422
    await assert.rejects(
      () =>
        createContentItemGuarded(
          team1Scope,
          { code: "CT26701", title: "Linked to archived job", jobId: fixtures.jArchived },
          { idempotencyKey: `sec28-arch-${randomUUID()}` }
        ),
      (err) => err instanceof DalError && err.status === 422 && err.code === "INVALID_INPUT"
    );

    // SQL sort injection -> 422
    await assert.rejects(
      () =>
        listScopedContentItems(team1Scope, {
          sortField: "created_at; DROP TABLE content_items;--",
          sortDirection: "desc",
        }),
      (err) => err instanceof DalError && err.status === 422 && err.code === "INVALID_INPUT"
    );

    // Valid pagination produces signed cursor
    const page1 = await listScopedContentItems(team1Scope, {
      limit: 1,
      sortField: "created_at",
      sortDirection: "asc",
    });
    assert.equal(page1.items.length, 1);
    assert.ok(page1.nextCursor);

    const page2 = await listScopedContentItems(team1Scope, {
      limit: 1,
      sortField: "created_at",
      sortDirection: "asc",
      cursor: page1.nextCursor,
    });
    assert.equal(page2.items.length, 1);
    assert.notEqual(page2.items[0].id, page1.items[0].id);

    // Forged/tampered cursor -> 422
    await assert.rejects(
      () =>
        listScopedContentItems(team1Scope, {
          limit: 1,
          sortField: "created_at",
          sortDirection: "asc",
          cursor: `${page1.nextCursor}tampered`,
        }),
      (err) => err instanceof DalError && err.status === 422 && err.code === "INVALID_INPUT"
    );

    // Cross-tenant cursor (Team1 cursor replayed on Team2) -> 422
    await assert.rejects(
      () =>
        listScopedContentItems(team2Scope, {
          limit: 1,
          sortField: "created_at",
          sortDirection: "asc",
          cursor: page1.nextCursor,
        }),
      (err) => err instanceof DalError && err.status === 422 && err.code === "INVALID_INPUT"
    );
  });

  it("10. Deliberate mid-batch failure leaves zero business, link, audit, outbox, or idempotency rows", async () => {
    const scope = await resolveScope(fixtures.M.headers(), fixtures.team1, { bindings });
    const reqKey = `midfail-${randomUUID()}`;
    const failingGuard = db
      .prepare(
        "INSERT INTO batch_command_guards (guard_key, workspace_id, request_id, success, created_at) VALUES (?, ?, ?, 0, ?)"
      )
      .bind(`fail-${randomUUID()}`, fixtures.team1, scope.requestId, Date.now());

    await assert.rejects(
      () =>
        createContentItemGuarded(
          scope,
          {
            code: "CT26999",
            title: "Must Roll Back Completely",
            links: [{ linkType: "asset", url: "https://example.com/rollback" }],
          },
          { idempotencyKey: reqKey, extraBatchStatements: [failingGuard] }
        ),
      (err) => err instanceof DalError
    );

    const [contentRow, linkRow, auditRow, outboxRow, idemRow] = await db.batch([
      db.prepare("SELECT count(*) AS c FROM content_items WHERE code = 'CT26999'"),
      db.prepare("SELECT count(*) AS c FROM content_links WHERE url = 'https://example.com/rollback'"),
      db.prepare("SELECT count(*) AS c FROM audit_events WHERE request_id = ?").bind(scope.requestId),
      db.prepare("SELECT count(*) AS c FROM outbox_events WHERE payload_json LIKE '%CT26999%'"),
      db.prepare("SELECT count(*) AS c FROM mutation_requests WHERE request_key = ?").bind(reqKey),
    ]);

    assert.equal(contentRow.results[0].c, 0);
    assert.equal(linkRow.results[0].c, 0);
    assert.equal(auditRow.results[0].c, 0);
    assert.equal(outboxRow.results[0].c, 0);
    assert.equal(idemRow.results[0].c, 0);
  });

  it("11. Optimistic version race produces exactly 1 success and 1 409 VERSION_CONFLICT", async () => {
    const scope1 = await resolveScope(fixtures.A.headers(), fixtures.team1, { bindings });
    const scope2 = await resolveScope(fixtures.M.headers(), fixtures.team1, { bindings });

    const target = await createContentItemGuarded(
      scope1,
      { code: "CT26500", title: "Race Target v1" },
      { idempotencyKey: `race-seed-${randomUUID()}` }
    );
    assert.equal(target.version, 1);

    const results = await Promise.allSettled([
      updateContentItemGuarded(
        scope1,
        target.id,
        { title: "Winner A" },
        { expectedVersion: 1, idempotencyKey: `race-a-${randomUUID()}` }
      ),
      updateContentItemGuarded(
        scope2,
        target.id,
        { title: "Winner M" },
        { expectedVersion: 1, idempotencyKey: `race-m-${randomUUID()}` }
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1, "Expected exactly 1 winner in version race");
    assert.equal(rejected.length, 1, "Expected exactly 1 loser in version race");
    assert.equal(fulfilled[0].value.version, 2);
    assert.ok(rejected[0].reason instanceof DalError);
    assert.equal(rejected[0].reason.status, 409);
    assert.equal(rejected[0].reason.code, "VERSION_CONFLICT");

    const row = await db
      .prepare("SELECT version FROM content_items WHERE id = ?")
      .bind(target.id)
      .first();
    assert.equal(row.version, 2);

    const updateAudits = await db
      .prepare(
        "SELECT count(*) AS c FROM audit_events WHERE entity_id = ? AND action = 'content.update'"
      )
      .bind(target.id)
      .first();
    assert.equal(updateAudits.c, 1);
  });

  it("12. DTO role allowlists isolate KOL/Viewer from financial & private fields and audit redacts secrets", async () => {
    const ownerScope = await resolveScope(fixtures.A.headers(), fixtures.team1, { bindings });
    const viewerScope = await resolveScope(fixtures.V.headers(), fixtures.team1, { bindings });
    const kol1Scope = await resolveScope(fixtures.K1.headers(), fixtures.team1, { bindings });

    const ownerJobsPage = await listScopedJobs(ownerScope);
    const viewerJobsPage = await listScopedJobs(viewerScope);
    const kol1JobsPage = await listScopedJobs(kol1Scope);
    const ownerJobs = ownerJobsPage.items;
    const viewerJobs = viewerJobsPage.items;
    const kol1Jobs = kol1JobsPage.items;
    assert.equal(ownerJobsPage.nextCursor, null);
    assert.equal(viewerJobsPage.nextCursor, null);
    assert.equal(kol1JobsPage.nextCursor, null);

    // Owner sees both J1 and J2 with budgetSatang & privateNotes
    assert.equal(ownerJobs.length, 2);
    const ownerJ1 = ownerJobs.find((j) => j.id === fixtures.j1);
    assert.equal(ownerJ1.budgetSatang, 500000);
    assert.equal(ownerJ1.privateNotes, "CONFIDENTIAL_MARGIN_40PCT");

    // Viewer sees both jobs, ZERO budgetSatang / privateNotes
    assert.equal(viewerJobs.length, 2);
    for (const vj of viewerJobs) {
      assert.equal("budgetSatang" in vj, false);
      assert.equal("privateNotes" in vj, false);
      assert.doesNotMatch(JSON.stringify(vj), /CONFIDENTIAL_MARGIN|500000|SECRET_CLIENT/);
    }

    // KOL K1 sees ONLY assigned J1 (not J2), own agreedFeeSatang=120000, ZERO budgetSatang/privateNotes/K2 fee
    assert.equal(kol1Jobs.length, 1);
    assert.equal(kol1Jobs[0].id, fixtures.j1);
    assert.equal(kol1Jobs[0].agreedFeeSatang, 120000);
    assert.equal("budgetSatang" in kol1Jobs[0], false);
    assert.equal("privateNotes" in kol1Jobs[0], false);
    assert.doesNotMatch(JSON.stringify(kol1Jobs[0]), /CONFIDENTIAL_MARGIN|500000|180000/);

    // KOL K1 content list sees ONLY own C1 (not K2's C2 in same job J1)
    const kol1Content = await listScopedContentItems(kol1Scope);
    assert.equal(kol1Content.items.length, 1);
    assert.equal(kol1Content.items[0].id, fixtures.c1);

    // Financial DTO blocked for Viewer & KOL
    const sampleFinanceRow = {
      id: randomUUID(),
      workspace_id: fixtures.team1,
      content_id: fixtures.c1,
      fee_satang: 100000,
      commission_income_satang: 20000,
      withholding_bps: 300,
      withholding_base: "fee",
      due_date: "2026-12-31",
      invoice_file_id: null,
      version: 1,
    };
    assert.throws(
      () => projectFinanceForScope(viewerScope, sampleFinanceRow),
      (err) => err instanceof DalError && err.status === 403
    );
    assert.throws(
      () => projectFinanceForScope(kol1Scope, sampleFinanceRow),
      (err) => err instanceof DalError && err.status === 403
    );
    const ownerFinance = projectFinanceForScope(ownerScope, sampleFinanceRow);
    assert.equal(ownerFinance.feeSatang, 100000);

    // Audit redaction strips secrets, tokens, signed URLs, and URL query strings
    const redacted = redactSensitiveData({
      password: "raw-password",
      token: "secret-token",
      signedUrl: "https://r2.example.com/file?X-Amz-Signature=deadbeef",
      briefUrl: "https://docs.example.com/brief?access_token=abc#frag",
      safeField: "keep-me",
    });
    assert.equal(redacted.password, "[REDACTED]");
    assert.equal(redacted.token, "[REDACTED]");
    assert.equal(redacted.signedUrl, "[REDACTED]");
    assert.equal(redacted.briefUrl, "https://docs.example.com/brief");
    assert.equal(redacted.safeField, "keep-me");
  });

  it("13. Blocker 3 (SEC28): Keyset pagination on nullable publish_date covers all non-NULL and NULL rows across pages in both ASC and DESC with zero skips or duplicates", async () => {
    const paginationWs = await seedWorkspace({
      kind: "team",
      name: "Pagination Matrix Team",
      ownerUserId: fixtures.A.domainUserId,
    });
    const scope = await resolveScope(fixtures.A.headers(), paginationWs, { bindings });
    const now = Date.now();

    // Seed 9 items: 5 non-NULL publish_dates (including duplicate date) + 4 NULL publish_dates
    const seeded = [
      { id: "01-null-a", code: "PG01", date: null },
      { id: "02-date-1", code: "PG02", date: "2026-12-01" },
      { id: "03-null-b", code: "PG03", date: null },
      { id: "04-date-2a", code: "PG04", date: "2026-12-05" },
      { id: "05-date-2b", code: "PG05", date: "2026-12-05" },
      { id: "06-null-c", code: "PG06", date: null },
      { id: "07-date-3", code: "PG07", date: "2026-12-10" },
      { id: "08-date-4", code: "PG08", date: "2026-12-20" },
      { id: "09-null-d", code: "PG09", date: null },
    ];

    await db.batch(
      seeded.map((item, idx) =>
        db
          .prepare(
            `INSERT INTO content_items (
               id, workspace_id, code, title, status, publish_date,
               created_by, created_at, updated_at, version
             ) VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, 1)`
          )
          .bind(
            item.id,
            paginationWs,
            item.code,
            `Item ${item.code}`,
            item.date,
            fixtures.A.domainUserId,
            now + idx,
            now + idx
          )
      )
    );

    const expectedAsc = [
      "02-date-1",
      "04-date-2a",
      "05-date-2b",
      "07-date-3",
      "08-date-4",
      "01-null-a",
      "03-null-b",
      "06-null-c",
      "09-null-d",
    ];
    const expectedDesc = [
      "08-date-4",
      "07-date-3",
      "05-date-2b",
      "04-date-2a",
      "02-date-1",
      "09-null-d",
      "06-null-c",
      "03-null-b",
      "01-null-a",
    ];

    for (const [direction, expectedOrder] of [
      ["asc", expectedAsc],
      ["desc", expectedDesc],
    ]) {
      for (const pageSize of [1, 2, 3, 5]) {
        const collected = [];
        let cursor = undefined;
        let guard = 0;
        while (guard < 20) {
          guard++;
          const page = await listScopedContentItems(scope, {
            sortField: "publish_date",
            sortDirection: direction,
            limit: pageSize,
            cursor,
          });
          collected.push(...page.items.map((item) => item.id));
          if (!page.nextCursor) {
            break;
          }
          cursor = page.nextCursor;
        }
        assert.deepEqual(
          collected,
          expectedOrder,
          `Pagination mismatch for publish_date ${direction} limit=${pageSize}`
        );
      }
    }
  });

  it("14. Blocker 7 (SEC15): Concurrent same-key idempotency resolves cleanly with 1 side effect and enforces resource-level replay access", async () => {
    const managerScope = await resolveScope(fixtures.M.headers(), fixtures.team1, {
      bindings,
    });
    const concurrentCreateKey = `idem-race-create-${randomUUID()}`;
    const createPayload = {
      code: "CT26-RACE-IDEM",
      title: "Concurrent Idempotent Content",
    };

    // (a) Concurrent Promise.all with same key + same payload -> both succeed, 0 409 errors, strictly 1 DB row
    const [createA, createB] = await Promise.all([
      createContentItemGuarded(managerScope, createPayload, {
        idempotencyKey: concurrentCreateKey,
      }),
      createContentItemGuarded(managerScope, createPayload, {
        idempotencyKey: concurrentCreateKey,
      }),
    ]);

    assert.equal(createA.id, createB.id);
    assert.equal(createA.title, createB.title);
    assert.deepEqual([createA.replayed, createB.replayed].sort(), [false, true]);

    const createdCount = await db
      .prepare(
        "SELECT count(*) AS c FROM content_items WHERE workspace_id = ? AND code = 'CT26-RACE-IDEM'"
      )
      .bind(fixtures.team1)
      .first();
    assert.equal(createdCount.c, 1);

    const createdAuditCount = await db
      .prepare(
        "SELECT count(*) AS c FROM audit_events WHERE entity_id = ? AND action = 'content.create'"
      )
      .bind(createA.id)
      .first();
    assert.equal(createdAuditCount.c, 1);

    // Concurrent update with same key + same payload -> both succeed with version=2, strictly 1 update
    const concurrentUpdateKey = `idem-race-upd-${randomUUID()}`;
    const [updA, updB] = await Promise.all([
      updateContentItemGuarded(
        managerScope,
        createA.id,
        { title: "Concurrent Update Once" },
        { expectedVersion: 1, idempotencyKey: concurrentUpdateKey }
      ),
      updateContentItemGuarded(
        managerScope,
        createA.id,
        { title: "Concurrent Update Once" },
        { expectedVersion: 1, idempotencyKey: concurrentUpdateKey }
      ),
    ]);
    assert.equal(updA.version, 2);
    assert.equal(updB.version, 2);
    assert.deepEqual([updA.replayed, updB.replayed].sort(), [false, true]);

    const updAuditCount = await db
      .prepare(
        "SELECT count(*) AS c FROM audit_events WHERE entity_id = ? AND action = 'content.update'"
      )
      .bind(createA.id)
      .first();
    assert.equal(updAuditCount.c, 1);

    // (b) Resource-level replay access check: KOL updates assigned item, then loses assignment -> replay denied 404
    const kolScope = await resolveScope(fixtures.K1.headers(), fixtures.team1, {
      bindings,
    });
    const kolKey = `idem-kol-revoke-${randomUUID()}`;
    const kolUpdate = await updateContentItemGuarded(
      kolScope,
      fixtures.c1,
      { title: "K1 Updated Before Unassign" },
      { expectedVersion: 1, idempotencyKey: kolKey }
    );
    assert.equal(kolUpdate.replayed, false);
    assert.equal(kolUpdate.version, 2);

    // Unassign K1 from c1 while K1 remains an active KOL member of team1
    await db
      .prepare("UPDATE content_items SET assigned_to = ? WHERE workspace_id = ? AND id = ?")
      .bind(fixtures.K2.domainUserId, fixtures.team1, fixtures.c1)
      .run();

    const freshKolScope = await resolveScope(fixtures.K1.headers(), fixtures.team1, {
      bindings,
    });
    await assert.rejects(
      () =>
        updateContentItemGuarded(
          freshKolScope,
          fixtures.c1,
          { title: "K1 Updated Before Unassign" },
          { expectedVersion: 1, idempotencyKey: kolKey }
        ),
      (err) =>
        err instanceof DalError &&
        (err.status === 403 || err.status === 404)
    );

    // Restore c1 assignment
    await db
      .prepare("UPDATE content_items SET assigned_to = ? WHERE workspace_id = ? AND id = ?")
      .bind(fixtures.K1.domainUserId, fixtures.team1, fixtures.c1)
      .run();
  });

  it("16. Blocker 1 (SEC28): Keyset pagination on listScopedJobs covers duplicate & NULL deadline_date, other sort columns, KOL role, and rejects tampered/cross-tenant/cross-resource cursors", async () => {
    const jobPaginationWs = await seedWorkspace({
      kind: "team",
      name: "Jobs Pagination Matrix Team",
      ownerUserId: fixtures.A.domainUserId,
    });
    const otherWs = await seedWorkspace({
      kind: "team",
      name: "Jobs Pagination Other Team",
      ownerUserId: fixtures.A.domainUserId,
    });
    await addMember(jobPaginationWs, fixtures.K1.domainUserId, "kol");

    const ownerScope = await resolveScope(fixtures.A.headers(), jobPaginationWs, { bindings });
    const otherScope = await resolveScope(fixtures.A.headers(), otherWs, { bindings });
    const kolScope = await resolveScope(fixtures.K1.headers(), jobPaginationWs, { bindings });
    const now = Date.now();

    // Seed 9 jobs: 5 non-NULL deadline_dates (including duplicates) + 4 NULL deadline_dates
    const seededJobs = [
      { id: "01-job-null-a", code: "JB01", title: "Delta Job", status: "new", deadline: null, assignKol: true },
      { id: "02-job-date-1", code: "JB02", title: "Alpha Job", status: "accepted", deadline: "2026-12-01", assignKol: true },
      { id: "03-job-null-b", code: "JB03", title: "Echo Job", status: "needs_info", deadline: null, assignKol: false },
      { id: "04-job-date-2a", code: "JB04", title: "Bravo Job", status: "accepted", deadline: "2026-12-05", assignKol: true },
      { id: "05-job-date-2b", code: "JB05", title: "Charlie Job", status: "completed", deadline: "2026-12-05", assignKol: false },
      { id: "06-job-null-c", code: "JB06", title: "Foxtrot Job", status: "new", deadline: null, assignKol: true },
      { id: "07-job-date-3", code: "JB07", title: "Golf Job", status: "accepted", deadline: "2026-12-10", assignKol: false },
      { id: "08-job-date-4", code: "JB08", title: "Hotel Job", status: "completed", deadline: "2026-12-20", assignKol: true },
      { id: "09-job-null-d", code: "JB09", title: "India Job", status: "needs_info", deadline: null, assignKol: false },
    ];

    const seedStmts = [];
    for (let idx = 0; idx < seededJobs.length; idx++) {
      const item = seededJobs[idx];
      seedStmts.push(
        db
          .prepare(
            `INSERT INTO jobs (
               id, workspace_id, code, title, mode, budget_satang, private_notes,
               status, deadline_date, created_by, created_at, updated_at, version
             ) VALUES (?, ?, ?, ?, 'online', 250000, 'TOP_SECRET_JOB_NOTE', ?, ?, ?, ?, ?, 1)`
          )
          .bind(
            item.id,
            jobPaginationWs,
            item.code,
            item.title,
            item.status,
            item.deadline,
            fixtures.A.domainUserId,
            now + idx * 1000,
            now + idx * 1000
          )
      );
      if (item.assignKol) {
        seedStmts.push(
          db
            .prepare(
              `INSERT INTO job_assignments (
                 id, workspace_id, job_id, user_id, fee_satang, state,
                 assigned_by, created_at, updated_at, version
               ) VALUES (?, ?, ?, ?, 50000, 'active', ?, ?, ?, 1)`
            )
            .bind(
              randomUUID(),
              jobPaginationWs,
              item.id,
              fixtures.K1.domainUserId,
              fixtures.A.domainUserId,
              now + idx * 1000,
              now + idx * 1000
            )
        );
      }
    }
    await db.batch(seedStmts);

    const expectedDeadlineAsc = [
      "02-job-date-1",
      "04-job-date-2a",
      "05-job-date-2b",
      "07-job-date-3",
      "08-job-date-4",
      "01-job-null-a",
      "03-job-null-b",
      "06-job-null-c",
      "09-job-null-d",
    ];
    const expectedDeadlineDesc = [
      "08-job-date-4",
      "07-job-date-3",
      "05-job-date-2b",
      "04-job-date-2a",
      "02-job-date-1",
      "09-job-null-d",
      "06-job-null-c",
      "03-job-null-b",
      "01-job-null-a",
    ];

    for (const [direction, expectedOrder] of [
      ["asc", expectedDeadlineAsc],
      ["desc", expectedDeadlineDesc],
    ]) {
      for (const pageSize of [1, 2, 3, 5]) {
        const collected = [];
        let cursor = undefined;
        let lastNextCursor = "unset";
        let guard = 0;
        while (guard < 20) {
          guard++;
          const page = await listScopedJobs(ownerScope, {
            sortField: "deadline_date",
            sortDirection: direction,
            limit: pageSize,
            cursor,
          });
          collected.push(...page.items.map((item) => item.id));
          lastNextCursor = page.nextCursor;
          if (!page.nextCursor) {
            break;
          }
          cursor = page.nextCursor;
        }
        assert.equal(lastNextCursor, null, "Final page must return nextCursor === null");
        assert.deepEqual(
          collected,
          expectedOrder,
          `listScopedJobs pagination mismatch for deadline_date ${direction} limit=${pageSize}`
        );
      }
    }

    // Other supported sort columns (created_at, title, status) paginate completely without skips or duplicates
    for (const sortField of ["created_at", "title", "status"]) {
      for (const direction of ["asc", "desc"]) {
        const allIds = [];
        let cursor = undefined;
        let lastNextCursor = "unset";
        let guard = 0;
        while (guard < 20) {
          guard++;
          const page = await listScopedJobs(ownerScope, {
            sortField,
            sortDirection: direction,
            limit: 2,
            cursor,
          });
          allIds.push(...page.items.map((j) => j.id));
          lastNextCursor = page.nextCursor;
          if (!page.nextCursor) {
            break;
          }
          cursor = page.nextCursor;
        }
        assert.equal(lastNextCursor, null);
        assert.equal(allIds.length, 9, `Expected 9 jobs for ${sortField} ${direction}`);
        assert.equal(new Set(allIds).size, 9, `Expected zero duplicate jobs for ${sortField} ${direction}`);
      }
    }

    // KOL role pagination on deadline_date covers all 5 assigned jobs (non-NULL + NULL) without leaking staff fields
    const expectedKolAsc = [
      "02-job-date-1",
      "04-job-date-2a",
      "08-job-date-4",
      "01-job-null-a",
      "06-job-null-c",
    ];
    const kolCollected = [];
    let kolCursor = undefined;
    let kolLastCursor = "unset";
    for (let guard = 0; guard < 10; guard++) {
      const page = await listScopedJobs(kolScope, {
        sortField: "deadline_date",
        sortDirection: "asc",
        limit: 1,
        cursor: kolCursor,
      });
      for (const job of page.items) {
        assert.equal("budgetSatang" in job, false);
        assert.equal("privateNotes" in job, false);
        assert.equal(job.agreedFeeSatang, 50000);
      }
      kolCollected.push(...page.items.map((j) => j.id));
      kolLastCursor = page.nextCursor;
      if (!page.nextCursor) {
        break;
      }
      kolCursor = page.nextCursor;
    }
    assert.equal(kolLastCursor, null);
    assert.deepEqual(kolCollected, expectedKolAsc);

    // Tampered, cross-tenant, and cross-resource cursors are rejected with 422 INVALID_INPUT
    const firstJobPage = await listScopedJobs(ownerScope, {
      sortField: "created_at",
      sortDirection: "asc",
      limit: 1,
    });
    assert.ok(firstJobPage.nextCursor);

    await assert.rejects(
      () =>
        listScopedJobs(ownerScope, {
          sortField: "created_at",
          sortDirection: "asc",
          limit: 1,
          cursor: `${firstJobPage.nextCursor}tampered`,
        }),
      (err) => err instanceof DalError && err.status === 422 && err.code === "INVALID_INPUT"
    );

    await assert.rejects(
      () =>
        listScopedJobs(otherScope, {
          sortField: "created_at",
          sortDirection: "asc",
          limit: 1,
          cursor: firstJobPage.nextCursor,
        }),
      (err) => err instanceof DalError && err.status === 422 && err.code === "INVALID_INPUT"
    );

    // Cross-resource cursor (content_items cursor replayed on listScopedJobs) -> 422
    const team1Scope = await resolveScope(fixtures.A.headers(), fixtures.team1, { bindings });
    const contentPage = await listScopedContentItems(team1Scope, {
      sortField: "created_at",
      sortDirection: "asc",
      limit: 1,
    });
    assert.ok(contentPage.nextCursor);
    await assert.rejects(
      () =>
        listScopedJobs(team1Scope, {
          sortField: "created_at",
          sortDirection: "asc",
          limit: 1,
          cursor: contentPage.nextCursor,
        }),
      (err) => err instanceof DalError && err.status === 422 && err.code === "INVALID_INPUT"
    );
  });

  it("15. Blocker 6 (SEC01): Suspended user with an in-flight pre-suspend Scope commits 0 mutations", async () => {
    const tempUser = await createAuthenticatedSession(
      "inflight-suspend@team1.test",
      "Inflight Suspend Manager"
    );
    await addMember(fixtures.team1, tempUser.domainUserId, "manager");

    // Acquire valid Scope BEFORE suspension
    const preSuspendScope = await resolveScope(tempUser.headers(), fixtures.team1, {
      bindings,
    });

    // Suspend user directly in D1 (simulating concurrent admin suspension mid-request)
    await db
      .prepare(
        "UPDATE users SET state = 'suspended', session_epoch = session_epoch + 1 WHERE id = ?"
      )
      .bind(tempUser.domainUserId)
      .run();

    await assert.rejects(
      () =>
        createContentItemGuarded(
          preSuspendScope,
          { code: "CT26-SUSP-INFLIGHT", title: "Must Not Commit While Suspended" },
          { idempotencyKey: `susp-create-${randomUUID()}` }
        ),
      (err) => err instanceof DalError && (err.status === 403 || err.status === 409)
    );

    await assert.rejects(
      () =>
        updateContentItemGuarded(
          preSuspendScope,
          fixtures.c1,
          { title: "Must Not Update While Suspended" },
          { expectedVersion: 2, idempotencyKey: `susp-upd-${randomUUID()}` }
        ),
      (err) => err instanceof DalError && (err.status === 403 || err.status === 409)
    );

    const leaked = await db
      .prepare("SELECT count(*) AS c FROM content_items WHERE code = 'CT26-SUSP-INFLIGHT'")
      .first();
    const audits = await db
      .prepare(
        "SELECT count(*) AS c FROM audit_events WHERE workspace_id = ? AND actor_user_id = ?"
      )
      .bind(fixtures.team1, tempUser.domainUserId)
      .first();
    assert.equal(leaked.c, 0);
    assert.equal(audits.c, 0);
  });
});
