import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  archiveScopedJob,
  getScopedJobDetail,
  updateScopedJob,
} from "@/lib/v1/dal/jobs";
import { resolveScope } from "@/lib/v1/dal/scope";
import {
  assertExpectedVersion,
  extractIdempotencyKey,
} from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; jobId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, jobId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "jobs",
      requestId,
    });
    const detail = await getScopedJobDetail(scope, jobId);
    return jsonNoStore({ ok: true, ...detail, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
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
    const updated = await updateScopedJob(scope, jobId, body, { idempotencyKey });
    return jsonNoStore({
      ok: true,
      job: updated.job,
      replayed: updated.replayed,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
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
    const expectedVersion = assertExpectedVersion(body.expectedVersion, requestId);
    const archived = await archiveScopedJob(scope, jobId, { expectedVersion });
    return jsonNoStore({ ok: true, ...archived, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
