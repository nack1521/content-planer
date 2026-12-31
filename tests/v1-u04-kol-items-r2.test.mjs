import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import jpeg from "jpeg-js";
import { getPlatformProxy } from "wrangler";
import * as authOtpSendRoute from "@/app/api/v1/auth/otp/send/route";
import * as authOtpVerifyRoute from "@/app/api/v1/auth/otp/verify/route";
import * as fileDownloadTokenRoute from "@/app/api/v1/files/download/[token]/route";
import * as fileUploadTokenRoute from "@/app/api/v1/files/upload/[token]/route";
import * as contentItemItemsRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/items/route";
import * as contentItemDetachRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/items/[itemId]/route";
import * as contentReviewsRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/reviews/route";
import * as contentItemRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/route";
import * as contentSubmissionsRoute from "@/app/api/v1/workspaces/[workspaceId]/content/[contentId]/submissions/route";
import * as contentRoute from "@/app/api/v1/workspaces/[workspaceId]/content/route";
import * as fileDownloadUrlRoute from "@/app/api/v1/workspaces/[workspaceId]/files/[fileId]/download-url/route";
import * as fileFinalizeRoute from "@/app/api/v1/workspaces/[workspaceId]/files/[fileId]/finalize/route";
import * as fileCleanupRoute from "@/app/api/v1/workspaces/[workspaceId]/files/cleanup/route";
import * as fileUploadUrlRoute from "@/app/api/v1/workspaces/[workspaceId]/files/upload-url/route";
import * as itemDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/items/[itemId]/route";
import * as itemsRoute from "@/app/api/v1/workspaces/[workspaceId]/items/route";
import * as jobAssignRemoveRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/assignments/[userId]/route";
import * as jobAssignRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/assignments/route";
import * as jobDeliverablesRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/deliverables/route";
import * as jobDuplicateRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/duplicate/route";
import * as jobDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/[jobId]/route";
import * as jobsRoute from "@/app/api/v1/workspaces/[workspaceId]/jobs/route";
import * as searchRoute from "@/app/api/v1/workspaces/[workspaceId]/search/route";
import * as settingsRoute from "@/app/api/v1/workspaces/[workspaceId]/settings/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";
import { MOCK_TURNSTILE_VALID_PREFIX } from "@/lib/v1/auth/turnstile";
import {
  buildQuarantineObjectKey,
  createScopedFileDownloadUrl,
  executeSignedQuarantineUpload,
  executeSignedReadyDownload,
  getWorkspaceStorageQuota,
  initiateScopedFileUpload,
  reconcileWorkspaceFilesCleanup,
} from "@/lib/v1/dal/files";
import { getEffectiveKvFlags } from "@/lib/v1/dal/flags";
import { ITEM_STATUSES } from "@/lib/v1/dal/items";
import { JOB_STATUSES, updateScopedJob, upsertScopedJobAssignment } from "@/lib/v1/dal/jobs";
import { REVIEW_DECISIONS } from "@/lib/v1/dal/reviews";
import { resolveScope } from "@/lib/v1/dal/scope";
import { searchWorkspaceScoped } from "@/lib/v1/dal/search";
import { resolveCanonicalStatus } from "@/lib/v1/ui/status";
import { readLocalMockEmailsForRecipient } from "@/lib/v1/email/index";
import {
  computeSha256Hex,
  MAX_FILE_SIZE_BYTES,
  MAX_WORKSPACE_QUOTA_BYTES,
  sniffFileFormat,
} from "@/lib/v1/media/image-processor";
import { validateRuntimeBindings } from "@/lib/v1/runtime/cloudflare";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
const BASE_URL = "http://127.0.0.1:8787";

let persistRoot;
let proxy;
let db;
let flagsKv;
let mediaBucket;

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

