import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { resolveScope } from "@/lib/v1/dal/scope";
import {
  createScopedStakeholder,
  listScopedStakeholders,
} from "@/lib/v1/dal/stakeholders";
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
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const url = new URL(request.url);
    const includeArchived =
      url.searchParams.get("includeArchived") === "1" ||
      url.searchParams.get("includeArchived") === "true";

    const stakeholders = await listScopedStakeholders(scope, {
      includeArchived,
    });
    return jsonNoStore({ ok: true, stakeholders, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const created = await createScopedStakeholder(scope, body, {
      idempotencyKey,
    });

    return jsonNoStore(
      {
        ok: true,
        stakeholder: created.stakeholder,
        replayed: created.replayed,
        requestId,
      },
      { status: created.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
