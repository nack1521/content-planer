import { randomUUID } from "node:crypto";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
} from "@/lib/v1/auth/csrf";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { DalError } from "@/lib/v1/dal/errors";
import {
  getUserPreferences,
  updateUserPreferences,
} from "@/lib/v1/dal/preferences";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const requestId = randomUUID();
  try {
    const identityResult = await resolveVerifiedIdentity(request.headers, {
      mode: "strict",
    });
    if (!identityResult.ok) {
      throw new DalError(identityResult.status, identityResult.code, requestId);
    }

    const preferences = await getUserPreferences(
      identityResult.identity,
      identityResult.bindings,
      requestId
    );
    return jsonNoStore({
      ok: true,
      preferences,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(request: Request): Promise<Response> {
  const requestId = randomUUID();
  try {
    const identityResult = await resolveVerifiedIdentity(request.headers, {
      mode: "strict",
    });
    if (!identityResult.ok) {
      throw new DalError(identityResult.status, identityResult.code, requestId);
    }

    assertTrustedOrigin(request, identityResult.bindings, requestId);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid JSON payload");
    }

    const preferences = await updateUserPreferences(
      identityResult.identity,
      identityResult.bindings,
      body,
      requestId
    );
    return jsonNoStore({
      ok: true,
      preferences,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
