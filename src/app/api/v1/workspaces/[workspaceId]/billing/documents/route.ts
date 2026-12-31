import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import {
  BILLING_DOC_TYPES,
  createScopedBillingDocument,
  listScopedBillingDocuments,
  type BillingDocType,
} from "@/lib/v1/dal/billing";
import { DalError } from "@/lib/v1/dal/errors";
import { DEFAULT_PAGE_SIZE } from "@/lib/v1/dal/query";
import { resolveScope } from "@/lib/v1/dal/scope";
import {
  extractIdempotencyKey,
  parsePositiveIntQuery,
} from "@/lib/v1/dal/validation";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const url = new URL(request.url);
    const rawDocType = url.searchParams.get("docType");
    let docType: BillingDocType | undefined;
    if (rawDocType) {
      if (!(BILLING_DOC_TYPES as readonly string[]).includes(rawDocType)) {
        throw new DalError(422, "INVALID_INPUT", requestId, "Invalid docType");
      }
      docType = rawDocType as BillingDocType;
    }

    const page = parsePositiveIntQuery(
      url.searchParams.get("page"),
      1,
      1,
      10000,
      requestId
    );
    const limit = parsePositiveIntQuery(
      url.searchParams.get("limit"),
      DEFAULT_PAGE_SIZE,
      1,
      100,
      requestId
    );

    const result = await listScopedBillingDocuments(scope, {
      docType,
      status: url.searchParams.get("status") || undefined,
      clientId: url.searchParams.get("clientId") || undefined,
      jobId: url.searchParams.get("jobId") || undefined,
      contentId: url.searchParams.get("contentId") || undefined,
      search: url.searchParams.get("q") ?? undefined,
      page,
      limit,
    });

    return jsonNoStore({ ok: true, ...result, requestId });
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
      moduleKey: "finance",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const created = await createScopedBillingDocument(scope, body, {
      idempotencyKey,
    });

    return jsonNoStore(
      {
        ok: true,
        ...created.detail,
        replayed: created.replayed,
        requestId,
      },
      { status: created.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
