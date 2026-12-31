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
import * as billingClientDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/clients/[clientId]/route";
import * as billingClientsRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/clients/route";
import * as billingDocAcceptRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/documents/[documentId]/accept/route";
import * as billingDocCreateReceivablesRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/documents/[documentId]/create-receivables/route";
import * as billingDocIssueRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/documents/[documentId]/issue/route";
import * as billingDocDetailRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/documents/[documentId]/route";
import * as billingDocVoidRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/documents/[documentId]/void/route";
import * as billingDocsRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/documents/route";
import * as billingFileFinalizeRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/files/[fileId]/finalize/route";
import * as billingFileDownloadRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/files/[fileId]/route";
import * as billingFileUploadTokenRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/files/upload/[token]/route";
import * as billingFileUploadUrlRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/files/upload-url/route";
import * as billingInstIssueRcRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/installments/[installmentId]/issue-rc/route";
import * as billingInstMatchPaymentRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/installments/[installmentId]/match-payment/route";
import * as billingInstPromptPayQrRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/installments/[installmentId]/promptpay-qr/route";
import * as billingInstWhtCertRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/installments/[installmentId]/wht-cert/route";
import * as billingProfileRoute from "@/app/api/v1/workspaces/[workspaceId]/billing/profile/route";
import * as contentRoute from "@/app/api/v1/workspaces/[workspaceId]/content/route";
import * as financeReceiptsRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/[financeId]/receipts/route";
import * as financesRoute from "@/app/api/v1/workspaces/[workspaceId]/finances/route";
import * as workspacesRoute from "@/app/api/v1/workspaces/route";

import { MOCK_TURNSTILE_VALID_PREFIX } from "@/lib/v1/auth/turnstile";
import {
  computeDocumentTotals,
  computeLineTotalSatang,
  computeReverseNetAfterWht,
  formatSatangDecimal,
  roundHalfUp,
  splitTotalsByShareBps,
} from "@/lib/v1/billing/money-tax";
import {
  buildPromptPayPayload,
  computeCrc16Ccitt,
  encodeQrMatrix,
  generatePromptPayQr,
  renderQrSvg,
} from "@/lib/v1/billing/promptpay-qr";
import { readLocalMockEmailsForRecipient } from "@/lib/v1/email/index";

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
const BASE_URL = "http://127.0.0.1:8787";

let persistRoot;
let proxy;
let db;
let otpIpCounter = 90;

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

function makeTestJpeg(seed = 7) {
  const w = 32;
  const h = 32;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      rgba[idx] = (x * 7 + seed * 19) & 0xff;
      rgba[idx + 1] = (y * 5 + seed * 11) & 0xff;
      rgba[idx + 2] = (seed * 41) & 0xff;
      rgba[idx + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data: rgba, width: w, height: h }, 75).data);
}

