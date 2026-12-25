# ADR-001: Content Planner v1 Runtime Stack, Identity Provider, and Deployment Adapter

- **Status:** Accepted — architecture decision; U01 local independently verified (238e5ec + CP QA); amended by Amendment 1 (gridQ Passwordless + Workers Free + `costudio.live`)
- **Date:** 2026-12-25
- **Unit:** U01 (Runtime Spike & Architecture ADR)
- **Specification Baseline:** `/data/OpenBot/Shared/content-planner-v1/specs/P0-P1-SPEC.md`
- **Git Baseline:** `v1` @ `13aa9fafd5375a53d3fa6399aac158f3b5f459b9` (`main` and `v0` untouched)

---

## 1. Context

Content Planner v1 evolves the personal v0 planner into a multi-tenant Personal + Team/Agency + KOL workspace running on Cloudflare Workers with D1, KV, and private R2 storage (`P0-P1-SPEC.md` §1). Before opening U02 (Auth/Tenancy) and U03 (DAL/Schema), U01 must prove with live runtime evidence that:

1. Next.js 16 App Router (including protected SSR routes and Server Actions) builds and executes cleanly under Cloudflare Workers (`workerd`) with D1, KV, and R2 bindings and fails closed when bindings are missing.
2. The Identity Provider decision for v1 is locked explicitly before U02 (`P0-P1-SPEC.md` §1 allows replacing the default Supabase Auth fallback via an ADR before U02, provided a maintained auth library is used instead of custom password/session crypto).
3. The Backoffice Deployment & Rollback adapter plan avoids running production builds on the constrained OpenBot host (2 vCPU, ~1.9 GiB available RAM, 0 swap, no root/Docker).
4. Approved v1 overrides to legacy v0 repository instructions (`AGENTS.md`, `PROJECT.md`, `ARCHITECTURE.md`) are formally documented.

---

## 2. Runtime & Adapter Compatibility (Verified Locally)

### 2.1 Why Next.js was upgraded from `16.3.5` to `16.5.3`

Running `npm install --dry-run @opennextjs/cloudflare@1.21.2 wrangler@4.177.0` against the v0 baseline (`next@16.3.5`) failed with `ERESOLVE`:

- `@opennextjs/cloudflare@1.21.2` requires `peer next@">=15.5.31 <16 || >=16.5.2"` (upstream minimum floor raised for Next.js 16 security patches and Adapter API alignment).
- Upgrading `next` and `eslint-config-next` to exact pinned `16.5.3` resolved peer dependencies cleanly without `--force` or `--legacy-peer-deps`.

### 2.2 Locked Version Matrix

| Component | v0 Baseline | v1 Locked Version | Observed Verification / Constraint |
|---|---|---|---|
| Node.js (user-space) | — | `v24.24.0` (LTS Krypton) | Satisfies `wrangler@4.177.0` engine `>=22.19.0`; installed outside repo at `/data/OpenBot/Shared/content-planner-v1/.tools/node` |
| `next` | `16.3.5` | `16.5.3` (exact) | Satisfies `@opennextjs/cloudflare@1.21.2` (`>=16.5.2`); `next build` + `opennextjs-cloudflare build` passed in 45s with `NODE_OPTIONS="--max-old-space-size=1024"` |
| `eslint-config-next` | `16.3.5` | `16.5.3` (exact) | Matched to `next@16.5.3`; `npm run lint` passed with 0 errors |
| `@opennextjs/cloudflare` | — | `1.21.2` (exact) | Pulls `@opennextjs/aws@4.3.1`; built `.open-next/worker.js` cleanly |
| `wrangler` | — | `4.177.0` (exact) | Includes `workerd@1.20261217.1`; local D1 migrations (`-y`), `wrangler types`, and `wrangler dev --local` verified |
| `better-auth` | — | `1.7.32` (exact) | Native `D1Database` auto-detection (`prepare`/`batch`/`exec`, `transaction: false`); verified inside local `workerd` |
| Workers compatibility | — | `compatibility_date: "2026-12-01"`, flags `["nodejs_compat", "global_fetch_strictly_public"]` | Required for `node:crypto` native scrypt and OpenNext Node.js runtime compatibility |

