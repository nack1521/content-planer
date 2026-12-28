import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { updateScopedTransaction } from "@/lib/v1/dal/transactions";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; transactionId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, transactionId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const updated = await updateScopedTransaction(scope, transactionId, body);
    return jsonNoStore({
      ok: true,
      transaction: updated.transaction,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
