# Content Planner v1 Handoff — U01 (Runtime Spike & Architecture ADR)

- **Date:** 2026-12-25
- **Branch:** `v1-u01-spike` (branched from `v1` @ `13aa9fa`; `main`, `v0`, and `v1` untouched; no remote push)
- **Status:** COMPLETE (Local Verification Passed; Remote Preview intentionally deferred pending CP QA review)
- **Specification:** `/data/OpenBot/Shared/content-planner-v1/specs/P0-P1-SPEC.md` (U01 only; U02 not started)

## 1. Summary of Implemented Behavior

1. **Cloudflare Workers Runtime & OpenNext Adapter (`wrangler.jsonc`, `open-next.config.ts`, `next.config.ts`):**
   - Upgraded `next` and `eslint-config-next` from `16.3.5` to pinned `16.5.3` to satisfy `@opennextjs/cloudflare@1.21.2` (`peer next >=15.5.31 <16 || >=16.5.2`; `16.3.5` failed `ERESOLVE`).
   - Added `wrangler@4.177.0` (`node >=22.19.0`, verified on user-space Node `v24.24.0` outside repo) and generated `cloudflare-env.d.ts` via `npm run cf:types`.
   - Configured isolated `local`, `preview`, and `production` D1 (`DB`), KV (`FLAGS_KV`), and R2 (`MEDIA_BUCKET`) bindings with `compatibility_date: "2026-12-01"` and `["nodejs_compat", "global_fetch_strictly_public"]`.
   - Updated `src/proxy.ts` to bypass `/v1`, `/api/v1`, and `/api/auth` so v1 routes never touch v0 Supabase proxy code.
2. **D1 Migration Bootstrap (`d1/migrations/0001_v1_runtime_bootstrap.sql`):**
   - Created dedicated v1 D1 migration directory separate from `supabase/migrations/`.
   - Added bootstrap migration with Better Auth `1.7.32` tables (`auth_user`, `auth_session`, `auth_account`, `auth_verification`) and v1 domain `users` table (`auth_issuer`, `auth_subject`, `email_normalized`, `state`, `version`).
   - Updated `cf:d1:migrate:local` to pass `-y` (`--force`) for non-interactive execution.
3. **Fail-Closed Identity Adapter & Protected Runtime Spike (`src/lib/v1/`, `src/app/api/auth/[...all]/`, `src/app/api/v1/runtime-spike/`, `src/app/v1/runtime-spike/`):**
   - Implemented `validateRuntimeBindings()` and `getV1RuntimeBindings()` failing closed (`503 RUNTIME_BINDING_MISSING`) when Cloudflare context, D1, KV, R2, `BETTER_AUTH_SECRET` (>=32 chars, non-placeholder), or valid `BETTER_AUTH_URL` is missing.
   - Implemented request-scoped `createV1Auth(bindings)` using `better-auth@1.7.32` native Cloudflare D1 support and native `node:crypto.scrypt` + `timingSafeEqual`.
   - Implemented `resolveVerifiedIdentity(headers)` enforcing verified email (`403 EMAIL_UNVERIFIED`) and D1 `users.state` (`403 USER_SUSPENDED`), and returning `401 UNAUTHENTICATED` without valid session.
   - Built protected SSR page (`/v1/runtime-spike`), protected Server Action (`runRuntimeSpikeAction`), and protected API (`GET`/`POST /api/v1/runtime-spike`) exercising atomic D1 `batch()`, KV put/get/delete, and R2 put/get/delete with `Cache-Control: private, no-store`.
4. **Architecture ADR (`docs/adr/001-v1-runtime-and-identity.md`):**
   - Documented verified version compatibility matrix, Better Auth + D1 selection over dedicated Supabase Auth (with Workers CPU/scrypt, transactional email, and Turnstile caveats for U02), GitHub Actions `workflow_dispatch` Backoffice deploy/rollback adapter plan, and approved v1 exceptions to v0 `AGENTS.md`/`PROJECT.md`/`ARCHITECTURE.md`.

## 2. Files Changed / Added

- **Modified:** `.gitignore`, `eslint.config.mjs`, `next.config.ts`, `package.json`, `package-lock.json`, `src/proxy.ts`, `HANDOFF.md`
- **Added:**
  - `wrangler.jsonc`, `open-next.config.ts`, `cloudflare-env.d.ts`, `src/types/v1-env.d.ts`, `.dev.vars.example`
  - `d1/migrations/0001_v1_runtime_bootstrap.sql`
  - `src/lib/v1/runtime/cloudflare.ts`, `src/lib/v1/runtime/probe.ts`
  - `src/lib/v1/auth/better-auth.ts`, `src/lib/v1/auth/identity-adapter.ts`
  - `src/app/api/auth/[...all]/route.ts`, `src/app/api/v1/runtime-spike/route.ts`
  - `src/app/v1/layout.tsx`, `src/app/v1/runtime-spike/page.tsx`, `src/app/v1/runtime-spike/actions.ts`, `src/app/v1/runtime-spike/SpikeActionForm.tsx`
  - `tests/v1-runtime-spike.test.mjs`, `scripts/smoke-v1-workers.mjs`
  - `docs/adr/001-v1-runtime-and-identity.md`, `docs/handoffs/V1-U01-HANDOFF.md`

## 3. Checks Run & Actual Results

