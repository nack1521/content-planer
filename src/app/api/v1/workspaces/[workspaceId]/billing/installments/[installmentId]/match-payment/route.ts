import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { matchScopedInstallmentPayment } from "@/lib/v1/dal/billing";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string; installmentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, installmentId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const matched = await matchScopedInstallmentPayment(
      scope,
      installmentId,
      body,
      { idempotencyKey }
    );

    return jsonNoStore({
      ok: true,
      ...matched.detail,
      installment: matched.installment,
      receiptId: matched.receiptId,
      replayed: matched.replayed,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
