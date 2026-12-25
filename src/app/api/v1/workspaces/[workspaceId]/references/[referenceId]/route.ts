import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  archiveScopedReferenceAccount,
  updateScopedReferenceAccount,
} from "@/lib/v1/dal/references";
import { assertExpectedVersion } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; referenceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, referenceId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "ideas",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const reference = await updateScopedReferenceAccount(
      scope,
      referenceId,
      body
    );
    return jsonNoStore({
      ok: true,
      reference,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; referenceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, referenceId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "ideas",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const expectedVersion = assertExpectedVersion(
      body.expectedVersion,
      requestId
    );
    const archived = await archiveScopedReferenceAccount(scope, referenceId, {
      expectedVersion,
    });
    return jsonNoStore({
      ok: true,
      ...archived,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
