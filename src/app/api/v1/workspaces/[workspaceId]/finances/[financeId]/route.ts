import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  getScopedFinanceDetail,
  updateScopedFinance,
} from "@/lib/v1/dal/finances";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; financeId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, financeId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });
    const detail = await getScopedFinanceDetail(scope, financeId);
    return jsonNoStore({ ok: true, ...detail, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; financeId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, financeId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const updated = await updateScopedFinance(scope, financeId, body);
    return jsonNoStore({ ok: true, ...updated, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
