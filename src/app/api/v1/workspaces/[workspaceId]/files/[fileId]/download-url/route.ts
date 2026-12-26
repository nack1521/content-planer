import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { createScopedFileDownloadUrl } from "@/lib/v1/dal/files";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; fileId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, fileId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      requestId,
    });
    const result = await createScopedFileDownloadUrl(scope, fileId);
    return jsonNoStore({ ok: true, ...result, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
