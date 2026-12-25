-- Content Planner v1 (Cloudflare D1) — Migration 0001: Runtime & Identity Bootstrap
-- Scope: U01 foundation tables only. Does not modify v0 Supabase schema.
-- Identity provider tables match better-auth@1.7.32 compileMigrations() with auth_ prefix.

CREATE TABLE "auth_user" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL UNIQUE,
  "emailVerified" INTEGER NOT NULL DEFAULT 0 CHECK ("emailVerified" IN (0, 1)),
  "image" TEXT,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL
);

CREATE TABLE "auth_session" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "expiresAt" DATE NOT NULL,
  "token" TEXT NOT NULL UNIQUE,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "userId" TEXT NOT NULL REFERENCES "auth_user" ("id") ON DELETE CASCADE
);

CREATE TABLE "auth_account" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "accountId" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "auth_user" ("id") ON DELETE CASCADE,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "idToken" TEXT,
  "accessTokenExpiresAt" DATE,
  "refreshTokenExpiresAt" DATE,
  "scope" TEXT,
  "password" TEXT,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL
);

CREATE TABLE "auth_verification" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "identifier" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "expiresAt" DATE NOT NULL,
  "createdAt" DATE NOT NULL,
  "updatedAt" DATE NOT NULL
);

CREATE INDEX "auth_session_userId_idx" ON "auth_session" ("userId");
CREATE INDEX "auth_account_userId_idx" ON "auth_account" ("userId");
CREATE INDEX "auth_verification_identifier_idx" ON "auth_verification" ("identifier");

-- Core v1 domain user identity mapping (P0-P1-SPEC §4.2).
-- Authorization relies on (auth_issuer, auth_subject) + active state, never raw email alone.
CREATE TABLE "users" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "auth_issuer" TEXT NOT NULL,
  "auth_subject" TEXT NOT NULL,
  "display_name" TEXT NOT NULL,
  "email_normalized" TEXT NOT NULL,
  "email_verified_at" INTEGER,
  "state" TEXT NOT NULL DEFAULT 'active' CHECK ("state" IN ('active', 'suspended')),
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" > 0),
  UNIQUE ("auth_issuer", "auth_subject"),
  UNIQUE ("email_normalized")
);
