import { assertTrustedOrigin } from "@/lib/v1/auth/csrf";
import { DalError } from "@/lib/v1/dal/errors";
import { resolveScope, type ResolveScopeOptions, type Scope } from "@/lib/v1/dal/scope";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export async function resolveMutationScope(
  request: Request,
  workspaceId: string,
  options: Omit<ResolveScopeOptions, "bindings"> & { requestId: string }
): Promise<Scope> {
  const bindingResult = await getV1RuntimeBindings();
  if (!bindingResult.ok) {
    throw new DalError(503, bindingResult.code, options.requestId);
  }
  assertTrustedOrigin(request, bindingResult.bindings, options.requestId);
  return resolveScope(request.headers, workspaceId, {
    ...options,
    bindings: bindingResult.bindings,
  });
}

export async function readJsonObjectBody(
  request: Request,
  requestId: string
): Promise<Record<string, unknown>> {
  const raw = await request.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "JSON object body required");
  }
  return raw as Record<string, unknown>;
}
