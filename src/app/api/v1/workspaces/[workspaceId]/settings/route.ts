import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { resolveScope } from "@/lib/v1/dal/scope";
import {
  listScopedPillars,
  listWorkspaceMembersAndInvites,
  updateWorkspaceSettings,
} from "@/lib/v1/dal/workspace-settings";
import { getWorkspaceContext } from "@/lib/v1/services/tenancy";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      requestId,
    });

    const [wsContext, pillars, membership] = await Promise.all([
      getWorkspaceContext(scope),
      listScopedPillars(scope),
      listWorkspaceMembersAndInvites(scope),
    ]);

    return jsonNoStore({
      ok: true,
      workspace: wsContext.workspace,
      role: wsContext.role,
      modules: wsContext.modules,
      pillars,
      members: membership.members,
      pendingInvites: membership.pendingInvites,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const updated = await updateWorkspaceSettings(scope, body);
    return jsonNoStore({
      ok: true,
      ...updated,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
