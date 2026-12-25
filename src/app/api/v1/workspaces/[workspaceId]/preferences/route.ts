import { randomUUID } from "node:crypto";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
} from "@/lib/v1/auth/csrf";
import { DalError } from "@/lib/v1/dal/errors";
import { updateMemberPreferences } from "@/lib/v1/dal/preferences";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, { requestId });
    assertTrustedOrigin(request, scope.bindings, requestId);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid JSON payload");
    }

    const preferences = await updateMemberPreferences(scope, body);
    return jsonNoStore({
      ok: true,
      preferences,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
