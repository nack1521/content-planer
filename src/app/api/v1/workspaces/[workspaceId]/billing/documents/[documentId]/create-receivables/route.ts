import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { resolveMutationScope } from "@/lib/v1/auth/route-helpers";
import { createScopedReceivablesFromQuotation } from "@/lib/v1/dal/billing";
import { DalError } from "@/lib/v1/dal/errors";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

async function readOptionalBody(
  request: Request,
  requestId: string
): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "JSON object body required");
  }
  return parsed as Record<string, unknown>;
}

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

    const body = await readOptionalBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const result = await createScopedReceivablesFromQuotation(
      scope,
      documentId,
      body,
      { idempotencyKey }
    );

    return jsonNoStore(
      {
        ok: true,
        ...result.detail,
        createdFinanceIds: result.createdFinanceIds,
        replayed: result.replayed,
        requestId,
      },
      { status: result.createdFinanceIds.length > 0 && !result.replayed ? 201 : 200 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
