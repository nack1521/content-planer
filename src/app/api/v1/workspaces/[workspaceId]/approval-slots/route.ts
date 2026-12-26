import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  getScopedApprovalSlots,
  upsertScopedApprovalSlots,
} from "@/lib/v1/dal/expenses";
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
      moduleKey: "expenses",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });
    const result = await getScopedApprovalSlots(scope);
    return jsonNoStore({ ok: true, ...result, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "expenses",
      allowedRoles: ["owner"],
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const result = await upsertScopedApprovalSlots(scope, body);
    return jsonNoStore({ ok: true, ...result, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