function makeExifJpeg(width, height, secretMarker = "SECRET_EXIF_GPS_BANGKOK_137563") {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      rgba[idx] = Math.floor((x * 255) / width);
      rgba[idx + 1] = Math.floor((y * 255) / height);
      rgba[idx + 2] = 150;
      rgba[idx + 3] = 255;
    }
  }
  const raw = jpeg.encode({ data: rgba, width, height }, 70).data;
  const exifPayload = Buffer.from(`Exif\0\0MM\0*\0\0\0\x08${secretMarker}`, "binary");
  const app1Len = exifPayload.length + 2;
  const app1Header = Buffer.from([0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff]);
  return Buffer.concat([raw.subarray(0, 2), app1Header, exifPayload, raw.subarray(2)]);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeRealPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 4;
      raw[p] = (x * 13) % 256;
      raw[p + 1] = (y * 17) % 256;
      raw[p + 2] = 200;
      raw[p + 3] = 255;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeMinimalPdf() {
  return Buffer.from(
    "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\nxref\n0 3\n0000000000 65535 f \ntrailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n109\n%%EOF\n",
    "ascii"
  );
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

async function uploadAndFinalizeViaRoutes({
  workspaceId,
  cookie,
  purpose,
  targetId,
  originalName,
  declaredMime,
  bytes,
  attachToTarget = false,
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
  assert.equal(initRes.status, 201, `upload-url failed (${initRes.status}): ${await initRes.clone().text()}`);
  assertPrivateSecurityHeaders(initRes, "POST upload-url");
  const initBody = await initRes.json();
  const uploadToken = initBody.uploadUrl.split("/api/v1/files/upload/")[1];
  assert.ok(uploadToken);

  const putRes = await fileUploadTokenRoute.PUT(
    new Request(initBody.uploadUrl, {
      method: "PUT",
      headers: { "content-type": declaredMime },
      body: bytes,
    }),
    { params: Promise.resolve({ token: uploadToken }) }
  );
  assert.equal(putRes.status, 200, `signed PUT failed: ${await putRes.clone().text()}`);
  assertPrivateSecurityHeaders(putRes, "PUT signed upload");

  const finRes = await fileFinalizeRoute.POST(
    makeRequest(`/api/v1/workspaces/${workspaceId}/files/${initBody.file.id}/finalize`, {
      method: "POST",
      cookie,
      json: { targetId, attachToTarget },
    }),
    { params: Promise.resolve({ workspaceId, fileId: initBody.file.id }) }
  );
  return { initBody, finRes };
}

before(async () => {
  persistRoot = mkdtempSync(join(tmpdir(), "cp-v1-u04-"));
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
  flagsKv = proxy.env.FLAGS_KV;
  mediaBucket = proxy.env.MEDIA_BUCKET;

  const baseEnv = {
    DB: db,
    FLAGS_KV: flagsKv,
    MEDIA_BUCKET: mediaBucket,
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

describe("U04 — Static §5 DAL Boundary & KV Feature Flags Fail-Closed (§6)", () => {
  it("enforces zero direct bindings.db/.prepare( in app/v1, api/v1/workspaces, api/v1/files and zero scrypt in src/lib/v1", () => {
    const dirs = [
      resolve(process.cwd(), "src/app/v1"),
      resolve(process.cwd(), "src/app/(v1)"),
      resolve(process.cwd(), "src/app/api/v1/workspaces"),
      resolve(process.cwd(), "src/app/api/v1/files"),
    ];
    for (const dir of dirs) {
      for (const filePath of walkFiles(dir)) {
        const src = readFileSync(filePath, "utf8");
        assert.equal(
          /bindings\.db|\.prepare\(/.test(src),
          false,
          `Forbidden direct DB access in ${filePath}`
        );
      }
    }
    for (const filePath of walkFiles(resolve(process.cwd(), "src/lib/v1"))) {
      const src = readFileSync(filePath, "utf8");
      assert.equal(/scrypt/.test(src), false, `Forbidden scrypt reference in ${filePath}`);
    }
  });

  it("enforces KV flags unset defaults, global kill-switch precedence, workspace override, and read-error fail-closed defaults", async () => {
    const owner = await signInWithOtp({
      email: "u04-flags-owner@example.test",
      name: "Flags Owner",
      ip: "203.0.113.201",
    });
    const wsId = owner.personalWorkspaceId;
    const scope = await resolveScope(new Headers({ cookie: owner.cookie }), wsId);

    // 1) Unset KV -> U04 defaults enabled
    const unset = await getEffectiveKvFlags(scope);
    assert.equal(unset.degraded, false);
    assert.equal(unset.flags.jobs, true);
    assert.equal(unset.flags.items, true);
    assert.equal(unset.flags.uploads, true);

    // 2) Workspace override false -> jobs route returns 404 MODULE_DISABLED
    await flagsKv.put(
      `flags:v1:workspace:${wsId}`,
      JSON.stringify({ schemaVersion: 1, revision: 1, flags: { jobs: false } })
    );
    const wsDisabledRes = await jobsRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(wsDisabledRes.status, 404);
    assert.equal((await wsDisabledRes.json()).code, "MODULE_DISABLED");

    // 3) Global kill-switch false overrides workspace true
    await flagsKv.put(
      "flags:v1:global",
      JSON.stringify({ schemaVersion: 1, revision: 2, flags: { jobs: false, items: true, uploads: true } })
    );
    await flagsKv.put(
      `flags:v1:workspace:${wsId}`,
      JSON.stringify({ schemaVersion: 1, revision: 2, flags: { jobs: true } })
    );
    const globalKillRes = await jobsRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(globalKillRes.status, 404);
    assert.equal((await globalKillRes.json()).code, "MODULE_DISABLED");

    // Clear KV keys before testing KV outage
    await flagsKv.delete("flags:v1:global");
    await flagsKv.delete(`flags:v1:workspace:${wsId}`);

    // 4) KV read outage -> compiled safe defaults fail closed (jobs/items/uploads = false)
    const prevKv = globalThis[CF_CONTEXT_SYMBOL].env.FLAGS_KV;
    globalThis[CF_CONTEXT_SYMBOL].env.FLAGS_KV = {
      get: async () => {
        throw new Error("Simulated KV outage");
      },
      put: async () => {},
      delete: async () => {},
    };
    try {
      const brokenScope = await resolveScope(new Headers({ cookie: owner.cookie }), wsId);
      const degraded = await getEffectiveKvFlags(brokenScope);
      assert.equal(degraded.degraded, true);
      assert.equal(degraded.flags.jobs, false);
      assert.equal(degraded.flags.items, false);
      assert.equal(degraded.flags.uploads, false);
      assert.equal(degraded.flags.kanban, true);

      const outageJobs = await jobsRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs`, { cookie: owner.cookie }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      );
      assert.equal(outageJobs.status, 404);
      assert.equal((await outageJobs.json()).code, "MODULE_DISABLED");
    } finally {
      globalThis[CF_CONTEXT_SYMBOL].env.FLAGS_KV = prevKv;
    }
  });
});

describe("U04 Part 1 — KOL Jobs, Multi-KOL Isolation, Atomic Demotion & Append-Only Reviews (SEC25)", () => {
  it("runs complete Jobs lifecycle, 2-KOL isolation, Secretary/Viewer guards, demotion rollbacks & review workflow", async () => {
    const owner = await signInWithOtp({
      email: "u04-owner@example.test",
      name: "Agency Owner",
      ip: "203.0.113.211",
    });
    const manager = await signInWithOtp({
      email: "u04-manager@example.test",
      name: "Agency Manager",
      ip: "203.0.113.212",
    });
    const secretary = await signInWithOtp({
      email: "u04-secretary@example.test",
      name: "Agency Secretary",
      ip: "203.0.113.213",
    });
    const kol1 = await signInWithOtp({
      email: "u04-kol1@example.test",
      name: "KOL One",
      ip: "203.0.113.214",
    });
    const kol2 = await signInWithOtp({
      email: "u04-kol2@example.test",
      name: "KOL Two",
      ip: "203.0.113.215",
    });
    const viewer = await signInWithOtp({
      email: "u04-viewer@example.test",
      name: "Client Viewer",
      ip: "203.0.113.216",
    });
    const outsider = await signInWithOtp({
      email: "u04-outsider@example.test",
      name: "Other Tenant",
      ip: "203.0.113.217",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "U04 KOL Agency" },
      })
    );
    assert.equal(teamRes.status, 201);
    const wsId = (await teamRes.json()).workspace.id;
    const now = Date.now();

    for (const [u, r] of [
      [manager, "manager"],
      [secretary, "secretary"],
      [kol1, "kol"],
      [kol2, "kol"],
      [viewer, "viewer"],
    ]) {
      await db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
           VALUES (?, ?, ?, 'active', ?, ?, ?, 1)`
        )
        .bind(wsId, u.userId, r, now, now, now)
        .run();
    }

    // 1) CSRF, mass-assignment (SEC06), javascript: URL (SEC26), Secretary decision denial (SEC11)
    const csrfFail = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        omitOrigin: true,
        json: { title: "No Origin" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(csrfFail.status, 403);

    const massAssign = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Bad", role: "owner" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(massAssign.status, 422);

    const badUrl = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "XSS Brief", briefUrl: "javascript:alert(1)" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(badUrl.status, 422);

    const secCreateAccepted = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { title: "Sec Direct Accept", status: "accepted" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(secCreateAccepted.status, 403);

    // 2) Secretary drafts job in 'new', moves to 'needs_info'; cannot accept (403)
    const secretPrivateNote = "CONFIDENTIAL_AGENCY_MARGIN_88219";
    const createJobKey = `job-create-${randomUUID()}`;
    const createJobRes = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: createJobKey,
        json: {
          title: "Summer Sunscreen Campaign",
          brand: "GlowLab",
          mode: "online",
          clipCount: 2,
          postCount: 1,
          briefUrl: "https://example.com/brief-sunscreen",
          budgetSatang: 800000,
          terms: "Usage rights 6 months",
          privateNotes: secretPrivateNote,
          deadlineDate: "2026-12-30",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(createJobRes.status, 201);
    assertPrivateSecurityHeaders(createJobRes, "POST jobs");
    const createdJob = (await createJobRes.json()).job;
    assert.match(createdJob.code, /^J\d{2}\d{3,}$/);
    assert.equal(createdJob.status, "new");
    assert.equal(createdJob.receivedAt, null);

    // Idempotent retry returns same job & code
    const createJobReplay = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: createJobKey,
        json: {
          title: "Summer Sunscreen Campaign",
          brand: "GlowLab",
          mode: "online",
          clipCount: 2,
          postCount: 1,
          briefUrl: "https://example.com/brief-sunscreen",
          budgetSatang: 800000,
          terms: "Usage rights 6 months",
          privateNotes: secretPrivateNote,
          deadlineDate: "2026-12-30",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(createJobReplay.status, 200);
    assert.equal((await createJobReplay.json()).job.id, createdJob.id);

    // Secretary transitions new -> needs_info (allowed), then needs_info -> accepted (403)
    const secNeedsInfo = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 1, status: "needs_info", inquiryStatus: "waiting" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(secNeedsInfo.status, 200);

    const secAcceptDenied = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 2, status: "accepted" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(secAcceptDenied.status, 403);

    // 3) Manager accepts job -> receivedAt set once, ZERO auto-created content_items (§3.3 #1)
    const acceptKey = `job-accept-${randomUUID()}`;
    const mgrAcceptRes = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}`, {
        method: "PATCH",
        cookie: manager.cookie,
        idempotencyKey: acceptKey,
        json: { expectedVersion: 2, status: "accepted" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(mgrAcceptRes.status, 200);
    const acceptedJob = (await mgrAcceptRes.json()).job;
    assert.equal(acceptedJob.status, "accepted");
    assert.ok(typeof acceptedJob.receivedAt === "number" && acceptedJob.receivedAt > 0);

    const autoContentCnt = await db
      .prepare("SELECT COUNT(*) AS cnt FROM content_items WHERE workspace_id = ? AND job_id = ?")
      .bind(wsId, createdJob.id)
      .first();
    assert.equal(Number(autoContentCnt.cnt), 0, "Accepting job must NOT auto-create content");

    // 4) Assign 2 KOLs with distinct per-KOL fees; Secretary/KOL/Viewer cannot assign (403)
    for (const deniedActor of [secretary, kol1, viewer]) {
      const assignDenied = await jobAssignRoute.POST(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}/assignments`, {
          method: "POST",
          cookie: deniedActor.cookie,
          json: { assigneeUserId: kol1.userId, feeSatang: 150000 },
        }),
        { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
      );
      assert.equal(assignDenied.status, 403);
    }

    const assign1Res = await jobAssignRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}/assignments`, {
        method: "POST",
        cookie: manager.cookie,
        json: { assigneeUserId: kol1.userId, feeSatang: 150000 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(assign1Res.status, 201);
    const assign1 = (await assign1Res.json()).assignment;

    const assign2Res = await jobAssignRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}/assignments`, {
        method: "POST",
        cookie: manager.cookie,
        json: { assigneeUserId: kol2.userId, feeSatang: 220000 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(assign2Res.status, 201);

    // 5) Explicitly generate deliverables for KOL1 and KOL2 (idempotent)
    const delivKey1 = `deliv-k1-${randomUUID()}`;
    const deliv1Res = await jobDeliverablesRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}/deliverables`, {
        method: "POST",
        cookie: manager.cookie,
        idempotencyKey: delivKey1,
        json: {
          count: 1,
          assignedTo: kol1.userId,
          titlePrefix: "KOL1 Sunscreen Reel",
          platforms: ["tiktok"],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(deliv1Res.status, 201);
    const kol1Content = (await deliv1Res.json()).items[0];
    assert.equal(kol1Content.assignedTo, kol1.userId);
    assert.equal(kol1Content.jobId, createdJob.id);

    const deliv1Replay = await jobDeliverablesRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}/deliverables`, {
        method: "POST",
        cookie: manager.cookie,
        idempotencyKey: delivKey1,
        json: {
          count: 1,
          assignedTo: kol1.userId,
          titlePrefix: "KOL1 Sunscreen Reel",
          platforms: ["tiktok"],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(deliv1Replay.status, 200);
    assert.equal((await deliv1Replay.json()).items[0].id, kol1Content.id);

    const deliv2Res = await jobDeliverablesRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}/deliverables`, {
        method: "POST",
        cookie: manager.cookie,
        json: {
          count: 1,
          assignedTo: kol2.userId,
          titlePrefix: "KOL2 Sunscreen Story",
          platforms: ["instagram"],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(deliv2Res.status, 201);
    const kol2Content = (await deliv2Res.json()).items[0];

    // 6) Multi-KOL & Viewer Role DTO + Search Isolation (SEC05)
    const kol1JobDetail = await (
      await jobDetailRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}`, {
          cookie: kol1.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
      )
    ).json();
    assert.equal(kol1JobDetail.job.agreedFeeSatang, 150000);
    assert.equal("budgetSatang" in kol1JobDetail.job, false);
    assert.equal("privateNotes" in kol1JobDetail.job, false);
    assert.equal(kol1JobDetail.assignments.length, 1);
    assert.equal(kol1JobDetail.assignments[0].userId, kol1.userId);
    assert.equal(kol1JobDetail.contents.length, 1);
    assert.equal(kol1JobDetail.contents[0].id, kol1Content.id);

    const kol2JobDetail = await (
      await jobDetailRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}`, {
          cookie: kol2.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
      )
    ).json();
    assert.equal(kol2JobDetail.job.agreedFeeSatang, 220000);
    assert.equal(kol2JobDetail.contents.length, 1);
    assert.equal(kol2JobDetail.contents[0].id, kol2Content.id);

    // KOL1 cannot read KOL2's content in the SAME job (404 SEC05)
    const kol1ReadKol2Content = await contentItemRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol2Content.id}`, {
        cookie: kol1.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol2Content.id }) }
    );
    assert.equal(kol1ReadKol2Content.status, 404);

    // Viewer cannot see budgetSatang, privateNotes, or assignment fees; search by privateNotes returns 0
    const viewerJobDetail = await (
      await jobDetailRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}`, {
          cookie: viewer.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
      )
    ).json();
    assert.equal("budgetSatang" in viewerJobDetail.job, false);
    assert.equal("privateNotes" in viewerJobDetail.job, false);
    assert.equal(viewerJobDetail.assignments.length, 0);

    for (const actor of [kol1, viewer]) {
      const secretSearch = await (
        await jobsRoute.GET(
          makeRequest(`/api/v1/workspaces/${wsId}/jobs?q=${secretPrivateNote}`, {
            cookie: actor.cookie,
          }),
          { params: Promise.resolve({ workspaceId: wsId }) }
        )
      ).json();
      assert.equal(secretSearch.items.length, 0);

      const globalSearch = await (
        await searchRoute.GET(
          makeRequest(`/api/v1/workspaces/${wsId}/search?q=${secretPrivateNote}`, {
            cookie: actor.cookie,
          }),
          { params: Promise.resolve({ workspaceId: wsId }) }
        )
      ).json();
      assert.equal(globalSearch.items.length, 0);
    }

    // Outsider gets 404 (SEC02)
    const outsiderJob = await jobDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(outsiderJob.status, 404);

    // 7) Safe Job Duplicate resets status='new', receivedAt=null, and copies ZERO assignments/contents
    const dupJobRes = await jobDuplicateRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}/duplicate`, {
        method: "POST",
        cookie: manager.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(dupJobRes.status, 201);
    const dupJob = (await dupJobRes.json()).job;
    assert.notEqual(dupJob.id, createdJob.id);
    assert.notEqual(dupJob.code, createdJob.code);
    assert.equal(dupJob.status, "new");
    assert.equal(dupJob.receivedAt, null);
    const dupAssignCnt = await db
      .prepare("SELECT COUNT(*) AS cnt FROM job_assignments WHERE job_id = ?")
      .bind(dupJob.id)
      .first();
    assert.equal(Number(dupAssignCnt.cnt), 0);

    // Terminal state test: decline duplicated job -> further transitions rejected (422)
    const declineRes = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${dupJob.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: 1, status: "declined" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: dupJob.id }) }
    );
    assert.equal(declineRes.status, 200);
    const reviveDeclined = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${dupJob.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: 2, status: "accepted" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: dupJob.id }) }
    );
    assert.equal(reviveDeclined.status, 422);

    // 8) Atomic role-demotion rollback on job decision (Manager -> Secretary before batch())
    const raceJobRes = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Demote Race Job", status: "new" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    const raceJob = (await raceJobRes.json()).job;

    const runBeforeBatch = async (cookie, hook, fn) => {
      let armed = false;
      let fired = false;
      const raceDb = new Proxy(db, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts) => {
              if (armed && !fired) {
                fired = true;
                await hook(target);
              }
              return target.batch(stmts);
            };
          }
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const prevDb = globalThis[CF_CONTEXT_SYMBOL].env.DB;
      globalThis[CF_CONTEXT_SYMBOL].env.DB = raceDb;
      try {
        const sc = await resolveScope(new Headers({ cookie }), wsId);
        armed = true;
        const r = await fn(sc);
        assert.equal(fired, true);
        return r;
      } finally {
        globalThis[CF_CONTEXT_SYMBOL].env.DB = prevDb;
      }
    };

    const demoteJobKey = `demote-job-${randomUUID()}`;
    let demoteJobReqId = "";
    await runBeforeBatch(
      manager.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
          .bind(wsId, manager.userId)
          .run();
      },
      async (sc) => {
        demoteJobReqId = sc.requestId;
        await assert.rejects(
          () =>
            updateScopedJob(
              sc,
              raceJob.id,
              { expectedVersion: 1, status: "accepted" },
              { idempotencyKey: demoteJobKey }
            ),
          (err) => err?.status === 409 && err?.code === "VERSION_CONFLICT"
        );
      }
    );
    const raceJobAfter = await db
      .prepare("SELECT status, received_at, version FROM jobs WHERE id = ?")
      .bind(raceJob.id)
      .first();
    assert.equal(raceJobAfter.status, "new");
    assert.equal(raceJobAfter.received_at, null);
    assert.equal(raceJobAfter.version, 1);
    assert.equal(
      Number((await db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?").bind(demoteJobReqId).first()).c),
      0
    );
    assert.equal(
      Number((await db.prepare("SELECT COUNT(*) AS c FROM mutation_requests WHERE request_key = ?").bind(demoteJobKey).first()).c),
      0
    );

    // Restore Manager role + test assignment demotion rollback
    await db
      .prepare("UPDATE workspace_members SET role = 'manager' WHERE workspace_id = ? AND user_id = ?")
      .bind(wsId, manager.userId)
      .run();

    await runBeforeBatch(
      manager.cookie,
      async (d) => {
        await d
          .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
          .bind(wsId, manager.userId)
          .run();
      },
      async (sc) => {
        await assert.rejects(
          () =>
            upsertScopedJobAssignment(sc, raceJob.id, {
              assigneeUserId: kol1.userId,
              feeSatang: 50000,
            }),
          (err) => err?.status === 403 && err?.code === "FORBIDDEN"
        );
      }
    );
    assert.equal(
      Number((await db.prepare("SELECT COUNT(*) AS c FROM job_assignments WHERE job_id = ?").bind(raceJob.id).first()).c),
      0
    );
    await db
      .prepare("UPDATE workspace_members SET role = 'manager' WHERE workspace_id = ? AND user_id = ?")
      .bind(wsId, manager.userId)
      .run();

    // 9) Immutable Submissions & Append-Only Review Workflow (SEC25)
    // Viewer cannot submit (403)
    const viewerSubmitDenied = await contentSubmissionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/submissions`, {
        method: "POST",
        cookie: viewer.cookie,
        json: { url: "https://example.com/viewer-sub" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(viewerSubmitDenied.status, 403);

    // KOL1 submits rev 1 with idempotency key; retry creates ONLY ONE revision (SEC15)
    const subKey1 = `sub-rev1-${randomUUID()}`;
    const sub1Res = await contentSubmissionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/submissions`, {
        method: "POST",
        cookie: kol1.cookie,
        idempotencyKey: subKey1,
        json: { url: "https://example.com/draft-rev1", note: "First cut" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(sub1Res.status, 201);
    assertPrivateSecurityHeaders(sub1Res, "POST submissions");
    const sub1 = (await sub1Res.json()).submission;
    assert.equal(sub1.revision, 1);
    assert.equal(sub1.contentVersion, 1);

    const sub1Replay = await contentSubmissionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/submissions`, {
        method: "POST",
        cookie: kol1.cookie,
        idempotencyKey: subKey1,
        json: { url: "https://example.com/draft-rev1", note: "First cut" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(sub1Replay.status, 200);
    assert.equal((await sub1Replay.json()).submission.id, sub1.id);

    const sub1Mismatch = await contentSubmissionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/submissions`, {
        method: "POST",
        cookie: kol1.cookie,
        idempotencyKey: subKey1,
        json: { url: "https://example.com/different-url", note: "Tampered" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(sub1Mismatch.status, 409);

    // Secretary / KOL / Viewer cannot decide reviews (403)
    for (const nonReviewer of [secretary, kol1, viewer]) {
      const decDenied = await contentReviewsRoute.POST(
        makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/reviews`, {
          method: "POST",
          cookie: nonReviewer.cookie,
          json: { submissionId: sub1.id, decision: "approved" },
        }),
        { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
      );
      assert.equal(decDenied.status, 403);
    }

    // changes_requested without comment -> 422; with comment -> 201
    const noCommentRes = await contentReviewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/reviews`, {
        method: "POST",
        cookie: manager.cookie,
        json: { submissionId: sub1.id, decision: "changes_requested" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(noCommentRes.status, 422);

    const reqChangesRes = await contentReviewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/reviews`, {
        method: "POST",
        cookie: manager.cookie,
        json: {
          submissionId: sub1.id,
          decision: "changes_requested",
          comment: "Brighten opening frame",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(reqChangesRes.status, 201);

    // KOL1 submits rev 2; trying to re-decide rev 1 -> 409; concurrent Owner vs Manager race on rev 2 -> 1 win / 1 conflict (SEC25)
    const sub2Res = await contentSubmissionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/submissions`, {
        method: "POST",
        cookie: kol1.cookie,
        json: { url: "https://example.com/draft-rev2", note: "Brightened" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(sub2Res.status, 201);
    const sub2 = (await sub2Res.json()).submission;
    assert.equal(sub2.revision, 2);

    const [rOwner, rMgr] = await Promise.all([
      contentReviewsRoute.POST(
        makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/reviews`, {
          method: "POST",
          cookie: owner.cookie,
          json: { submissionId: sub2.id, decision: "approved", comment: "LGTM Owner" },
        }),
        { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
      ),
      contentReviewsRoute.POST(
        makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/reviews`, {
          method: "POST",
          cookie: manager.cookie,
          json: { submissionId: sub2.id, decision: "approved", comment: "LGTM Manager" },
        }),
        { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
      ),
    ]);
    const raceStatuses = [rOwner.status, rMgr.status].sort();
    assert.deepEqual(raceStatuses, [201, 409], "Simultaneous reviewers must produce exactly 1 winner and 1 409");

    // Post-approval content edit bumps version -> old approval becomes stale (SEC25)
    const postApproveEdit = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}`, {
        method: "PATCH",
        cookie: kol1.cookie,
        json: { expectedVersion: 1, hook: "Altered hook after approval" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(postApproveEdit.status, 200);

    const reviewStateAfterEdit = await (
      await contentReviewsRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}/reviews`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
      )
    ).json();
    assert.equal(reviewStateAfterEdit.currentContentVersion, 2);
    assert.equal(reviewStateAfterEdit.isApprovedForCurrentVersion, false);
    assert.equal(reviewStateAfterEdit.hasStaleApproval, true);

    // Secretary attempting to publish with stale approval -> 403
    const secStalePublish = await contentItemRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          expectedVersion: 2,
          status: "published",
          links: [{ linkType: "published", url: "https://example.com/live-stale" }],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(secStalePublish.status, 403);

    // 10) Removing KOL1 assignment immediately revokes read access on job & content (SEC08)
    const removeAssignRes = await jobAssignRemoveRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}/assignments/${kol1.userId}`, {
        method: "DELETE",
        cookie: manager.cookie,
        json: { expectedVersion: assign1.version },
      }),
      {
        params: Promise.resolve({
          workspaceId: wsId,
          jobId: createdJob.id,
          userId: kol1.userId,
        }),
      }
    );
    assert.equal(removeAssignRes.status, 200);

    const kol1JobAfterRemove = await jobDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${createdJob.id}`, {
        cookie: kol1.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: createdJob.id }) }
    );
    assert.equal(kol1JobAfterRemove.status, 404);

    const kol1ContentAfterRemove = await contentItemRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${kol1Content.id}`, {
        cookie: kol1.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId: kol1Content.id }) }
    );
    assert.equal(kol1ContentAfterRemove.status, 404);
  });
});

describe("U04 Part 2 — Items, Content-Item Relations & Private R2 File Pipeline (SEC16–SEC19)", () => {
  it("enforces Items CRUD, KOL item/image revocation, real EXIF JPEG/PNG/WebP processing, PDF headers, quota race, slip_claims & replay-safe cleanup", async () => {
    const owner = await signInWithOtp({
      email: "u04-f-owner@example.test",
      name: "Files Owner",
      ip: "203.0.113.221",
    });
    const kol = await signInWithOtp({
      email: "u04-f-kol@example.test",
      name: "Files KOL",
      ip: "203.0.113.222",
    });
    const viewer = await signInWithOtp({
      email: "u04-f-viewer@example.test",
      name: "Files Viewer",
      ip: "203.0.113.223",
    });
    const otherOwner = await signInWithOtp({
      email: "u04-f-other@example.test",
      name: "Other Tenant Owner",
      ip: "203.0.113.224",
    });

    const teamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "U04 Items & R2 Team" },
      })
    );
    const wsId = (await teamRes.json()).workspace.id;
    const otherWsId = otherOwner.personalWorkspaceId;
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
        .bind(wsId, u.userId, r, now, now, now)
        .run();
    }

    // Create Job + active KOL assignment + assigned Content
    const jobRes = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Product Shoot Job", status: "accepted" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    const jobId = (await jobRes.json()).job.id;
    const assignRes = await jobAssignRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${jobId}/assignments`, {
        method: "POST",
        cookie: owner.cookie,
        json: { assigneeUserId: kol.userId, feeSatang: 90000 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId }) }
    );
    const assignment = (await assignRes.json()).assignment;

    const contentRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Product Review Clip", jobId, assignedTo: kol.userId, status: "editing" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    const contentId = (await contentRes.json()).item.id;

    // 1) Create Item with atomic IT0001+ code; KOL/Viewer cannot write (403)
    const kolCreateItem = await itemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/items`, {
        method: "POST",
        cookie: kol.cookie,
        json: { name: "Forbidden Item" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(kolCreateItem.status, 403);

    const itemRes = await itemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/items`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          name: "Vitamin C Serum 30ml",
          brand: "GlowLab",
          productUrl: "https://example.com/serum",
          ownerUserId: owner.userId,
          hashtags: ["serum"],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(itemRes.status, 201);
    assertPrivateSecurityHeaders(itemRes, "POST items");
    const item = (await itemRes.json()).item;
    assert.match(item.code, /^IT\d{4,}$/);

    // Other tenant item for SEC04 cross-tenant relation test
    const otherItemRes = await itemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${otherWsId}/items`, {
        method: "POST",
        cookie: otherOwner.cookie,
        json: { name: "Foreign Tenant Item" },
      }),
      { params: Promise.resolve({ workspaceId: otherWsId }) }
    );
    const otherItemId = (await otherItemRes.json()).item.id;

    // SEC04: Cross-tenant attach rejected by API (404) & DB composite FK; quantity <= 0 rejected (422)
    const crossAttach = await contentItemItemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${contentId}/items`, {
        method: "POST",
        cookie: owner.cookie,
        json: { itemId: otherItemId, quantity: 1 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId }) }
    );
    assert.equal(crossAttach.status, 404);

    await assert.rejects(() =>
      db
        .prepare(
          `INSERT INTO content_items_items (workspace_id, content_id, item_id, quantity)
           VALUES (?, ?, ?, 1)`
        )
        .bind(wsId, contentId, otherItemId)
        .run()
    );

    const badQty = await contentItemItemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${contentId}/items`, {
        method: "POST",
        cookie: owner.cookie,
        json: { itemId: item.id, quantity: 0 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId }) }
    );
    assert.equal(badQty.status, 422);

    // Attach item to content -> KOL can now see item WITHOUT ownerUserId (SEC05)
    const attachOk = await contentItemItemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${contentId}/items`, {
        method: "POST",
        cookie: owner.cookie,
        json: { itemId: item.id, quantity: 2 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId }) }
    );
    assert.equal(attachOk.status, 200);
    assert.equal((await attachOk.json()).items[0].quantity, 2);

    const kolItemsList = await (
      await itemsRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/items`, { cookie: kol.cookie }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(kolItemsList.items.length, 1);
    assert.equal("ownerUserId" in kolItemsList.items[0], false, "KOL must not receive ownerUserId");

    // 2) Real 2400x1200 EXIF JPEG -> WebP <=2048px, EXIF stripped, source_sha256 verified, quarantine deleted, idempotent finalize
    const exifJpg = makeExifJpeg(2400, 1200, "SECRET_EXIF_GPS_MARKER_9912");
    const expectedJpgSha = await computeSha256Hex(new Uint8Array(exifJpg));

    // SEC16: Reject arbitrary client objectKey / prefix / path traversal
    const arbKeyDenied = await fileUploadUrlRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/files/upload-url`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          purpose: "item_image",
          targetId: item.id,
          originalName: "x.jpg",
          sizeBytes: exifJpg.byteLength,
          objectKey: `workspaces/${otherWsId}/hacked.webp`,
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(arbKeyDenied.status, 422);

    // > 10 MiB rejected (422)
    const over10Mib = await fileUploadUrlRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/files/upload-url`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          purpose: "item_image",
          targetId: item.id,
          originalName: "huge.jpg",
          sizeBytes: MAX_FILE_SIZE_BYTES + 1,
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(over10Mib.status, 422);

    const { initBody: jpgInit, finRes: jpgFinRes } = await uploadAndFinalizeViaRoutes({
      workspaceId: wsId,
      cookie: owner.cookie,
      purpose: "item_image",
      targetId: item.id,
      originalName: "serum-exif.jpg",
      declaredMime: "image/jpeg",
      bytes: exifJpg,
      attachToTarget: true,
    });
    assert.equal(jpgFinRes.status, 200);
    assertPrivateSecurityHeaders(jpgFinRes, "POST finalize");
    const jpgFin = await jpgFinRes.json();
    assert.equal(jpgFin.file.state, "ready");
    assert.equal(jpgFin.file.mime, "image/webp");
    assert.equal(jpgFin.file.sourceSha256, expectedJpgSha);
    assert.equal(jpgFin.dimensions.width, 2048);
    assert.equal(jpgFin.dimensions.height, 1024);

    // Verify quarantine object deleted & canonical ready key exists in R2
    assert.equal(
      await mediaBucket.head(buildQuarantineObjectKey(wsId, jpgInit.file.id)),
      null,
      "Quarantine R2 object must be deleted after finalize"
    );
    const readyR2Key = `workspaces/${wsId}/items/${item.id}/${jpgInit.file.id}/image.webp`;
    assert.ok(await mediaBucket.head(readyR2Key), "Canonical ready R2 object must exist");

    // Repeated finalize is idempotent (§6 / SEC17)
    const finReplay = await fileFinalizeRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/files/${jpgInit.file.id}/finalize`, {
        method: "POST",
        cookie: owner.cookie,
        json: { targetId: item.id },
      }),
      { params: Promise.resolve({ workspaceId: wsId, fileId: jpgInit.file.id }) }
    );
    assert.equal(finReplay.status, 200);
    assert.equal((await finReplay.json()).replayed, true);

    // Download via signed GET (<= 60s): verify WebP bytes & EXIF stripped
    const dlUrlRes = await fileDownloadUrlRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/files/${jpgInit.file.id}/download-url`, {
        cookie: kol.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId, fileId: jpgInit.file.id }) }
    );
    assert.equal(dlUrlRes.status, 200, "Assigned KOL should be able to sign linked item_image");
    const dlUrlBody = await dlUrlRes.json();
    const dlToken = dlUrlBody.url.split("/api/v1/files/download/")[1];
    assert.ok(dlUrlBody.expiresAt - Date.now() <= 61_000);

    const dlRes = await fileDownloadTokenRoute.GET(
      new Request(dlUrlBody.url),
      { params: Promise.resolve({ token: dlToken }) }
    );
    assert.equal(dlRes.status, 200);
    assertPrivateSecurityHeaders(dlRes, "GET signed download");
    const webpOut = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(sniffFileFormat(new Uint8Array(webpOut)), "webp");
    assert.equal(webpOut.includes(Buffer.from("SECRET_EXIF_GPS_MARKER")), false);
    assert.equal(webpOut.includes(Buffer.from("EXIF")), false);

    // Cross-tenant download-url denied (404 SEC16)
    const foreignDl = await fileDownloadUrlRoute.GET(
      makeRequest(`/api/v1/workspaces/${otherWsId}/files/${jpgInit.file.id}/download-url`, {
        cookie: otherOwner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: otherWsId, fileId: jpgInit.file.id }) }
    );
    assert.equal(foreignDl.status, 404);

    // Expired signed GET (> 60s) & expired signed PUT (> 120s) & tampered token rejected (401 SEC18)
    const ownerScope = await resolveScope(new Headers({ cookie: owner.cookie }), wsId);
    const shortGet = await createScopedFileDownloadUrl(ownerScope, jpgInit.file.id, {
      ttlSeconds: 60,
      nowMs: now,
    });
    const shortGetTok = shortGet.url.split("/api/v1/files/download/")[1];
    await assert.rejects(
      () =>
        executeSignedReadyDownload({
          bindings: ownerScope.bindings,
          token: shortGetTok,
          requestId: "req-exp-get",
          nowMs: now + 65_000,
        }),
      (err) => err?.status === 401
    );

    const shortPut = await initiateScopedFileUpload(
      ownerScope,
      {
        purpose: "item_image",
        targetId: item.id,
        originalName: "exp.png",
        sizeBytes: 512,
      },
      { ttlSeconds: 120, nowMs: now }
    );
    const shortPutTok = shortPut.uploadUrl.split("/api/v1/files/upload/")[1];
    await assert.rejects(
      () =>
        executeSignedQuarantineUpload({
          bindings: ownerScope.bindings,
          token: shortPutTok,
          bodyBytes: new Uint8Array(64),
          requestId: "req-exp-put",
          nowMs: now + 125_000,
        }),
      (err) => err?.status === 401
    );
    // Quarantine file cannot be signed for download (404)
    const qSignDenied = await fileDownloadUrlRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/files/${shortPut.file.id}/download-url`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId, fileId: shortPut.file.id }) }
    );
    assert.equal(qSignDenied.status, 404);

    // 3) Real PNG & WebP processing + Forged MIME / SVG / HTML / Truncated JPEG rejections (SEC17)
    const pngBytes = makeRealPng(64, 48);
    const { finRes: pngFinRes } = await uploadAndFinalizeViaRoutes({
      workspaceId: wsId,
      cookie: owner.cookie,
      purpose: "item_image",
      targetId: item.id,
      originalName: "real.png",
      declaredMime: "image/png",
      bytes: pngBytes,
    });
    assert.equal(pngFinRes.status, 200);
    const pngFin = await pngFinRes.json();
    assert.equal(pngFin.file.mime, "image/webp");
    assert.equal(pngFin.dimensions.width, 64);

    const { finRes: webpFinRes } = await uploadAndFinalizeViaRoutes({
      workspaceId: wsId,
      cookie: owner.cookie,
      purpose: "item_image",
      targetId: item.id,
      originalName: "real.webp",
      declaredMime: "image/webp",
      bytes: webpOut,
    });
    assert.equal(webpFinRes.status, 200);

    for (const [label, badBytes] of [
      ["svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
      ["html", Buffer.from("<!doctype html><html><body>bad</body></html>")],
      ["truncated_jpg", exifJpg.subarray(0, 60)],
      ["corrupt_png", pngBytes.subarray(0, 30)],
    ]) {
      const { finRes: badFin } = await uploadAndFinalizeViaRoutes({
        workspaceId: wsId,
        cookie: owner.cookie,
        purpose: "item_image",
        targetId: item.id,
        originalName: `${label}.jpg`,
        declaredMime: "image/jpeg",
        bytes: badBytes,
      });
      assert.equal(badFin.status, 422, `Expected 422 for ${label}`);
    }

    // 4) PDF Invoice: attachment + nosniff + sandbox CSP; KOL & Viewer denied (403 SEC16/SEC18)
    const financeId = randomUUID();
    await db
      .prepare(
        `INSERT INTO finances (id, workspace_id, content_id, fee_satang, created_by, created_at, updated_at, version)
         VALUES (?, ?, ?, 100000, ?, ?, ?, 1)`
      )
      .bind(financeId, wsId, contentId, owner.userId, now, now)
      .run();

    const pdfBytes = makeMinimalPdf();
    const { initBody: pdfInit, finRes: pdfFinRes } = await uploadAndFinalizeViaRoutes({
      workspaceId: wsId,
      cookie: owner.cookie,
      purpose: "invoice",
      targetId: financeId,
      originalName: "inv-001.pdf",
      declaredMime: "application/pdf",
      bytes: pdfBytes,
    });
    assert.equal(pdfFinRes.status, 200);

    for (const denied of [kol, viewer]) {
      const invDenied = await fileDownloadUrlRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/files/${pdfInit.file.id}/download-url`, {
          cookie: denied.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, fileId: pdfInit.file.id }) }
      );
      assert.equal(invDenied.status, 403);
    }

    const ownerInvUrl = await (
      await fileDownloadUrlRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/files/${pdfInit.file.id}/download-url`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, fileId: pdfInit.file.id }) }
      )
    ).json();
    const invToken = ownerInvUrl.url.split("/api/v1/files/download/")[1];
    const invDlRes = await fileDownloadTokenRoute.GET(
      new Request(ownerInvUrl.url),
      { params: Promise.resolve({ token: invToken }) }
    );
    assert.equal(invDlRes.status, 200);
    assert.equal(invDlRes.headers.get("content-type"), "application/pdf");
    assert.match(invDlRes.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.match(invDlRes.headers.get("content-security-policy") ?? "", /sandbox/);
    assertPrivateSecurityHeaders(invDlRes, "GET signed PDF invoice");

    // 5) SEC19: Tenant-scoped slip_claims (same expense retry OK, other expense 409 DUPLICATE_SLIP, other tenant OK)
    const expA = randomUUID();
    const expB = randomUUID();
    const expOther = randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO expenses (id, workspace_id, category, requester_id, amount_satang, payee, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'item', ?, 50000, 'Shop A', ?, ?, ?, 1)`
        )
        .bind(expA, wsId, owner.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO expenses (id, workspace_id, category, requester_id, amount_satang, payee, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'item', ?, 50000, 'Shop B', ?, ?, ?, 1)`
        )
        .bind(expB, wsId, owner.userId, owner.userId, now, now),
      db
        .prepare(
          `INSERT INTO expenses (id, workspace_id, category, requester_id, amount_satang, payee, created_by, created_at, updated_at, version)
           VALUES (?, ?, 'item', ?, 50000, 'Other Tenant Shop', ?, ?, ?, 1)`
        )
        .bind(expOther, otherWsId, otherOwner.userId, otherOwner.userId, now, now),
    ]);

    const slipBytes = makeRealPng(40, 40);
    const { initBody: slip1Init, finRes: slip1Fin } = await uploadAndFinalizeViaRoutes({
      workspaceId: wsId,
      cookie: owner.cookie,
      purpose: "expense_slip",
      targetId: expA,
      originalName: "slip-a.png",
      declaredMime: "image/png",
      bytes: slipBytes,
    });
    assert.equal(slip1Fin.status, 200);

    // SEC16: Cannot attach expense_slip file as item's imageFileId (422)
    const wrongPurposeAttach = await itemDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/items/${item.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: 2, imageFileId: slip1Init.file.id },
      }),
      { params: Promise.resolve({ workspaceId: wsId, itemId: item.id }) }
    );
    assert.equal(wrongPurposeAttach.status, 422);

    // Retry same slip bytes on SAME expense A -> allowed (200)
    const { finRes: slipRetrySame } = await uploadAndFinalizeViaRoutes({
      workspaceId: wsId,
      cookie: owner.cookie,
      purpose: "expense_slip",
      targetId: expA,
      originalName: "slip-a-retry.png",
      declaredMime: "image/png",
      bytes: slipBytes,
    });
    assert.equal(slipRetrySame.status, 200);

    // Same slip bytes on DIFFERENT expense B in same workspace -> 409 DUPLICATE_SLIP
    const { finRes: slipDupSameTenant } = await uploadAndFinalizeViaRoutes({
      workspaceId: wsId,
      cookie: owner.cookie,
      purpose: "expense_slip",
      targetId: expB,
      originalName: "slip-b-dup.png",
      declaredMime: "image/png",
      bytes: slipBytes,
    });
    assert.equal(slipDupSameTenant.status, 409);
    assert.equal((await slipDupSameTenant.json()).code, "DUPLICATE_SLIP");

    // Exact same slip bytes in DIFFERENT workspace -> 200 allowed, zero cross-tenant disclosure
    const { finRes: slipOtherTenant } = await uploadAndFinalizeViaRoutes({
      workspaceId: otherWsId,
      cookie: otherOwner.cookie,
      purpose: "expense_slip",
      targetId: expOther,
      originalName: "slip-other.png",
      declaredMime: "image/png",
      bytes: slipBytes,
    });
    assert.equal(slipOtherTenant.status, 200);

    // 6) Removing KOL assignment immediately denies KOL item_image download-url (SEC08/SEC18)
    await jobAssignRemoveRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${jobId}/assignments/${kol.userId}`, {
        method: "DELETE",
        cookie: owner.cookie,
        json: { expectedVersion: assignment.version },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId, userId: kol.userId }) }
    );
    const kolImgAfterRevoke = await fileDownloadUrlRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/files/${jpgInit.file.id}/download-url`, {
        cookie: kol.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId, fileId: jpgInit.file.id }) }
    );
    assert.equal(kolImgAfterRevoke.status, 404);

    // 7) Atomic 100 MiB/workspace Quota Concurrency Race (SEC17)
    const quotaTeamRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Quota Race Team" },
      })
    );
    const quotaWsId = (await quotaTeamRes.json()).workspace.id;
    const quotaItemRes = await itemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${quotaWsId}/items`, {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Quota Item" },
      }),
      { params: Promise.resolve({ workspaceId: quotaWsId }) }
    );
    const quotaItemId = (await quotaItemRes.json()).item.id;

    // Seed 95 MiB already used in quotaWsId
    const used95MiB = 95 * 1024 * 1024;
    await db
      .prepare(
        `INSERT INTO files (id, workspace_id, uploader_id, purpose, original_name, mime, size_bytes, source_sha256, object_key, state, created_at, ready_at)
         VALUES (?, ?, ?, 'item_image', 'seed.webp', 'image/webp', ?, 'seedhash', ?, 'ready', ?, ?)`
      )
      .bind(
        randomUUID(),
        quotaWsId,
        owner.userId,
        used95MiB,
        `workspaces/${quotaWsId}/items/${quotaItemId}/seed/image.webp`,
        now,
        now
      )
      .run();

    // Two concurrent 4 MiB uploads (95 + 4 = 99 <= 100, 95 + 8 = 103 > 100) -> max 1 succeeds!
    const fourMiB = 4 * 1024 * 1024;
    const [q1, q2] = await Promise.all([
      fileUploadUrlRoute.POST(
        makeRequest(`/api/v1/workspaces/${quotaWsId}/files/upload-url`, {
          method: "POST",
          cookie: owner.cookie,
          json: { purpose: "item_image", targetId: quotaItemId, originalName: "a.jpg", sizeBytes: fourMiB },
        }),
        { params: Promise.resolve({ workspaceId: quotaWsId }) }
      ),
      fileUploadUrlRoute.POST(
        makeRequest(`/api/v1/workspaces/${quotaWsId}/files/upload-url`, {
          method: "POST",
          cookie: owner.cookie,
          json: { purpose: "item_image", targetId: quotaItemId, originalName: "b.jpg", sizeBytes: fourMiB },
        }),
        { params: Promise.resolve({ workspaceId: quotaWsId }) }
      ),
    ]);
    assert.deepEqual([q1.status, q2.status].sort(), [201, 422]);
    const totalReservedRow = await db
      .prepare("SELECT SUM(size_bytes) AS total FROM files WHERE workspace_id = ? AND state IN ('quarantined','processing','ready')")
      .bind(quotaWsId)
      .first();
    assert.ok(Number(totalReservedRow.total) <= MAX_WORKSPACE_QUOTA_BYTES);

    // 8) Durable Replay-Safe Cleanup (> 24h stale quarantine, rejected, orphan ready; preserves attached ready!)
    const oldTs = now - 25 * 60 * 60 * 1000;
    const staleQId = randomUUID();
    const staleQKey = buildQuarantineObjectKey(wsId, staleQId);
    const orphanReadyId = randomUUID();
    const orphanReadyKey = `workspaces/${wsId}/items/${item.id}/${orphanReadyId}/image.webp`;
    await mediaBucket.put(staleQKey, new Uint8Array([1, 2, 3]));
    await mediaBucket.put(orphanReadyKey, new Uint8Array([4, 5, 6]));
    await db.batch([
      db
        .prepare(
          `INSERT INTO files (id, workspace_id, uploader_id, purpose, original_name, mime, size_bytes, source_sha256, object_key, state, created_at)
           VALUES (?, ?, ?, 'item_image', 'stale.jpg', 'image/jpeg', 100, 'pending', ?, 'quarantined', ?)`
        )
        .bind(staleQId, wsId, owner.userId, staleQKey, oldTs),
      db
        .prepare(
          `INSERT INTO files (id, workspace_id, uploader_id, purpose, original_name, mime, size_bytes, source_sha256, object_key, state, created_at, ready_at)
           VALUES (?, ?, ?, 'item_image', 'orphan.webp', 'image/webp', 100, 'orphanhash', ?, 'ready', ?, ?)`
        )
        .bind(orphanReadyId, wsId, owner.userId, orphanReadyKey, oldTs, oldTs),
      // Backdate the attached item image too to prove cleanup NEVER deletes referenced ready files
      db
        .prepare("UPDATE files SET created_at = ?, ready_at = ? WHERE id = ?")
        .bind(oldTs, oldTs, jpgInit.file.id),
    ]);

    const cleanRes1 = await fileCleanupRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/files/cleanup`, {
        method: "POST",
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(cleanRes1.status, 200);
    const clean1 = await cleanRes1.json();
    assert.ok(clean1.deletedIds.includes(staleQId));
    assert.ok(clean1.deletedIds.includes(orphanReadyId));
    assert.equal(clean1.deletedIds.includes(jpgInit.file.id), false, "Attached ready file must NEVER be cleaned");
    assert.equal(await mediaBucket.head(staleQKey), null);
    assert.equal(await mediaBucket.head(orphanReadyKey), null);
    assert.ok(await mediaBucket.head(readyR2Key), "Attached ready R2 object must remain intact");

    // Replay cleanup -> 0 deletions, active file untouched
    const clean2 = await reconcileWorkspaceFilesCleanup(ownerScope, { nowMs: now });
    assert.equal(clean2.deletedIds.length, 0);

    // Detach item from content
    const detachRes = await contentItemDetachRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${contentId}/items/${item.id}`, {
        method: "DELETE",
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId, itemId: item.id }) }
    );
    assert.equal(detachRes.status, 200);
    assert.equal((await detachRes.json()).items.length, 0);

    // Module disable check for items -> 404 MODULE_DISABLED (SEC21)
    const disableItemsRes = await settingsRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/settings`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { modules: { items: false } },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(disableItemsRes.status, 200);
    const itemsDisabledRes = await itemsRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsId}/items`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(itemsDisabledRes.status, 404);
    assert.equal((await itemsDisabledRes.json()).code, "MODULE_DISABLED");
  });

  it("5) U04 UI/Route/Dictionary/Shell/Quota/Search-KV-Flag Contracts", async () => {
    const repoRoot = process.cwd();

    // 1) 100% key parity between TH and EN dictionaries, 0 em dashes, 0 bilingual slash labels
    const thDict = JSON.parse(
      readFileSync(resolve(repoRoot, "src/messages/v1/th.json"), "utf8")
    );
    const enDict = JSON.parse(
      readFileSync(resolve(repoRoot, "src/messages/v1/en.json"), "utf8")
    );
    const collectKeys = (obj, prefix = "") => {
      const keys = [];
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === "object" && !Array.isArray(v)) {
          keys.push(...collectKeys(v, path));
        } else {
          keys.push(path);
          assert.equal(
            String(v).includes("—"),
            false,
            `Em dash forbidden in dictionary key ${path}`
          );
        }
      }
      return keys.sort();
    };
    const thKeys = collectKeys(thDict);
    const enKeys = collectKeys(enDict);
    assert.deepEqual(thKeys, enKeys, "TH and EN dictionaries must have 100% key parity");

    // 2) All U04 statuses map to canonical kinds and have localized labels in both TH & EN (T-020)
    for (const status of [...JOB_STATUSES, ...ITEM_STATUSES, ...REVIEW_DECISIONS]) {
      assert.ok(resolveCanonicalStatus(status), `Missing canonical status for ${status}`);
      assert.ok(thDict.status[status], `Missing TH status label for ${status}`);
      assert.ok(enDict.status[status], `Missing EN status label for ${status}`);
    }

    // 3) Shell, CommandPalette, Pages, and Drawers structural guards (T-018, T-019, 0 direct DB)
    const appShellSrc = readFileSync(
      resolve(repoRoot, "src/components/v1/shell/V1AppShell.tsx"),
      "utf8"
    );
    const cmdPaletteSrc = readFileSync(
      resolve(repoRoot, "src/components/v1/shell/CommandPalette.tsx"),
      "utf8"
    );
    const jobsPageSrc = readFileSync(
      resolve(repoRoot, "src/app/(v1)/[locale]/w/[workspaceId]/jobs/page.tsx"),
      "utf8"
    );
    const itemsPageSrc = readFileSync(
      resolve(repoRoot, "src/app/(v1)/[locale]/w/[workspaceId]/items/page.tsx"),
      "utf8"
    );
    const jobsClientSrc = readFileSync(
      resolve(repoRoot, "src/components/v1/jobs/JobsWorkspaceClient.tsx"),
      "utf8"
    );
    const itemsClientSrc = readFileSync(
      resolve(repoRoot, "src/components/v1/items/ItemsWorkspaceClient.tsx"),
      "utf8"
    );
    const contentDrawerSrc = readFileSync(
      resolve(repoRoot, "src/components/v1/planner/ContentDetailDrawer.tsx"),
      "utf8"
    );

    assert.match(appShellSrc, /section:\s*"jobs"/);
    assert.match(appShellSrc, /section:\s*"items"/);
    assert.match(appShellSrc, /flags\.jobs !== false/);
    assert.match(appShellSrc, /flags\.items !== false/);
    assert.match(cmdPaletteSrc, /section:\s*"jobs"/);
    assert.match(cmdPaletteSrc, /section:\s*"items"/);

    assert.match(jobsPageSrc, /kvFlagKey:\s*"jobs"/);
    assert.match(itemsPageSrc, /kvFlagKey:\s*"items"/);
    assert.doesNotMatch(jobsPageSrc, /bindings\.db|\.prepare\(/);
    assert.doesNotMatch(itemsPageSrc, /bindings\.db|\.prepare\(/);

    assert.match(jobsClientSrc, /V1DetailDrawer/);
    assert.match(jobsClientSrc, /isDirty=\{isDirty\}/);
    assert.match(itemsClientSrc, /V1DetailDrawer/);
    assert.match(itemsClientSrc, /isDirty=\{isDirty\}/);
    assert.match(contentDrawerSrc, /data-v1-content-reviews="true"/);
    assert.match(contentDrawerSrc, /data-v1-content-items="true"/);

    // 4) getWorkspaceStorageQuota & searchWorkspaceScoped respect KV flags fail-closed
    const owner = await signInWithOtp({
      email: "u04-ui-owner@example.com",
      name: "UI Owner",
      ip: "203.0.113.91",
    });
    const wsRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { kind: "team", name: "U04 UI Team" },
      })
    );
    const wsId = (await wsRes.json()).workspace.id;
    const ownerScope = await resolveScope(
      new Headers({ cookie: owner.cookie }),
      wsId
    );
    const initialQuota = await getWorkspaceStorageQuota(ownerScope);
    assert.equal(initialQuota.usedBytes, 0);
    assert.equal(initialQuota.limitBytes, MAX_WORKSPACE_QUOTA_BYTES);

    await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "Searchable KV Flag Job" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    await itemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/items`, {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Searchable KV Flag Item" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );

    const searchOn = await searchWorkspaceScoped(ownerScope, {
      query: "Searchable KV Flag",
    });
    assert.equal(searchOn.items.some((r) => r.section === "jobs"), true);
    assert.equal(searchOn.items.some((r) => r.section === "items"), true);

    await flagsKv.put(
      "flags:v1:global",
      JSON.stringify({ schemaVersion: 1, revision: 99, flags: { jobs: false, items: false } })
    );
    try {
      const searchOff = await searchWorkspaceScoped(ownerScope, {
        query: "Searchable KV Flag",
      });
      assert.equal(searchOff.items.some((r) => r.section === "jobs"), false);
      assert.equal(searchOff.items.some((r) => r.section === "items"), false);
    } finally {
      await flagsKv.delete("flags:v1:global");
    }
  });
});

