import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  MODULE_KEYS,
  resolveScope,
  type ModuleKey,
} from "@/lib/v1/dal/scope";
import { assertEnumValue } from "@/lib/v1/dal/validation";
import {
  createScopedSavedView,
  listScopedSavedViews,
} from "@/lib/v1/dal/views-templates";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const url = new URL(request.url);
    const rawModule = url.searchParams.get("moduleKey");
    const moduleKey: ModuleKey | undefined = rawModule
      ? assertEnumValue(rawModule, MODULE_KEYS, requestId, "moduleKey")
      : undefined;

    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey,
      requestId,
    });
    const views = await listScopedSavedViews(scope, { moduleKey });
    return jsonNoStore({ ok: true, views, requestId });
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
    const view = await createScopedSavedView(scope, body);
    return jsonNoStore({ ok: true, view, requestId }, { status: 201 });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
