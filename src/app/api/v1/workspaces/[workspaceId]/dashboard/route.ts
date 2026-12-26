import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { getScopedDashboard } from "@/lib/v1/dal/dashboard";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "summary",
      requestId,
    });

    const url = new URL(request.url);
    const dashboard = await getScopedDashboard(scope, {
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
    });

    return jsonNoStore({ ok: true, dashboard, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
