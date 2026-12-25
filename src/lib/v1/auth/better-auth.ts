import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import { normalizeEmail } from "@/lib/v1/auth/normalize";
import {
  provisionVerifiedUserAtomic,
  type ProvisionedUserResult,
} from "@/lib/v1/auth/provisioning";
import { DalError } from "@/lib/v1/dal/errors";
import {
  createEmailAdapter,
  type EmailAdapter,
  type EmailSendResult,
} from "@/lib/v1/email/index";
import {
  isHttpsUrl,
  normalizeRuntimeUrl,
  type V1RuntimeBindings,
} from "@/lib/v1/runtime/cloudflare";

export const OTP_LENGTH = 6;
export const OTP_EXPIRES_IN_SECONDS = 300;
export const OTP_ALLOWED_ATTEMPTS = 5;

export interface CreateV1AuthOptions {
  emailAdapter?: EmailAdapter;
  onEmailDeliveryFailure?: (failure: Extract<EmailSendResult, { ok: false }>) => void;
  onProvisioned?: (result: ProvisionedUserResult) => void;
}

interface DomainUserEpochRow {
  state: string;
  session_epoch: number;
}

interface AuthUserVerificationRow {
  id: string;
  email: string;
  name: string;
  emailVerified: number;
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

function defaultDisplayNameFromEmail(email: string): string {
  const localPart = email.split("@")[0]?.trim() ?? "";
  return localPart.length > 0 ? localPart.slice(0, 120) : "User";
}

/**
 * Request-scoped Passwordless Better Auth factory bound to the per-request Cloudflare D1 database.
 * - Password authentication and password hashing are completely disabled (Cloudflare Workers Free 10 ms CPU cap).
 * - Supports 6-digit hashed Email OTP (SHA-256 via Web Crypto) and optional Google OAuth with verified-email linking.
 * - Enforces atomic suspension + session_epoch ABA protection and idempotent domain provisioning on session creation.
 * Do not cache instances across requests because Workers bindings are request-scoped.
 */
export function createV1Auth(
  bindings: V1RuntimeBindings,
  options?: CreateV1AuthOptions
) {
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

  const hasGoogleProvider =
    Boolean(bindings.googleClientId) && Boolean(bindings.googleClientSecret);

  return betterAuth({
    // Better Auth 1.7.32 auto-detects Cloudflare D1Database via prepare/batch/exec
    // and disables interactive transactions automatically.
    database: bindings.db as unknown as Parameters<typeof betterAuth>[0]["database"],
    secret: bindings.betterAuthSecret,
    baseURL: normalizedBaseUrl,
    trustedOrigins,
    // D1-backed atomic rate limiting is enforced in src/lib/v1/auth/rate-limit.ts.
    rateLimit: {
      enabled: false,
    },
    user: {
      modelName: "auth_user",
    },
    session: {
      modelName: "auth_session",
    },
    account: {
      modelName: "auth_account",
      accountLinking: {
        enabled: true,
        // Keep trustedProviders empty so Better Auth never bypasses IdP email_verified checks.
        // Combined with requireLocalEmailVerified (default: true in better-auth@1.7.32) and
        // allowDifferentEmails: false, implicit linking requires identical emails verified on
        // both Google (email_verified === true) and the local auth_user (emailVerified === 1).
        trustedProviders: [],
        allowDifferentEmails: false,
      },
    },
    verification: {
      modelName: "auth_verification",
    },
    emailAndPassword: {
      enabled: false,
      // Fail-closed password hasher/verifier override ensures the upstream @better-auth/utils/password
      // memory-hard KDF is unreachable and never invoked on Cloudflare Workers Free (10 ms CPU cap).
      password: {
        hash: async () => {
          throw APIError.from("GONE", {
            code: "PASSWORD_AUTH_DISABLED",
            message: "Password authentication is disabled",
          });
        },
        verify: async () => {
          throw APIError.from("GONE", {
            code: "PASSWORD_AUTH_DISABLED",
            message: "Password authentication is disabled",
          });
        },
      },
    },
    ...(hasGoogleProvider
      ? {
          socialProviders: {
            google: {
              clientId: bindings.googleClientId!,
              clientSecret: bindings.googleClientSecret!,
            },
          },
        }
      : {}),
    plugins: [
      emailOTP({
        otpLength: OTP_LENGTH,
        expiresIn: OTP_EXPIRES_IN_SECONDS,
        allowedAttempts: OTP_ALLOWED_ATTEMPTS,
        storeOTP: "hashed",
        disableSignUp: false,
        sendVerificationOnSignUp: false,
        rateLimit: {
          window: 60,
          max: 100,
        },
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== "sign-in") {
            throw APIError.from("GONE", {
              code: "PASSWORD_AUTH_DISABLED",
              message: "Password authentication is disabled",
            });
          }

          const normalized = normalizeEmail(email);
          const adapter = options?.emailAdapter ?? createEmailAdapter(bindings);
          const sendResult = await adapter.sendOtpEmail({
            to: normalized,
            otp,
            expiresInMinutes: Math.max(1, Math.round(OTP_EXPIRES_IN_SECONDS / 60)),
          });

          if (!sendResult.ok) {
            // Delete the unused OTP verification row before failing closed so no stale OTP remains.
            await bindings.db
              .prepare("DELETE FROM auth_verification WHERE identifier = ?")
              .bind(`${type}-otp-${normalized}`)
              .run()
              .catch(() => {});

            options?.onEmailDeliveryFailure?.(sendResult);

            throw APIError.from("SERVICE_UNAVAILABLE", {
              code: "EMAIL_DELIVERY_FAILED",
              message: sendResult.retryable ? "retryable" : "non-retryable",
            });
          }
        },
      }),
    ],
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
            // 1. Close create-vs-suspend (and suspend+unsuspend ABA) races using monotonic
            //    users.session_epoch inside an atomic D1.batch().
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
              bindings.db
                .prepare(
                  "SELECT id, email, name, emailVerified FROM auth_user WHERE id = ? LIMIT 1"
                )
                .bind(session.userId),
            ]);

            const deletedCount = batchResults[0]?.meta?.changes ?? 0;
            const userAfter =
              (batchResults[1]?.results?.[0] as DomainUserEpochRow | undefined) ??
              null;
            const authUser =
              (batchResults[2]?.results?.[0] as
                | AuthUserVerificationRow
                | undefined) ?? null;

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

            // 2. Enforce verified email before allowing any session or domain provisioning.
            if (!authUser || authUser.emailVerified !== 1) {
              await bindings.db
                .prepare("DELETE FROM auth_session WHERE id = ?")
                .bind(session.id)
                .run()
                .catch(() => {});
              throw APIError.from("FORBIDDEN", {
                code: "EMAIL_UNVERIFIED",
                message: "Email is not verified",
              });
            }

            // 3. Idempotently provision domain user + Personal workspace atomically
            //    for both Email OTP and Google OAuth first-time verified sign-ins.
            //    Fail closed by deleting the newly created session on any conflict or DB error.
            const displayName =
              authUser.name.trim().length > 0
                ? authUser.name.trim().slice(0, 120)
                : defaultDisplayNameFromEmail(authUser.email);

            try {
              const provisioned = await provisionVerifiedUserAtomic(bindings.db, {
                authSubject: session.userId,
                email: authUser.email,
                displayName,
              });
              options?.onProvisioned?.(provisioned);
            } catch (error) {
              await bindings.db
                .prepare("DELETE FROM auth_session WHERE id = ?")
                .bind(session.id)
                .run()
                .catch(() => {});

              if (error instanceof DalError) {
                if (error.status === 409) {
                  throw APIError.from("CONFLICT", {
                    code: error.code,
                    message: "Account email conflict",
                  });
                }
                if (error.status === 403) {
                  throw APIError.from("FORBIDDEN", {
                    code: error.code,
                    message: error.message,
                  });
                }
              }

              throw APIError.from("SERVICE_UNAVAILABLE", {
                code: "SERVICE_UNAVAILABLE",
                message: "Unable to provision user account",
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
