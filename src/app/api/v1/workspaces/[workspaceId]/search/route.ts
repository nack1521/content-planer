import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { DalError } from "@/lib/v1/dal/errors";
import { resolveScope } from "@/lib/v1/dal/scope";
import {
  MAX_SCOPED_SEARCH_LIMIT,
  searchWorkspaceScoped,
} from "@/lib/v1/dal/search";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, { requestId });

    const url = new URL(request.url);
    const q = url.searchParams.get("q") ?? "";
    const rawLimit = url.searchParams.get("limit");

    let limit = MAX_SCOPED_SEARCH_LIMIT;
    if (rawLimit !== null && rawLimit.trim().length > 0) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_SCOPED_SEARCH_LIMIT) {
        throw new DalError(422, "INVALID_INPUT", requestId, "Invalid search limit");
      }
      limit = parsed;
    }

    const searchResult = await searchWorkspaceScoped(scope, { query: q, limit });
    return jsonNoStore({
      ok: true,
      workspaceId: scope.workspaceId,
      ...searchResult,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
