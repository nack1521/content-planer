import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { resolveMutationScope } from "@/lib/v1/auth/route-helpers";
import { duplicateScopedJob } from "@/lib/v1/dal/jobs";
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
    const raw = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const idempotencyKey = extractIdempotencyKey(request, raw);
    const titleOverride =
      typeof raw?.title === "string" && raw.title.trim().length > 0
        ? raw.title.trim()
        : undefined;
    const duplicated = await duplicateScopedJob(scope, jobId, {
      titleOverride,
      idempotencyKey,
    });
    return jsonNoStore(
      {
        ok: true,
        job: duplicated.job,
        replayed: duplicated.replayed,
        requestId,
      },
      { status: duplicated.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
