import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  readJsonObjectBody,
  resolveMutationScope,
} from "@/lib/v1/auth/route-helpers";
import { DalError } from "@/lib/v1/dal/errors";
import { DEFAULT_PAGE_SIZE } from "@/lib/v1/dal/query";
import {
  createScopedExpense,
  listScopedExpenses,
} from "@/lib/v1/dal/expenses";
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
      moduleKey: "expenses",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const url = new URL(request.url);
    const archivedParam = url.searchParams.get("archived") ?? "active";
    if (
      archivedParam !== "active" &&
      archivedParam !== "archived" &&
      archivedParam !== "all"
    ) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid archived param");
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
    const pendingMyApproval =
      url.searchParams.get("pendingMyApproval") === "1" ||
      url.searchParams.get("pendingMyApproval") === "true";

    const result = await listScopedExpenses(scope, {
      search: url.searchParams.get("q") ?? undefined,
      status: url.searchParams.get("status") || undefined,
      category: url.searchParams.get("category") || undefined,
      contentId: url.searchParams.get("contentId") || undefined,
      requesterId: url.searchParams.get("requesterId") || undefined,
      payerStakeholderId:
        url.searchParams.get("payerStakeholderId") || undefined,
      pendingMyApproval,
      archived: archivedParam,
      sortField: url.searchParams.get("sortField") || undefined,
      sortDirection: url.searchParams.get("sortDirection") || undefined,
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
      moduleKey: "expenses",
      allowedRoles: ["owner", "manager", "secretary"],
      requestId,
    });

    const body = await readJsonObjectBody(request, requestId);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const created = await createScopedExpense(scope, body, { idempotencyKey });

    return jsonNoStore(
      {
        ok: true,
        expense: created.expense,
        replayed: created.replayed,
        requestId,
      },
      { status: created.replayed ? 200 : 201 }
    );
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
