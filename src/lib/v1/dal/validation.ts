import { DalError } from "@/lib/v1/dal/errors";
import { V1_PLATFORMS, type V1Platform } from "@/lib/v1/dal/preferences";

export const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

export const CONTENT_STATUSES = [
  "idea",
  "researching",
  "scripting",
  "recording",
  "editing",
  "reviewing",
  "scheduled",
  "published",
] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];

export const KOL_EDITABLE_CONTENT_STATUSES = [
  "researching",
  "scripting",
  "recording",
  "editing",
  "reviewing",
] as const;

export const CONTENT_FORMATS = [
  "short",
  "carousel",
  "long",
  "infographic",
  "story",
  "photo",
] as const;
export type ContentFormat = (typeof CONTENT_FORMATS)[number];

export const CONTENT_GOALS = [
  "awareness",
  "engagement",
  "growth",
  "leads",
  "conversion",
] as const;
export type ContentGoal = (typeof CONTENT_GOALS)[number];

export const CONTENT_TYPES = [
  "ootd",
  "review",
  "grwm",
  "event",
  "other",
] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

export const MEDIA_KINDS = ["video", "photo", "mixed"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const CONTENT_LINK_TYPES = [
  "idea_source",
  "asset",
  "published",
  "note",
] as const;
export type ContentLinkType = (typeof CONTENT_LINK_TYPES)[number];

export const TASK_STATUSES = ["not_started", "in_progress", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ["low", "medium", "high"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_TYPES = ["video", "photo", "post", "other"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const PILLAR_COLOR_TOKENS = [
  "neutral",
  "blue",
  "green",
  "amber",
  "red",
  "violet",
  "teal",
] as const;
export type PillarColorToken = (typeof PILLAR_COLOR_TOKENS)[number];

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const PLATFORM_SET = new Set<string>(V1_PLATFORMS);

export function isValidDateOnly(value: string): boolean {
  const match = DATE_ONLY_REGEX.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function assertValidOptionalDateOnly(
  value: unknown,
  requestId: string,
  fieldLabel = "date"
): string | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new DalError(422, "INVALID_INPUT", requestId, `Invalid ${fieldLabel}`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (!isValidDateOnly(trimmed)) {
    throw new DalError(422, "INVALID_INPUT", requestId, `Invalid ${fieldLabel}`);
  }
  return trimmed;
}

export function getBangkokDateOnly(utcMs: number): string {
  const shifted = new Date(utcMs + BANGKOK_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getTodayBangkokDateOnly(): string {
  return getBangkokDateOnly(Date.now());
}

export function getBangkokYear(utcMs: number): number {
  return new Date(utcMs + BANGKOK_OFFSET_MS).getUTCFullYear();
}

export function getBangkokTimeHHMM(utcMs: number): string {
  const shifted = new Date(utcMs + BANGKOK_OFFSET_MS);
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function parseBangkokDateTimeToUtcMs(
  dateOnly: string,
  timeHHMM: string
): number | null {
  if (!isValidDateOnly(dateOnly)) {
    return null;
  }
  const match = /^(\d{2}):(\d{2})$/.exec(timeHHMM.trim());
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }
  const [y, m, d] = dateOnly.split("-").map(Number);
  return Date.UTC(y, m - 1, d, hours, minutes, 0, 0) - BANGKOK_OFFSET_MS;
}

export function daysBetweenDateOnly(startDate: string, endDate: string): number {
  const [sy, sm, sd] = startDate.split("-").map(Number);
  const [ey, em, ed] = endDate.split("-").map(Number);
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  return Math.round((endMs - startMs) / (24 * 60 * 60 * 1000));
}

export function getBangkokMonthBounds(
  year: number,
  month1To12: number
): { startDate: string; endDate: string; daysInMonth: number; firstWeekday: number } {
  const daysInMonth = new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
  const firstWeekday = new Date(Date.UTC(year, month1To12 - 1, 1)).getUTCDay();
  const mm = String(month1To12).padStart(2, "0");
  return {
    startDate: `${year}-${mm}-01`,
    endDate: `${year}-${mm}-${String(daysInMonth).padStart(2, "0")}`,
    daysInMonth,
    firstWeekday,
  };
}

export function validatePublishSchedule(
  params: {
    status: ContentStatus;
    publishDate: string | null;
    publishAt: number | null;
    publishTimeKnown: boolean;
  },
  requestId: string
): {
  publishDate: string | null;
  publishAt: number | null;
  publishTimeKnown: boolean;
} {
  const { status, publishDate, publishAt, publishTimeKnown } = params;

  if (publishDate !== null && !isValidDateOnly(publishDate)) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid publishDate");
  }

  if (status === "scheduled" && publishDate === null) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "Scheduled content requires publishDate"
    );
  }

  if (!publishTimeKnown) {
    if (publishAt !== null) {
      throw new DalError(
        422,
        "INVALID_INPUT",
        requestId,
        "publishAt must be null when publishTimeKnown is false"
      );
    }
    return {
      publishDate,
      publishAt: null,
      publishTimeKnown: false,
    };
  }

  if (
    publishDate === null ||
    typeof publishAt !== "number" ||
    !Number.isInteger(publishAt) ||
    publishAt < 0
  ) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "publishTimeKnown requires publishDate and integer publishAt"
    );
  }

  const bangkokDateOfAt = getBangkokDateOnly(publishAt);
  if (bangkokDateOfAt !== publishDate) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "publishAt must match publishDate in Asia/Bangkok"
    );
  }

  return {
    publishDate,
    publishAt,
    publishTimeKnown: true,
  };
}

