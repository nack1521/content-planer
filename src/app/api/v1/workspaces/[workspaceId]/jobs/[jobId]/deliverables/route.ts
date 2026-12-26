import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { createJobDeliverables } from "@/lib/v1/dal/jobs";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string; jobId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, jobId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "jobs",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const result = await createJobDeliverables(scope, jobId, body, {
      idempotencyKey,
    });
    return jsonNoStore(
      {
        ok: true,
        items: result.items,
        replayed: result.replayed,
        requestId,
      },
      { status: result.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
