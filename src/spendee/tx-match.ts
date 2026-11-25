// Matches stored queue entries (approved, declined, ignored) to the rows on
// screen: by Spendee uuid, else by content hash, else by the legacy txKey.

import {
  fingerprintOf,
  txKeyFromSuggestionKey,
  txKeyOf,
  type DismissedEntry,
  type TxIdentityFields,
} from './review';
import { resolveReactIds, txHash, verifiedSpendeeIds, type ReactTxRef } from './tx-identity';
import type { Transaction } from './types';

/** Identity of a transaction row currently rendered. */
export interface RowRef {
  walletId: string;
  txKey: string;
  id?: string;
  hash: string;
}

/** Identity stored with a queue entry; `txId`/`txHash` are absent on legacy entries. */
export interface TxRef extends TxIdentityFields {
  walletId: string;
  txKey: string;
}

export interface IdentifiedRow {
  element: HTMLElement;
  transaction: Transaction;
  ref: RowRef;
}

export function rowRefOf(walletId: string, tx: Transaction, id?: string): RowRef {
  return { walletId, txKey: txKeyOf(walletId, fingerprintOf(tx)), hash: txHash(tx), ...(id && { id }) };
}

export function identifyRows(
  walletId: string,
  rows: readonly { element: HTMLElement; transaction: Transaction }[],
  refs: ReadonlyMap<HTMLElement, ReactTxRef> = resolveReactIds(rows.map((r) => r.element)),
): IdentifiedRow[] {
  const ids = verifiedSpendeeIds(rows, refs);
  return rows.map((r, i) => ({ element: r.element, transaction: r.transaction, ref: rowRefOf(walletId, r.transaction, ids[i]) }));
}

export function dismissedRef(d: DismissedEntry): TxRef {
  const txKey = txKeyFromSuggestionKey(d.key);
  return { walletId: txKey.split(' ')[0], txKey, txId: d.txId, txHash: d.txHash };
}

/** Two known uuids decide alone; otherwise the hash, and only legacy entries fall back to txKey. */
export function refMatches(e: TxRef, row: RowRef): boolean {
  if (e.walletId !== row.walletId) return false;
  if (e.txId && row.id) return e.txId === row.id;
  if (e.txHash) return e.txHash === row.hash;
  return e.txKey === row.txKey;
}

function push<K, V>(map: Map<K, V[]>, key: K | undefined, value: V): void {
  if (key === undefined) return;
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Each entry is assigned to at most one row (index into `rows`). Among several
 * candidates, a uuid match wins, then the row with the same txKey, then the first.
 */
export function assignToRows<T>(entries: readonly T[], rows: readonly RowRef[], refOf: (e: T) => TxRef): Map<number, T[]> {
  const byId = new Map<string, number[]>();
  const byHash = new Map<string, number[]>();
  const byKey = new Map<string, number[]>();
  rows.forEach((r, i) => {
    push(byId, r.id, i);
    push(byHash, r.hash, i);
    push(byKey, r.txKey, i);
  });
  const out = new Map<number, T[]>();
  for (const entry of entries) {
    const ref = refOf(entry);
    const candidates = [
      ...new Set([
        ...(ref.txId ? (byId.get(ref.txId) ?? []) : []),
        ...(ref.txHash ? (byHash.get(ref.txHash) ?? []) : []),
        ...(byKey.get(ref.txKey) ?? []),
      ]),
    ].filter((i) => refMatches(ref, rows[i]));
    if (candidates.length === 0) continue;
    const pick =
      candidates.find((i) => ref.txId !== undefined && rows[i].id === ref.txId) ??
      candidates.find((i) => rows[i].txKey === ref.txKey) ??
      candidates[0];
    push(out, pick, entry);
  }
  return out;
}

/** The entry with the row's current uuid and hash (same object when nothing changes). */
export function withRowIdentity<T extends TxIdentityFields>(entry: T, row: RowRef): T {
  const txId = row.id ?? entry.txId;
  if (entry.txId === txId && entry.txHash === row.hash) return entry;
  return { ...entry, ...(txId && { txId }), txHash: row.hash };
}

/** Assigned entries whose stored identity differs from their row, mapped to the updated copy. */
export function identityUpdates<T extends TxIdentityFields>(assignment: ReadonlyMap<number, readonly T[]>, rows: readonly RowRef[]): Map<T, T> {
  const out = new Map<T, T>();
  for (const [i, entries] of assignment) {
    for (const entry of entries) {
      const updated = withRowIdentity(entry, rows[i]);
      if (updated !== entry) out.set(entry, updated);
    }
  }
  return out;
}

export function refsOf(rows: readonly IdentifiedRow[]): RowRef[] {
  return rows.map((r) => r.ref);
}
