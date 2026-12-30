import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown } from "@/lib/v1/auth/csrf";
import { readScopedBillingFileBytes } from "@/lib/v1/dal/billing-files";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; fileId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId, fileId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const result = await readScopedBillingFileBytes(scope, fileId);
    const headers = new Headers();
    headers.set("Content-Type", result.file.mime);
    headers.set("Cache-Control", "private, no-store");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Vary", "Cookie, Origin");

    if (result.file.mime === "application/pdf") {
      const safeName = result.downloadName.replace(/[^a-zA-Z0-9._-]/g, "_");
      headers.set("Content-Disposition", `attachment; filename="${safeName}"`);
      headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    }

    return new Response(result.bytes, {
      status: 200,
      headers,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