describe("U04 QA Regression Suite — T-022 to T-026", () => {
  it("T-022: atomic D1 claim before R2 delete, 503 on transient R2 error with clean retry, and race protection (attach + manager demotion)", async () => {
    const owner = await signInWithOtp({
      email: "u04-t022-owner@example.test",
      name: "T022 Owner",
      ip: "203.0.113.231",
    });
    const manager = await signInWithOtp({
      email: "u04-t022-mgr@example.test",
      name: "T022 Manager",
      ip: "203.0.113.232",
    });
    const wsRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "T022 Cleanup Team" },
      })
    );
    assert.equal(wsRes.status, 201);
    const wsId = (await wsRes.json()).workspace.id;
    const now = Date.now();
    const oldTs = now - 25 * 60 * 60 * 1000;

    await db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, state, joined_at, created_at, updated_at, version)
         VALUES (?, ?, 'manager', 'active', ?, ?, ?, 1)`
      )
      .bind(wsId, manager.userId, now, now, now)
      .run();

    // (a) Transient R2 delete failure -> 503, row remains 'rejected' with deleted_at != null, R2 intact; retry -> 200 & 'deleted'
    const failFileId = randomUUID();
    const failR2Key = buildQuarantineObjectKey(wsId, failFileId);
    await mediaBucket.put(failR2Key, new Uint8Array([9, 8, 7, 6]));
    await db
      .prepare(
        `INSERT INTO files (id, workspace_id, uploader_id, purpose, original_name, mime, size_bytes, source_sha256, object_key, state, created_at)
         VALUES (?, ?, ?, 'item_image', 'transient-fail.jpg', 'image/jpeg', 64, 'pending', ?, 'quarantined', ?)`
      )
      .bind(failFileId, wsId, owner.userId, failR2Key, oldTs)
      .run();

    const prevBucket = globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET;
    globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET = new Proxy(mediaBucket, {
      get(target, prop) {
        if (prop === "delete") {
          return async () => {
            throw new Error("Simulated transient R2 outage");
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    try {
      const failCleanupRes = await fileCleanupRoute.POST(
        makeRequest(`/api/v1/workspaces/${wsId}/files/cleanup`, {
          method: "POST",
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      );
      assert.equal(failCleanupRes.status, 503);
      assert.equal((await failCleanupRes.json()).code, "SERVICE_UNAVAILABLE");

      const rowAfterFail = await db
        .prepare("SELECT state, deleted_at FROM files WHERE workspace_id = ? AND id = ?")
        .bind(wsId, failFileId)
        .first();
      assert.equal(rowAfterFail.state, "rejected", "Failed R2 delete must leave state='rejected', never 'deleted'");
      assert.ok(rowAfterFail.deleted_at !== null, "Claimed row must record deleted_at lease timestamp");
      assert.ok(await mediaBucket.head(failR2Key), "R2 object must still exist after failed delete");
    } finally {
      globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET = prevBucket;
    }

    // Retry after R2 recovers -> 200, R2 deleted, D1 state='deleted'
    const retryCleanupRes = await fileCleanupRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/files/cleanup`, {
        method: "POST",
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(retryCleanupRes.status, 200);
    const retryBody = await retryCleanupRes.json();
    assert.ok(retryBody.deletedIds.includes(failFileId));
    assert.equal(await mediaBucket.head(failR2Key), null, "R2 object must be deleted after retry");
    const rowAfterRetry = await db
      .prepare("SELECT state, deleted_at FROM files WHERE workspace_id = ? AND id = ?")
      .bind(wsId, failFileId)
      .first();
    assert.equal(rowAfterRetry.state, "deleted");
    assert.ok(rowAfterRetry.deleted_at !== null);

    // (b1) Race: ready orphan file gets attached to an item between candidate SELECT and Phase A claim -> 0 changes, R2 untouched
    const itemRes = await itemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/items`, {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "Race Attach Item" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    const itemId = (await itemRes.json()).item.id;

    const raceReadyId = randomUUID();
    const raceReadyKey = `workspaces/${wsId}/items/${itemId}/${raceReadyId}/image.webp`;
    await mediaBucket.put(raceReadyKey, new Uint8Array([1, 2, 3, 4]));
    await db
      .prepare(
        `INSERT INTO files (id, workspace_id, uploader_id, purpose, original_name, mime, size_bytes, source_sha256, object_key, state, created_at, ready_at)
         VALUES (?, ?, ?, 'item_image', 'race-ready.webp', 'image/webp', 128, 'racehash', ?, 'ready', ?, ?)`
      )
      .bind(raceReadyId, wsId, owner.userId, raceReadyKey, oldTs, oldTs)
      .run();

    const r2DeletesOnAttachRace = [];
    let attachRaceInjected = false;
    const attachRaceDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql) => {
            const stmt = target.prepare(sql);
            if (typeof sql === "string" && sql.includes("UPDATE files") && sql.includes("SET state = 'rejected'")) {
              return new Proxy(stmt, {
                get(sTarget, sProp) {
                  if (sProp === "bind") {
                    return (...args) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp) {
                          if (bProp === "run") {
                            return async () => {
                              if (!attachRaceInjected) {
                                attachRaceInjected = true;
                                await target
                                  .prepare("UPDATE items SET image_file_id = ? WHERE workspace_id = ? AND id = ?")
                                  .bind(raceReadyId, wsId, itemId)
                                  .run();
                              }
                              return bTarget.run();
                            };
                          }
                          const bv = bTarget[bProp];
                          return typeof bv === "function" ? bv.bind(bTarget) : bv;
                        },
                      });
                    };
                  }
                  const sv = sTarget[sProp];
                  return typeof sv === "function" ? sv.bind(sTarget) : sv;
                },
              });
            }
            return stmt;
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const spyBucketAttach = new Proxy(mediaBucket, {
      get(target, prop) {
        if (prop === "delete") {
          return async (k) => {
            r2DeletesOnAttachRace.push(k);
            return target.delete(k);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const prevDbAttach = globalThis[CF_CONTEXT_SYMBOL].env.DB;
    const prevBucketAttach = globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET;
    globalThis[CF_CONTEXT_SYMBOL].env.DB = attachRaceDb;
    globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET = spyBucketAttach;
    let attachRaceResult;
    try {
      const ownerScopeAttach = await resolveScope(new Headers({ cookie: owner.cookie }), wsId);
      attachRaceResult = await reconcileWorkspaceFilesCleanup(ownerScopeAttach, { nowMs: now });
    } finally {
      globalThis[CF_CONTEXT_SYMBOL].env.DB = prevDbAttach;
      globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET = prevBucketAttach;
    }
    assert.equal(attachRaceInjected, true);
    assert.equal(attachRaceResult.deletedIds.includes(raceReadyId), false);
    assert.equal(r2DeletesOnAttachRace.includes(raceReadyKey), false, "Must NEVER touch R2 when Phase A claim gets 0 changes");
    assert.ok(await mediaBucket.head(raceReadyKey), "Newly attached R2 object must remain intact");
    const raceReadyRow = await db
      .prepare("SELECT state, deleted_at FROM files WHERE id = ?")
      .bind(raceReadyId)
      .first();
    assert.equal(raceReadyRow.state, "ready");
    assert.equal(raceReadyRow.deleted_at, null);

    // (b2) Race: manager is demoted to secretary before Phase A claim -> 0 changes, R2 untouched
    const raceDemoteId = randomUUID();
    const raceDemoteKey = buildQuarantineObjectKey(wsId, raceDemoteId);
    await mediaBucket.put(raceDemoteKey, new Uint8Array([5, 5, 5]));
    await db
      .prepare(
        `INSERT INTO files (id, workspace_id, uploader_id, purpose, original_name, mime, size_bytes, source_sha256, object_key, state, created_at)
         VALUES (?, ?, ?, 'item_image', 'race-demote.jpg', 'image/jpeg', 64, 'pending', ?, 'quarantined', ?)`
      )
      .bind(raceDemoteId, wsId, owner.userId, raceDemoteKey, oldTs)
      .run();

    const r2DeletesOnDemoteRace = [];
    let demoteInjected = false;
    const demoteRaceDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql) => {
            const stmt = target.prepare(sql);
            if (typeof sql === "string" && sql.includes("UPDATE files") && sql.includes("SET state = 'rejected'")) {
              return new Proxy(stmt, {
                get(sTarget, sProp) {
                  if (sProp === "bind") {
                    return (...args) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp) {
                          if (bProp === "run") {
                            return async () => {
                              if (!demoteInjected) {
                                demoteInjected = true;
                                await target
                                  .prepare("UPDATE workspace_members SET role = 'secretary' WHERE workspace_id = ? AND user_id = ?")
                                  .bind(wsId, manager.userId)
                                  .run();
                              }
                              return bTarget.run();
                            };
                          }
                          const bv = bTarget[bProp];
                          return typeof bv === "function" ? bv.bind(bTarget) : bv;
                        },
                      });
                    };
                  }
                  const sv = sTarget[sProp];
                  return typeof sv === "function" ? sv.bind(sTarget) : sv;
                },
              });
            }
            return stmt;
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const spyBucketDemote = new Proxy(mediaBucket, {
      get(target, prop) {
        if (prop === "delete") {
          return async (k) => {
            r2DeletesOnDemoteRace.push(k);
            return target.delete(k);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const prevDbDemote = globalThis[CF_CONTEXT_SYMBOL].env.DB;
    const prevBucketDemote = globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET;
    globalThis[CF_CONTEXT_SYMBOL].env.DB = demoteRaceDb;
    globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET = spyBucketDemote;
    let demoteRaceResult;
    try {
      const mgrScope = await resolveScope(new Headers({ cookie: manager.cookie }), wsId);
      demoteRaceResult = await reconcileWorkspaceFilesCleanup(mgrScope, { nowMs: now });
    } finally {
      globalThis[CF_CONTEXT_SYMBOL].env.DB = prevDbDemote;
      globalThis[CF_CONTEXT_SYMBOL].env.MEDIA_BUCKET = prevBucketDemote;
    }
    assert.equal(demoteInjected, true);
    assert.equal(demoteRaceResult.deletedIds.length, 0);
    assert.equal(r2DeletesOnDemoteRace.length, 0, "Demoted manager must NEVER touch R2");
    assert.ok(await mediaBucket.head(raceDemoteKey), "R2 object must stay intact after demotion race");
    const demoteRow = await db
      .prepare("SELECT state, deleted_at FROM files WHERE id = ?")
      .bind(raceDemoteId)
      .first();
    assert.equal(demoteRow.state, "quarantined");
    assert.equal(demoteRow.deleted_at, null);
  });

  it("T-023: Secretary sees budgetSatang/privateNotes & drafts new/needs_info, denied decide/assign/fee/review (403); KOL/Viewer masked", async () => {
    const owner = await signInWithOtp({
      email: "u04-t023-owner@example.test",
      name: "T023 Owner",
      ip: "203.0.113.233",
    });
    const secretary = await signInWithOtp({
      email: "u04-t023-sec@example.test",
      name: "T023 Secretary",
      ip: "203.0.113.234",
    });
    const kol = await signInWithOtp({
      email: "u04-t023-kol@example.test",
      name: "T023 KOL",
      ip: "203.0.113.235",
    });
    const viewer = await signInWithOtp({
      email: "u04-t023-viewer@example.test",
      name: "T023 Viewer",
      ip: "203.0.113.236",
    });

    const wsRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "T023 Matrix Team" },
      })
    );
    const wsId = (await wsRes.json()).workspace.id;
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
        .bind(wsId, u.userId, r, now, now, now)
        .run();
    }

    const secretNote = "SEC_ONLY_MARGIN_TOKEN_T023_7741";
    // Secretary drafts job in 'new' with budgetSatang & privateNotes
    const secCreate = await jobsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          title: "T023 Agency Campaign",
          budgetSatang: 550000,
          privateNotes: secretNote,
          status: "new",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(secCreate.status, 201);
    const job = (await secCreate.json()).job;
    assert.equal(job.budgetSatang, 550000);
    assert.equal(job.privateNotes, secretNote);

    // Secretary reads list & detail and sees budgetSatang & privateNotes
    const secList = await (
      await jobsRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs?q=${secretNote}`, {
          cookie: secretary.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      )
    ).json();
    assert.equal(secList.items.length, 1);
    assert.equal(secList.items[0].budgetSatang, 550000);
    assert.equal(secList.items[0].privateNotes, secretNote);

    // Secretary moves new -> needs_info (200), but cannot accept/decline (403)
    const secNeedsInfo = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: { expectedVersion: 1, status: "needs_info" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
    );
    assert.equal(secNeedsInfo.status, 200);

    for (const forbiddenStatus of ["accepted", "declined"]) {
      const denied = await jobDetailRoute.PATCH(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}`, {
          method: "PATCH",
          cookie: secretary.cookie,
          json: { expectedVersion: 2, status: forbiddenStatus },
        }),
        { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
      );
      assert.equal(denied.status, 403, `Secretary must get 403 for ${forbiddenStatus}`);
    }

    // Owner accepts job & assigns KOL; Secretary gets 403 on assign/fee and on completed/cancelled
    const ownerAccept = await jobDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: { expectedVersion: 2, status: "accepted" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
    );
    assert.equal(ownerAccept.status, 200);

    const secAssignDenied = await jobAssignRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}/assignments`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { assigneeUserId: kol.userId, feeSatang: 120000 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
    );
    assert.equal(secAssignDenied.status, 403);

    for (const payload of [
      { expectedVersion: 3, status: "completed" },
      { expectedVersion: 3, status: "cancelled", cancelReason: "no" },
    ]) {
      const denied = await jobDetailRoute.PATCH(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}`, {
          method: "PATCH",
          cookie: secretary.cookie,
          json: payload,
        }),
        { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
      );
      assert.equal(denied.status, 403);
    }

    await jobAssignRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}/assignments`, {
        method: "POST",
        cookie: owner.cookie,
        json: { assigneeUserId: kol.userId, feeSatang: 120000 },
      }),
      { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
    );

    // Secretary sees team assignment fee read-only in detail
    const secDetail = await (
      await jobDetailRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}`, {
          cookie: secretary.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
      )
    ).json();
    assert.equal(secDetail.job.budgetSatang, 550000);
    assert.equal(secDetail.job.privateNotes, secretNote);
    assert.equal(secDetail.assignments[0].feeSatang, 120000);

    // Secretary gets 403 on review decision
    const contentRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "T023 Clip", jobId: job.id, assignedTo: kol.userId, status: "editing" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    const contentId = (await contentRes.json()).item.id;
    const subRes = await contentSubmissionsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${contentId}/submissions`, {
        method: "POST",
        cookie: kol.cookie,
        json: { url: "https://example.com/t023-rev1" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId }) }
    );
    const subId = (await subRes.json()).submission.id;
    const secReviewDenied = await contentReviewsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/content/${contentId}/reviews`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { submissionId: subId, decision: "approved" },
      }),
      { params: Promise.resolve({ workspaceId: wsId, contentId }) }
    );
    assert.equal(secReviewDenied.status, 403);

    // KOL & Viewer cannot see or search budgetSatang / privateNotes
    for (const restricted of [kol, viewer]) {
      const d = await (
        await jobDetailRoute.GET(
          makeRequest(`/api/v1/workspaces/${wsId}/jobs/${job.id}`, {
            cookie: restricted.cookie,
          }),
          { params: Promise.resolve({ workspaceId: wsId, jobId: job.id }) }
        )
      ).json();
      assert.equal("budgetSatang" in d.job, false);
      assert.equal("privateNotes" in d.job, false);

      const qJobs = await (
        await jobsRoute.GET(
          makeRequest(`/api/v1/workspaces/${wsId}/jobs?q=${secretNote}`, {
            cookie: restricted.cookie,
          }),
          { params: Promise.resolve({ workspaceId: wsId }) }
        )
      ).json();
      assert.equal(qJobs.items.length, 0);

      const qGlobal = await (
        await searchRoute.GET(
          makeRequest(`/api/v1/workspaces/${wsId}/search?q=${secretNote}`, {
            cookie: restricted.cookie,
          }),
          { params: Promise.resolve({ workspaceId: wsId }) }
        )
      ).json();
      assert.equal(qGlobal.items.length, 0);
    }

    // UI contract: Secretary sees budget & privateNotes, cannot decide or assign
    const jobsClientSrc = readFileSync(
      resolve(process.cwd(), "src/components/v1/jobs/JobsWorkspaceClient.tsx"),
      "utf8"
    );
    assert.match(jobsClientSrc, /const canSeeBudgetAndPrivate = isOwnerOrManager \|\| isSecretary;/);
    assert.match(jobsClientSrc, /const canDecideOrAssign = isOwnerOrManager;/);
  });

  it("T-024 & T-026: CommandPalette never renders cached search results before live /search; mobile defaults to card view with >=44x44 targets", () => {
    const cmdPaletteSrc = readFileSync(
      resolve(process.cwd(), "src/components/v1/shell/CommandPalette.tsx"),
      "utf8"
    );
    assert.equal(
      cmdPaletteSrc.includes("readSearchCache"),
      false,
      "CommandPalette must never read optimistic cached search results (T-024)"
    );
    assert.match(cmdPaletteSrc, /setResults\(\[\]\)/);
    assert.match(cmdPaletteSrc, /clearWorkspaceClientState/);
    assert.match(cmdPaletteSrc, /AbortController/);

    for (const relPath of [
      "src/components/v1/jobs/JobsWorkspaceClient.tsx",
      "src/components/v1/items/ItemsWorkspaceClient.tsx",
    ]) {
      const src = readFileSync(resolve(process.cwd(), relPath), "utf8");
      assert.match(
        src,
        /!urlParams\.has\("view"\)\s*&&\s*window\.innerWidth\s*<\s*768/,
        `${relPath} must default to card view on mobile when ?view= is omitted`
      );
      assert.match(
        src,
        /min-h-\[44px\]\s+min-w-\[44px\]\s+items-center\s+justify-center/,
        `${relPath} must enforce >=44x44px touch targets`
      );
    }
  });

  it("T-025: item_image download-url and upload-url return 404 MODULE_DISABLED when D1 workspace_modules.items = 0 even if KV items = true", async () => {
    const owner = await signInWithOtp({
      email: "u04-t025-owner@example.test",
      name: "T025 Owner",
      ip: "203.0.113.237",
    });
    const wsRes = await workspacesRoute.POST(
      makeRequest("/api/v1/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "T025 Items Toggle Team" },
      })
    );
    const wsId = (await wsRes.json()).workspace.id;

    const itemRes = await itemsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsId}/items`, {
        method: "POST",
        cookie: owner.cookie,
        json: { name: "T025 Toggle Item" },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    );
    assert.equal(itemRes.status, 201);
    const itemId = (await itemRes.json()).item.id;

    const pngBytes = makeRealPng(40, 40);
    const { initBody, finRes } = await uploadAndFinalizeViaRoutes({
      workspaceId: wsId,
      cookie: owner.cookie,
      purpose: "item_image",
      targetId: itemId,
      originalName: "t025.png",
      declaredMime: "image/png",
      bytes: pngBytes,
      attachToTarget: true,
    });
    assert.equal(finRes.status, 200);

    // Explicitly set KV items=true & uploads=true, while disabling D1 workspace_modules.items=0
    await flagsKv.put(
      `flags:v1:workspace:${wsId}`,
      JSON.stringify({ schemaVersion: 1, revision: 1, flags: { items: true, uploads: true } })
    );
    try {
      const disableRes = await settingsRoute.PATCH(
        makeRequest(`/api/v1/workspaces/${wsId}/settings`, {
          method: "PATCH",
          cookie: owner.cookie,
          json: { modules: { items: false } },
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      );
      assert.equal(disableRes.status, 200);

      const dlDisabled = await fileDownloadUrlRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/files/${initBody.file.id}/download-url`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, fileId: initBody.file.id }) }
      );
      assert.equal(dlDisabled.status, 404);
      assert.equal((await dlDisabled.json()).code, "MODULE_DISABLED");

      const uploadDisabled = await fileUploadUrlRoute.POST(
        makeRequest(`/api/v1/workspaces/${wsId}/files/upload-url`, {
          method: "POST",
          cookie: owner.cookie,
          json: {
            purpose: "item_image",
            targetId: itemId,
            originalName: "blocked.png",
            sizeBytes: 128,
          },
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      );
      assert.equal(uploadDisabled.status, 404);
      assert.equal((await uploadDisabled.json()).code, "MODULE_DISABLED");

      // Re-enable D1 items=true -> download-url succeeds again (200)
      const reEnableRes = await settingsRoute.PATCH(
        makeRequest(`/api/v1/workspaces/${wsId}/settings`, {
          method: "PATCH",
          cookie: owner.cookie,
          json: { modules: { items: true } },
        }),
        { params: Promise.resolve({ workspaceId: wsId }) }
      );
      assert.equal(reEnableRes.status, 200);

      const dlRestored = await fileDownloadUrlRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsId}/files/${initBody.file.id}/download-url`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsId, fileId: initBody.file.id }) }
      );
      assert.equal(dlRestored.status, 200);
    } finally {
      await flagsKv.delete(`flags:v1:workspace:${wsId}`);
    }
  });
});
