import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown } from "@/lib/v1/auth/csrf";
import { DalError } from "@/lib/v1/dal/errors";
import { executeSignedReadyDownload } from "@/lib/v1/dal/files";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ token: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const bindingResult = await getV1RuntimeBindings();
    if (!bindingResult.ok) {
      throw new DalError(503, bindingResult.code, requestId);
    }

    const { token } = await context.params;
    const result = await executeSignedReadyDownload({
      bindings: bindingResult.bindings,
      token: decodeURIComponent(token),
      requestId,
    });

    const headers = new Headers();
    headers.set("Content-Type", result.mime);
    headers.set("Cache-Control", "private, no-store");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Content-Type-Options", "nosniff");

    if (result.purpose === "invoice" || result.mime === "application/pdf") {
      headers.set(
        "Content-Disposition",
        `attachment; filename="${result.downloadName.replace(/[^a-zA-Z0-9._-]/g, "_")}"`
      );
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
