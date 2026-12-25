import { randomUUID } from "node:crypto";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
} from "@/lib/v1/auth/csrf";
import { DalError } from "@/lib/v1/dal/errors";
import { resolveScope } from "@/lib/v1/dal/scope";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";
import { createWorkspaceInvite } from "@/lib/v1/services/tenancy";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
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

    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      allowedRoles: ["owner"],
      requestId,
      bindings: bindingResult.bindings,
    });

    const raw = await request.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new DalError(422, "INVALID_INPUT", requestId);
    }

    const invite = await createWorkspaceInvite(scope, {
      body: raw as Record<string, unknown>,
    });

    return jsonNoStore(
      {
        ok: true,
        invite,
        requestId,
      },
      { status: 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