### 2.3 Middleware / `src/proxy.ts` Caveat Observed During Build

During `opennextjs-cloudflare build`, OpenNext emitted:

> `WARN Node.js middleware support is experimental in cloudflare, and not officially maintained by OpenNext maintainers. Use at your own risk.`

**Architectural rule for v1:**
- `src/proxy.ts` explicitly bypasses `/v1`, `/api/v1`, and `/api/auth` (both via `isV1Route()` and `config.matcher`) so v1 never executes v0 Supabase proxy code, even if v0 env vars exist.
- v1 **never** relies on `src/proxy.ts` as a security boundary. Every protected SSR page, Route Handler, and Server Action validates Cloudflare bindings, Better Auth session state, email verification, and D1 user/workspace status directly inside the route/DAL (`resolveVerifiedIdentity` -> `resolveScope` in U02–U03), strictly fail-closed (`503` on missing bindings, `401` on missing/invalid session, `403` on unverified/suspended user).

---

## 3. Identity Provider Decision

### 3.1 Options Compared

| Criterion | Option (A): Better Auth `1.7.32` + Native Cloudflare D1 **(Selected)** | Option (B): Dedicated Supabase Auth Project (v1-only) |
|---|---|---|
| Cloudflare-native footprint | Single platform (Workers + D1 + KV + R2) | Dual vendor (Cloudflare + external Supabase Auth) |
| 7-day inactivity pause risk | **None** | **High on Free tier** (auto-pauses after 7 days idle, breaking sign-in; Pro costs $25/mo just for auth) |
| Auth verification latency | Local D1 binding inside Workers network | Extra outbound HTTPS/JWKS hop to external Supabase Auth |
| Backup & account recovery | Unified with D1 backups (`auth_*` + `users` + business tables in one D1 database) | Split recovery domain (D1 backup alone cannot recover auth accounts) |
| Password & session crypto | Maintained library (`better-auth@1.7.32`) with native `node:crypto` `scrypt` + `timingSafeEqual` under `nodejs_compat` | Maintained hosted auth service |
| Transactional email | Requires external email provider (e.g., Resend/Postmark) in U02 | Built-in free SMTP is ~2 emails/hr (unsuitable for public sign-up); also requires external SMTP/Resend for real public use |
| Schema boundary | Prefixed tables (`auth_user`, `auth_session`, `auth_account`, `auth_verification`) mapped to `users(auth_issuer='better-auth', auth_subject)` via `IdentityAdapter` | External UUID mapped to `users(auth_issuer='supabase', auth_subject)` |
| Workers CPU constraint | Must respect Workers CPU budget for `scrypt` (see §3.3) | Hashing offloaded to Supabase servers |

### 3.2 Decision

**Select Option (A): Better Auth (`1.7.32`) with its native Cloudflare D1 adapter**, isolated behind `src/lib/v1/auth/identity-adapter.ts` (`IdentityAdapter` / `resolveVerifiedIdentity`).

This ADR formally supersedes the `P0-P1-SPEC.md` §1 default fallback to Supabase Auth prior to U02, while upholding every security invariant in §1, §4.2, and §5:
- Maintained open-source authentication library (no homegrown session/password crypto).
- Request-scoped instantiation (`createV1Auth(bindings)`) bound per request to `env.DB`, never cached globally.
- `email_verified` enforced both at sign-in (`requireEmailVerification: true`) and on every protected read/write in `resolveVerifiedIdentity()` (`403 EMAIL_UNVERIFIED`).
- Domain `users` table enforces `(auth_issuer, auth_subject)` uniqueness and `state IN ('active', 'suspended')` (`403 USER_SUSPENDED` takes effect immediately on the next request from D1).
- Local `workerd` runtime evidence measured **local wall-clock time** (not Cloudflare edge CPU time) for native `node:crypto` scrypt (`N=16384, r=8, p=1`): **117 ms** for sign-up + D1 insert and **93 ms** for sign-in + D1 session creation.

