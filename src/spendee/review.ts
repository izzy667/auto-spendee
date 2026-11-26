// Review workflow at the granularity of a single suggestion. A transaction can
// have a category suggestion and several label suggestions, and each is approved
// or declined independently. Approved suggestions are later grouped back per
// transaction to build one change to apply.

import { baseLabelText, normalize } from './dom';
import type { Transaction, TxChange, TxFingerprint } from './types';

export type SuggestionKind = 'category' | 'label';

export interface Suggestion {
  /** Unique key: txKey ␟ kind ␟ value. */
  key: string;
  /** Identity of the owning transaction (walletId + fingerprint). */
  txKey: string;
  walletId: string;
  fingerprint: TxFingerprint;
  note: string;
  amount: string;
  fromCategory: string;
  kind: SuggestionKind;
  /** Category name, transfer destination wallet, or label name. */
  value: string;
  /** True when this is a category suggestion that converts to a transfer. */
  transfer: boolean;
  at: number;
  /** Spendee uuid of the transaction, when it was readable. */
  txId?: string;
  /** Content hash of the transaction (date, amount, note). */
  txHash?: string;
  /** Queued by auto-approve rather than by the user. */
  auto?: boolean;
}

export interface TxIdentityFields {
  txId?: string;
  txHash?: string;
}

/** An ignored suggestion; an empty value ignores the whole transaction. */
export interface DismissedEntry extends TxIdentityFields {
  key: string;
}

const SEP = '␟';

export function txKeyOf(walletId: string, fp: TxFingerprint): string {
  return [walletId, fp.date, fp.amount, fp.indexInGroup, fp.note].join(' ');
}

export function fingerprintOf(tx: TxFingerprint): TxFingerprint {
  return { date: tx.date, note: tx.note, amount: tx.amount, indexInGroup: tx.indexInGroup };
}

/** The kind/value part of a suggestion key, independent of the transaction. */
export function suggestionSuffix(kind: SuggestionKind, value: string): string {
  return `${SEP}${kind}${SEP}${value}`;
}

export function suggestionKey(txKey: string, kind: SuggestionKind, value: string): string {
  return txKey + suggestionSuffix(kind, value);
}

export function keySuffix(key: string): string {
  return key.slice(txKeyFromSuggestionKey(key).length);
}

/** Stored dismissed list → entries; accepts the older plain-key format. */
export function normalizeDismissed(raw: unknown): DismissedEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): DismissedEntry[] => {
    if (isSuggestionKey(item)) return [{ key: item }];
    const e = item as Partial<DismissedEntry> | null;
    if (!e || !isSuggestionKey(e.key)) return [];
    return [{ key: e.key, ...(typeof e.txId === 'string' && { txId: e.txId }), ...(typeof e.txHash === 'string' && { txHash: e.txHash }) }];
  });
}

/** The owning transaction's key from a suggestion key (part before the first separator). */
export function txKeyFromSuggestionKey(key: string): string {
  return key.split(SEP)[0];
}

export interface ParsedSuggestionKey {
  walletId: string;
  date: string;
  amount: string;
  indexInGroup: number;
  note: string;
  kind: SuggestionKind;
  /** Empty for a transaction-level ignore (no suggestion). */
  value: string;
}

const DATE_PART = String.raw`[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4}`;
const AMOUNT_PART = String.raw`[+-]?[\d\s., ]*\d[\d.,]*\s*[A-Z]{3}`;
const TX_KEY_RE = new RegExp(String.raw`^(\S+) (${DATE_PART}|.+?) (${AMOUNT_PART}) (\d+) (.*)$`, 's');

/** Inverse of `suggestionKey(txKeyOf(...))`; null when the key has an unknown shape. */
export function parseSuggestionKey(key: string): ParsedSuggestionKey | null {
  const parts = key.split(SEP);
  if (parts.length < 3) return null;
  const kind = parts[1];
  if (kind !== 'category' && kind !== 'label') return null;
  const m = TX_KEY_RE.exec(parts[0]);
  if (!m) return null;
  return {
    walletId: m[1],
    date: m[2],
    amount: m[3],
    indexInGroup: Number(m[4]),
    note: m[5],
    kind,
    value: parts.slice(2).join(SEP),
  };
}

/** True when the string looks like a suggestion key (txKey ␟ kind ␟ value). */
export function isSuggestionKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  const parts = key.split(SEP);
  return parts.length >= 3 && (parts[1] === 'category' || parts[1] === 'label');
}

/** One-line label for a suggestion pill, e.g. "→ Zakupy" or "+ Paliwo". */
export function summarizeSuggestion(s: Pick<Suggestion, 'kind' | 'value'>): string {
  return s.kind === 'category' ? `→ ${s.value}` : `+ ${s.value}`;
}

