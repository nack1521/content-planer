import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  attachItemToContent,
  listContentLinkedItems,
} from "@/lib/v1/dal/items";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; contentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, contentId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "items",
      requestId,
    });
    const items = await listContentLinkedItems(scope, contentId);
    return jsonNoStore({ ok: true, items, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string; contentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, contentId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "items",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const result = await attachItemToContent(scope, contentId, body);
    return jsonNoStore({ ok: true, items: result.items, requestId }, { status: 200 });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
