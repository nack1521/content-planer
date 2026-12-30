import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { voidScopedBillingDocument } from "@/lib/v1/dal/billing";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function POST(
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
    const idempotencyKey = extractIdempotencyKey(request, body);
    const result = await voidScopedBillingDocument(scope, documentId, body, {
      idempotencyKey,
    });

    return jsonNoStore({
      ok: true,
      ...result.detail,
      replayed: result.replayed,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
