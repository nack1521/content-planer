import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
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

async function isDomainUserSuspended(
  db: D1Database,
  authSubject: string
): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT state FROM users WHERE auth_issuer = 'better-auth' AND auth_subject = ? LIMIT 1"
    )
    .bind(authSubject)
    .first<{ state: string }>();
  return row !== null && row.state !== "active";
}

/**
 * Request-scoped Better Auth factory bound to the per-request Cloudflare D1 database.
 * Do not cache instances across requests because Workers bindings are request-scoped.
 */
export function createV1Auth(bindings: V1RuntimeBindings) {
  const baseOrigin = new URL(bindings.betterAuthUrl).origin;
  const trustedOrigins =
    bindings.trustedOrigins && bindings.trustedOrigins.length > 0
      ? bindings.trustedOrigins
      : [baseOrigin];
  const useSecureCookies = bindings.betterAuthUrl.startsWith("https://");

  return betterAuth({
    // Better Auth 1.7.32 auto-detects Cloudflare D1Database via prepare/batch/exec
    // and disables interactive transactions automatically.
    database: bindings.db as unknown as Parameters<typeof betterAuth>[0]["database"],
    secret: bindings.betterAuthSecret,
    baseURL: bindings.betterAuthUrl,
    trustedOrigins,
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
      // Single-use verification tokens and explicit EmailAdapter delivery are managed
      // by src/lib/v1/auth/service.ts so provider errors are never swallowed silently.
      sendOnSignUp: false,
      sendOnSignIn: false,
      sendVerificationEmail: async () => {},
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            if (await isDomainUserSuspended(bindings.db, session.userId)) {
              throw APIError.from("FORBIDDEN", {
                code: "USER_SUSPENDED",
                message: "User account is suspended",
              });
            }
          },
          after: async (session) => {
            // Close create-vs-suspend race window: if user became suspended during creation,
            // immediately purge all sessions for this auth_subject and reject.
            if (await isDomainUserSuspended(bindings.db, session.userId)) {
              await bindings.db
                .prepare("DELETE FROM auth_session WHERE userId = ?")
                .bind(session.userId)
                .run();
              throw APIError.from("FORBIDDEN", {
                code: "USER_SUSPENDED",
                message: "User account is suspended",
              });
            }
          },
        },
      },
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