export function assertSafeHttpUrl(raw: unknown, requestId: string): string {
  if (typeof raw !== "string") {
    throw new DalError(422, "INVALID_INPUT", requestId, "URL must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid URL length");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DalError(422, "INVALID_INPUT", requestId, "Malformed URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "Only http and https URLs are allowed"
    );
  }
  return parsed.toString();
}

export function assertEnumValue<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  requestId: string,
  fieldLabel: string
): T {
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    throw new DalError(422, "INVALID_INPUT", requestId, `Invalid ${fieldLabel}`);
  }
  return raw as T;
}

export function assertOptionalEnumValue<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  requestId: string,
  fieldLabel: string
): T | null {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  return assertEnumValue(raw, allowed, requestId, fieldLabel);
}

export function assertOptionalText(
  raw: unknown,
  maxLength: number,
  requestId: string,
  fieldLabel: string
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new DalError(422, "INVALID_INPUT", requestId, `Invalid ${fieldLabel}`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > maxLength) {
    throw new DalError(422, "INVALID_INPUT", requestId, `${fieldLabel} too long`);
  }
  return trimmed;
}

export function assertRequiredText(
  raw: unknown,
  maxLength: number,
  requestId: string,
  fieldLabel: string
): string {
  const val = assertOptionalText(raw, maxLength, requestId, fieldLabel);
  if (!val) {
    throw new DalError(422, "INVALID_INPUT", requestId, `${fieldLabel} is required`);
  }
  return val;
}

export function assertPlatformsArray(
  raw: unknown,
  requestId: string
): V1Platform[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > V1_PLATFORMS.length * 2) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid platforms");
  }
  const deduped: V1Platform[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !PLATFORM_SET.has(entry)) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid platform");
    }
    if (!deduped.includes(entry as V1Platform)) {
      deduped.push(entry as V1Platform);
    }
  }
  return deduped;
}

export function assertHashtagsArray(raw: unknown, requestId: string): string[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > 30) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid hashtags");
  }
  const deduped: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new DalError(422, "INVALID_INPUT", requestId, "Invalid hashtag");
    }
    const clean = entry.trim().replace(/^#+/, "");
    if (clean.length === 0) {
      continue;
    }
    if (clean.length > 64) {
      throw new DalError(422, "INVALID_INPUT", requestId, "Hashtag too long");
    }
    const tag = `#${clean}`;
    if (!deduped.includes(tag)) {
      deduped.push(tag);
    }
  }
  return deduped;
}

export function assertExpectedVersion(
  raw: unknown,
  requestId: string
): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      requestId,
      "expectedVersion must be a positive integer"
    );
  }
  return raw;
}

export function extractIdempotencyKey(
  request: Request,
  body?: Record<string, unknown> | null
): string | null {
  const headerVal = request.headers.get("idempotency-key")?.trim() ?? "";
  if (headerVal.length > 0) {
    return headerVal;
  }
  if (body && typeof body.idempotencyKey === "string") {
    const trimmed = body.idempotencyKey.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

export function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  requestId: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new DalError(
        422,
        "MASS_ASSIGNMENT_REJECTED",
        requestId,
        `Unexpected field: ${key}`
      );
    }
  }
}

export function parsePositiveIntQuery(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
  requestId: string
): number {
  if (raw === null || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new DalError(422, "INVALID_INPUT", requestId, "Invalid numeric query parameter");
  }
  return parsed;
}
