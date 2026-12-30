import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { getScopedInstallmentPromptPayQr } from "@/lib/v1/dal/billing";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; installmentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, installmentId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const qr = await getScopedInstallmentPromptPayQr(scope, installmentId);
    return jsonNoStore({ ok: true, qr, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
