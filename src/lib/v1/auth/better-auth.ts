import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { betterAuth } from "better-auth";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

// Native node:crypto scrypt under Workers nodejs_compat avoids slow pure-JS hashing.
const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTIONS = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 32 * 1024 * 1024,
} as const;

function deriveScryptKey(password: string, saltHex: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize("NFKC"),
      saltHex,
      SCRYPT_KEYLEN,
      SCRYPT_OPTIONS,
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(derivedKey);
      }
    );
  });
}

async function hashPassword(password: string): Promise<string> {
  const saltHex = randomBytes(16).toString("hex");
  const key = await deriveScryptKey(password, saltHex);
  return `${saltHex}:${key.toString("hex")}`;
}

async function verifyPassword(data: { hash: string; password: string }): Promise<boolean> {
  const parts = data.hash.split(":");
  if (parts.length !== 2) {
    return false;
  }
  const [saltHex, storedKeyHex] = parts;
  if (!saltHex || !storedKeyHex) {
    return false;
  }
  const storedKey = Buffer.from(storedKeyHex, "hex");
  if (storedKey.length !== SCRYPT_KEYLEN) {
    return false;
  }
  const derivedKey = await deriveScryptKey(data.password, saltHex);
  return timingSafeEqual(derivedKey, storedKey);
}

/**
 * Request-scoped Better Auth factory bound to the per-request Cloudflare D1 database.
 * Do not cache instances across requests because Workers bindings are request-scoped.
 */
export function createV1Auth(bindings: V1RuntimeBindings) {
  const baseOrigin = new URL(bindings.betterAuthUrl).origin;
  const useSecureCookies = bindings.betterAuthUrl.startsWith("https://");

  return betterAuth({
    // Better Auth 1.7.32 auto-detects Cloudflare D1Database via prepare/batch/exec
    // and disables interactive transactions automatically.
    database: bindings.db as unknown as Parameters<typeof betterAuth>[0]["database"],
    secret: bindings.betterAuthSecret,
    baseURL: bindings.betterAuthUrl,
    trustedOrigins: [baseOrigin],
    user: {
      modelName: "auth_user",
    },
    session: {
      modelName: "auth_session",
    },
    account: {
      modelName: "auth_account",
    },
    verification: {
      modelName: "auth_verification",
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      password: {
        hash: hashPassword,
        verify: verifyPassword,
      },
    },
    emailVerification: {
      // U02 wires the real transactional email provider via ctx.waitUntil().
      // Keep U01 silent and never log tokens or secrets.
      sendVerificationEmail: async () => {},
    },
    advanced: {
      useSecureCookies,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        secure: useSecureCookies,
      },
    },
  });
}
