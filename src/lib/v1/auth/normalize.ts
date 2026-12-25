const BASIC_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Normalizes emails consistently across signup, verification, invites, and domain uniqueness:
 * trim + lowercase only; never strips +tags or dots or merges mailbox aliases (§4.2).
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidNormalizedEmail(email: string): boolean {
  return email.length >= 3 && email.length <= 254 && BASIC_EMAIL_PATTERN.test(email);
}
