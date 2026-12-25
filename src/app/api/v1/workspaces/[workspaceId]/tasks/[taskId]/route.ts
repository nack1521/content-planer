import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { archiveScopedTask, updateScopedTask } from "@/lib/v1/dal/tasks";
import {
  assertExpectedVersion,
  extractIdempotencyKey,
} from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; taskId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, taskId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "tasks",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const updated = await updateScopedTask(scope, taskId, body, {
      idempotencyKey,
    });
    return jsonNoStore({
      ok: true,
      task: updated.task,
      replayed: updated.replayed,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; taskId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, taskId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "tasks",
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const expectedVersion = assertExpectedVersion(
      body.expectedVersion,
      requestId
    );
    const archived = await archiveScopedTask(scope, taskId, {
      expectedVersion,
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
