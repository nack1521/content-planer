import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import { executeSignedBillingQuarantineUpload } from "@/lib/v1/dal/billing-files";
import { DalError } from "@/lib/v1/dal/errors";
import { MAX_FILE_SIZE_BYTES } from "@/lib/v1/media/image-processor";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const dynamic = "force-dynamic";

async function readBoundedBytes(
  request: Request,
  maxBytes: number,
  requestId: string
): Promise<Uint8Array> {
  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        "Upload exceeds 10 MiB limit"
      );
    }
  }

  if (!request.body) {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        "Upload exceeds 10 MiB limit"
      );
    }
    return new Uint8Array(buf);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        "Upload exceeds 10 MiB limit"
      );
    }
    chunks.push(value);
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ workspaceId: string; token: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const bindingResult = await getV1RuntimeBindings();
    if (!bindingResult.ok) {
      throw new DalError(503, bindingResult.code, requestId);
    }

    const { workspaceId, token } = await context.params;
    const bodyBytes = await readBoundedBytes(
      request,
      MAX_FILE_SIZE_BYTES,
      requestId
    );
    const result = await executeSignedBillingQuarantineUpload({
      bindings: bindingResult.bindings,
      routeWorkspaceId: workspaceId,
      token: decodeURIComponent(token),
      bodyBytes,
      requestId,
    });

    return jsonNoStore({ ok: true, ...result, requestId }, { status: 200 });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
