import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { removeScopedJobAssignment } from "@/lib/v1/dal/jobs";
import { assertExpectedVersion } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  context: {
    params: Promise<{ workspaceId: string; jobId: string; userId: string }>;
  }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, jobId, userId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "jobs",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const expectedVersion = assertExpectedVersion(body.expectedVersion, requestId);
    const result = await removeScopedJobAssignment(scope, jobId, userId, {
      expectedVersion,
    });
    return jsonNoStore({ ok: true, ...result, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
