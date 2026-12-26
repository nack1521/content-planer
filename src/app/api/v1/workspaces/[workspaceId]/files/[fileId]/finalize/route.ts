import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { finalizeScopedFileUpload } from "@/lib/v1/dal/files";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string; fileId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, fileId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const result = await finalizeScopedFileUpload(scope, fileId, body);
    return jsonNoStore({ ok: true, ...result, requestId }, { status: 200 });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
