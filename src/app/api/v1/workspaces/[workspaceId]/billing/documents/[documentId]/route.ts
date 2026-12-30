import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  getScopedBillingDocumentDetail,
  updateScopedBillingDocumentDraft,
} from "@/lib/v1/dal/billing";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; documentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, documentId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const detail = await getScopedBillingDocumentDetail(scope, documentId);
    return jsonNoStore({ ok: true, ...detail, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; documentId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, documentId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const updated = await updateScopedBillingDocumentDraft(
      scope,
      documentId,
      body
    );
    return jsonNoStore({ ok: true, ...updated.detail, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
