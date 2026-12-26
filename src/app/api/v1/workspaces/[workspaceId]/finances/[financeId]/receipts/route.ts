import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { createScopedFinanceReceipt } from "@/lib/v1/dal/finances";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function POST(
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
    const idempotencyKey = extractIdempotencyKey(request, body);
    const created = await createScopedFinanceReceipt(scope, financeId, body, {
      idempotencyKey,
    });
    return jsonNoStore(
      {
        ok: true,
        ...created.detail,
        receipt: created.receipt,
        replayed: created.replayed,
        requestId,
      },
      { status: created.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
