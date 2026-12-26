import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  createScopedSubmission,
  listScopedContentReviews,
} from "@/lib/v1/dal/reviews";
import { resolveScope } from "@/lib/v1/dal/scope";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";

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
    const reviewState = await listScopedContentReviews(scope, contentId);
    return jsonNoStore({ ok: true, ...reviewState, requestId });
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
      moduleKey: "planner",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const created = await createScopedSubmission(scope, contentId, body, {
      idempotencyKey,
    });
    return jsonNoStore(
      {
        ok: true,
        submission: created.submission,
        replayed: created.replayed,
        requestId,
      },
      { status: created.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
