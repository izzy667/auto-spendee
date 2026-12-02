// Message protocol between the popup and the content script.

import type { Catalog, CatalogAdditions } from './catalog';
import type { ClassifyResult } from './classify';
import type { LearnStats, ModelPrediction } from './learn';
import type { Transaction, TxChange } from './types';

export type PopupRequest =
  | { type: 'PING' }
  | { type: 'SCAN' }
  | { type: 'REFRESH_CATALOG' }
  | { type: 'PLAN' }
  | { type: 'LEARN' }
  | { type: 'CLASSIFY' }
  | { type: 'REVIEW_STATS' }
  | { type: 'PROCESS_APPROVED' }
  | { type: 'APPLY'; changes: TxChange[] };

/** Per-change outcome for an APPLY request. */
export interface ApplyOutcome {
  change: TxChange;
  ok: boolean;
  message: string;
}

export type ContentResponse =
  | { type: 'PONG'; onTransactionsPage: boolean; url: string; walletId: string | null }
  | { type: 'SCAN_RESULT'; ok: true; transactions: Transaction[] }
  | { type: 'CATALOG_RESULT'; ok: true; catalog: Catalog; added: CatalogAdditions }
  | { type: 'PLAN_RESULT'; ok: true; changes: ClassifyResult[] }
  | { type: 'LEARN_RESULT'; ok: true; stats: LearnStats }
  | { type: 'CLASSIFY_RESULT'; ok: true; predictions: ModelPrediction[] }
  | { type: 'REVIEW_STATS_RESULT'; ok: true; approvedCurrentView: number; approvedTotal: number; declinedTotal: number }
  | { type: 'PROCESS_RESULT'; ok: true; processed: number; failed: number; outcomes: ApplyOutcome[]; aborted?: boolean; retried?: number }
  | { type: 'APPLY_RESULT'; ok: true; outcomes: ApplyOutcome[] }
  | { type: 'ERROR'; ok: false; message: string };

/** True when the current URL is a wallet transactions page. */
export function isTransactionsPage(url: string = location.href): boolean {
  return /\/wallet\/[^/]+\/transactions\b/.test(url);
}

/** The wallet uuid from a wallet URL, or null. */
export function currentWalletId(url: string = location.href): string | null {
  return url.match(/\/wallet\/([0-9a-f-]{36})/)?.[1] ?? null;
}
