// Debug line under a transaction row: React uuid vs. content hash, for testing
// identity stability.

import { parseAmount } from './features';
import { canonicalTx, dateLabelToUnix, txHash, type DuplicateInfo, type ReactTxRef } from './tx-identity';
import type { Transaction } from './types';

export interface TxDebugInfo {
  id?: string;
  hash: string;
  unix: number;
  canonical: string;
  dup: DuplicateInfo;
  /** React record amount equals the rendered amount; null when React gave none. */
  amountMatch: boolean | null;
  /** Changes whenever anything shown changes (used to detect stale lines). */
  signature: string;
}

export function txDebugInfo(tx: Transaction, ref: ReactTxRef | undefined, dup: DuplicateInfo): TxDebugInfo {
  const hash = txHash(tx);
  const rendered = parseAmount(tx.amount);
  const amountMatch =
    ref?.amount === undefined ? null : Math.round(Math.abs(ref.amount) * 100) === Math.round(Math.abs(rendered) * 100);
  return {
    id: ref?.id,
    hash,
    unix: dateLabelToUnix(tx.date),
    canonical: canonicalTx(tx),
    dup,
    amountMatch,
    signature: [ref?.id ?? '', hash, dup.ordinal, dup.total, dup.collision, amountMatch].join('/'),
  };
}

export function makeTxDebugLine(info: TxDebugInfo, markAttr: string): HTMLElement {
  const line = document.createElement('div');
  line.setAttribute(markAttr, 'txdebug');
  line.dataset.asSig = info.signature;
  line.style.cssText =
    'display:block;margin-top:3px;font:10px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;color:#6b7280;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
  const id = info.id ? info.id.slice(0, 8) : '—';
  const check = info.amountMatch === null ? '' : info.amountMatch ? ' ✓amt' : ' ✗amt';
  const dup = info.dup.total > 1 ? ` · ${info.dup.collision ? 'COLLISION' : 'dup'} ${info.dup.ordinal}/${info.dup.total}` : '';
  line.textContent = `id ${id}${check} · hash ${info.hash.slice(0, 8)} · ts ${Number.isNaN(info.unix) ? 'NaN' : info.unix}${dup}`;
  line.title = `uuid: ${info.id ?? '(not found)'}\nhash: ${info.hash}\ncanonical: ${info.canonical}`;
  if (!info.id || info.amountMatch === false || info.dup.collision) line.style.color = '#dc2626';
  else if (info.dup.total > 1) line.style.color = '#ea580c';
  return line;
}