### 3.3 Mandatory Safeguards & Caveats for U02 / Remote Preview

1. **Workers CPU Tier & Scrypt Verification:** Cloudflare Workers Free tier enforces a tight per-request CPU cap (documented 10 ms), while higher CPU limits (e.g., up to 30 s configurable on Paid plans) are **not** treated as verified until measured directly on the deployed target Cloudflare plan in U02. Native `node:crypto.scrypt` (`N=16384, r=8, p=1`) ran locally in `workerd` (117 ms / 93 ms wall time), which is **not** a substitute for remote edge CPU benchmarking. Production public auth must be verified against the actual deployed plan's CPU budget before public release.
2. **Transactional Email Provider (U02):** Better Auth does not ship an email delivery gateway. U02 must wire a dedicated transactional email provider (e.g., Resend or Postmark over HTTPS `fetch`) for email verification and workspace invitations, dispatched asynchronously via `ctx.waitUntil()` so outbound SMTP/API latency never stalls auth requests.
3. **Abuse & Bot Protection (U02):** Before exposing public sign-up on any remote URL, U02 must enforce Cloudflare Turnstile server-side verification prior to user creation, per-IP/per-email throttling, and strict Origin/CSRF checks on cookie mutations.
4. **D1 Transaction Semantics:** Better Auth's built-in `D1SqliteDialect` automatically disables interactive transactions (`transaction: false`). All domain multi-step writes in U02–U03 (e.g., Personal workspace provisioning, owner transfer, invites) must use atomic `D1Database.batch()` with guarded constraints per `P0-P1-SPEC.md` §5.

---

## 4. Deployment & Rollback Adapter Plan for Backoffice (U11)

### 4.1 Options Compared

| Criterion | GitHub Actions `workflow_dispatch` **(Selected Primary Adapter)** | Direct Cloudflare Workers API from Backoffice |
|---|---|---|
| Build location | GitHub-hosted runner (isolated, repeatable, >=7 GB RAM); **zero builds on OpenBot host** | Cannot build Next.js/OpenNext from source; still requires a pre-built CI artifact |
| Artifact provenance | Directly bound to immutable Git commit SHA + workflow run log + build checksum | Requires separate external artifact registry and build pipeline |
| Migration + rollback safety | Can enforce pre-deploy `wrangler d1 migrations apply --remote` and **schema compatibility check** before rolling back Worker code | Raw Cloudflare Version rollback does not validate D1 schema expand/contract compatibility on its own |
| Least-privilege credentials | Backoffice holds only a fine-grained GitHub token scoped to `actions:write` on the deploy/rollback workflow (cannot push code or directly mutate Cloudflare resources) | Backoffice would need broad Cloudflare Workers/D1 write tokens |
| Status & idempotency | Backoffice records `ops_commands` row with partial unique lock, triggers `workflow_dispatch` with `idempotency_key`, and reconciles status via signed callback + read-only polling | Requires custom orchestration logic in Worker |

### 4.2 Decision

Adopt **GitHub Actions `workflow_dispatch` as the single controlled execution adapter** for both `deploy` and `rollback` commands in U11, paired with **read-only Cloudflare Workers Versions / Deployments metadata reads** for Backoffice status visibility:

1. **No production builds on OpenBot host:** Local OpenBot machine (~1.9 GiB RAM, 0 swap) is strictly limited to local dev/verification with `NODE_OPTIONS="--max-old-space-size=1024"`. All remote Preview and Production builds execute on GitHub Actions runners.
2. **Immutable Build & Release Flow:**
   - CI builds `.open-next/worker.js` + static assets from a tagged/pinned Git commit SHA.
   - Records the target schema compatibility version (expand/contract contract) alongside the Worker Version ID.
   - Runs `wrangler d1 migrations apply DB --remote --env <preview|production> -y` strictly against the target environment's isolated D1 database.
   - Deploys via `opennextjs-cloudflare deploy --env <preview|production>`.
