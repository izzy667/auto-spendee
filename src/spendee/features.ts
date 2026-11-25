// Deterministic feature extraction shared by learning and classification.
// These functions define how a transaction note becomes matching keys; learn
// and classify MUST use the exact same logic, so it lives in one place.

/**
 * Tokenize a note into lowercase letter-only tokens. Stripping everything but
 * letters removes the volatile parts of Spendee notes — IBANs, reference
 * numbers, dates and amounts — leaving merchant/description words.
 */
export function noteTokens(note: string, minLength: number): string[] {
  return (note ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= minLength);
}

/**
 * Exact key: every token (in order). Precise — groups only near-identical notes.
 * This is the primary matching key.
 */
export function keyExact(note: string): string {
  return noteTokens(note, 1).join(' ');
}

/**
 * Merchant key: sorted unique tokens of length ≥ 3. Broader — groups recurring
 * payments to the same merchant even when surrounding words vary. Fallback key.
 */
export function keyMerchant(note: string): string {
  return [...new Set(noteTokens(note, 3))].sort().join(' ');
}

/** keyMerchant derived from a keyExact (same tokens, so no note needed). */
export function merchantKeyFromExact(exact: string): string {
  return [...new Set(exact.split(' ').filter((t) => t.length >= 3))].sort().join(' ');
}

/** Parse a rendered amount like "-2,988.00 PLN" or "+29.73 PLN" into a number. */
export function parseAmount(amountText: string): number {
  return parseFloat((amountText ?? '').replace(/[^\d.,-]/g, '').replace(/,/g, ''));
}

/**
 * Graded amount closeness in (0, 1]: 1 when equal, decaying with distance.
 * Tolerant of "similar" amounts (scaled to ~10% of the expected value plus a
 * small absolute floor), so recurring transactions with slightly different
 * amounts still score highly.
 */
export function amountCloseness(a: number, expected: number): number {
  if (!isFinite(a) || !isFinite(expected)) return 0;
  const scale = Math.abs(expected) * 0.1 + 10;
  return 1 / (1 + Math.abs(a - expected) / scale);
}
