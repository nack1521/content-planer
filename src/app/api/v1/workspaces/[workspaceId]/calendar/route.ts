import { randomUUID } from "node:crypto";
import { errorResponseFromUnknown, jsonNoStore } from "@/lib/v1/auth/csrf";
import {
  CALENDAR_DATE_KINDS,
  listCalendarContentRange,
  type CalendarDateKind,
} from "@/lib/v1/dal/content";
import { DalError } from "@/lib/v1/dal/errors";
import { resolveScope } from "@/lib/v1/dal/scope";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { workspaceId } = await context.params;
    const scope = await resolveScope(request.headers, workspaceId, {
      moduleKey: "calendar",
      requestId,
    });

    const url = new URL(request.url);
    const startDate = url.searchParams.get("startDate") ?? "";
    const endDate = url.searchParams.get("endDate") ?? "";
    const rawDateKinds = url.searchParams.get("dateKinds");

    let dateKinds: CalendarDateKind[] | undefined;
    if (rawDateKinds !== null && rawDateKinds.trim().length > 0) {
      const tokens = rawDateKinds
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      if (tokens.length === 0) {
        throw new DalError(422, "INVALID_INPUT", requestId, "Invalid dateKinds");
      }
      const allowed = new Set<string>(CALENDAR_DATE_KINDS);
      const parsed: CalendarDateKind[] = [];
      for (const token of tokens) {
        if (!allowed.has(token)) {
          throw new DalError(422, "INVALID_INPUT", requestId, "Invalid dateKinds");
        }
        if (!parsed.includes(token as CalendarDateKind)) {
          parsed.push(token as CalendarDateKind);
        }
      }
      dateKinds = parsed;
    }

    const items = await listCalendarContentRange(scope, {
      startDate,
      endDate,
      dateKinds,
    });

    return jsonNoStore({
      ok: true,
      startDate,
      endDate,
      dateKinds: dateKinds ?? ["publish"],
      items,
      requestId,
    });
  } catch (error) {
    return errorResponseFromUnknown(error, requestId);
  }
}
