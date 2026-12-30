import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  archiveScopedBillingClient,
  getScopedBillingClient,
  updateScopedBillingClient,
} from "@/lib/v1/dal/billing";
import { DalError } from "@/lib/v1/dal/errors";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

async function readOptionalJsonObjectBody(
  request: Request,
  requestId: string
): Promise<Record<string, unknown> | undefined> {
  const text = await request.text();
  if (text.trim().length === 0) {
    return undefined;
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

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; clientId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, clientId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const result = await getScopedBillingClient(scope, clientId);
    return jsonNoStore({ ok: true, ...result, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string; clientId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, clientId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const updated = await updateScopedBillingClient(scope, clientId, body);
    return jsonNoStore({ ok: true, ...updated, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; clientId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, clientId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readOptionalJsonObjectBody(request, requestId);
    const archived = await archiveScopedBillingClient(scope, clientId, body);
    return jsonNoStore({ ok: true, ...archived, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
