import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { resetScopedExpenseRevision } from "@/lib/v1/dal/expenses";

export const dynamic = "force-dynamic";

export async function POST(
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
    const result = await resetScopedExpenseRevision(scope, expenseId, body);
    return jsonNoStore({ ok: true, ...result.detail, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
