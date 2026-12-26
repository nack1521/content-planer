import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  archiveScopedItem,
  getScopedItemDetail,
  updateScopedItem,
} from "@/lib/v1/dal/items";
import { resolveScope } from "@/lib/v1/dal/scope";
import { assertExpectedVersion } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; itemId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, itemId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "items",
      requestId,
    });
    const item = await getScopedItemDetail(scope, itemId);
    return jsonNoStore({ ok: true, item, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; itemId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, itemId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "items",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const updated = await updateScopedItem(scope, itemId, body);
    return jsonNoStore({ ok: true, item: updated.item, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; itemId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, itemId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "items",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const expectedVersion = assertExpectedVersion(body.expectedVersion, requestId);
    const archived = await archiveScopedItem(scope, itemId, { expectedVersion });
    return jsonNoStore({ ok: true, ...archived, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