All commands executed with `PATH="/data/OpenBot/Shared/content-planner-v1/.tools/node/bin:$PATH"` and `NODE_OPTIONS="--max-old-space-size=1024"`:

1. `npm run cf:types` -> PASS (`cloudflare-env.d.ts` generated cleanly).
2. `rm -rf .wrangler && npm run cf:d1:migrate:local` -> PASS (9 SQL statements applied without prompt; verified 5 tables `auth_account`, `auth_session`, `auth_user`, `auth_verification`, `users` + `PRAGMA foreign_keys = 1`).
3. `npm run typecheck` -> PASS (0 errors).
4. `npm run lint` -> PASS (0 errors; 4 pre-existing inherited warnings in untouched v0 `tests/navigation-performance.test.mjs` and `tests/navigation-r1-fixture.mjs`).
5. `npm run test:v1:u01` -> PASS (6/6 fail-closed & contract tests).
6. Legacy non-Docker unit suites:
   - `tests/workflow.test.mjs`: 15/15 PASS
   - `tests/planner-list.test.mjs`, `tests/task-list.test.mjs`, `tests/task-content-search.test.mjs`: 19/19 PASS
   - `tests/accessibility.test.mjs`: 7/7 PASS
   - `tests/localization-scanner.test.mjs`: 5/5 PASS
   - `tests/editor-milestone4.test.mjs`: PASS
   - `tests/calendar-ideas-milestone5.test.mjs`: non-Supabase unit cases PASS; 2 Supabase RLS tests skipped/failed because Docker/local Supabase is absent on this host.
   - `tests/release-quality-milestone6.test.mjs`: 8/9 PASS; 1 pre-existing v0 failure (`PageLoading.tsx` `app.loading` key missing from v0 dictionaries, untouched in U01).
   - Full `npm test` (`tests/run-tests.mjs`): blocked by missing Docker (`npx supabase start`).
7. `NODE_OPTIONS="--max-old-space-size=1024" npm run cf:build` -> PASS (exit 0 in 45s; `.open-next/worker.js` generated; available RAM stayed ~1.9 GiB).
8. `timeout 180 npm run cf:smoke:local` -> PASS (exit 0 in 27s; temporary `.dev.vars` auto-deleted):
   - Case (a) missing `.dev.vars`/bindings -> `503 RUNTIME_BINDING_MISSING` on API, `/api/auth/get-session`, SSR, and Server Action.
   - Case (b) unauthenticated -> `401 UNAUTHENTICATED` on GET/POST API, SSR, and Server Action.
   - Case (c) unverified email -> Better Auth sign-up (117ms) + unverified sign-in blocked (`403`) + unverified active session rejected (`403 EMAIL_UNVERIFIED`) on API and SSR; verified sign-in took 93ms.
   - Case (d) verified user -> `200 OK` on SSR `/v1/runtime-spike`, `GET`/`POST /api/v1/runtime-spike` (D1 `batch()` + 5 tables + KV + R2 round-trips), and `runRuntimeSpikeAction` Server Action.
   - Case (e) suspended `users` row -> `403 USER_SUSPENDED` on API, SSR, and Server Action; switching back to `active` resolved `domainUserId` (`200 OK`).
   - Isolation check -> `/th/login` returned `200` without touching v0 Supabase.

## 4. Approved v1 Deviations from v0 `AGENTS.md`

Recorded in full in `docs/adr/001-v1-runtime-and-identity.md` §5: public sign-up (with Turnstile + email verification in U02), Cloudflare Workers + D1/KV/R2, Better Auth on D1, and Tailwind + shadcn/ui (from U04) supersede v0's private allow-list / Supabase / Vercel / no-component-library rules for v1 only.

## 5. Remaining Risks & Limits

- **Remote Cloudflare Preview not yet deployed:** Per Coordinator instruction, U01 verification is local-only until CP QA completes independent review; remote D1/KV/R2 resource IDs in `wrangler.jsonc` (`REPLACE_WITH_*`) await provisioning before remote preview.
- **Workers Free vs Paid CPU time for `scrypt`:** Native `node:crypto.scrypt` succeeded locally (117ms/93ms wall), but must be measured on remote Cloudflare Preview before U02 sign-off.
- **OpenNext Node.js Middleware Warning:** `src/proxy.ts` triggers OpenNext's experimental Node.js middleware warning; v1 routes bypass `src/proxy.ts` and enforce auth inside routes/DAL directly.
- **U02 Security Prerequisites:** `/api/auth/[...all]` in U01 has a no-op `sendVerificationEmail` and no Turnstile yet; do **not** expose `/api/auth` publicly on the internet before U02 wires Turnstile, rate limiting, and transactional email delivery.
- **Docker-less Host:** Legacy `npm test` (`npx supabase start` / pgTAP) cannot execute on this host.

## 6. Independent QA Verification Steps

```bash
export PATH="/data/OpenBot/Shared/content-planner-v1/.tools/node/bin:$PATH"
export NODE_OPTIONS="--max-old-space-size=1024"
cd /data/OpenBot/Shared/content-planner-v1/repo
git branch --show-current   # expect: v1-u01-spike
git rev-parse main v0 v1    # expect: all 13aa9fafd5375a53d3fa6399aac158f3b5f459b9
npm run cf:d1:migrate:local
npm run typecheck
npm run lint
npm run test:v1:u01
npm run cf:build
timeout 180 npm run cf:smoke:local
```
