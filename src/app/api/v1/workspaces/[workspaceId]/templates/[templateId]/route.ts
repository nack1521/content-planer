import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { assertExpectedVersion } from "@/lib/v1/dal/validation";
import { archiveScopedTemplate } from "@/lib/v1/dal/views-templates";

export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; templateId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, templateId } = await context.params;
    const scope = await resolveMutationScope(request, workspaceId, {
      requestId,
    });
    const body = await readJsonObjectBody(request, requestId);
    const expectedVersion = assertExpectedVersion(
      body.expectedVersion,
      requestId
    );
    const archived = await archiveScopedTemplate(
      scope,
      templateId,
      expectedVersion
    );
    return jsonNoStore({ ok: true, ...archived, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
