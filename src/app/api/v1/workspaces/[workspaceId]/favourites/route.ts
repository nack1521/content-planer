import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { listReauthorizedFavourites } from "@/lib/v1/dal/preferences";
import { resolveScope } from "@/lib/v1/dal/scope";
import { mutateScopedFavourite } from "@/lib/v1/dal/views-templates";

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
    const favourites = await listReauthorizedFavourites(scope);
    return jsonNoStore({ ok: true, favourites, requestId });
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
    const favourites = await mutateScopedFavourite(scope, body);
    return jsonNoStore({ ok: true, favourites, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
