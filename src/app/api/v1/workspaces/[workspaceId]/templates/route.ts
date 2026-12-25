import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { resolveScope } from "@/lib/v1/dal/scope";
import { assertEnumValue } from "@/lib/v1/dal/validation";
import {
  createScopedTemplate,
  listScopedTemplates,
  TEMPLATE_AUDIENCES,
  TEMPLATE_MODULES,
  type TemplateAudience,
  type TemplateModuleKey,
} from "@/lib/v1/dal/views-templates";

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
    const url = new URL(request.url);
    const rawModule = url.searchParams.get("moduleKey");
    const rawAudience = url.searchParams.get("audience");

    const moduleKey: TemplateModuleKey | undefined = rawModule
      ? assertEnumValue(rawModule, TEMPLATE_MODULES, requestId, "moduleKey")
      : undefined;
    const audience: TemplateAudience | undefined = rawAudience
      ? assertEnumValue(rawAudience, TEMPLATE_AUDIENCES, requestId, "audience")
      : undefined;

    const templates = await listScopedTemplates(scope, {
      moduleKey,
      audience,
    });
    return jsonNoStore({ ok: true, templates, requestId });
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
    const template = await createScopedTemplate(scope, body);
    return jsonNoStore({ ok: true, template, requestId }, { status: 201 });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
