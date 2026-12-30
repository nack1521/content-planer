import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { updateScopedInstallmentWhtCert } from "@/lib/v1/dal/billing";

export const dynamic = "force-dynamic";

export async function PATCH(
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
    const updated = await updateScopedInstallmentWhtCert(
      scope,
      installmentId,
      body
    );

    return jsonNoStore({
      ok: true,
      installment: updated.installment,
      ...updated.detail,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
