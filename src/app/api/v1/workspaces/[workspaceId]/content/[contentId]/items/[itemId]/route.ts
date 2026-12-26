import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { resolveMutationScope } from "@/lib/v1/auth/route-helpers";
import { detachItemFromContent } from "@/lib/v1/dal/items";

export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  context: {
    params: Promise<{ workspaceId: string; contentId: string; itemId: string }>;
  }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, contentId, itemId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "items",
      requestId,
    });
    const result = await detachItemFromContent(scope, contentId, itemId);
    return jsonNoStore({ ok: true, items: result.items, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