3. **Safe Rollback Flow:**
   - Backoffice checks `ops_commands` partial unique constraint (at most one active `deploy`/`rollback` per environment).
   - Dispatches the rollback workflow with the immutable target release/version ref and `idempotency_key`.
   - Workflow verifies that the target artifact's minimum/maximum supported D1 schema version is backward-compatible with the currently applied D1 migration; incompatible rollbacks are **blocked** (code rollback never drops or rewinds D1 data).
   - Promotes the previous immutable Cloudflare Worker version via Wrangler/Workers Versions API and reports completion via signed webhook/status reconciliation.
4. **Environment Isolation (`wrangler.jsonc`):**
   - `local`, `preview`, and `production` define strictly separated Worker names, D1 databases, KV namespaces, R2 buckets, secrets (`BETTER_AUTH_SECRET`), and `BETTER_AUTH_URL` callback origins.
   - Legacy v0 Vercel deployment and v0 Supabase project are never referenced or modified.

---

## 5. Approved v1 Overrides to Legacy v0 Repository Docs

Per `P0-P1-SPEC.md` §1 and Coordinator authorization, the following constraints in v0 `AGENTS.md`, `PROJECT.md`, and `ARCHITECTURE.md` are explicitly superseded **for v1 (`v1` branch and its feature branches) only**:

| Area | Legacy v0 Constraint (`AGENTS.md` / `ARCHITECTURE.md`) | Approved v1 Override (`P0-P1-SPEC.md` §1 + ADR-001) |
|---|---|---|
| Account access | Private single-owner allow-list (`ALLOWED_EMAILS`), public sign-up disabled | Public sign-up with verified email + Cloudflare Turnstile (U02), Personal + Team/Agency workspaces |
| Database & storage | Supabase Postgres + RLS + Supabase Storage | Cloudflare D1 (`d1/migrations/`), Cloudflare KV (feature flags), private Cloudflare R2 (media/slips/invoices) |
| Authentication | Supabase Auth (`@supabase/ssr`) | Better Auth (`1.7.32`) native D1 adapter behind `IdentityAdapter` (this ADR) |
| Hosting / runtime | Vercel | Cloudflare Workers via `@opennextjs/cloudflare@1.21.2` + `wrangler@4.177.0` |
| UI components | No component library | Tailwind CSS v4 + `shadcn/ui` (introduced from U04) |

**Unchanged rules that remain strictly enforced in v1:**
- Bilingual Thai/English UI parity (`th` / `en`), `Asia/Bangkok` date semantics, no automatic translation of user-written content.
- Strict privacy and tenant isolation (zero cross-tenant or private-personal leakage, `private, no-store` tenant responses).
- Semantic HTML, keyboard accessibility, mobile-safe responsive layouts.
- No social-network auto-publishing.
- Mandatory verification gates (`typecheck`, `lint`, `build`, contract/security tests) before handoff.
- `main`, `v0`, legacy `supabase/` migrations, and live v0 Vercel/Supabase environments remain untouched.

---

## 6. Verification Evidence, Remaining Limits, and Gate Transfer (U01 -> U02)

### 6.1 Verified Locally in U01 (`238e5ec` + Independent CP QA)