function makeMinimalValidPdf(label = "50 Tawi") {
  const body = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>
endobj
% ${label}
xref
0 4
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
trailer
<< /Size 4 /Root 1 0 R >>
startxref
190
%%EOF
`;
  return Buffer.from(body, "utf8");
}

async function uploadAndFinalizeBillingFile({
  cookie,
  workspaceId,
  purpose,
  originalName,
  declaredMime,
  bytes,
}) {
  const initRes = await billingFileUploadUrlRoute.POST(
    makeRequest(`/api/v1/workspaces/${workspaceId}/billing/files/upload-url`, {
      method: "POST",
      cookie,
      json: {
        purpose,
        originalName,
        declaredMime,
        sizeBytes: bytes.byteLength,
      },
    }),
    { params: Promise.resolve({ workspaceId }) }
  );
  assert.equal(initRes.status, 201);
  const initBody = await initRes.json();
  const marker = `/api/v1/workspaces/${workspaceId}/billing/files/upload/`;
  assert.ok(initBody.uploadUrl.includes(marker));
  const token = initBody.uploadUrl.split(marker)[1];

  const putRes = await billingFileUploadTokenRoute.PUT(
    new Request(`${BASE_URL}${marker}${token}`, {
      method: "PUT",
      headers: { "content-type": declaredMime },
      body: bytes,
    }),
    { params: Promise.resolve({ workspaceId, token }) }
  );
  assert.equal(putRes.status, 200);

  const finRes = await billingFileFinalizeRoute.POST(
    makeRequest(
      `/api/v1/workspaces/${workspaceId}/billing/files/${initBody.file.id}/finalize`,
      {
        method: "POST",
        cookie,
      }
    ),
    { params: Promise.resolve({ workspaceId, fileId: initBody.file.id }) }
  );
  assert.equal(finRes.status, 200);
  const finBody = await finRes.json();
  assert.equal(finBody.file.state, "ready");
  return finBody.file;
}

before(async () => {
  persistRoot = mkdtempSync(join(tmpdir(), "cp-v1-qt-rc-1a-"));
  const migrate = spawnSync(
    "./node_modules/.bin/wrangler",
    [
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
      timeout: 120000,
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true", CI: "true" },
    }
  );
  assert.equal(
    migrate.status,
    0,
    `D1 migrate failed:\n${migrate.stdout}\n${migrate.stderr}`
  );

  proxy = await getPlatformProxy({
    configPath: "./wrangler.jsonc",
    persist: { path: join(persistRoot, "v3") },
  });
  db = proxy.env.DB;
  globalThis[CF_CONTEXT_SYMBOL] = {
    env: {
      DB: db,
      FLAGS_KV: proxy.env.FLAGS_KV,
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
  if (proxy) {
    await proxy.dispose();
  }
  delete globalThis[CF_CONTEXT_SYMBOL];
  if (persistRoot) {
    rmSync(persistRoot, { recursive: true, force: true });
  }
});

// =============================================================================
// 1. Pure Engine Tests: Integer Satang Money & Thai Tax Calculations
// =============================================================================

describe("QT/RC Phase 1A: Money & Thai Tax Engine", () => {
  it("computes 10,000 + 7% VAT - 3% WHT = 10,400 exactly with zero floats", () => {
    const res = computeDocumentTotals({
      items: [
        {
          qtyX1000: 1000,
          unitPriceSatang: 1_000_000, // 10,000.00 THB
          discountSatang: 0,
          whtApplicable: true,
        },
      ],
      vatMode: "exclusive",
      vatBps: 700,
      pricingMode: "gross",
      whtBps: 300,
    });

    assert.equal(res.subtotalSatang, 1_000_000);
    assert.equal(res.taxableBaseSatang, 1_000_000);
    assert.equal(res.vatSatang, 70_000);
    assert.equal(res.grossTotalSatang, 1_070_000);
    assert.equal(res.whtSatang, 30_000);
    assert.equal(res.netPayableSatang, 1_040_000);
    assert.equal(formatSatangDecimal(res.netPayableSatang), "10400.00");
  });

  it("computes reverse net-after-WHT (9,700 -> 10,000) and surfaces roundingDeltaSatang", () => {
    // Worked example 2: 9,700.00 net at 3% WHT -> 10,000.00 base, 300.00 WHT, delta 0
    const rev = computeReverseNetAfterWht({
      targetNetSatang: 970_000,
      whtBps: 300,
    });
    assert.equal(rev.baseSatang, 1_000_000);
    assert.equal(rev.whtSatang, 30_000);
    assert.equal(rev.verifiedNetSatang, 970_000);
    assert.equal(rev.roundingDeltaSatang, 0);

    // Document-level reverse check for net_after_wht with vatMode = none
    const docRev = computeDocumentTotals({
      items: [
        {
          qtyX1000: 1000,
          unitPriceSatang: 970_000,
          whtApplicable: true,
        },
      ],
      vatMode: "none",
      pricingMode: "net_after_wht",
      whtBps: 300,
    });
    assert.equal(docRev.taxableBaseSatang, 1_000_000);
    assert.equal(docRev.whtSatang, 30_000);
    assert.equal(docRev.netPayableSatang, 970_000);
    assert.equal(docRev.verifiedNetSatang, 970_000);
    assert.equal(docRev.roundingDeltaSatang, 0);

    // Case where separate VAT + WHT rounding yields non-zero roundingDeltaSatang (+1 satang)
    const docInclusiveRev = computeDocumentTotals({
      items: [
        {
          qtyX1000: 1000,
          unitPriceSatang: 11, // 0.11 THB
          whtApplicable: true,
        },
      ],
      vatMode: "inclusive",
      vatBps: 700,
      pricingMode: "net_after_wht",
      whtBps: 300,
    });
    assert.equal(docInclusiveRev.verifiedNetSatang, 12);
    assert.equal(docInclusiveRev.roundingDeltaSatang, 1);

    // Configurable WHT bps across 0..1500 (not hardcoded to 3%/5%)
    for (const bps of [0, 100, 200, 300, 500, 1000, 1500]) {
      const probe = computeReverseNetAfterWht({
        targetNetSatang: 123_456,
        whtBps: bps,
      });
      assert.equal(probe.verifiedNetSatang, probe.baseSatang - probe.whtSatang);
      assert.equal(probe.roundingDeltaSatang, probe.verifiedNetSatang - 123_456);
      assert.ok(Math.abs(probe.roundingDeltaSatang) <= 1);
    }
  });

  it("handles all 5 Thai VAT modes, fractional qty_x1000, mixed WHT lines, and installment splits", () => {
    // Fractional qty_x1000: 1.5 * 100.00 THB - 10.00 discount = 140.00 THB
    const line = computeLineTotalSatang({
      qtyX1000: 1500,
      unitPriceSatang: 10_000,
      discountSatang: 1_000,
    });
    assert.equal(line.grossLineSatang, 15_000);
    assert.equal(line.lineTotalSatang, 14_000);

    // roundHalfUp check
    assert.equal(roundHalfUp(5n, 2n), 3n);
    assert.equal(roundHalfUp(4n, 2n), 2n);

    // VAT modes: none, exempt, zero_rated -> 0 VAT
    for (const mode of ["none", "exempt", "zero_rated"]) {
      const t = computeDocumentTotals({
        items: [{ qtyX1000: 1000, unitPriceSatang: 100_000, whtApplicable: true }],
        vatMode: mode,
        vatBps: 700,
        whtBps: 200,
      });
      assert.equal(t.vatSatang, 0, `VAT must be 0 for mode ${mode}`);
      assert.equal(t.effectiveVatBps, 0);
      assert.equal(t.grossTotalSatang, 100_000);
      assert.equal(t.whtSatang, 2_000);
      assert.equal(t.netPayableSatang, 98_000);
    }

    // VAT inclusive: 10,700.00 inclusive of 7% VAT -> 10,000.00 base, 700.00 VAT, 3% WHT = 300.00, net = 10,400.00
    const inc = computeDocumentTotals({
      items: [{ qtyX1000: 1000, unitPriceSatang: 1_070_000, whtApplicable: true }],
      vatMode: "inclusive",
      vatBps: 700,
      whtBps: 300,
    });
    assert.equal(inc.taxableBaseSatang, 1_000_000);
    assert.equal(inc.vatSatang, 70_000);
    assert.equal(inc.grossTotalSatang, 1_070_000);
    assert.equal(inc.whtSatang, 30_000);
    assert.equal(inc.netPayableSatang, 1_040_000);

    // Mixed WHT-applicable and non-WHT-applicable lines
    const mixed = computeDocumentTotals({
      items: [
        { qtyX1000: 1000, unitPriceSatang: 1_000_000, whtApplicable: true }, // service
        { qtyX1000: 1000, unitPriceSatang: 200_000, whtApplicable: false }, // reimbursement
      ],
      vatMode: "exclusive",
      vatBps: 700,
      whtBps: 500,
    });
    assert.equal(mixed.taxableBaseSatang, 1_200_000);
    assert.equal(mixed.vatSatang, 84_000);
    assert.equal(mixed.grossTotalSatang, 1_284_000);
    assert.equal(mixed.whtBaseSatang, 1_000_000);
    assert.equal(mixed.whtSatang, 50_000);
    assert.equal(mixed.netPayableSatang, 1_234_000);

    // 3-way uneven split reconciles to the exact satang
    const splits = splitTotalsByShareBps(mixed, [
      { label: "งวด 1", dueDate: "2026-12-30", shareBps: 3333 },
      { label: "งวด 2", dueDate: "2027-01-15", shareBps: 3333 },
      { label: "งวด 3", dueDate: "2027-01-30", shareBps: 3334 },
    ]);
    assert.equal(
      splits.reduce((s, x) => s + x.baseAmountSatang, 0),
      mixed.taxableBaseSatang
    );
    assert.equal(
      splits.reduce((s, x) => s + x.vatSatang, 0),
      mixed.vatSatang
    );
    assert.equal(
      splits.reduce((s, x) => s + x.whtSatang, 0),
      mixed.whtSatang
    );
    assert.equal(
      splits.reduce((s, x) => s + x.netTransferSatang, 0),
      mixed.netPayableSatang
    );
  });
});

// =============================================================================
// 2. Pure Engine Tests: PromptPay EMVCo Payload, CRC16-CCITT & QR Matrix/SVG
// =============================================================================

describe("QT/RC Phase 1A: PromptPay EMVCo QR Engine", () => {
  it("computes standard CRC16-CCITT (FALSE) and valid EMVCo payloads for mobile, 13-digit, and e-wallet", () => {
    // Standard CRC16-CCITT-FALSE check value
    assert.equal(computeCrc16Ccitt("123456789"), "29B1");

    // 1) Mobile number (081-234-5678 -> 0066812345678, sub-tag 01)
    const mobilePayload = buildPromptPayPayload({
      proxyType: "mobile",
      proxyValue: "081-234-5678",
      amountSatang: 1_040_000,
    });
    assert.ok(mobilePayload.startsWith("000201010212"));
    assert.ok(
      mobilePayload.includes("29370016A00000067701011101130066812345678")
    );
    assert.ok(mobilePayload.includes("5303764"));
    assert.ok(mobilePayload.includes("540810400.00"));
    assert.ok(mobilePayload.includes("5802TH6304"));
    const bodyWithoutCrc = mobilePayload.slice(0, -4);
    const crc = mobilePayload.slice(-4);
    assert.match(crc, /^[0-9A-F]{4}$/);
    assert.equal(crc, computeCrc16Ccitt(bodyWithoutCrc));

    // 2) 13-digit National/Tax ID (sub-tag 02)
    const taxIdPayload = buildPromptPayPayload({
      proxyType: "tax_id",
      proxyValue: "0105560123456",
      amountSatang: 520_000,
    });
    assert.ok(
      taxIdPayload.includes("29370016A00000067701011102130105560123456")
    );
    assert.equal(
      taxIdPayload.slice(-4),
      computeCrc16Ccitt(taxIdPayload.slice(0, -4))
    );

    // 3) 15-digit e-Wallet ID (sub-tag 03)
    const ewalletPayload = buildPromptPayPayload({
      proxyType: "ewallet",
      proxyValue: "140000123456789",
      amountSatang: 150_050,
    });
    assert.ok(
      ewalletPayload.includes("29390016A0000006770101110315140000123456789")
    );
    assert.ok(ewalletPayload.includes("54071500.50"));
    assert.equal(
      ewalletPayload.slice(-4),
      computeCrc16Ccitt(ewalletPayload.slice(0, -4))
    );
  });

  it("generates a structurally valid ISO/IEC 18004 ECC-M QR matrix and inline SVG", () => {
    const generated = generatePromptPayQr({
      proxyType: "mobile",
      proxyValue: "0812345678",
      amountSatang: 1_040_000,
    });

    assert.equal(generated.eccLevel, "M");
    assert.equal(generated.amountBaht, "10400.00");
    assert.equal(generated.maskedProxy, "081-XXX-5678");
    assert.ok(generated.qrVersion >= 4 && generated.qrVersion <= 6);

    const matrix = encodeQrMatrix(generated.payload);
    const { size, modules } = matrix;
    assert.equal(size, 4 * matrix.version + 17);

    // Verify 3 finder patterns (outer 7x7 ring dark, inner 3x3 dark)
    for (const [top, left] of [
      [0, 0],
      [0, size - 7],
      [size - 7, 0],
    ]) {
      assert.equal(modules[(top + 3) * size + (left + 3)], 1);
      assert.equal(modules[top * size + left], 1);
      assert.equal(modules[(top + 1) * size + (left + 1)], 0);
    }

    // Verify fixed dark module at (size - 8, 8)
    assert.equal(modules[(size - 8) * size + 8], 1);

    // Verify timing patterns alternate on row 6 and col 6
    for (let i = 8; i < size - 8; i += 1) {
      assert.equal(modules[6 * size + i], i % 2 === 0 ? 1 : 0);
      assert.equal(modules[i * size + 6], i % 2 === 0 ? 1 : 0);
    }

    // Verify BCH(15,5) format info on BOTH copies matches ECC-M (00) + maskPattern
    const tlCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    let tlFormat = 0;
    for (const [r, c] of tlCoords) {
      tlFormat = (tlFormat << 1) | modules[r * size + c];
    }
    let splitFormat = 0;
    for (let i = 0; i < 7; i += 1) {
      splitFormat = (splitFormat << 1) | modules[(size - 1 - i) * size + 8];
    }
    for (let i = 7; i < 15; i += 1) {
      splitFormat = (splitFormat << 1) | modules[8 * size + (size - 15 + i)];
    }
    assert.equal(tlFormat, splitFormat, "Both format info copies must be identical");
    const unmasked = tlFormat ^ 0x5412;
    // Check BCH syndrome mod 0x537 == 0
    let rem = unmasked;
    for (let i = 14; i >= 10; i -= 1) {
      if ((rem >>> i) & 1) {
        rem ^= 0x537 << (i - 10);
      }
    }
    assert.equal(rem, 0, "Format info BCH syndrome must be 0");
    assert.equal(unmasked >>> 13, 0b00, "ECC level bits must be M (00)");
    assert.equal((unmasked >>> 10) & 0b111, matrix.maskPattern);

    // Verify inline SVG output
    const svg = renderQrSvg(matrix);
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(svg.endsWith("</svg>"));
    assert.ok(svg.includes(`viewBox="0 0 ${size + 8} ${size + 8}"`));
    assert.ok(svg.includes('fill="#FFFFFF"'));
    assert.ok(svg.includes('fill="#000000"'));
  });
});

// =============================================================================
// 3. End-to-End D1 + REST API Integration Tests (Lifecycle, Idempotency, RBAC)
// =============================================================================

describe("QT/RC Phase 1A: Scoped DAL, RBAC, Lifecycle & Accounting Rules", () => {
  it("enforces RBAC, cross-workspace 404, atomic running numbers, immutability, void without reuse, idempotency, partial payments, RC gating, 50 Tawi, and PromptPay QR guards", async () => {
    const owner = await signInWithOtp({
      email: "owner-billing@example.test",
      name: "Owner Billing",
    });
    const manager = await signInWithOtp({
      email: "manager-billing@example.test",
      name: "Manager Billing",
    });
    const secretary = await signInWithOtp({
      email: "secretary-billing@example.test",
      name: "Secretary Billing",
    });
    const kol = await signInWithOtp({
      email: "kol-billing@example.test",
      name: "KOL Billing",
    });
    const viewer = await signInWithOtp({
      email: "viewer-billing@example.test",
      name: "Viewer Billing",
    });
    const outsider = await signInWithOtp({
      email: "outsider-billing@example.test",
      name: "Outsider Billing",
    });

    const wsA = await createTeamWorkspace(owner, "Studio Alpha Billing");
    const wsB = await createTeamWorkspace(outsider, "Studio Beta Billing");

    await addWorkspaceMember(wsA, manager.userId, "manager");
    await addWorkspaceMember(wsA, secretary.userId, "secretary");
    await addWorkspaceMember(wsA, kol.userId, "kol");
    await addWorkspaceMember(wsA, viewer.userId, "viewer");

    // -------------------------------------------------------------------------
    // A. Billing Profile RBAC (owner/manager write; secretary read-only; kol/viewer 403; outsider 404)
    // -------------------------------------------------------------------------
    const profilePayloadUnverified = {
      entityType: "juristic",
      legalName: "บริษัท ครีเอเตอร์ สตูดิโอ จำกัด",
      taxId13: "0105560123456",
      branchCode: "00000",
      addressText: "123 ถนนสุขุมวิท แขวงคลองเตย เขตคลองเตย กรุงเทพฯ 10110",
      phone: "02-123-4567",
      email: "billing@creatorstudio.test",
      vatStatus: "registered",
      defaultVatBps: 700,
      promptpayProxyType: "mobile",
      promptpayProxyValue: "081-234-5678",
      promptpayDisplayName: "บจก. ครีเอเตอร์ สตูดิโอ",
      promptpayVerified: false,
      bankName: "กสิกรไทย",
      bankAccountNo: "123-4-56789-0",
      bankAccountName: "บจก. ครีเอเตอร์ สตูดิโอ",
    };

    // KOL & Viewer -> 403 on GET & PUT profile
    for (const denied of [kol, viewer]) {
      const getRes = await billingProfileRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsA}/billing/profile`, {
          cookie: denied.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsA }) }
      );
      assert.equal(getRes.status, 403);

      const putRes = await billingProfileRoute.PUT(
        makeRequest(`/api/v1/workspaces/${wsA}/billing/profile`, {
          method: "PUT",
          cookie: denied.cookie,
          json: profilePayloadUnverified,
        }),
        { params: Promise.resolve({ workspaceId: wsA }) }
      );
      assert.equal(putRes.status, 403);
    }

    // Secretary -> 403 on PUT profile, 200 on GET profile
    const secPutRes = await billingProfileRoute.PUT(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/profile`, {
        method: "PUT",
        cookie: secretary.cookie,
        json: profilePayloadUnverified,
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(secPutRes.status, 403);

    const secGetEmpty = await billingProfileRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/profile`, {
        cookie: secretary.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(secGetEmpty.status, 200);
    assert.equal((await secGetEmpty.json()).profile, null);

    // Cross-workspace outsider -> 404
    const outsiderProfileRes = await billingProfileRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/profile`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(outsiderProfileRes.status, 404);

    // Manager creates billing profile (unverified PromptPay initially)
    const mgrPutRes = await billingProfileRoute.PUT(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/profile`, {
        method: "PUT",
        cookie: manager.cookie,
        json: profilePayloadUnverified,
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(mgrPutRes.status, 201);
    const mgrPutBody = await mgrPutRes.json();
    assert.equal(mgrPutBody.profile.vatStatus, "registered");
    assert.equal(mgrPutBody.profile.promptpayVerifiedAt, null);

    // -------------------------------------------------------------------------
    // B. Clients CRUD + RBAC + Archive
    // -------------------------------------------------------------------------
    const kolClientRes = await billingClientsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/clients`, {
        method: "POST",
        cookie: kol.cookie,
        json: { legalName: "Unauthorized Brand" },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(kolClientRes.status, 403);

    const createClientRes = await billingClientsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/clients`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "client-create-1",
        json: {
          entityType: "juristic",
          legalName: "บริษัท แบรนด์สกินแคร์ จำกัด",
          taxId13: "0105560999888",
          branchCode: "00000",
          addressText: "99 ถนนสีลม กรุงเทพฯ 10500",
          contactName: "คุณมินตรา",
          contactEmail: "mintra@brand.test",
          defaultWhtBps: 300,
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(createClientRes.status, 201);
    const clientA = (await createClientRes.json()).client;

    // Replay client create with same key -> 200 replayed, same id
    const replayClientRes = await billingClientsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/clients`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "client-create-1",
        json: {
          entityType: "juristic",
          legalName: "บริษัท แบรนด์สกินแคร์ จำกัด",
          taxId13: "0105560999888",
          branchCode: "00000",
          addressText: "99 ถนนสีลม กรุงเทพฯ 10500",
          contactName: "คุณมินตรา",
          contactEmail: "mintra@brand.test",
          defaultWhtBps: 300,
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(replayClientRes.status, 200);
    const replayClientBody = await replayClientRes.json();
    assert.equal(replayClientBody.replayed, true);
    assert.equal(replayClientBody.client.id, clientA.id);

    // Cross-workspace client read -> 404
    const crossClientRes = await billingClientDetailRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsB}/billing/clients/${clientA.id}`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsB, clientId: clientA.id }) }
    );
    assert.equal(crossClientRes.status, 404);

    // -------------------------------------------------------------------------
    // C. Draft QT -> Issue #1 -> Immutability -> Void -> Reissue #2 (No Reuse)
    // -------------------------------------------------------------------------
    const qt1CreateRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          docType: "QT",
          clientId: clientA.id,
          issueDate: "2026-12-30",
          validUntilDate: "2027-01-15",
          vatMode: "exclusive",
          vatBps: 700,
          pricingMode: "gross",
          whtBps: 300,
          whtIncomeLabel: "ค่าบริการผลิตคอนเทนต์ (3%)",
          termsSnapshot: "มัดจำ 50% ก่อนเริ่มงาน และส่วนที่เหลือหลังส่งมอบ",
          mediaRightsSnapshot: "สิทธิ์การใช้งานสื่อออนไลน์ 90 วัน",
          revisionLimitSnapshot: "แก้ไขได้ไม่เกิน 2 ครั้ง",
          items: [
            {
              description: "ผลิตวิดีโอรีวิว TikTok ความยาว 60 วินาที",
              qtyX1000: 1000,
              unitLabel: "คลิป",
              unitPriceSatang: 1_000_000,
              whtApplicable: true,
            },
          ],
          installments: [
            { label: "งวดที่ 1 มัดจำ 50%", dueDate: "2026-12-31", shareBps: 5000 },
            { label: "งวดที่ 2 ส่งมอบ 50%", dueDate: "2027-01-15", shareBps: 5000 },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(qt1CreateRes.status, 201);
    const qt1Draft = await qt1CreateRes.json();
    assert.equal(qt1Draft.document.status, "draft");
    assert.equal(qt1Draft.document.docNo, null);
    assert.equal(qt1Draft.document.netPayableSatang, 1_040_000);
    assert.equal(qt1Draft.installments.length, 2);
    assert.equal(qt1Draft.installments[0].netTransferSatang, 520_000);
    assert.equal(qt1Draft.installments[1].netTransferSatang, 520_000);

    // Issue QT #1 with Idempotency-Key
    const issueQt1Res = await billingDocIssueRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${qt1Draft.document.id}/issue`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "issue-qt1-key",
        json: { expectedVersion: qt1Draft.document.version },
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt1Draft.document.id }) }
    );
    assert.equal(issueQt1Res.status, 200);
    const qt1Issued = await issueQt1Res.json();
    assert.equal(qt1Issued.replayed, false);
    assert.equal(qt1Issued.document.status, "issued");
    assert.equal(qt1Issued.document.docNo, "QT-MAIN-2026-0001");
    assert.equal(
      qt1Issued.document.issuerSnapshot.legalName,
      "บริษัท ครีเอเตอร์ สตูดิโอ จำกัด"
    );
    assert.equal(
      qt1Issued.document.clientSnapshot.legalName,
      "บริษัท แบรนด์สกินแคร์ จำกัด"
    );

    // Idempotency replay on issue -> returns same QT-MAIN-2026-0001
    const issueQt1Replay = await billingDocIssueRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${qt1Draft.document.id}/issue`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "issue-qt1-key",
        json: { expectedVersion: qt1Draft.document.version },
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt1Draft.document.id }) }
    );
    assert.equal(issueQt1Replay.status, 200);
    const qt1Replayed = await issueQt1Replay.json();
    assert.equal(qt1Replayed.replayed, true);
    assert.equal(qt1Replayed.document.docNo, "QT-MAIN-2026-0001");

    // Idempotency payload mismatch -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    const issueQt1Mismatch = await billingDocIssueRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${qt1Draft.document.id}/issue`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "issue-qt1-key",
        json: { expectedVersion: qt1Draft.document.version, termsSnapshot: "modified" },
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt1Draft.document.id }) }
    );
    assert.equal(issueQt1Mismatch.status, 409);
    assert.equal((await issueQt1Mismatch.json()).code, "IDEMPOTENCY_PAYLOAD_MISMATCH");

    // Editing an issued document MUST be rejected with 409
    const editIssuedRes = await billingDocDetailRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${qt1Draft.document.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        json: {
          expectedVersion: qt1Issued.document.version,
          termsSnapshot: "แก้ย้อนหลัง",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt1Draft.document.id }) }
    );
    assert.equal(editIssuedRes.status, 409);

    // Void QT #1 without reason -> 422; with reason -> 200 (keeps doc_no)
    const voidMissingReason = await billingDocVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${qt1Draft.document.id}/void`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { voidReason: "   " },
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt1Draft.document.id }) }
    );
    assert.equal(voidMissingReason.status, 422);

    const voidQt1Res = await billingDocVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${qt1Draft.document.id}/void`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { voidReason: "ลูกค้าขอปรับขอบเขตงานและงวดจ่าย" },
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt1Draft.document.id }) }
    );
    assert.equal(voidQt1Res.status, 200);
    const qt1Voided = await voidQt1Res.json();
    assert.equal(qt1Voided.document.status, "void");
    assert.equal(qt1Voided.document.docNo, "QT-MAIN-2026-0001");

    // PromptPay QR on voided QT installment -> 409
    const qrVoidedRes = await billingInstPromptPayQrRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/installments/${qt1Draft.installments[0].id}/promptpay-qr`,
        { cookie: secretary.cookie }
      ),
      {
        params: Promise.resolve({
          workspaceId: wsA,
          installmentId: qt1Draft.installments[0].id,
        }),
      }
    );
    assert.equal(qrVoidedRes.status, 409);

    // Reissue QT #2 referencing voidOfId = qt1 -> MUST get QT-MAIN-2026-0002 (never reuse 0001)
    const qt2CreateRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          docType: "QT",
          clientId: clientA.id,
          voidOfId: qt1Draft.document.id,
          issueDate: "2026-12-30",
          validUntilDate: "2027-01-20",
          vatMode: "exclusive",
          vatBps: 700,
          pricingMode: "gross",
          whtBps: 300,
          items: [
            {
              description: "ผลิตวิดีโอรีวิว TikTok ฉบับปรับปรุง",
              qtyX1000: 1000,
              unitLabel: "คลิป",
              unitPriceSatang: 1_000_000,
              whtApplicable: true,
            },
          ],
          installments: [
            { label: "งวดที่ 1 มัดจำ 50%", dueDate: "2027-01-05", shareBps: 5000 },
            { label: "งวดที่ 2 ส่งมอบ 50%", dueDate: "2027-01-20", shareBps: 5000 },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(qt2CreateRes.status, 201);
    const qt2Draft = await qt2CreateRes.json();
    assert.equal(qt2Draft.document.voidOfId, qt1Draft.document.id);

    const qt2IssueRes = await billingDocIssueRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${qt2Draft.document.id}/issue`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt2Draft.document.id }) }
    );
    assert.equal(qt2IssueRes.status, 200);
    const qt2Issued = await qt2IssueRes.json();
    assert.equal(qt2Issued.document.docNo, "QT-MAIN-2026-0002");

    // -------------------------------------------------------------------------
    // D. PromptPay QR Guard (unverified -> 409, verified -> 200 + headers + disclaimer)
    // -------------------------------------------------------------------------
    const inst1Id = qt2Issued.installments[0].id;
    const inst2Id = qt2Issued.installments[1].id;

    // Unverified PromptPay -> 409
    const qrUnverifiedRes = await billingInstPromptPayQrRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/promptpay-qr`, {
        cookie: secretary.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(qrUnverifiedRes.status, 409);

    // Owner verifies PromptPay account
    const verifyPpRes = await billingProfileRoute.PUT(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/profile`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          ...profilePayloadUnverified,
          promptpayVerified: true,
          expectedVersion: mgrPutBody.profile.version,
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(verifyPpRes.status, 200);
    assert.ok((await verifyPpRes.json()).profile.promptpayVerifiedAt > 0);

    // Now PromptPay QR succeeds with strict security headers, verified name, amount, and disclaimer
    const qrOkRes = await billingInstPromptPayQrRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/promptpay-qr`, {
        cookie: secretary.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(qrOkRes.status, 200);
    assertPrivateSecurityHeaders(qrOkRes, "GET promptpay-qr");
    const qrBody = await qrOkRes.json();
    assert.equal(qrBody.qr.verifiedRecipientName, "บจก. ครีเอเตอร์ สตูดิโอ");
    assert.equal(qrBody.qr.amountSatang, 520_000);
    assert.equal(qrBody.qr.amountBaht, "5200.00");
    assert.ok(qrBody.qr.disclaimerTh.includes("ไม่ใช่หลักฐานยืนยันการชำระเงิน"));
    assert.ok(qrBody.qr.svg.startsWith("<svg "));

    // KOL & Viewer & Outsider cannot fetch PromptPay QR
    const qrKolRes = await billingInstPromptPayQrRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/promptpay-qr`, {
        cookie: kol.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(qrKolRes.status, 403);

    const qrOutsiderRes = await billingInstPromptPayQrRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsB}/billing/installments/${inst1Id}/promptpay-qr`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsB, installmentId: inst1Id }) }
    );
    assert.equal(qrOutsiderRes.status, 404);

    // -------------------------------------------------------------------------
    // E. Accept QT -> Create Receivables (Idempotent, NO auto-receipt) -> Partial Payment -> RC Gating
    // -------------------------------------------------------------------------
    const acceptRes = await billingDocAcceptRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${qt2Issued.document.id}/accept`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "accept-qt2",
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt2Issued.document.id }) }
    );
    assert.equal(acceptRes.status, 200);
    assert.equal((await acceptRes.json()).document.status, "accepted");

    // Verify zero finance_receipts created on accept
    const rcptCountAfterAccept = await db
      .prepare("SELECT COUNT(*) AS cnt FROM finance_receipts WHERE workspace_id = ?")
      .bind(wsA)
      .first();
    assert.equal(Number(rcptCountAfterAccept.cnt), 0);

    // 1-click create-receivables (idempotent)
    const createRecRes = await billingDocCreateReceivablesRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${qt2Issued.document.id}/create-receivables`,
        {
          method: "POST",
          cookie: secretary.cookie,
          idempotencyKey: "create-rec-qt2",
          json: {},
        }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt2Issued.document.id }) }
    );
    assert.equal(createRecRes.status, 201);
    const recBody = await createRecRes.json();
    assert.equal(recBody.createdFinanceIds.length, 2);
    assert.equal(recBody.installments[0].status, "receivable_created");
    assert.equal(recBody.installments[1].status, "receivable_created");
    assert.ok(recBody.installments[0].financeId);
    assert.ok(recBody.installments[1].financeId);

    // Replay create-receivables -> 200, replayed: true, still only 2 finances, 0 receipts
    const createRecReplay = await billingDocCreateReceivablesRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${qt2Issued.document.id}/create-receivables`,
        {
          method: "POST",
          cookie: secretary.cookie,
          idempotencyKey: "create-rec-qt2",
          json: {},
        }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: qt2Issued.document.id }) }
    );
    assert.equal(createRecReplay.status, 200);
    assert.equal((await createRecReplay.json()).replayed, true);

    // Verify finances list shows 2 unpaid receivables with exact expectedNetSatang and 0 received
    const listFinRes = await financesRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/finances`, { cookie: owner.cookie }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(listFinRes.status, 200);
    const listFinBody = await listFinRes.json();
    assert.equal(listFinBody.items.length, 2);
    for (const fin of listFinBody.items) {
      assert.equal(fin.expectedNetSatang, 520_000);
      assert.equal(fin.receivedSatang, 0);
      assert.equal(fin.derivedStatus, "unpaid");
    }

    // Attempt to issue RC for UNPAID installment 1 -> 409 CONFLICT
    const rcBeforePayRes = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/issue-rc`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(rcBeforePayRes.status, 409);

    // Match payment on Installment 1 of 2 -> QT becomes partially_paid
    const match1Res = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/match-payment`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "match-inst1",
        json: {
          actualReceivedSatang: 520_000,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-30",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(match1Res.status, 200);
    const match1Body = await match1Res.json();
    assert.equal(match1Body.document.status, "partially_paid");
    assert.equal(match1Body.installment.status, "paid");
    assert.ok(match1Body.receiptId);

    // PromptPay QR on PAID installment 1 -> 409; on UNPAID installment 2 -> still 200!
    const qrPaidInst1 = await billingInstPromptPayQrRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/promptpay-qr`, {
        cookie: secretary.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(qrPaidInst1.status, 409);

    const qrUnpaidInst2 = await billingInstPromptPayQrRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst2Id}/promptpay-qr`, {
        cookie: secretary.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst2Id }) }
    );
    assert.equal(qrUnpaidInst2.status, 200);

    // Issue RC for paid installment 1 -> 201 RC-MAIN-2026-0001; installment 2 STILL rejected with 409
    const rc1Res = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/issue-rc`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "issue-rc-inst1",
        json: { issueDate: "2026-12-30" },
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(rc1Res.status, 201);
    const rc1Body = await rc1Res.json();
    assert.equal(rc1Body.receiptDocument.document.docType, "RC");
    assert.equal(rc1Body.receiptDocument.document.docNo, "RC-MAIN-2026-0001");
    assert.equal(rc1Body.receiptDocument.document.netPayableSatang, 520_000);
    assert.equal(rc1Body.receiptDocument.document.parentQtId, qt2Issued.document.id);

    // Replay issue-rc for installment 1 -> 200 replayed, same RC-MAIN-2026-0001
    const rc1Replay = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/issue-rc`, {
        method: "POST",
        cookie: secretary.cookie,
        idempotencyKey: "issue-rc-inst1",
        json: { issueDate: "2026-12-30" },
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(rc1Replay.status, 200);
    const rc1ReplayBody = await rc1Replay.json();
    assert.equal(rc1ReplayBody.replayed, true);
    assert.equal(rc1ReplayBody.receiptDocument.document.docNo, "RC-MAIN-2026-0001");

    // Unpaid installment 2 MUST be rejected from issuing RC
    const rc2Premature = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst2Id}/issue-rc`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst2Id }) }
    );
    assert.equal(rc2Premature.status, 409);

    // -------------------------------------------------------------------------
    // F. billing_files Private R2 Upload / Finalize / Download APIs (RBAC, MIME, Cross-WS)
    // -------------------------------------------------------------------------
    const logoBytes = makeTestJpeg(11);
    const pdfBytes = makeMinimalValidPdf("50Tawi-Inst1");

    // Secretary CANNOT upload billing_logo or billing_signature (owner|manager only -> 403)
    for (const restrictedPurpose of ["billing_logo", "billing_signature"]) {
      const secLogoRes = await billingFileUploadUrlRoute.POST(
        makeRequest(`/api/v1/workspaces/${wsA}/billing/files/upload-url`, {
          method: "POST",
          cookie: secretary.cookie,
          json: {
            purpose: restrictedPurpose,
            originalName: "logo.jpg",
            declaredMime: "image/jpeg",
            sizeBytes: logoBytes.byteLength,
          },
        }),
        { params: Promise.resolve({ workspaceId: wsA }) }
      );
      assert.equal(secLogoRes.status, 403);
    }

    // KOL & Viewer -> 403 on upload-url even for wht_cert_50tawi
    for (const denied of [kol, viewer]) {
      const deniedUpload = await billingFileUploadUrlRoute.POST(
        makeRequest(`/api/v1/workspaces/${wsA}/billing/files/upload-url`, {
          method: "POST",
          cookie: denied.cookie,
          json: {
            purpose: "wht_cert_50tawi",
            originalName: "50tawi.pdf",
            declaredMime: "application/pdf",
            sizeBytes: pdfBytes.byteLength,
          },
        }),
        { params: Promise.resolve({ workspaceId: wsA }) }
      );
      assert.equal(deniedUpload.status, 403);
    }

    // Disallowed MIME (e.g. image/svg+xml on logo or image/jpeg on wht_cert_50tawi) -> 422
    const badMimeRes = await billingFileUploadUrlRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/files/upload-url`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          purpose: "billing_logo",
          originalName: "bad.svg",
          declaredMime: "image/svg+xml",
          sizeBytes: 128,
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(badMimeRes.status, 422);

    // Forged content bytes (plain text disguised as application/pdf) rejected during finalize -> 422
    const fakePdfBytes = Buffer.from("NOT A REAL PDF FILE CONTENT", "utf8");
    const fakeInitRes = await billingFileUploadUrlRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/files/upload-url`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          purpose: "wht_cert_50tawi",
          originalName: "fake.pdf",
          declaredMime: "application/pdf",
          sizeBytes: fakePdfBytes.byteLength,
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(fakeInitRes.status, 201);
    const fakeInit = await fakeInitRes.json();
    const fakeMarker = `/api/v1/workspaces/${wsA}/billing/files/upload/`;
    const fakeToken = fakeInit.uploadUrl.split(fakeMarker)[1];
    const fakePut = await billingFileUploadTokenRoute.PUT(
      new Request(`${BASE_URL}${fakeMarker}${fakeToken}`, {
        method: "PUT",
        headers: { "content-type": "application/pdf" },
        body: fakePdfBytes,
      }),
      { params: Promise.resolve({ workspaceId: wsA, token: fakeToken }) }
    );
    assert.equal(fakePut.status, 200);
    const fakeFin = await billingFileFinalizeRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/files/${fakeInit.file.id}/finalize`,
        { method: "POST", cookie: secretary.cookie }
      ),
      { params: Promise.resolve({ workspaceId: wsA, fileId: fakeInit.file.id }) }
    );
    assert.equal(fakeFin.status, 422);

    // Owner uploads & finalizes billing_logo (JPEG -> sanitized WebP) and attaches to profile
    const logoFile = await uploadAndFinalizeBillingFile({
      cookie: owner.cookie,
      workspaceId: wsA,
      purpose: "billing_logo",
      originalName: "studio-logo.jpg",
      declaredMime: "image/jpeg",
      bytes: logoBytes,
    });
    assert.equal(logoFile.mime, "image/webp");

    // Secretary uploads & finalizes real 50 Tawi PDF through the API flow
    const whtFile = await uploadAndFinalizeBillingFile({
      cookie: secretary.cookie,
      workspaceId: wsA,
      purpose: "wht_cert_50tawi",
      originalName: "50tawi-inst1.pdf",
      declaredMime: "application/pdf",
      bytes: pdfBytes,
    });
    const whtFileId = whtFile.id;
    assert.equal(whtFile.mime, "application/pdf");

    // Private download: secretary/owner/manager -> 200 with strict security headers; kol/viewer -> 403; outsider -> 404
    const dlPdfRes = await billingFileDownloadRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/files/${whtFileId}`, {
        cookie: secretary.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA, fileId: whtFileId }) }
    );
    assert.equal(dlPdfRes.status, 200);
    assertPrivateSecurityHeaders(dlPdfRes, "GET billing file PDF");
    assert.equal(dlPdfRes.headers.get("content-type"), "application/pdf");
    assert.equal(
      dlPdfRes.headers.get("content-security-policy"),
      "default-src 'none'; sandbox"
    );
    const downloadedPdfBuf = Buffer.from(await dlPdfRes.arrayBuffer());
    assert.equal(downloadedPdfBuf.compare(pdfBytes), 0);

    for (const denied of [kol, viewer]) {
      const deniedDl = await billingFileDownloadRoute.GET(
        makeRequest(`/api/v1/workspaces/${wsA}/billing/files/${whtFileId}`, {
          cookie: denied.cookie,
        }),
        { params: Promise.resolve({ workspaceId: wsA, fileId: whtFileId }) }
      );
      assert.equal(deniedDl.status, 403);
    }

    const crossWsDl = await billingFileDownloadRoute.GET(
      makeRequest(`/api/v1/workspaces/${wsB}/billing/files/${whtFileId}`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsB, fileId: whtFileId }) }
    );
    assert.equal(crossWsDl.status, 404);

    // Attach ready 50 Tawi file to installment 1
    const inst1AfterRc = rc1Body.quotationDetail.installments.find(
      (i) => i.id === inst1Id
    );
    const whtRes = await billingInstWhtCertRoute.PATCH(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst1Id}/wht-cert`, {
        method: "PATCH",
        cookie: secretary.cookie,
        json: {
          whtCertStatus: "received",
          whtCertFileId: whtFileId,
          whtCertReceivedDate: "2026-12-30",
          expectedVersion: inst1AfterRc.version,
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst1Id }) }
    );
    assert.equal(whtRes.status, 200);
    const whtBody = await whtRes.json();
    assert.equal(whtBody.installment.whtCertStatus, "received");
    assert.equal(whtBody.installment.whtCertFileId, whtFileId);

    // Match payment on Installment 2 -> QT transitions to paid, then issue RC #2
    const match2Res = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst2Id}/match-payment`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          actualReceivedSatang: 520_000,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-30",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst2Id }) }
    );
    assert.equal(match2Res.status, 200);
    assert.equal((await match2Res.json()).document.status, "paid");

    const rc2Res = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/installments/${inst2Id}/issue-rc`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { issueDate: "2026-12-30" },
      }),
      { params: Promise.resolve({ workspaceId: wsA, installmentId: inst2Id }) }
    );
    assert.equal(rc2Res.status, 201);
    assert.equal((await rc2Res.json()).receiptDocument.document.docNo, "RC-MAIN-2026-0002");

    // -------------------------------------------------------------------------
    // G. Standalone RC Server-Side Guard (financeId required, no QT bypass,
    //    actual finance_receipts >= netPayableSatang, no duplicate active RC, void + reissue)
    // -------------------------------------------------------------------------

    // G1) Standalone RC without financeId -> issue MUST fail with 422
    const rcNoFinDraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          docType: "RC",
          clientId: clientA.id,
          issueDate: "2026-12-30",
          vatMode: "none",
          whtBps: 300,
          items: [
            {
              description: "รับชำระค่าบริการโดยตรง (ยังไม่ผูก finance)",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 1_000_000,
              whtApplicable: true,
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(rcNoFinDraftRes.status, 201);
    const rcNoFinDraft = await rcNoFinDraftRes.json();

    const rcNoFinIssueRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${rcNoFinDraft.document.id}/issue`,
        { method: "POST", cookie: secretary.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: rcNoFinDraft.document.id }) }
    );
    assert.equal(rcNoFinIssueRes.status, 422);

    // G2) Standalone RC bound to a QT installment's financeId -> issue MUST fail with 409 (cannot bypass issue-rc)
    const qtInstFinanceId = recBody.installments[0].financeId;
    const rcBypassQtDraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          docType: "RC",
          clientId: clientA.id,
          financeId: qtInstFinanceId,
          issueDate: "2026-12-30",
          vatMode: "none",
          whtBps: 0,
          items: [
            {
              description: "พยายามออก RC อิสระข้ามงวด QT",
              qtyX1000: 1000,
              unitLabel: "งวด",
              unitPriceSatang: 520_000,
              whtApplicable: false,
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(rcBypassQtDraftRes.status, 201);
    const rcBypassQtDraft = await rcBypassQtDraftRes.json();

    const rcBypassQtIssueRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${rcBypassQtDraft.document.id}/issue`,
        { method: "POST", cookie: secretary.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: rcBypassQtDraft.document.id }) }
    );
    assert.equal(rcBypassQtIssueRes.status, 409);

    // G3) Standalone RC bound to an independent finance record: unpaid -> 409, partial -> 409, full -> 200
    const contentRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "งานรีวิวรับเงินตรง" },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(contentRes.status, 201);
    const directContentId = (await contentRes.json()).item.id;

    const directFinRes = await financesRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/finances`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          contentId: directContentId,
          feeSatang: 1_000_000,
          withholdingBps: 300,
          withholdingBase: "fee",
          dueDate: "2026-12-30",
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(directFinRes.status, 201);
    const directFinanceId = (await directFinRes.json()).finance.id;

    const rcStandaloneDraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          docType: "RC",
          clientId: clientA.id,
          financeId: directFinanceId,
          issueDate: "2026-12-30",
          vatMode: "none",
          whtBps: 300,
          items: [
            {
              description: "ค่าผลิตคอนเทนต์รับเงินตรง",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 1_000_000,
              whtApplicable: true,
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(rcStandaloneDraftRes.status, 201);
    const rcStandaloneDraft = await rcStandaloneDraftRes.json();
    assert.equal(rcStandaloneDraft.document.netPayableSatang, 970_000);

    // Unpaid (0 received) -> 409
    const rcUnpaidIssue = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${rcStandaloneDraft.document.id}/issue`,
        { method: "POST", cookie: secretary.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: rcStandaloneDraft.document.id }) }
    );
    assert.equal(rcUnpaidIssue.status, 409);

    // Partial receipt (500,000 < 970,000) -> 409
    const partReceiptRes = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/finances/${directFinanceId}/receipts`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { amountSatang: 500_000, receivedDate: "2026-12-30" },
      }),
      { params: Promise.resolve({ workspaceId: wsA, financeId: directFinanceId }) }
    );
    assert.equal(partReceiptRes.status, 201);

    const rcPartialIssue = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${rcStandaloneDraft.document.id}/issue`,
        { method: "POST", cookie: secretary.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: rcStandaloneDraft.document.id }) }
    );
    assert.equal(rcPartialIssue.status, 409);

    // Complete receipt (+470,000 = 970,000) -> standalone RC issue succeeds -> RC-MAIN-2026-0003
    const fullReceiptRes = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/finances/${directFinanceId}/receipts`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { amountSatang: 470_000, receivedDate: "2026-12-30" },
      }),
      { params: Promise.resolve({ workspaceId: wsA, financeId: directFinanceId }) }
    );
    assert.equal(fullReceiptRes.status, 201);

    const rcStandaloneIssuedRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${rcStandaloneDraft.document.id}/issue`,
        { method: "POST", cookie: secretary.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: rcStandaloneDraft.document.id }) }
    );
    assert.equal(rcStandaloneIssuedRes.status, 200);
    const rc3 = await rcStandaloneIssuedRes.json();
    assert.equal(rc3.document.docNo, "RC-MAIN-2026-0003");
    assert.equal(rc3.document.status, "issued");

    // Duplicate standalone RC for same financeId while active RC exists -> 409
    const rcDupDraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          docType: "RC",
          clientId: clientA.id,
          financeId: directFinanceId,
          issueDate: "2026-12-30",
          vatMode: "none",
          whtBps: 300,
          items: [
            {
              description: "ออกซ้ำสำหรับ finance เดิม",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 1_000_000,
              whtApplicable: true,
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(rcDupDraftRes.status, 201);
    const rcDupDraft = await rcDupDraftRes.json();

    const rcDupIssueRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${rcDupDraft.document.id}/issue`,
        { method: "POST", cookie: secretary.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: rcDupDraft.document.id }) }
    );
    assert.equal(rcDupIssueRes.status, 409);

    // Void RC-MAIN-2026-0003 -> reissue standalone RC via voidOfId -> gets RC-MAIN-2026-0004 (never reuses 0003)
    const voidRc3Res = await billingDocVoidRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents/${rc3.document.id}/void`, {
        method: "POST",
        cookie: secretary.cookie,
        json: { voidReason: "แก้ไขรายละเอียดรายการในใบเสร็จ" },
      }),
      { params: Promise.resolve({ workspaceId: wsA, documentId: rc3.document.id }) }
    );
    assert.equal(voidRc3Res.status, 200);
    assert.equal((await voidRc3Res.json()).document.status, "void");

    const rcReissueDraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/documents`, {
        method: "POST",
        cookie: secretary.cookie,
        json: {
          docType: "RC",
          clientId: clientA.id,
          financeId: directFinanceId,
          voidOfId: rc3.document.id,
          issueDate: "2026-12-30",
          vatMode: "none",
          whtBps: 300,
          items: [
            {
              description: "ค่าผลิตคอนเทนต์รับเงินตรง (ฉบับออกแทน)",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 1_000_000,
              whtApplicable: true,
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: wsA }) }
    );
    assert.equal(rcReissueDraftRes.status, 201);
    const rcReissueDraft = await rcReissueDraftRes.json();
    assert.equal(rcReissueDraft.document.voidOfId, rc3.document.id);

    const rcReissueRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${wsA}/billing/documents/${rcReissueDraft.document.id}/issue`,
        { method: "POST", cookie: secretary.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: wsA, documentId: rcReissueDraft.document.id }) }
    );
    assert.equal(rcReissueRes.status, 200);
    const rc4 = await rcReissueRes.json();
    assert.equal(rc4.document.docNo, "RC-MAIN-2026-0004");
    assert.equal(rc4.document.voidOfId, rc3.document.id);

    // Archive client softly (DELETE -> archived_at set, ON DELETE RESTRICT preserved)
    const archiveClientRes = await billingClientDetailRoute.DELETE(
      makeRequest(`/api/v1/workspaces/${wsA}/billing/clients/${clientA.id}`, {
        method: "DELETE",
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: wsA, clientId: clientA.id }) }
    );
    assert.equal(archiveClientRes.status, 200);
    assert.ok((await archiveClientRes.json()).client.archivedAt > 0);
  });

  it("enforces T-042..T-045 regressions: underpayment & receipt mismatch guards, unlinked receipt duplicate guard, PromptPay snapshot & expiry guards, and voided installment RC reissue metadata", async () => {
    const owner = await signInWithOtp({
      email: "owner-reg-t042@example.test",
      name: "Owner Regression",
    });
    const ws = await createTeamWorkspace(owner, "Regression Billing Studio");

    // 1. Setup verified PromptPay profile A
    const profileA = {
      entityType: "juristic",
      legalName: "บริษัท รีเกรสชัน สตูดิโอ จำกัด",
      taxId13: "0105560111222",
      branchCode: "00000",
      addressText: "100 ถนนรัชดาภิเษก กรุงเทพฯ 10400",
      vatStatus: "registered",
      defaultVatBps: 700,
      promptpayProxyType: "mobile",
      promptpayProxyValue: "081-111-1111",
      promptpayDisplayName: "บจก. รีเกรสชัน A",
      promptpayVerified: true,
    };
    const profARes = await billingProfileRoute.PUT(
      makeRequest(`/api/v1/workspaces/${ws}/billing/profile`, {
        method: "PUT",
        cookie: owner.cookie,
        json: profileA,
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(profARes.status, 201);
    const profABody = await profARes.json();
    assert.ok(profABody.profile.promptpayVerifiedAt > 0);

    const clientRes = await billingClientsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/clients`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          entityType: "juristic",
          legalName: "บริษัท แบรนด์ทดสอบ จำกัด",
          taxId13: "0105560222333",
          branchCode: "00000",
          addressText: "55 ถนนอโศก กรุงเทพฯ 10110",
          defaultWhtBps: 300,
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(clientRes.status, 201);
    const client = (await clientRes.json()).client;

    // -------------------------------------------------------------------------
    // Regression 5a (T-044): QT with past validUntilDate cannot be issued (422)
    // -------------------------------------------------------------------------
    const expiredQtDraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "QT",
          clientId: client.id,
          issueDate: "2020-01-01",
          validUntilDate: "2020-01-31",
          vatMode: "exclusive",
          vatBps: 700,
          pricingMode: "gross",
          whtBps: 300,
          items: [
            {
              description: "งานหมดอายุยืนราคา",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 1_000_000,
              whtApplicable: true,
            },
          ],
          installments: [
            { label: "งวดเดียว", dueDate: "2020-01-31", shareBps: 10000 },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(expiredQtDraftRes.status, 201);
    const expiredQtDraft = await expiredQtDraftRes.json();

    const issueExpiredRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${expiredQtDraft.document.id}/issue`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: expiredQtDraft.document.id }) }
    );
    assert.equal(issueExpiredRes.status, 422);

    // -------------------------------------------------------------------------
    // Create active QT with 2 installments (each gross 535,000, WHT 15,000, net 520,000)
    // -------------------------------------------------------------------------
    const qtRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "QT",
          clientId: client.id,
          issueDate: "2026-12-30",
          validUntilDate: "2027-02-28",
          vatMode: "exclusive",
          vatBps: 700,
          pricingMode: "gross",
          whtBps: 300,
          items: [
            {
              description: "แพ็กเกจรีวิวครบชุด",
              qtyX1000: 1000,
              unitLabel: "แคมเปญ",
              unitPriceSatang: 1_000_000,
              whtApplicable: true,
            },
          ],
          installments: [
            { label: "งวดที่ 1", dueDate: "2027-01-15", shareBps: 5000 },
            { label: "งวดที่ 2", dueDate: "2027-02-15", shareBps: 5000 },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(qtRes.status, 201);
    const qtDraft = await qtRes.json();

    const qtIssueRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${qtDraft.document.id}/issue`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtDraft.document.id }) }
    );
    assert.equal(qtIssueRes.status, 200);
    const qtIssued = await qtIssueRes.json();
    const inst1 = qtIssued.installments[0];
    const inst2 = qtIssued.installments[1];

    // Confirm QR works for profile A before any changes
    const qrARes = await billingInstPromptPayQrRoute.GET(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst1.id}/promptpay-qr`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst1.id }) }
    );
    assert.equal(qrARes.status, 200);
    assert.equal((await qrARes.json()).qr.verifiedRecipientName, "บจก. รีเกรสชัน A");

    // -------------------------------------------------------------------------
    // Regression 4 (T-044): Profile changed from A -> B & verified B -> old QT QR returns 409
    // -------------------------------------------------------------------------
    const profBRes = await billingProfileRoute.PUT(
      makeRequest(`/api/v1/workspaces/${ws}/billing/profile`, {
        method: "PUT",
        cookie: owner.cookie,
        json: {
          ...profileA,
          promptpayProxyValue: "089-999-9999",
          promptpayDisplayName: "บจก. รีเกรสชัน B",
          promptpayVerified: true,
          expectedVersion: profABody.profile.version,
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(profBRes.status, 200);

    const qrAfterSwitchRes = await billingInstPromptPayQrRoute.GET(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst1.id}/promptpay-qr`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst1.id }) }
    );
    assert.equal(qrAfterSwitchRes.status, 409);

    // -------------------------------------------------------------------------
    // Regression 5b (T-044): Already-issued QT past validUntilDate cannot generate QR (409)
    // -------------------------------------------------------------------------
    const qtForExpiryRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "QT",
          clientId: client.id,
          issueDate: "2026-12-30",
          validUntilDate: "2027-02-28",
          vatMode: "none",
          whtBps: 0,
          items: [
            {
              description: "ทดสอบหมดอายุหลังออกเลข",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 200_000,
              whtApplicable: false,
            },
          ],
          installments: [
            { label: "งวดเดียว", dueDate: "2027-01-31", shareBps: 10000 },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(qtForExpiryRes.status, 201);
    const qtForExpiry = await qtForExpiryRes.json();
    const issueExp2 = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${qtForExpiry.document.id}/issue`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtForExpiry.document.id }) }
    );
    assert.equal(issueExp2.status, 200);
    // Simulate time passing beyond validUntilDate on the issued QT
    await db
      .prepare("UPDATE billing_documents SET valid_until_date = '2020-01-31' WHERE workspace_id = ? AND id = ?")
      .bind(ws, qtForExpiry.document.id)
      .run();
    const qrExpiredIssuedRes = await billingInstPromptPayQrRoute.GET(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/installments/${qtForExpiry.installments[0].id}/promptpay-qr`,
        { cookie: owner.cookie }
      ),
      { params: Promise.resolve({ workspaceId: ws, installmentId: qtForExpiry.installments[0].id }) }
    );
    assert.equal(qrExpiredIssuedRes.status, 409);

    // Accept QT & Create Receivables
    const accRes = await billingDocAcceptRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${qtIssued.document.id}/accept`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtIssued.document.id }) }
    );
    assert.equal(accRes.status, 200);

    const recRes = await billingDocCreateReceivablesRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${qtIssued.document.id}/create-receivables`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtIssued.document.id }) }
    );
    assert.equal(recRes.status, 201);
    const recBody = await recRes.json();
    const fin1Id = recBody.installments[0].financeId;
    const fin2Id = recBody.installments[1].financeId;

    // -------------------------------------------------------------------------
    // Regression 1 (T-042): Underpayment (฿1 on ฿5,200 net / ฿5,350 gross) -> 422, stays unpaid, RC blocked
    // -------------------------------------------------------------------------
    const underpayRes = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst1.id}/match-payment`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          actualReceivedSatang: 100,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-31",
        },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst1.id }) }
    );
    assert.equal(underpayRes.status, 422);

    // Excess WHT (> grossAmountSatang) -> 422
    const excessWhtRes = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst1.id}/match-payment`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          actualReceivedSatang: 520_000,
          actualWhtSatang: 600_000,
          receivedDate: "2026-12-31",
        },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst1.id }) }
    );
    assert.equal(excessWhtRes.status, 422);

    // Confirm installment 1 is still receivable_created and cannot issue RC
    const detailAfterUnderpay = await (
      await billingDocDetailRoute.GET(
        makeRequest(`/api/v1/workspaces/${ws}/billing/documents/${qtIssued.document.id}`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: ws, documentId: qtIssued.document.id }) }
      )
    ).json();
    assert.equal(detailAfterUnderpay.installments[0].status, "receivable_created");

    const blockedRcRes = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst1.id}/issue-rc`, {
        method: "POST",
        cookie: owner.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst1.id }) }
    );
    assert.equal(blockedRcRes.status, 409);

    // -------------------------------------------------------------------------
    // Regression 2 (T-042): financeReceiptId amount mismatch (฿1 receipt vs ฿5,200 match) -> 422
    // -------------------------------------------------------------------------
    const smallReceiptRes = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/finances/${fin1Id}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        json: { amountSatang: 100, receivedDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, financeId: fin1Id }) }
    );
    assert.equal(smallReceiptRes.status, 201);
    const smallReceiptId = (await smallReceiptRes.json()).receipt.id;

    const mismatchAmtRes = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst1.id}/match-payment`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          actualReceivedSatang: 520_000,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-31",
          financeReceiptId: smallReceiptId,
        },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst1.id }) }
    );
    assert.equal(mismatchAmtRes.status, 422);

    // -------------------------------------------------------------------------
    // Regression 3 (T-043): Unlinked Finance receipt exists -> match without financeReceiptId rejected 409;
    // linking with financeReceiptId succeeds 200 with exactly 1 receipt + 1 transaction row
    // -------------------------------------------------------------------------
    const fullFin2ReceiptRes = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/finances/${fin2Id}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        json: { amountSatang: 520_000, receivedDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, financeId: fin2Id }) }
    );
    assert.equal(fullFin2ReceiptRes.status, 201);
    const fullFin2ReceiptId = (await fullFin2ReceiptRes.json()).receipt.id;

    // Matching inst2 WITHOUT financeReceiptId while unlinked receipt exists -> 409 CONFLICT
    const dupMatchRes = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst2.id}/match-payment`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          actualReceivedSatang: 520_000,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-31",
        },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst2.id }) }
    );
    assert.equal(dupMatchRes.status, 409);

    // Linking inst2 WITH financeReceiptId -> 200, still exactly 1 receipt and 1 inflow transaction
    const linkedMatchRes = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst2.id}/match-payment`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          actualReceivedSatang: 520_000,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-31",
          financeReceiptId: fullFin2ReceiptId,
        },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst2.id }) }
    );
    assert.equal(linkedMatchRes.status, 200);
    const fin2ReceiptCnt = await db
      .prepare("SELECT COUNT(*) AS cnt FROM finance_receipts WHERE workspace_id = ? AND finance_id = ? AND voided_at IS NULL")
      .bind(ws, fin2Id)
      .first();
    assert.equal(Number(fin2ReceiptCnt.cnt), 1);
    const fin2TxCnt = await db
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_transactions WHERE workspace_id = ? AND source_type = 'receipt' AND source_id = ?")
      .bind(ws, fullFin2ReceiptId)
      .first();
    assert.equal(Number(fin2TxCnt.cnt), 1);

    // Duplicate link of same financeReceiptId on another installment -> 409 (or 422 if financeId differs; test on a QT without financeId)
    const qtNoFinRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "QT",
          clientId: client.id,
          issueDate: "2026-12-30",
          validUntilDate: "2027-02-28",
          vatMode: "exclusive",
          vatBps: 700,
          pricingMode: "gross",
          whtBps: 300,
          items: [
            {
              description: "ทดสอบลิงก์ใบรับเงินซ้ำ",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 500_000,
              whtApplicable: true,
            },
          ],
          installments: [
            { label: "งวดเดียว", dueDate: "2027-01-31", shareBps: 10000 },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(qtNoFinRes.status, 201);
    const qtNoFin = await qtNoFinRes.json();
    await billingDocIssueRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents/${qtNoFin.document.id}/issue`, {
        method: "POST",
        cookie: owner.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtNoFin.document.id }) }
    );
    await billingDocAcceptRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents/${qtNoFin.document.id}/accept`, {
        method: "POST",
        cookie: owner.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtNoFin.document.id }) }
    );
    const dupLinkRes = await billingInstMatchPaymentRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/installments/${qtNoFin.installments[0].id}/match-payment`,
        {
          method: "POST",
          cookie: owner.cookie,
          json: {
            actualReceivedSatang: 520_000,
            actualWhtSatang: 15_000,
            receivedDate: "2026-12-31",
            financeReceiptId: fullFin2ReceiptId,
          },
        }
      ),
      { params: Promise.resolve({ workspaceId: ws, installmentId: qtNoFin.installments[0].id }) }
    );
    assert.equal(dupLinkRes.status, 409);

    // -------------------------------------------------------------------------
    // Regression 6 (T-045): Voided installment RC exposes rcDocumentStatus: "void"
    // and parentInstallmentId, and reissues cleanly via issue-rc with voidOfId
    // -------------------------------------------------------------------------
    const rcOrigRes = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst2.id}/issue-rc`, {
        method: "POST",
        cookie: owner.cookie,
        json: { issueDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst2.id }) }
    );
    assert.equal(rcOrigRes.status, 201);
    const rcOrig = await rcOrigRes.json();
    assert.equal(rcOrig.receiptDocument.document.parentInstallmentId, inst2.id);

    const voidOrigRcRes = await billingDocVoidRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${rcOrig.receiptDocument.document.id}/void`,
        {
          method: "POST",
          cookie: owner.cookie,
          json: { voidReason: "แก้ชื่อรายการในใบเสร็จ" },
        }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: rcOrig.receiptDocument.document.id }) }
    );
    assert.equal(voidOrigRcRes.status, 200);
    const voidOrigRcBody = await voidOrigRcRes.json();
    assert.equal(voidOrigRcBody.document.status, "void");
    assert.equal(voidOrigRcBody.document.parentInstallmentId, inst2.id);

    // Verify QT detail exposes rcDocumentStatus: "void" and rcDocNo on inst2
    const qtAfterVoidRc = await (
      await billingDocDetailRoute.GET(
        makeRequest(`/api/v1/workspaces/${ws}/billing/documents/${qtIssued.document.id}`, {
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ workspaceId: ws, documentId: qtIssued.document.id }) }
      )
    ).json();
    const inst2AfterVoid = qtAfterVoidRc.installments.find((i) => i.id === inst2.id);
    assert.equal(inst2AfterVoid.rcDocumentId, rcOrig.receiptDocument.document.id);
    assert.equal(inst2AfterVoid.rcDocumentStatus, "void");
    assert.equal(inst2AfterVoid.rcDocNo, rcOrig.receiptDocument.document.docNo);

    // Reissue RC via installment issue-rc -> 201 with voidOfId pointing to voided RC
    const rcReplaceRes = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${inst2.id}/issue-rc`, {
        method: "POST",
        cookie: owner.cookie,
        json: { issueDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: inst2.id }) }
    );
    assert.equal(rcReplaceRes.status, 201);
    const rcReplace = await rcReplaceRes.json();
    assert.equal(rcReplace.receiptDocument.document.voidOfId, rcOrig.receiptDocument.document.id);
    assert.notEqual(rcReplace.receiptDocument.document.docNo, rcOrig.receiptDocument.document.docNo);
    assert.equal(rcReplace.receiptDocument.document.parentInstallmentId, inst2.id);

    // -------------------------------------------------------------------------
    // Regression 7 (T-042): Planned installment (financeId = NULL) match-payment
    // auto-provisions Finance receivable + receipt + transaction, rejecting underpay
    // -------------------------------------------------------------------------
    const plannedInstId = qtNoFin.installments[0].id;
    const finCountBeforePlanned = await db
      .prepare("SELECT COUNT(*) AS cnt FROM finances WHERE workspace_id = ?")
      .bind(ws)
      .first();
    const rcptCountBeforePlanned = await db
      .prepare("SELECT COUNT(*) AS cnt FROM finance_receipts WHERE workspace_id = ?")
      .bind(ws)
      .first();

    const plannedUnderpayRes = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${plannedInstId}/match-payment`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          actualReceivedSatang: 100,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-31",
        },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: plannedInstId }) }
    );
    assert.equal(plannedUnderpayRes.status, 422);

    const finCountAfterUnderpay = await db
      .prepare("SELECT COUNT(*) AS cnt FROM finances WHERE workspace_id = ?")
      .bind(ws)
      .first();
    const rcptCountAfterUnderpay = await db
      .prepare("SELECT COUNT(*) AS cnt FROM finance_receipts WHERE workspace_id = ?")
      .bind(ws)
      .first();
    assert.equal(Number(finCountAfterUnderpay.cnt), Number(finCountBeforePlanned.cnt));
    assert.equal(Number(rcptCountAfterUnderpay.cnt), Number(rcptCountBeforePlanned.cnt));

    const plannedMatchRes = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${plannedInstId}/match-payment`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          actualReceivedSatang: 520_000,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-31",
        },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: plannedInstId }) }
    );
    assert.equal(plannedMatchRes.status, 200);
    const plannedMatched = await plannedMatchRes.json();
    assert.equal(plannedMatched.installment.status, "paid");
    assert.ok(plannedMatched.installment.financeId);
    assert.ok(plannedMatched.installment.financeReceiptId);

    const provisionedFin = await db
      .prepare(
        "SELECT id, archived_at FROM finances WHERE workspace_id = ? AND id = ?"
      )
      .bind(ws, plannedMatched.installment.financeId)
      .first();
    assert.ok(provisionedFin);
    assert.equal(provisionedFin.archived_at, null);

    const provisionedRcpt = await db
      .prepare(
        "SELECT id, finance_id, amount_satang, voided_at FROM finance_receipts WHERE workspace_id = ? AND id = ?"
      )
      .bind(ws, plannedMatched.installment.financeReceiptId)
      .first();
    assert.ok(provisionedRcpt);
    assert.equal(provisionedRcpt.finance_id, plannedMatched.installment.financeId);
    assert.equal(Number(provisionedRcpt.amount_satang), 520_000);
    assert.equal(provisionedRcpt.voided_at, null);

    const provisionedTx = await db
      .prepare(
        "SELECT id, direction, source_type, source_id, amount_satang, settlement_status FROM workspace_transactions WHERE workspace_id = ? AND source_type = 'receipt' AND source_id = ?"
      )
      .bind(ws, plannedMatched.installment.financeReceiptId)
      .first();
    assert.ok(provisionedTx);
    assert.equal(provisionedTx.direction, "inflow");
    assert.equal(Number(provisionedTx.amount_satang), 520_000);
    assert.equal(provisionedTx.settlement_status, "settled");

    const plannedRcRes = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${plannedInstId}/issue-rc`, {
        method: "POST",
        cookie: owner.cookie,
        json: { issueDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: plannedInstId }) }
    );
    assert.equal(plannedRcRes.status, 201);
    const plannedRc = await plannedRcRes.json();
    assert.equal(
      plannedRc.receiptDocument.document.financeId,
      plannedMatched.installment.financeId
    );

    // -------------------------------------------------------------------------
    // Regression 8 (T-042): Unconditional issue-rc guard rejects paid installment
    // missing finance_id / finance_receipt_id (409 CONFLICT, never 201)
    // -------------------------------------------------------------------------
    const qtOrphanRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "QT",
          clientId: client.id,
          issueDate: "2026-12-30",
          validUntilDate: "2027-02-28",
          vatMode: "exclusive",
          vatBps: 700,
          pricingMode: "gross",
          whtBps: 300,
          items: [
            {
              description: "ทดสอบกันออก RC ไร้หลักฐาน Finance",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 500_000,
              whtApplicable: true,
            },
          ],
          installments: [
            { label: "งวดเดียว", dueDate: "2027-01-31", shareBps: 10000 },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(qtOrphanRes.status, 201);
    const qtOrphan = await qtOrphanRes.json();
    await billingDocIssueRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents/${qtOrphan.document.id}/issue`, {
        method: "POST",
        cookie: owner.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtOrphan.document.id }) }
    );
    await billingDocAcceptRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents/${qtOrphan.document.id}/accept`, {
        method: "POST",
        cookie: owner.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtOrphan.document.id }) }
    );
    const orphanInstId = qtOrphan.installments[0].id;
    await db
      .prepare(
        "UPDATE billing_installments SET status = 'paid', finance_id = NULL, finance_receipt_id = NULL, actual_received_satang = 520000, actual_wht_satang = 15000, received_date = '2026-12-31' WHERE workspace_id = ? AND id = ?"
      )
      .bind(ws, orphanInstId)
      .run();

    const orphanRcRes = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${orphanInstId}/issue-rc`, {
        method: "POST",
        cookie: owner.cookie,
        json: { issueDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: orphanInstId }) }
    );
    assert.equal(orphanRcRes.status, 409);

    // -------------------------------------------------------------------------
    // Regression 9 (T-042): Cross-path duplicate RC prevention in both orderings,
    // DB partial unique index, counter non-advance, and void-then-issue recovery
    // -------------------------------------------------------------------------
    const dupContentRes = await contentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/content`, {
        method: "POST",
        cookie: owner.cookie,
        json: { title: "งานทดสอบกันออก RC ซ้ำข้ามเส้นทาง" },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(dupContentRes.status, 201);
    const dupContentId = (await dupContentRes.json()).item.id;

    const dupFinRes = await financesRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/finances`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          contentId: dupContentId,
          feeSatang: 520_000,
          withholdingBps: 0,
          withholdingBase: "fee",
          dueDate: "2026-12-31",
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(dupFinRes.status, 201);
    const dupFinanceId = (await dupFinRes.json()).finance.id;

    const dupReceiptRes = await financeReceiptsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/finances/${dupFinanceId}/receipts`, {
        method: "POST",
        cookie: owner.cookie,
        json: { amountSatang: 520_000, receivedDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, financeId: dupFinanceId }) }
    );
    assert.equal(dupReceiptRes.status, 201);
    const dupReceiptId = (await dupReceiptRes.json()).receipt.id;

    const standaloneDupDraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "RC",
          clientId: client.id,
          financeId: dupFinanceId,
          issueDate: "2026-12-31",
          vatMode: "none",
          whtBps: 0,
          items: [
            {
              description: "RC อิสระจากเงินรับ 5,200",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 520_000,
              whtApplicable: false,
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(standaloneDupDraftRes.status, 201);
    const standaloneDupDraft = await standaloneDupDraftRes.json();

    const standaloneDupIssueRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${standaloneDupDraft.document.id}/issue`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: standaloneDupDraft.document.id }) }
    );
    assert.equal(standaloneDupIssueRes.status, 200);
    const standaloneDupIssued = await standaloneDupIssueRes.json();
    assert.equal(standaloneDupIssued.document.status, "issued");

    // Order 1: Standalone RC already issued -> matching planned QT installment to R_dup MUST return 409
    const qtCrossRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "QT",
          clientId: client.id,
          issueDate: "2026-12-30",
          validUntilDate: "2027-02-28",
          vatMode: "exclusive",
          vatBps: 700,
          pricingMode: "gross",
          whtBps: 300,
          items: [
            {
              description: "ทดสอบผูกใบรับเงินที่มี RC อิสระแล้ว",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 500_000,
              whtApplicable: true,
            },
          ],
          installments: [
            { label: "งวดเดียว", dueDate: "2027-01-31", shareBps: 10000 },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(qtCrossRes.status, 201);
    const qtCross = await qtCrossRes.json();
    await billingDocIssueRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents/${qtCross.document.id}/issue`, {
        method: "POST",
        cookie: owner.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtCross.document.id }) }
    );
    await billingDocAcceptRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents/${qtCross.document.id}/accept`, {
        method: "POST",
        cookie: owner.cookie,
        json: {},
      }),
      { params: Promise.resolve({ workspaceId: ws, documentId: qtCross.document.id }) }
    );
    const crossInstId = qtCross.installments[0].id;

    const matchBlockedByStandaloneRc = await billingInstMatchPaymentRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${crossInstId}/match-payment`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          actualReceivedSatang: 520_000,
          actualWhtSatang: 15_000,
          receivedDate: "2026-12-31",
          financeReceiptId: dupReceiptId,
        },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: crossInstId }) }
    );
    assert.equal(matchBlockedByStandaloneRc.status, 409);

    const crossInstAfterBlock = await db
      .prepare(
        "SELECT status, finance_id, finance_receipt_id FROM billing_installments WHERE workspace_id = ? AND id = ?"
      )
      .bind(ws, crossInstId)
      .first();
    assert.equal(crossInstAfterBlock.status, "planned");
    assert.equal(crossInstAfterBlock.finance_id, null);
    assert.equal(crossInstAfterBlock.finance_receipt_id, null);

    // Defense-in-depth: directly link paid installment to F_dup + R_dup while standalone RC is issued
    await db
      .prepare(
        "UPDATE billing_installments SET status = 'paid', finance_id = ?, finance_receipt_id = ?, actual_received_satang = 520000, actual_wht_satang = 15000, received_date = '2026-12-31' WHERE workspace_id = ? AND id = ?"
      )
      .bind(dupFinanceId, dupReceiptId, ws, crossInstId)
      .run();

    const counterBeforeBlockedRc = await db
      .prepare(
        "SELECT next_value FROM document_number_counters WHERE workspace_id = ? AND issuer_key = 'DEFAULT' AND doc_type = 'RC' AND fiscal_year = 2026 AND series_code = 'MAIN'"
      )
      .bind(ws)
      .first();

    const issueRcBlockedByStandalone = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${crossInstId}/issue-rc`, {
        method: "POST",
        cookie: owner.cookie,
        json: { issueDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: crossInstId }) }
    );
    assert.equal(issueRcBlockedByStandalone.status, 409);

    const issuedRcSummaryDup = await db
      .prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(net_payable_satang), 0) AS total FROM billing_documents WHERE workspace_id = ? AND doc_type = 'RC' AND finance_id = ? AND status = 'issued'"
      )
      .bind(ws, dupFinanceId)
      .first();
    assert.equal(Number(issuedRcSummaryDup.cnt), 1);
    assert.equal(Number(issuedRcSummaryDup.total), 520_000);

    const counterAfterBlockedRc = await db
      .prepare(
        "SELECT next_value FROM document_number_counters WHERE workspace_id = ? AND issuer_key = 'DEFAULT' AND doc_type = 'RC' AND fiscal_year = 2026 AND series_code = 'MAIN'"
      )
      .bind(ws)
      .first();
    assert.equal(Number(counterAfterBlockedRc.next_value), Number(counterBeforeBlockedRc.next_value));

    // Verify DB partial unique index uq_billing_documents_ws_active_rc_finance blocks direct duplicate insert
    const directInsertNow = Date.now();
    await assert.rejects(
      () =>
        db
          .prepare(
            `INSERT INTO billing_documents (
               id, workspace_id, doc_type, issuer_key, series_code, fiscal_year,
               doc_no, status, client_id, finance_id, issue_date, currency,
               vat_mode, vat_bps, pricing_mode, wht_bps,
               subtotal_satang, discount_satang, taxable_base_satang,
               vat_satang, gross_total_satang, wht_satang, net_payable_satang,
               issuer_snapshot_json, client_snapshot_json, payment_snapshot_json,
               template_version, archive_render_state,
               created_by, created_at, updated_at, version
             ) VALUES (
               ?, ?, 'RC', 'DEFAULT', 'MAIN', 2026,
               'RC-MAIN-2026-9999', 'issued', ?, ?, '2026-12-31', 'THB',
               'none', 0, 'gross', 0,
               520000, 0, 520000,
               0, 520000, 0, 520000,
               '{}', '{}', '{}',
               'v1', 'none',
               ?, ?, ?, 1
             )`
          )
          .bind(
            randomUUID(),
            ws,
            client.id,
            dupFinanceId,
            owner.userId,
            directInsertNow,
            directInsertNow
          )
          .run(),
      /UNIQUE constraint failed/i
    );

    // Recovery: void standalone RC -> installment issue-rc succeeds (201) -> standalone reissue blocked (409)
    const voidStandaloneDupRes = await billingDocVoidRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${standaloneDupIssued.document.id}/void`,
        {
          method: "POST",
          cookie: owner.cookie,
          json: { voidReason: "ยกเลิก RC อิสระเพื่อออกผ่านงวด QT" },
        }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: standaloneDupIssued.document.id }) }
    );
    assert.equal(voidStandaloneDupRes.status, 200);

    const issueRcAfterVoidRes = await billingInstIssueRcRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/installments/${crossInstId}/issue-rc`, {
        method: "POST",
        cookie: owner.cookie,
        json: { issueDate: "2026-12-31" },
      }),
      { params: Promise.resolve({ workspaceId: ws, installmentId: crossInstId }) }
    );
    assert.equal(issueRcAfterVoidRes.status, 201);

    const countsAfterRecovery = await db
      .prepare(
        "SELECT SUM(CASE WHEN status = 'issued' THEN 1 ELSE 0 END) AS issued_cnt, SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) AS void_cnt FROM billing_documents WHERE workspace_id = ? AND doc_type = 'RC' AND finance_id = ?"
      )
      .bind(ws, dupFinanceId)
      .first();
    assert.equal(Number(countsAfterRecovery.issued_cnt), 1);
    assert.equal(Number(countsAfterRecovery.void_cnt), 1);

    const reissueStandaloneDraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "RC",
          clientId: client.id,
          financeId: dupFinanceId,
          voidOfId: standaloneDupIssued.document.id,
          issueDate: "2026-12-31",
          vatMode: "none",
          whtBps: 0,
          items: [
            {
              description: "พยายามออกแทน RC อิสระหลังงวด QT ออกแล้ว",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 520_000,
              whtApplicable: false,
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(reissueStandaloneDraftRes.status, 201);
    const reissueStandaloneDraft = await reissueStandaloneDraftRes.json();

    const reissueStandaloneIssueRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${reissueStandaloneDraft.document.id}/issue`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: reissueStandaloneDraft.document.id }) }
    );
    assert.equal(reissueStandaloneIssueRes.status, 409);

    // Order 2: Installment match-payment + issue-rc first -> standalone RC on same finance_id returns 409
    const order2FinanceId = plannedMatched.installment.financeId;
    const standaloneOrder2DraftRes = await billingDocsRoute.POST(
      makeRequest(`/api/v1/workspaces/${ws}/billing/documents`, {
        method: "POST",
        cookie: owner.cookie,
        json: {
          docType: "RC",
          clientId: client.id,
          financeId: order2FinanceId,
          issueDate: "2026-12-31",
          vatMode: "none",
          whtBps: 0,
          items: [
            {
              description: "พยายามออก RC อิสระซ้ำกับ RC ของงวด QT",
              qtyX1000: 1000,
              unitLabel: "งาน",
              unitPriceSatang: 520_000,
              whtApplicable: false,
            },
          ],
        },
      }),
      { params: Promise.resolve({ workspaceId: ws }) }
    );
    assert.equal(standaloneOrder2DraftRes.status, 201);
    const standaloneOrder2Draft = await standaloneOrder2DraftRes.json();

    const standaloneOrder2IssueRes = await billingDocIssueRoute.POST(
      makeRequest(
        `/api/v1/workspaces/${ws}/billing/documents/${standaloneOrder2Draft.document.id}/issue`,
        { method: "POST", cookie: owner.cookie, json: {} }
      ),
      { params: Promise.resolve({ workspaceId: ws, documentId: standaloneOrder2Draft.document.id }) }
    );
    assert.equal(standaloneOrder2IssueRes.status, 409);

    const order2IssuedCnt = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM billing_documents WHERE workspace_id = ? AND doc_type = 'RC' AND finance_id = ? AND status = 'issued'"
      )
      .bind(ws, order2FinanceId)
      .first();
    assert.equal(Number(order2IssuedCnt.cnt), 1);
  });
});
