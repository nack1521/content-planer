import { randomUUID } from "node:crypto";
import {
  assertTrustedOrigin,
  errorResponseFromUnknown,
  jsonNoStore,
} from "@/lib/v1/auth/csrf";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { DalError } from "@/lib/v1/dal/errors";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";
import {
  createTeamWorkspace,
  listUserWorkspaces,
} from "@/lib/v1/services/tenancy";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const requestId = randomUUID();
  const identityResult = await resolveVerifiedIdentity(request.headers, {
    mode: "strict",
  });

  if (!identityResult.ok) {
    return jsonNoStore(
      { ok: false, code: identityResult.code, requestId },
      { status: identityResult.status }
    );
  }

  try {
    const workspaces = await listUserWorkspaces(
      identityResult.identity,
      identityResult.bindings,
      requestId
    );
    return jsonNoStore({ ok: true, workspaces, requestId });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}

export async function POST(request: Request): Promise<Response> {
  const requestId = randomUUID();
  try {
    const bindingResult = await getV1RuntimeBindings();
    if (!bindingResult.ok) {
      return jsonNoStore(
        { ok: false, code: bindingResult.code, missing: bindingResult.missing, requestId },
        { status: 503 }
      );
    }

    assertTrustedOrigin(request, bindingResult.bindings, requestId);

    const identityResult = await resolveVerifiedIdentity(request.headers, {
      mode: "strict",
      bindings: bindingResult.bindings,
    });

    if (!identityResult.ok) {
      return jsonNoStore(
        { ok: false, code: identityResult.code, requestId },
        { status: identityResult.status }
      );
    }

    const raw = await request.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new DalError(422, "INVALID_INPUT", requestId);
    }

    const result = await createTeamWorkspace(
      identityResult.identity,
      identityResult.bindings,
      {
        body: raw as Record<string, unknown>,
        idempotencyKey: request.headers.get("idempotency-key"),
        requestId,
      }
    );

    return jsonNoStore(
      {
        ok: true,
        workspace: result.workspace,
        replayed: result.replayed,
        requestId,
      },
      { status: result.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