- `npm run cf:types`: generated `cloudflare-env.d.ts` cleanly from `wrangler.jsonc`.
- `npm run cf:d1:migrate:local`: applied `d1/migrations/0001_v1_runtime_bootstrap.sql` non-interactively (`-y`); confirmed all 5 tables (`auth_account`, `auth_session`, `auth_user`, `auth_verification`, `users`) and `PRAGMA foreign_keys = 1`.
- `npm run typecheck`: 0 errors.
- `npm run lint`: 0 errors (4 inherited warnings in untouched v0 `tests/navigation-*.mjs` files).
- `npm run test:v1:u01`: 6/6 fail-closed unit/contract tests passed.
- `NODE_OPTIONS="--max-old-space-size=1024" npm run cf:build`: passed in 45s (exit 0; ~1.9 GiB RAM available before/after).
- `npm run cf:smoke:local`: passed all 5 live local `workerd` scenarios plus `/th/login` 200 isolation check, with temporary `.dev.vars` removed automatically. Exact transport behavior observed:
  - **API routes** (`/api/v1/runtime-spike`, `/api/auth/[...all]`): return actual HTTP status codes `503` (`RUNTIME_BINDING_MISSING`), `401` (`UNAUTHENTICATED`), `403` (`EMAIL_UNVERIFIED` / `USER_SUSPENDED`), and `200` (`OK`) with `Cache-Control: private, no-store`.
  - **SSR route** (`/v1/runtime-spike`): renders the fail-closed denial status/code in-page (`data-runtime-spike-state="denied"`, `data-runtime-spike-status`, `data-runtime-spike-code`) without exposing protected data or action UI; renders verified state when authenticated and verified.
  - **Server Action** (`runRuntimeSpikeAction`): returns structured denial status/code (`httpStatus: 503 | 401 | 403`, `code`) or verified probe results (`httpStatus: 200`, `d1Ok`/`kvOk`/`r2Ok`) inside the Server Action payload over HTTP `200`.
