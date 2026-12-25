import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { resolveScope } from "@/lib/v1/dal/scope";
import { getWorkspaceContext } from "@/lib/v1/services/tenancy";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, { requestId });
    const workspaceContext = await getWorkspaceContext(scope);
    return jsonNoStore({
      ok: true,
      ...workspaceContext,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
