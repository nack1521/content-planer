import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { resolveMutationScope } from "@/lib/v1/auth/route-helpers";
import { finalizeScopedBillingFileUpload } from "@/lib/v1/dal/billing-files";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string; fileId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, fileId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const finalized = await finalizeScopedBillingFileUpload(scope, fileId);
    return jsonNoStore({ ok: true, ...finalized, requestId }, { status: 200 });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
