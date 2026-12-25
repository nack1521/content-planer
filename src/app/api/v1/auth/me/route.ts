import { randomUUID } from "node:crypto";
import { jsonNoStore } from "@/lib/v1/auth/csrf";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";

export const dynamic = "force-dynamic";

interface UserProfileRow {
  id: string;
  display_name: string;
  email_normalized: string;
  state: string;
  locale: string | null;
  theme: string | null;
}

export async function GET(request: Request): Promise<Response> {
  const requestId = randomUUID();
  const result = await resolveVerifiedIdentity(request.headers, { mode: "strict" });

  if (!result.ok) {
    return jsonNoStore(
      {
        ok: false,
        code: result.code,
        requestId,
      },
      { status: result.status }
    );
  }

  let profile: UserProfileRow | null;
  try {
    profile = await result.bindings.db
      .prepare(
        `SELECT
           u.id,
           u.display_name,
           u.email_normalized,
           u.state,
           p.locale,
           p.theme
         FROM users u
         LEFT JOIN user_preferences p ON p.user_id = u.id
         WHERE u.id = ? AND u.state = 'active'
         LIMIT 1`
      )
      .bind(result.identity.domainUserId)
      .first<UserProfileRow>();
  } catch {
    return jsonNoStore(
      { ok: false, code: "SERVICE_UNAVAILABLE", requestId },
      { status: 503 }
    );
  }

  if (!profile) {
    return jsonNoStore(
      { ok: false, code: "USER_SUSPENDED", requestId },
      { status: 403 }
    );
  }

  return jsonNoStore({
    ok: true,
    user: {
      id: profile.id,
      displayName: profile.display_name,
      email: profile.email_normalized,
      locale: profile.locale ?? "th",
      theme: profile.theme ?? "light",
    },
    requestId,
  });
}
