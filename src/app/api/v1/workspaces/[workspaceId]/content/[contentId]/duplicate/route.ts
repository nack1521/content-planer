import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { resolveMutationScope } from "@/lib/v1/auth/route-helpers";
import { duplicateScopedContentItem } from "@/lib/v1/dal/content";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function POST(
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

    const raw = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const idempotencyKey = extractIdempotencyKey(request, raw);
    const titleOverride =
      raw && typeof raw.title === "string" && raw.title.trim().length > 0
        ? raw.title.trim()
        : undefined;

    const duplicated = await duplicateScopedContentItem(scope, contentId, {
      titleOverride,
      idempotencyKey,
    });

    return jsonNoStore(
      {
        ok: true,
        item: duplicated.item,
        links: duplicated.links,
        replayed: duplicated.replayed,
        requestId,
      },
      { status: duplicated.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
