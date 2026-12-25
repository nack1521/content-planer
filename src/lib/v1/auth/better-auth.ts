import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import {
  isHttpsUrl,
  normalizeRuntimeUrl,
  type V1RuntimeBindings,
} from "@/lib/v1/runtime/cloudflare";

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

interface DomainUserEpochRow {
  state: string;
  session_epoch: number;
}

async function readDomainUserStateAndEpoch(
  db: D1Database,
  authSubject: string
): Promise<DomainUserEpochRow | null> {
  return db
    .prepare(
      "SELECT state, session_epoch FROM users WHERE auth_issuer = 'better-auth' AND auth_subject = ? LIMIT 1"
    )
    .bind(authSubject)
    .first<DomainUserEpochRow>();
}

/**
 * Request-scoped Better Auth factory bound to the per-request Cloudflare D1 database.
 * Do not cache instances across requests because Workers bindings are request-scoped.
 */
export function createV1Auth(bindings: V1RuntimeBindings) {
  const normalizedBaseUrl =
    normalizeRuntimeUrl(bindings.betterAuthUrl, false) ??
    bindings.betterAuthUrl.trim();
  const baseOrigin = new URL(normalizedBaseUrl).origin;
  const trustedOrigins =
    bindings.trustedOrigins && bindings.trustedOrigins.length > 0
      ? bindings.trustedOrigins.map((origin) => new URL(origin.trim()).origin)
      : [baseOrigin];
  const useSecureCookies = isHttpsUrl(normalizedBaseUrl);
  const observedEpochByToken = new Map<string, number | null>();

  return betterAuth({
    // Better Auth 1.7.32 auto-detects Cloudflare D1Database via prepare/batch/exec
    // and disables interactive transactions automatically.
    database: bindings.db as unknown as Parameters<typeof betterAuth>[0]["database"],
    secret: bindings.betterAuthSecret,
    baseURL: normalizedBaseUrl,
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
            const userRow = await readDomainUserStateAndEpoch(
              bindings.db,
              session.userId
            );
            if (userRow !== null && userRow.state !== "active") {
              throw APIError.from("FORBIDDEN", {
                code: "USER_SUSPENDED",
                message: "User account is suspended",
              });
            }
            if (typeof session.token === "string" && session.token.length > 0) {
              observedEpochByToken.set(
                session.token,
                userRow ? userRow.session_epoch : null
              );
            }
          },
          after: async (session) => {
            // Close create-vs-suspend (and suspend+unsuspend ABA) races using monotonic
            // users.session_epoch inside an atomic D1.batch(): if state != 'active' or
            // session_epoch moved since before(), purge the newly created session and reject.
            const tokenKey =
              typeof session.token === "string" ? session.token : "";
            const hadObserved =
              tokenKey.length > 0 && observedEpochByToken.has(tokenKey);
            const epochBefore = hadObserved
              ? observedEpochByToken.get(tokenKey)!
              : undefined;
            if (tokenKey.length > 0) {
              observedEpochByToken.delete(tokenKey);
            }

            const deleteIfStaleStmt =
              typeof epochBefore === "number"
                ? bindings.db
                    .prepare(
                      `DELETE FROM auth_session
                       WHERE id = ?
                         AND EXISTS (
                           SELECT 1 FROM users
                           WHERE auth_issuer = 'better-auth'
                             AND auth_subject = ?
                             AND (state != 'active' OR session_epoch != ?)
                         )`
                    )
                    .bind(session.id, session.userId, epochBefore)
                : bindings.db
                    .prepare(
                      `DELETE FROM auth_session
                       WHERE id = ?
                         AND EXISTS (
                           SELECT 1 FROM users
                           WHERE auth_issuer = 'better-auth'
                             AND auth_subject = ?
                             AND state != 'active'
                         )`
                    )
                    .bind(session.id, session.userId);

            const batchResults = await bindings.db.batch([
              deleteIfStaleStmt,
              bindings.db
                .prepare(
                  "SELECT state, session_epoch FROM users WHERE auth_issuer = 'better-auth' AND auth_subject = ? LIMIT 1"
                )
                .bind(session.userId),
            ]);

            const deletedCount = batchResults[0]?.meta?.changes ?? 0;
            const userAfter =
              (batchResults[1]?.results?.[0] as DomainUserEpochRow | undefined) ??
              null;

            const epochChanged =
              typeof epochBefore === "number" &&
              (!userAfter || userAfter.session_epoch !== epochBefore);
            const nowSuspended =
              userAfter !== null && userAfter.state !== "active";

            if (deletedCount > 0 || nowSuspended || epochChanged) {
              if (nowSuspended) {
                await bindings.db
                  .prepare("DELETE FROM auth_session WHERE userId = ?")
                  .bind(session.userId)
                  .run()
                  .catch(() => {});
              } else if (epochChanged) {
                await bindings.db
                  .prepare("DELETE FROM auth_session WHERE id = ?")
                  .bind(session.id)
                  .run()
                  .catch(() => {});
              }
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
