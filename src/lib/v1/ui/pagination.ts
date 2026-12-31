export const DEFAULT_UI_PAGE_SIZE = 10 as const;
export const UI_PAGE_SIZE_OPTIONS = [10, 25] as const;
export type UiPageSize = (typeof UI_PAGE_SIZE_OPTIONS)[number];

/**
 * Normalizes a requested UI page size to the supported options (10 or 25).
 * Defaults to 10 for any missing or unsupported value.
 */
export function parseUiPageSize(
  raw: string | number | null | undefined
): UiPageSize {
  if (raw === null || raw === undefined || raw === "") {
    return DEFAULT_UI_PAGE_SIZE;
  }
  return Number(raw) === 25 ? 25 : DEFAULT_UI_PAGE_SIZE;
}
