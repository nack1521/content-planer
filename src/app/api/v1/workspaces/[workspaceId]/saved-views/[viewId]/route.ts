import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { resolveScope } from "@/lib/v1/dal/scope";
import { assertExpectedVersion } from "@/lib/v1/dal/validation";
import {
  archiveScopedSavedView,
  getScopedSavedView,
  updateScopedSavedView,
} from "@/lib/v1/dal/views-templates";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; viewId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, viewId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      requestId,
    });
    const view = await getScopedSavedView(scope, viewId);
    return jsonNoStore({ ok: true, view, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; viewId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, viewId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const view = await updateScopedSavedView(scope, viewId, body);
    return jsonNoStore({ ok: true, view, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; viewId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, viewId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const expectedVersion = assertExpectedVersion(
      body.expectedVersion,
      requestId
    );
    const archived = await archiveScopedSavedView(
      scope,
      viewId,
      expectedVersion
    );
    return jsonNoStore({ ok: true, ...archived, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
