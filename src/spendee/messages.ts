// Message protocol between the popup and the content script.

import type { Transaction, TxChange } from './types';

export type PopupRequest =
  | { type: 'PING' }
  | { type: 'SCAN' }
  | { type: 'APPLY'; changes: TxChange[] };

/** Per-change outcome for an APPLY request. */
export interface ApplyOutcome {
  change: TxChange;
  ok: boolean;
  message: string;
}

export type ContentResponse =
  | { type: 'PONG'; onTransactionsPage: boolean; url: string }
  | { type: 'SCAN_RESULT'; ok: true; transactions: Transaction[] }
  | { type: 'APPLY_RESULT'; ok: true; outcomes: ApplyOutcome[] }
  | { type: 'ERROR'; ok: false; message: string };

/** True when the current URL is a wallet transactions page. */
export function isTransactionsPage(url: string = location.href): boolean {
  return /\/wallet\/[^/]+\/transactions\b/.test(url);
}