/** Build a suggestion from its parts (used by the overlay and retraining view). */
export function makeSuggestion(
  walletId: string,
  fp: TxFingerprint,
  meta: { note: string; amount: string; fromCategory: string },
  kind: SuggestionKind,
  value: string,
  transfer: boolean,
  at: number,
  identity: TxIdentityFields = {},
): Suggestion {
  const txKey = txKeyOf(walletId, fp);
  return {
    ...(identity.txId && { txId: identity.txId }),
    ...(identity.txHash && { txHash: identity.txHash }),
    key: suggestionKey(txKey, kind, value),
    txKey,
    walletId,
    fingerprint: fp,
    note: meta.note,
    amount: meta.amount,
    fromCategory: meta.fromCategory,
    kind,
    value,
    transfer,
    at,
  };
}

/** Decompose a transaction's proposed change into individual suggestions. */
export function buildSuggestions(walletId: string, tx: Transaction, change: TxChange, at: number): Suggestion[] {
  const meta = { note: tx.note, amount: tx.amount, fromCategory: tx.categoryName };
  const out: Suggestion[] = [];
  if (change.transfer) out.push(makeSuggestion(walletId, change.fingerprint, meta, 'category', change.transfer.toWallet, true, at));
  else if (change.category) out.push(makeSuggestion(walletId, change.fingerprint, meta, 'category', change.category, false, at));
  for (const label of change.labels ?? []) {
    out.push(makeSuggestion(walletId, change.fingerprint, meta, 'label', label, false, at));
  }
  return out;
}

/** Combine approved suggestions of a single transaction into one change to apply. */
export function changeFromSuggestions(suggestions: Suggestion[]): TxChange | null {
  if (suggestions.length === 0) return null;
  const change: TxChange = { fingerprint: suggestions[0].fingerprint };
  const category = suggestions.find((s) => s.kind === 'category');
  if (category) {
    if (category.transfer) change.transfer = { toWallet: category.value };
    else change.category = category.value;
  }
  if (!change.transfer) {
    const labels = suggestions.filter((s) => s.kind === 'label').map((s) => s.value);
    if (labels.length) change.labels = labels;
  }
  return change.category || change.transfer || change.labels ? change : null;
}

/**
 * Reduce a change to only the parts not already applied on `current`, so
 * re-processing is idempotent: a category equal to the current one is dropped,
 * labels already present are filtered out, and a transfer to the current
 * destination is dropped. Returns null when nothing is left to do (already
 * satisfied). When `current` is unknown, the change is returned unchanged so it
 * is still attempted.
 */
export function residualChange(change: TxChange, current: Transaction | undefined): TxChange | null {
  if (!current) return change;
  const out: TxChange = { fingerprint: change.fingerprint };
  let meaningful = false;
  if (change.transfer) {
    if (normalize(current.transferTo ?? '') !== normalize(change.transfer.toWallet)) {
      out.transfer = change.transfer;
      meaningful = true;
    }
  } else {
    if (change.category && normalize(change.category) !== normalize(current.categoryName)) {
      out.category = change.category;
      meaningful = true;
    }
    // Labels carry a trailing emoji in the UI; compare on the emoji-stripped base
    // so an already-present decorated label counts as applied.
    const have = new Set(current.labels.map((l) => baseLabelText(l)));
    const missing = (change.labels ?? []).filter((l) => !have.has(baseLabelText(l)));
    if (missing.length) {
      out.labels = missing;
      meaningful = true;
    }
  }
  return meaningful ? out : null;
}

export function upsertSuggestion(list: Suggestion[], s: Suggestion): Suggestion[] {
  return [...list.filter((i) => i.key !== s.key), s];
}

export function removeSuggestion(list: Suggestion[], key: string): Suggestion[] {
  return list.filter((i) => i.key !== key);
}

/** Identity of the owning transaction: its Spendee uuid when known, else its txKey. */
export function groupKeyOf(s: Pick<Suggestion, 'txKey' | 'txId'>): string {
  return s.txId ? `i:${s.txId}` : s.txKey;
}

/** Number of distinct transactions represented by a suggestion list. */
export function distinctTransactions(list: Suggestion[]): number {
  return new Set(list.map(groupKeyOf)).size;
}

/** Group suggestions by their owning transaction (see `groupKeyOf`). */
export function groupByTransaction(list: Suggestion[]): Map<string, Suggestion[]> {
  const map = new Map<string, Suggestion[]>();
  for (const s of list) {
    const key = groupKeyOf(s);
    map.set(key, [...(map.get(key) ?? []), s]);
  }
  return map;
}
