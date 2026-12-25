import { randomUUID } from "node:crypto";
import { jsonNoStore } from "@/lib/v1/auth/csrf";
import { handleV1GoogleSignIn } from "@/lib/v1/auth/service";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const requestId = randomUUID();
  const bindingResult = await getV1RuntimeBindings();
  if (!bindingResult.ok) {
    return jsonNoStore(
      {
        ok: false,
        code: bindingResult.code,
        missing: bindingResult.missing,
        requestId,
      },
      { status: 503 }
    );
  }

  return handleV1GoogleSignIn(request, bindingResult.bindings);
}
