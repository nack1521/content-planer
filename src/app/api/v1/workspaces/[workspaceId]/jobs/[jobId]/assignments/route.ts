import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { upsertScopedJobAssignment } from "@/lib/v1/dal/jobs";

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
    const result = await upsertScopedJobAssignment(scope, jobId, body);
    return jsonNoStore(
      {
        ok: true,
        assignment: result.assignment,
        requestId,
      },
      { status: 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
