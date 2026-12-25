import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  archiveScopedContentItem,
  getScopedContentDetail,
  updateScopedContentItem,
} from "@/lib/v1/dal/content";
import { resolveScope } from "@/lib/v1/dal/scope";
import {
  assertExpectedVersion,
  extractIdempotencyKey,
} from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; contentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, contentId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "planner",
      requestId,
    });
    const detail = await getScopedContentDetail(scope, contentId);
    return jsonNoStore({
      ok: true,
      ...detail,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; contentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, contentId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "planner",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const updated = await updateScopedContentItem(scope, contentId, body, {
      idempotencyKey,
    });
    return jsonNoStore({
      ok: true,
      item: updated.item,
      links: updated.links,
      replayed: updated.replayed,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; contentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, contentId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "planner",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const expectedVersion = assertExpectedVersion(
      body.expectedVersion,
      requestId
    );
    const idempotencyKey = extractIdempotencyKey(request, body);
    const archived = await archiveScopedContentItem(scope, contentId, {
      expectedVersion,
      idempotencyKey,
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
