import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  getScopedExpenseDetail,
  updateScopedExpense,
} from "@/lib/v1/dal/expenses";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; expenseId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, expenseId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "expenses",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });
    const detail = await getScopedExpenseDetail(scope, expenseId);
    return jsonNoStore({ ok: true, ...detail, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; expenseId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, expenseId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "expenses",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const updated = await updateScopedExpense(scope, expenseId, body);
    return jsonNoStore({ ok: true, ...updated, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
