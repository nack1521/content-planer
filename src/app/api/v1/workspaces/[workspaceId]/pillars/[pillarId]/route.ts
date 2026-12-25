import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { assertExpectedVersion } from "@/lib/v1/dal/validation";
import {
  archiveScopedPillar,
  updateScopedPillar,
} from "@/lib/v1/dal/workspace-settings";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; pillarId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, pillarId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const pillar = await updateScopedPillar(scope, pillarId, body);
    return jsonNoStore({ ok: true, pillar, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; pillarId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, pillarId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const expectedVersion = assertExpectedVersion(
      body.expectedVersion,
      requestId
    );
    const archived = await archiveScopedPillar(scope, pillarId, expectedVersion);
    return jsonNoStore({ ok: true, ...archived, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
