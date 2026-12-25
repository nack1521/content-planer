import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { resolveMutationScope } from "@/lib/v1/auth/route-helpers";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";
import { applyScopedTemplate } from "@/lib/v1/dal/views-templates";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string; templateId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, templateId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      requestId,
    });
    const raw = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const idempotencyKey = extractIdempotencyKey(request, raw);
    const applied = await applyScopedTemplate(scope, templateId, raw ?? {}, {
      idempotencyKey,
    });
    return jsonNoStore(
      {
        ok: true,
        ...applied,
        requestId,
      },
      { status: applied.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