- **Scope precision on local smoke coverage:**
  - `npm run cf:smoke:local` Case (a) tested missing auth environment variables (`.dev.vars` absent: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`); actual removal of `DB` (D1), `FLAGS_KV` (KV), and `MEDIA_BUCKET` (R2) bindings in runtime was verified via CP QA's supplemental check.
  - `npm run cf:smoke:local` Case (c) simulated email verification by updating `auth_user.emailVerified` directly on a local D1 test row; no real outbound verification email was sent in U01.
  - Measured sign-up (117 ms) and sign-in (93 ms) durations are **local `workerd` wall-clock times**, not Cloudflare edge CPU time measurements; the 30s Workers Paid CPU ceiling is **not** considered verified until measured on the actual deployed Cloudflare plan.
  - Legacy Docker-backed `npm test` (`npx supabase start` / pgTAP) cannot run on this Docker-less host; non-Docker legacy unit suites were verified separately.

### 6.2 Official Gate Transfer from U01 to U02 (Approved by CP Coordinator)

The following items are formally transferred out of U01 and become **mandatory acceptance gates in U02** before public preview/sign-up exposure:

1. **Isolated Cloudflare Preview deployment:** Provision and deploy isolated preview D1, KV, R2, secrets, and callback URLs (strictly separated from production and untouched v0).
2. **Real Cloudflare edge CPU measurement for `scrypt`:** Benchmark `node:crypto.scrypt` CPU time on the actual deployed Cloudflare Preview plan (replacing local 117/93 ms wall-clock estimates; do not assume a 30s ceiling without live plan measurement).
3. **Real transactional email delivery (Resend):** Wire Resend for email verification and workspace invitations (dispatched via `ctx.waitUntil()`), replacing the U01 D1-row verification simulation.
4. **Abuse protection:** Enforce Cloudflare Turnstile server-side verification and auth/invite rate limiting before exposing public sign-up.
5. **Full session revocation on suspension:** Ensure suspending a user (`users.state = 'suspended'`) revokes active auth sessions in addition to request-time D1 checks.
6. **Mandatory active `domainUserId` enforcement:** Require a provisioned, active `users` row (`domainUserId !== null`) across every real business/data route and DAL call (tightening the U01 bootstrap spike where `domainUserId` could still be `null`).
7. **Separate D1 outage (`503`) from unauthenticated (`401`):** Distinguish D1/runtime dependency errors (`503`) cleanly from invalid/missing sessions (`401`) inside identity resolution instead of collapsing caught errors into `401`.
8. **Non-blocker tooling cleanup:** Update `scripts/smoke-v1-workers.mjs` in U02 to use an isolated Wrangler persistence directory (`--persist-to`) rather than removing `.wrangler` directly.

---

## 7. Amendment 1 (2026-12-25): Passwordless Auth for gridQ on Cloudflare Workers Free

- **Approval:** Approved by Nack (`preview-bindings.json` updated `2026-12-25T11:33:25.000Z`).
- **Scope:** Supersedes the password/`scrypt` portions of §2.2, §3.1–§3.3, and §6.2 Gate #2 while preserving all U01 historical verification records above verbatim.

### 7.1 Decision: Replace `emailAndPassword` (`scrypt`) with Passwordless Google OAuth + 6-Digit Email OTP

To run **gridQ** (Content Planner v1) cleanly on **Cloudflare Workers Free ($0/month, 10 ms per-request CPU cap)** without risking CPU timeouts from memory-hard password hashing:

1. **Zero `scrypt` / Fail-Closed Password Auth Removal:**
   - `src/lib/v1/` and the compiled OpenNext Worker bundle (`.open-next/worker.js`) contain zero references to `scrypt`.
   - `emailAndPassword` is permanently disabled (`enabled: false`) and paired with fail-closed `emailAndPassword.password.{hash,verify}` overrides that throw HTTP `410` (`PASSWORD_AUTH_DISABLED`). This ensures the upstream `@better-auth/utils/password` (`scrypt`) module bundled in the upstream `better-auth@1.7.32` server chunk is unreachable and never invoked at runtime.
   - Legacy password, password-reset, and link-based verification routes under `/api/auth/*` (`/sign-up/*`, `/sign-in/email`, `/forget-password*`, `/reset-password*`, `/email-otp/request-password-reset`, `/email-otp/reset-password`, `/email-otp/check-verification-otp`, `/email-otp/verify-email`, `/verify-email`, `/send-verification-email`) fail closed with HTTP `410` (`PASSWORD_AUTH_DISABLED`) and `Cache-Control: private, no-store`.
2. **6-Digit Email OTP (`better-auth/plugins` `emailOTP`):**
   - `otpLength: 6`, `expiresIn: 300` (5 minutes), `allowedAttempts: 5`, `storeOTP: "hashed"` (SHA-256 via Web Crypto — Better Auth's OTP verification rows in `auth_verification` store only SHA-256 hashes and never plaintext OTPs; only `LocalMockEmailAdapter`, strictly restricted to `CP_ENV=local|test`, records mock test email copies in D1 for automated local testing; actual edge CPU time will be measured from Cloudflare Workers Free Preview telemetry).
   - `POST /api/v1/auth/otp/send` (and intercepted `POST /api/auth/email-otp/send-verification-otp`) enforces CSRF/Origin, mass-assignment checks, D1 atomic rate limiting (`otp_send` per-IP + per-email + 60s cooldown), and **server-side Cloudflare Turnstile verification** before generating any OTP or dispatching email.
   - `sendVerificationOTP` explicitly awaits `EmailAdapter.sendOtpEmail(...)`; delivery errors delete any unused OTP verification row and return `503 EMAIL_DELIVERY_FAILED` (`retryable`) without swallowing errors.
   - `POST /api/v1/auth/otp/verify` (and intercepted `POST /api/auth/sign-in/email-otp`) enforces CSRF/Origin, `otp_verify` rate limiting, `/^\d{6}$/` validation, verified-email atomic domain provisioning, and secure session cookies (`HttpOnly`, `SameSite=Lax`, `Secure` on HTTPS).
3. **Google OAuth + Verified-Email Account Linking:**
   - `socialProviders.google` is enabled only when both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are configured; otherwise `POST /api/v1/auth/google` (and `/api/auth/sign-in/social`) fails closed with `503 PROVIDER_NOT_CONFIGURED`.
   - Strict redirect validation restricts `callbackURL`, `errorCallbackURL`, and `newUserCallbackURL` to same-origin relative paths (`/` non-`//`) or configured `TRUSTED_ORIGINS` (open-redirect prevention).
   - `account.accountLinking` is enabled with `trustedProviders: []` and `allowDifferentEmails: false` (`requireLocalEmailVerified` defaults to `true` in `better-auth@1.7.32`), so implicit account linking is permitted only when emails match and email verification is confirmed on both Google (`email_verified === true`) and the local user (`emailVerified === 1`). Linked accounts share one `auth_user.id` (`auth_subject`), while domain `users` continues to forbid merging distinct `auth_subject`s (`409 CONFLICT`).
4. **Atomic Provisioning & Suspension Safety:**
   - `databaseHooks.session.create.before` and `.after` retain atomic `users.session_epoch` + suspension ABA race protection and run idempotent `provisionVerifiedUserAtomic` on first verified sign-in for both Email OTP and Google OAuth (0 domain rows before verification; fail-closed session deletion on unverified email, `409 CONFLICT`, or `503`).

### 7.2 Brand, Worker Names, Custom Domains, and Resend Domain (Option B)

| Environment | Worker Name | Custom Domain / URL | `workers.dev` | Resend Sender / Domain |
|---|---|---|---|---|
| Local | `gridq-local` | `http://127.0.0.1:8787` (no `routes`) | local only | `LocalMockEmailAdapter` (local/test only) |
| Preview | `gridq-dev` | `https://gridq-dev.costudio.live` (fallback `https://gridq-dev.apirach-n13.workers.dev`) | `true` | `gridQ <noreply@costudio.live>` (Resend domain `costudio.live`; preview fallback `onboarding@resend.dev` until DNS verified) |
| Production | `gridq` | `https://gridq.costudio.live` | `false` | `gridQ <noreply@costudio.live>` (`costudio.live`) |

- Google OAuth callback URLs:
  - Preview: `https://gridq-dev.costudio.live/api/auth/callback/google`
  - Production: `https://gridq.costudio.live/api/auth/callback/google`
- Turnstile Preview widget: `gridq-dev` covering `gridq-dev.costudio.live` and `gridq-dev.apirach-n13.workers.dev`.

### 7.3 Updated Gate #2 (Supersedes §6.2 Gate #2)

- **Gate #2 (Amended — Zero `scrypt` & Workers Free CPU Budget):**
  - Verify via static checks (`grep`) that zero `scrypt` references exist in `src/lib/v1/` and `.open-next/worker.js`, and verify via automated tests that `emailAndPassword.enabled = false` paired with fail-closed `emailAndPassword.password.{hash,verify}` (`410 PASSWORD_AUTH_DISABLED`) renders the upstream `@better-auth/utils/password` (`scrypt`) module bundled inside the `better-auth@1.7.32` server chunk unreachable and unused at runtime.
  - On the deployed Preview Worker (`gridq-dev.costudio.live`, Cloudflare Workers Free plan), verify actual Cloudflare Workers Free telemetry confirms per-request CPU time stays within the **10 ms CPU cap** (updated by the Post-OTP Preview CPU Telemetry Note below). Per Nack's 2026-12-25 rollout approval, initial Preview validation runs **Email OTP via Resend + Turnstile first**, while Google OAuth remains fail-closed (`503 PROVIDER_NOT_CONFIGURED`) until `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are added in a subsequent step.
- **Post-OTP Preview CPU Telemetry Note (2026-12-25):**
  - Live measurement on `gridq-dev.costudio.live` after deploying the passwordless Email OTP flow (30 requests, 0 Worker errors, `subrequests: 3`, `.open-next/worker.js` `scrypt` count = `0`) recorded `cpuTimeP50 = 136.8 ms`, `cpuTimeP99 = 675.7 ms`, and `durationP50 = 156.6 ms`.
  - This confirms that the Next.js/OpenNext runtime baseline exceeds the 10 ms Workers Free CPU target even with zero `scrypt` execution.
  - Decision (approved by Nack; aligned with `P0-P1-SPEC.md` §8.3 and `preview-bindings.json`): `gridq-dev` Preview continues with `0` Worker errors for U02 closure after QA, while upgrading to **Cloudflare Workers Paid (`$5/month`)** plus live Paid CPU telemetry verification is a mandatory U06 release gate before public Production launch on `gridq.costudio.live`.
