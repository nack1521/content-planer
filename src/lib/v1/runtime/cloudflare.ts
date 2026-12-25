import { getCloudflareContext } from "@opennextjs/cloudflare";

export interface V1RuntimeBindings {
  db: D1Database;
  flagsKv: KVNamespace;
  mediaBucket: R2Bucket;
  betterAuthSecret: string;
  betterAuthUrl: string;
  cpEnv: string;
  turnstileSecretKey?: string;
  resendApiKey?: string;
  emailFrom?: string;
  allowLocalMockProviders?: boolean;
  trustedOrigins?: string[];
}

export type RuntimeBindingResult =
  | { ok: true; bindings: V1RuntimeBindings }
  | { ok: false; code: "RUNTIME_BINDING_MISSING"; missing: string[] };

const MIN_AUTH_SECRET_LENGTH = 32;

function hasD1Shape(value: unknown): value is D1Database {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as D1Database).prepare === "function" &&
    typeof (value as D1Database).batch === "function" &&
    typeof (value as D1Database).exec === "function"
  );
}

function hasKvShape(value: unknown): value is KVNamespace {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as KVNamespace).get === "function" &&
    typeof (value as KVNamespace).put === "function" &&
    typeof (value as KVNamespace).delete === "function"
  );
}

function hasR2Shape(value: unknown): value is R2Bucket {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as R2Bucket).get === "function" &&
    typeof (value as R2Bucket).put === "function" &&
    typeof (value as R2Bucket).delete === "function" &&
    typeof (value as R2Bucket).head === "function"
  );
}

function isValidRuntimeUrl(
  value: unknown,
  requireHttps: boolean
): value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(value.trim());
    if (requireHttps) {
      return parsed.protocol === "https:";
    }
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isValidAuthSecret(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length >= MIN_AUTH_SECRET_LENGTH &&
    !value.startsWith("replace-with-")
  );
}

function normalizeOptionalSecret(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("replace-with-")) {
    return undefined;
  }
  return trimmed;
}

function parseTrustedOrigins(
  betterAuthUrl: string,
  extraOrigins: unknown,
  requireHttps: boolean
): { ok: true; origins: string[] } | { ok: false } {
  const origins = new Set<string>();
  origins.add(new URL(betterAuthUrl.trim()).origin);

  if (typeof extraOrigins === "string" && extraOrigins.trim().length > 0) {
    for (const entry of extraOrigins.split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) {
        continue;
      }
      if (trimmed === "*") {
        return { ok: false };
      }
      try {
        const parsed = new URL(trimmed);
        const protocolAllowed = requireHttps
          ? parsed.protocol === "https:"
          : parsed.protocol === "http:" || parsed.protocol === "https:";
        if (!protocolAllowed) {
          return { ok: false };
        }
        origins.add(parsed.origin);
      } catch {
        return { ok: false };
      }
    }
  }

  return { ok: true, origins: [...origins] };
}

export function isLocalMockProviderAllowed(bindings: V1RuntimeBindings): boolean {
  return (
    (bindings.cpEnv === "local" || bindings.cpEnv === "test") &&
    bindings.allowLocalMockProviders === true
  );
}

export function validateRuntimeBindings(
  env: Partial<CloudflareEnv> | undefined | null
): RuntimeBindingResult {
  if (!env || typeof env !== "object") {
    return {
      ok: false,
      code: "RUNTIME_BINDING_MISSING",
      missing: [
        "CLOUDFLARE_CONTEXT",
        "DB",
        "FLAGS_KV",
        "MEDIA_BUCKET",
        "BETTER_AUTH_SECRET",
        "BETTER_AUTH_URL",
      ],
    };
  }

  const cpEnv =
    typeof env.CP_ENV === "string" && env.CP_ENV.trim().length > 0
      ? env.CP_ENV.trim()
      : "unknown";
  const isLocalOrTest = cpEnv === "local" || cpEnv === "test";
  const requireHttps = !isLocalOrTest;

  const missing: string[] = [];

  if (!hasD1Shape(env.DB)) {
    missing.push("DB");
  }
  if (!hasKvShape(env.FLAGS_KV)) {
    missing.push("FLAGS_KV");
  }
  if (!hasR2Shape(env.MEDIA_BUCKET)) {
    missing.push("MEDIA_BUCKET");
  }
  if (!isValidAuthSecret(env.BETTER_AUTH_SECRET)) {
    missing.push("BETTER_AUTH_SECRET");
  }
  if (!isValidRuntimeUrl(env.BETTER_AUTH_URL, requireHttps)) {
    missing.push("BETTER_AUTH_URL");
  }

  let parsedOrigins: string[] = [];
  if (!missing.includes("BETTER_AUTH_URL")) {
    const originsResult = parseTrustedOrigins(
      env.BETTER_AUTH_URL as string,
      env.TRUSTED_ORIGINS,
      requireHttps
    );
    if (!originsResult.ok) {
      missing.push("TRUSTED_ORIGINS");
    } else {
      parsedOrigins = originsResult.origins;
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      code: "RUNTIME_BINDING_MISSING",
      missing,
    };
  }

  const allowLocalMockProviders =
    isLocalOrTest &&
    (env.V1_ALLOW_LOCAL_MOCK_PROVIDERS === "1" ||
      env.V1_ALLOW_LOCAL_MOCK_PROVIDERS === "true");

  return {
    ok: true,
    bindings: {
      db: env.DB as D1Database,
      flagsKv: env.FLAGS_KV as KVNamespace,
      mediaBucket: env.MEDIA_BUCKET as R2Bucket,
      betterAuthSecret: env.BETTER_AUTH_SECRET as string,
      betterAuthUrl: (env.BETTER_AUTH_URL as string).trim(),
      cpEnv,
      turnstileSecretKey: normalizeOptionalSecret(env.TURNSTILE_SECRET_KEY),
      resendApiKey: normalizeOptionalSecret(env.RESEND_API_KEY),
      emailFrom: normalizeOptionalSecret(env.EMAIL_FROM),
      allowLocalMockProviders,
      trustedOrigins: parsedOrigins,
    },
  };
}

export async function getV1RuntimeBindings(): Promise<RuntimeBindingResult> {
  try {
    const context = await getCloudflareContext({ async: true });
    return validateRuntimeBindings(context?.env);
  } catch {
    return validateRuntimeBindings(undefined);
  }
}
