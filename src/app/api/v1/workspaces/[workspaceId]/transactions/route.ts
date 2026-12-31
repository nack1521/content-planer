import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { DEFAULT_PAGE_SIZE } from "@/lib/v1/dal/query";
import { resolveScope } from "@/lib/v1/dal/scope";
import {
  createScopedManualTransaction,
  listScopedTransactions,
} from "@/lib/v1/dal/transactions";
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
    const includeVoided =
      url.searchParams.get("includeVoided") === "1" ||
      url.searchParams.get("includeVoided") === "true";

    const result = await listScopedTransactions(scope, {
      page,
      limit,
      direction: url.searchParams.get("direction") || undefined,
      sourceType: url.searchParams.get("sourceType") || undefined,
      payerStakeholderId:
        url.searchParams.get("payerStakeholderId") || undefined,
      settlementStatus: url.searchParams.get("settlementStatus") || undefined,
      from: url.searchParams.get("from") || undefined,
      to: url.searchParams.get("to") || undefined,
      q: url.searchParams.get("q") ?? undefined,
      includeVoided,
      sort: url.searchParams.get("sort") || undefined,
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
    const created = await createScopedManualTransaction(scope, body, {
      idempotencyKey,
    });

    return jsonNoStore(
      {
        ok: true,
        transaction: created.transaction,
        replayed: created.replayed,
        requestId,
      },
      { status: created.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
