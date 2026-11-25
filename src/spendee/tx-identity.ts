// Transaction identity: a content hash (date + amount + note) and the Spendee
// uuid read from React via the main-world bridge.

import { normalize } from './dom';
import { parseAmount } from './features';
import { AMOUNT_ATTR, ID_ATTR, RESOLVE_EVENT, ROW_ATTR } from './react-bridge';
import type { Transaction } from './types';

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** English date-group label (e.g. "Jul 08, 2026") → unix seconds at UTC midnight; NaN for any other format. */
export function dateLabelToUnix(label: string): number {
  const m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),\s*(\d{4})$/.exec(normalize(label));
  if (!m) return NaN;
  const name = m[1].toLowerCase();
  const month = MONTHS.findIndex((full) => full === name || full.slice(0, 3) === name);
  const day = Number(m[2]);
  if (month < 0 || day < 1 || day > 31) return NaN;
  return Date.UTC(Number(m[3]), month, day) / 1000;
}

/** Amount text → integer minor units (e.g. "-58.01 PLN" → -5801); NaN if unparseable. */
export function amountToMinor(text: string): number {
  const value = parseAmount(text);
  return Number.isFinite(value) ? Math.round(value * 100) : NaN;
}

function currencyOf(text: string): string {
  return /([A-Z]{3})\s*$/.exec(normalize(text))?.[1] ?? '';
}

/** Render-independent identity string: unix date | minor amount | currency | note. */
export function canonicalTx(tx: Pick<Transaction, 'date' | 'amount' | 'note'>): string {
  return [dateLabelToUnix(tx.date), amountToMinor(tx.amount), currencyOf(tx.amount), normalize(tx.note)].join('|');
}

/** cyrb53: fast non-cryptographic 53-bit string hash. */
function cyrb53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function hashCanonical(canonical: string): string {
  return cyrb53(canonical).toString(16).padStart(14, '0');
}

export function txHash(tx: Pick<Transaction, 'date' | 'amount' | 'note'>): string {
  return hashCanonical(canonicalTx(tx));
}

export interface DuplicateInfo {
  /** 1-based position among transactions sharing this hash. */
  ordinal: number;
  total: number;
  /** Same hash but different canonical data — a genuine hash collision. */
  collision: boolean;
}

export function duplicateOrdinals(txns: readonly Pick<Transaction, 'date' | 'amount' | 'note'>[]): DuplicateInfo[] {
  const canon = txns.map(canonicalTx);
  const hashes = canon.map(hashCanonical);
  const groups = new Map<string, Set<string>>();
  const totals = new Map<string, number>();
  hashes.forEach((h, i) => {
    totals.set(h, (totals.get(h) ?? 0) + 1);
    groups.set(h, (groups.get(h) ?? new Set()).add(canon[i]));
  });
  const seen = new Map<string, number>();
  return hashes.map((h) => {
    const ordinal = (seen.get(h) ?? 0) + 1;
    seen.set(h, ordinal);
    return { ordinal, total: totals.get(h) ?? 1, collision: (groups.get(h)?.size ?? 1) > 1 };
  });
}

export interface ReactTxRef {
  id: string;
  /** Amount from the React record, when present. */
  amount?: number;
}

/** True when the React record's amount equals the rendered one (guards against a mismatched row). */
export function amountsAgree(ref: ReactTxRef, renderedAmount: string): boolean {
  return ref.amount !== undefined && Math.abs(amountToMinor(renderedAmount)) === Math.round(Math.abs(ref.amount) * 100);
}

/** Spendee uuid per row (aligned with `rows`), only where the React amount matches the row. */
export function verifiedSpendeeIds(
  rows: readonly { element: HTMLElement; transaction: Transaction }[],
  refs: ReadonlyMap<HTMLElement, ReactTxRef> = resolveReactIds(rows.map((r) => r.element)),
): (string | undefined)[] {
  return rows.map(({ element, transaction }) => {
    const ref = refs.get(element);
    return ref && amountsAgree(ref, transaction.amount) ? ref.id : undefined;
  });
}

/** Resolve the Spendee uuid of each row through the main-world script. Rows without one are omitted. */
export function resolveReactIds(rows: readonly HTMLElement[]): Map<HTMLElement, ReactTxRef> {
  for (const row of rows) row.setAttribute(ROW_ATTR, '');
  document.dispatchEvent(new CustomEvent(RESOLVE_EVENT));
  const out = new Map<HTMLElement, ReactTxRef>();
  for (const row of rows) {
    const id = row.getAttribute(ID_ATTR);
    const amount = Number(row.getAttribute(AMOUNT_ATTR) || NaN);
    if (id) out.set(row, { id, amount: Number.isFinite(amount) ? amount : undefined });
    row.removeAttribute(ROW_ATTR);
    row.removeAttribute(ID_ATTR);
    row.removeAttribute(AMOUNT_ATTR);
  }
  return out;
}
