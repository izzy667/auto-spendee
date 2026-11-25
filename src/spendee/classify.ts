// The classifier / automation-rules engine: the decision layer that maps a
// transaction to a target category and/or labels. Rules are simple, auditable
// and stored by the user. This is deliberately a plain rule engine now; an AI
// classifier can later implement the same `planChanges` contract as a fallback.

import { normalize } from './dom';
import { isTransferTx, type Transaction, type TxChange, type TxFingerprint } from './types';

/** A single automation rule ("schema"). The first matching enabled rule wins. */
export interface Rule {
  id: string;
  enabled: boolean;
  /** Human description shown in the UI. */
  description?: string;

  // ── match conditions (all provided ones must hold) ──
  /** Case-insensitive substring the note must contain. */
  noteContains?: string;
  /** Case-insensitive regular expression (source) the note must match. */
  notePattern?: string;
  /** Only apply when the transaction is still uncategorized. */
  onlyUncategorized?: boolean;
  /** Only apply when the current category id equals this. */
  onlyIfCategoryId?: string;

  // ── actions ──
  /** Category name to set. */
  setCategory?: string;
  /** Labels to ensure are attached. */
  addLabels?: string[];
  /** Convert the transaction into a transfer to this wallet (exclusive with the above). */
  setTransferTo?: string;
}

export interface ClassifyResult {
  ruleId: string;
  fingerprint: TxFingerprint;
  /** Human-readable current → target, for preview. */
  from: { category: string; labels: string[] };
  change: TxChange;
}

/** Spendee's uncategorized expense category id. */
const UNCATEGORIZED_ID = 'cat_12';

function fingerprintOf(tx: Transaction): TxFingerprint {
  return { date: tx.date, note: tx.note, amount: tx.amount, indexInGroup: tx.indexInGroup };
}

/** True if the transaction satisfies all of a rule's match conditions. */
export function matchRule(tx: Transaction, rule: Rule): boolean {
  if (!rule.enabled) return false;
  const note = normalize(tx.note).toLowerCase();
  if (rule.noteContains && !note.includes(normalize(rule.noteContains).toLowerCase())) return false;
  if (rule.notePattern) {
    let re: RegExp;
    try {
      re = new RegExp(rule.notePattern, 'i');
    } catch {
      return false; // invalid pattern never matches
    }
    if (!re.test(tx.note)) return false;
  }
  if (rule.onlyUncategorized && tx.categoryId !== UNCATEGORIZED_ID) return false;
  if (rule.onlyIfCategoryId && tx.categoryId !== rule.onlyIfCategoryId) return false;
  return true;
}

/**
 * Build the change a rule would make to a transaction, dropping parts that are
 * already satisfied. Returns null if the rule would change nothing.
 */
function changeFor(tx: Transaction, rule: Rule): TxChange | null {
  const change: TxChange = { fingerprint: fingerprintOf(tx) };
  let meaningful = false;

  // A transfer action is exclusive — it replaces the category and has its own form.
  if (rule.setTransferTo) {
    if (normalize(rule.setTransferTo) !== normalize(tx.transferTo ?? '')) {
      return { fingerprint: fingerprintOf(tx), transfer: { toWallet: rule.setTransferTo } };
    }
    return null;
  }

  if (rule.setCategory && normalize(rule.setCategory) !== normalize(tx.categoryName)) {
    change.category = rule.setCategory;
    meaningful = true;
  }
  if (rule.addLabels && rule.addLabels.length > 0 && !isTransferTx(tx)) {
    const current = new Set(tx.labels.map((l) => normalize(l)));
    const missing = rule.addLabels.filter((l) => !current.has(normalize(l)));
    if (missing.length > 0) {
      // Keep existing labels and add the missing ones (setLabels is additive).
      change.labels = missing;
      meaningful = true;
    }
  }
  return meaningful ? change : null;
}

/**
 * The first enabled rule that *matches* the transaction, with the change it would
 * make (null when the transaction already satisfies it). Returns null if no rule
 * matches. A matching rule governs the transaction — it overrides the learned
 * classifier even when nothing needs changing.
 */
export function ruleSuggestion(tx: Transaction, rules: Rule[]): { rule: Rule; change: TxChange | null } | null {
  for (const rule of rules) {
    if (matchRule(tx, rule)) return { rule, change: changeFor(tx, rule) };
  }
  return null;
}

/** Classify one transaction: the first enabled matching rule that changes something. */
export function classifyTransaction(tx: Transaction, rules: Rule[]): ClassifyResult | null {
  for (const rule of rules) {
    if (!matchRule(tx, rule)) continue;
    const change = changeFor(tx, rule);
    if (change) {
      return {
        ruleId: rule.id,
        fingerprint: change.fingerprint,
        from: { category: tx.categoryName, labels: tx.labels },
        change,
      };
    }
  }
  return null;
}

/** Produce proposed changes for a list of transactions (a dry-run plan). */
export function planChanges(txns: Transaction[], rules: Rule[]): ClassifyResult[] {
  const out: ClassifyResult[] = [];
  for (const tx of txns) {
    const result = classifyTransaction(tx, rules);
    if (result) out.push(result);
  }
  return out;
}
