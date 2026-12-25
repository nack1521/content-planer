import { randomUUID } from "node:crypto";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
} from "@/lib/v1/auth/csrf";
import { resolveScope } from "@/lib/v1/dal/scope";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";
import { revokeWorkspaceInvite } from "@/lib/v1/services/tenancy";

export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; inviteId: string }> }
): Promise<Response> {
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

    const { workspaceId, inviteId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      allowedRoles: ["owner"],
      requestId,
      bindings: bindingResult.bindings,
    });

    const result = await revokeWorkspaceInvite(scope, { inviteId });
    return jsonNoStore({
      ok: true,
      ...result,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
