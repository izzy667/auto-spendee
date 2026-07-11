// Message protocol between the popup and the content script.

import type { Catalog, CatalogAdditions } from './catalog';
import type { ClassifyResult } from './classify';
import type { Transaction, TxChange } from './types';

export type PopupRequest =
  | { type: 'PING' }
  | { type: 'SCAN' }
  | { type: 'REFRESH_CATALOG' }
  | { type: 'PLAN' }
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
  | { type: 'CATALOG_RESULT'; ok: true; catalog: Catalog; added: CatalogAdditions }
  | { type: 'PLAN_RESULT'; ok: true; changes: ClassifyResult[] }
  | { type: 'APPLY_RESULT'; ok: true; outcomes: ApplyOutcome[] }
  | { type: 'ERROR'; ok: false; message: string };

/** True when the current URL is a wallet transactions page. */
export function isTransactionsPage(url: string = location.href): boolean {
  return /\/wallet\/[^/]+\/transactions\b/.test(url);
}
