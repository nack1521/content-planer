import enMessages from "@/messages/v1/en.json" with { type: "json" };
import thMessages from "@/messages/v1/th.json" with { type: "json" };

export const V1_LOCALES = ["th", "en"] as const;
export type V1Locale = (typeof V1_LOCALES)[number];

export type V1Messages = typeof thMessages;

const DICTIONARIES: Record<V1Locale, V1Messages> = {
  th: thMessages,
  en: enMessages,
};

export function isV1Locale(value: unknown): value is V1Locale {
  return value === "th" || value === "en";
}

export function parseV1Locale(value: unknown): V1Locale {
  return value === "en" ? "en" : "th";
}

export function getV1Messages(locale: V1Locale): V1Messages {
  return DICTIONARIES[locale];
}

export type V1WorkspaceSection =
  | "planner"
  | "summary"
  | "tasks"
  | "calendar"
  | "ideas"
  | "jobs"
  | "items"
  | "expenses"
  | "finance"
  | "playground"
  | "settings";

export function buildWorkspacePath(
  locale: V1Locale,
  workspaceId: string,
  section: V1WorkspaceSection = "planner"
): string {
  return `/${locale}/w/${encodeURIComponent(workspaceId)}/${section}`;
}

/**
 * Replaces only the `/{locale}` (or legacy `/v1/{locale}`) prefix in a pathname
 * while preserving the active workspace and route segment (and optional query string).
 */
export function replaceLocaleInV1Path(
  pathname: string,
  nextLocale: V1Locale,
  search = ""
): string {
  const match = pathname.match(/^(?:\/v1)?\/(?:th|en)(\/.*)?$/);
  const nextPath = match
    ? `/${nextLocale}${match[1] ?? ""}`
    : `/${nextLocale}`;
  if (!search) {
    return nextPath;
  }
  return search.startsWith("?") ? `${nextPath}${search}` : `${nextPath}?${search}`;
}

/**
 * Serializes Next.js `searchParams` into a query suffix (`?a=1&b=2` or `""`),
 * preserving all extra keys and multi-value parameters on legacy redirects and
 * deep-link auth handoffs.
 */
export function buildRedirectQuerySuffix(
  raw?: Record<string, string | string[] | undefined>
): string {
  if (!raw) {
    return "";
  }
  const qs = new URLSearchParams();
  for (const [key, val] of Object.entries(raw)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string") {
          qs.append(key, item);
        }
      }
    } else if (typeof val === "string") {
      qs.append(key, val);
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : "";
}
