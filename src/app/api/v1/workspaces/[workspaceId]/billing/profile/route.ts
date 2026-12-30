import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  getScopedBillingProfile,
  upsertScopedBillingProfile,
} from "@/lib/v1/dal/billing";
import { resolveScope } from "@/lib/v1/dal/scope";
import { extractIdempotencyKey } from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const result = await getScopedBillingProfile(scope);
    return jsonNoStore({ ok: true, ...result, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const saved = await upsertScopedBillingProfile(scope, body, {
      idempotencyKey,
    });

    return jsonNoStore(
      {
        ok: true,
        profile: saved.profile,
        replayed: saved.replayed,
        requestId,
      },
      { status: saved.created && !saved.replayed ? 201 : 200 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
