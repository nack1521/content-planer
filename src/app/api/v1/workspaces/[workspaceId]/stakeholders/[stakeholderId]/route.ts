import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  archiveScopedStakeholder,
  updateScopedStakeholder,
} from "@/lib/v1/dal/stakeholders";
import { assertExpectedVersion } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; stakeholderId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, stakeholderId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const updated = await updateScopedStakeholder(scope, stakeholderId, body);
    return jsonNoStore({ ok: true, stakeholder: updated.stakeholder, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; stakeholderId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, stakeholderId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const url = new URL(request.url);
    const queryVersion = url.searchParams.get("expectedVersion");
    let rawExpectedVersion: unknown;
    if (queryVersion !== null && queryVersion.trim().length > 0) {
      rawExpectedVersion = Number(queryVersion);
    } else {
      const body = await readJsonObjectBody(request, requestId);
      rawExpectedVersion = body.expectedVersion;
    }

    const expectedVersion = assertExpectedVersion(rawExpectedVersion, requestId);
    const archived = await archiveScopedStakeholder(scope, stakeholderId, {
      expectedVersion,
    });
    return jsonNoStore({
      ok: true,
      stakeholder: archived.stakeholder,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
