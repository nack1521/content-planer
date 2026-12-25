import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { resolveScope } from "@/lib/v1/dal/scope";
import {
  createScopedPillar,
  listScopedPillars,
} from "@/lib/v1/dal/workspace-settings";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      requestId,
    });
    const pillars = await listScopedPillars(scope);
    return jsonNoStore({ ok: true, pillars, requestId });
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
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const pillar = await createScopedPillar(scope, body);
    return jsonNoStore({ ok: true, pillar, requestId }, { status: 201 });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
