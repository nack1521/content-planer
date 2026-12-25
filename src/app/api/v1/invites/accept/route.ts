import { randomUUID } from "node:crypto";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
} from "@/lib/v1/auth/csrf";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { enforceRateLimit } from "@/lib/v1/auth/rate-limit";
import { extractClientIp } from "@/lib/v1/auth/turnstile";
import { DalError } from "@/lib/v1/dal/errors";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";
import { acceptWorkspaceInvite } from "@/lib/v1/services/tenancy";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const requestId = randomUUID();
  try {
    const bindingResult = await getV1RuntimeBindings();
    if (!bindingResult.ok) {
      return jsonNoStore(
        { ok: false, code: bindingResult.code, missing: bindingResult.missing, requestId },
        { status: 503 }
      );
    }

    assertTrustedOrigin(request, bindingResult.bindings, requestId);

    const identityResult = await resolveVerifiedIdentity(request.headers, {
      mode: "strict",
      bindings: bindingResult.bindings,
    });

    if (!identityResult.ok) {
      return jsonNoStore(
        { ok: false, code: identityResult.code, requestId },
        { status: identityResult.status }
      );
    }

    await enforceRateLimit({
      db: identityResult.bindings.db,
      action: "invite_accept",
      clientIp: extractClientIp(request),
      subjectKey: identityResult.identity.domainUserId,
      requestId,
    });

    const raw = await request.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new DalError(422, "INVALID_INPUT", requestId);
    }

    const accepted = await acceptWorkspaceInvite(
      identityResult.identity,
      identityResult.bindings,
      {
        body: raw as Record<string, unknown>,
        requestId,
      }
    );

    return jsonNoStore({
      ok: true,
      ...accepted,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
