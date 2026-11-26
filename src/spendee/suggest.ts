// The change the extension currently proposes for a transaction: a matching
// manual rule (Layer 0) overrides the learned classifier.

import { ruleSuggestion, type Rule } from './classify';
import { classifyWithModel, outcomeToChange, type ClassifierModel, type ClassifyOutcome } from './learn';
import type { Settings } from './settings';
import { involvesTransfer, type Transaction, type TxChange } from './types';

export interface SuggestContext {
  model: ClassifierModel;
  rules: Rule[];
  settings: Settings;
  walletId: string;
}

export interface SuggestionResult {
  change: TxChange | null;
  source: 'rule' | 'model';
  rule?: string;
  outcome?: ClassifyOutcome;
}

export function suggestFor(tx: Transaction, ctx: SuggestContext): SuggestionResult {
  const ruled = ruleSuggestion(tx, ctx.rules);
  if (ruled) return { change: ruled.change, source: 'rule', rule: ruled.rule.description };
  const { model, walletId, settings } = ctx;
  const outcome = classifyWithModel(tx, model, walletId, settings.categorizationThreshold, settings.crossWalletMatching);
  return { change: outcomeToChange(tx, outcome), source: 'model', outcome };
}

/** True when transfer categorization is off and this suggestion would create or edit a transfer. */
export function isSuppressedTransfer(tx: Transaction, change: TxChange | null, settings: Settings): boolean {
  return !settings.transferCategorization && involvesTransfer(tx, change);
}

/** Category (or transfer destination) currently proposed and shown for the transaction, if any. */
export function proposedCategoryValue(tx: Transaction, s: SuggestionResult, settings: Settings): string | undefined {
  if (isSuppressedTransfer(tx, s.change, settings)) return undefined;
  return s.change?.transfer ? s.change.transfer.toWallet : s.change?.category;
}
