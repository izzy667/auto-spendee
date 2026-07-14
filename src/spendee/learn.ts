// Learned, data-only classifier. Learning turns a set of already-classified
// transactions into a portable model (a flat list of weighted patterns);
// classification is a deterministic scoring of a transaction against that model.
// No AI at runtime — everything here operates purely on the learned data.

import { normalize } from './dom';
import { amountCloseness, keyExact, keyMerchant, parseAmount } from './features';
import type { Transaction, TxChange, TxFingerprint } from './types';

/** A weighted piece of evidence: "on wallet W, notes like K were target T". */
export interface Pattern {
  walletId: string;
  keyExact: string;
  keyMerchant: string;
  /** Category name, a composite "Transfer → <wallet>", or a label name. */
  target: string;
  /** Number of times this (wallet, key, target) was observed — the weight. */
  count: number;
  /** Observed amounts (capped), used for graded amount matching. */
  amounts: number[];
}

export interface ClassifierModel {
  version: 1;
  learnedAt: number;
  categoryPatterns: Pattern[];
  labelPatterns: Pattern[];
}

export function emptyModel(): ClassifierModel {
  return { version: 1, learnedAt: 0, categoryPatterns: [], labelPatterns: [] };
}

// ── Tuning constants (static, data-only) ──
/** Amount contributes at most this many "virtual occurrences" — below one real hit, per Q2. */
const AMOUNT_WEIGHT = 1;
/** Minimum winner share of total score to auto-propose a category; else "uncertain". */
const CONFIDENCE_THRESHOLD = 0.6;
/** Propose a label when it appears on at least this fraction of the matched transactions. */
const LABEL_THRESHOLD = 0.5;
/** Cap on stored amounts per pattern (keeps the exported model small). */
const MAX_AMOUNTS = 30;
/** Marker for transfer category targets, encoding the destination wallet. */
const TRANSFER_PREFIX = 'Transfer → ';

/** The learning target for a transaction's category (transfers encode their destination). */
function categoryTarget(tx: Transaction): string {
  if (tx.categoryName === 'Transfer' && tx.transferTo) return TRANSFER_PREFIX + tx.transferTo;
  return normalize(tx.categoryName);
}

/** Uncategorized income/expense buckets — never a correct target, so excluded
 *  from learning (e.g. "Koszty (Nieskategoryzowane)", "Wpływy (Nieskategoryzowane)"). */
export function isUncategorized(categoryName: string): boolean {
  return /nieskategoryzowane|uncategor/i.test(categoryName ?? '');
}

type CategoryKind = 'income' | 'expense';

/** Income vs expense from a signed amount (Spendee renders expenses negative). */
function amountKind(amount: number): CategoryKind | null {
  if (amount > 0) return 'income';
  if (amount < 0) return 'expense';
  return null;
}

/** A category's kind, inferred from the sign of its observed amounts. */
function patternKind(p: Pattern): CategoryKind | null {
  return amountKind(p.amounts.reduce((sum, a) => sum + a, 0));
}

export interface LearnStats {
  walletId: string;
  transactions: number;
  categoryPatterns: number;
  labelPatterns: number;
}

/**
 * Incrementally train from a wallet's already-classified transactions: new
 * (key → target) patterns are added and observations of already-known ones are
 * merged in (count bumped, amounts accumulated). No existing pattern — for this
 * wallet or any other — is ever dropped, so learning across several date ranges
 * accumulates. Immutable: previous patterns are cloned, never mutated.
 *
 * Note: there is no per-transaction dedup, so re-learning the *same* screen adds
 * those observations again (weights grow); learn each period once.
 */
export function learnModel(
  transactions: Transaction[],
  walletId: string,
  prev: ClassifierModel,
  at: number,
): { model: ClassifierModel; stats: LearnStats } {
  const clone = (p: Pattern): Pattern => ({ ...p, amounts: [...p.amounts] });
  const categoryPatterns = prev.categoryPatterns.map(clone);
  const labelPatterns = prev.labelPatterns.map(clone);
  const catIndex = new Map<string, Pattern>();
  const labIndex = new Map<string, Pattern>();
  // Seed the index with this wallet's existing patterns so repeat observations
  // merge into them instead of creating duplicates.
  for (const p of categoryPatterns) if (p.walletId === walletId) catIndex.set(`${p.keyExact}␟${p.target}`, p);
  for (const p of labelPatterns) if (p.walletId === walletId) labIndex.set(`${p.keyExact}␟${p.target}`, p);

  const upsert = (index: Map<string, Pattern>, list: Pattern[], kE: string, kM: string, target: string, amount: number) => {
    const id = `${kE}␟${target}`;
    let pattern = index.get(id);
    if (!pattern) {
      pattern = { walletId, keyExact: kE, keyMerchant: kM, target, count: 0, amounts: [] };
      index.set(id, pattern);
      list.push(pattern);
    }
    pattern.count += 1;
    if (isFinite(amount) && pattern.amounts.length < MAX_AMOUNTS) pattern.amounts.push(amount);
  };

  let txCount = 0;
  for (const tx of transactions) {
    const category = categoryTarget(tx);
    if (!category) continue;
    // #3: uncategorized buckets are never correct — don't learn them.
    if (isUncategorized(tx.categoryName)) continue;
    txCount += 1;
    const kE = keyExact(tx.note);
    const kM = keyMerchant(tx.note);
    const amount = parseAmount(tx.amount);
    upsert(catIndex, categoryPatterns, kE, kM, category, amount);
    for (const label of tx.labels) {
      const name = normalize(label);
      if (name) upsert(labIndex, labelPatterns, kE, kM, name, amount);
    }
  }

  return {
    model: { version: 1, learnedAt: at, categoryPatterns, labelPatterns },
    stats: { walletId, transactions: txCount, categoryPatterns: catIndex.size, labelPatterns: labIndex.size },
  };
}

/** Remove all learned patterns for one wallet from the model. Immutable. */
export function forgetWallet(model: ClassifierModel, walletId: string): ClassifierModel {
  return {
    ...model,
    categoryPatterns: model.categoryPatterns.filter((p) => p.walletId !== walletId),
    labelPatterns: model.labelPatterns.filter((p) => p.walletId !== walletId),
  };
}

/** Merge two models (union of patterns by wallet); used for import. */
export function mergeModels(a: ClassifierModel, b: ClassifierModel): ClassifierModel {
  const wallets = new Set(b.categoryPatterns.concat(b.labelPatterns).map((p) => p.walletId));
  const keep = <T extends Pattern>(list: T[]) => list.filter((p) => !wallets.has(p.walletId));
  return {
    version: 1,
    learnedAt: Math.max(a.learnedAt, b.learnedAt),
    categoryPatterns: [...keep(a.categoryPatterns), ...b.categoryPatterns],
    labelPatterns: [...keep(a.labelPatterns), ...b.labelPatterns],
  };
}

/**
 * Reinforce the model with a single user correction: bump (or create) the
 * pattern for this transaction's keys → the corrected category and labels, so
 * the classifier learns from the fix. Immutable.
 */
export function reinforceModel(
  model: ClassifierModel,
  walletId: string,
  note: string,
  amount: string,
  category: string | undefined,
  labels: string[],
  at: number,
): ClassifierModel {
  const kE = keyExact(note);
  const kM = keyMerchant(note);
  const amt = parseAmount(amount);
  const bump = (list: Pattern[], target: string): Pattern[] => {
    const idx = list.findIndex((p) => p.walletId === walletId && p.keyExact === kE && p.target === target);
    if (idx >= 0) {
      const p = list[idx];
      const amounts = isFinite(amt) && p.amounts.length < MAX_AMOUNTS ? [...p.amounts, amt] : p.amounts;
      return list.map((x, i) => (i === idx ? { ...p, count: p.count + 1, amounts } : x));
    }
    return [...list, { walletId, keyExact: kE, keyMerchant: kM, target, count: 1, amounts: isFinite(amt) ? [amt] : [] }];
  };
  let categoryPatterns = model.categoryPatterns;
  if (category) categoryPatterns = bump(categoryPatterns, category);
  let labelPatterns = model.labelPatterns;
  for (const label of labels) labelPatterns = bump(labelPatterns, label);
  return { ...model, categoryPatterns, labelPatterns, learnedAt: at };
}

type StageFilter = (p: Pattern) => boolean;

/**
 * Precision first, wallet first within each precision tier: an EXACT match wins
 * over a fuzzy MERCHANT match, and the current wallet wins over other wallets.
 * So a 100% (exact) match learned on another wallet still applies here, and only
 * a broad merchant match on *this* wallet is beaten by it.
 */
function stages(walletId: string, kE: string, kM: string): { name: string; filter: StageFilter }[] {
  return [
    { name: 'wallet-exact', filter: (p) => p.walletId === walletId && p.keyExact === kE },
    { name: 'global-exact', filter: (p) => p.keyExact === kE },
    { name: 'wallet-merchant', filter: (p) => p.walletId === walletId && p.keyMerchant === kM },
    { name: 'global-merchant', filter: (p) => p.keyMerchant === kM },
  ];
}

export interface ClassifyOutcome {
  /** Proposed category name (or transfer target string), if confident. */
  category?: string;
  /** Proposed labels. */
  labels: string[];
  /** Winner share of total category score in [0, 1]. */
  confidence: number;
  /** True when a category matched but confidence is below the threshold. */
  uncertain: boolean;
  /** Which matching stage produced the result, or "none". */
  stage: string;
  /** Runner-up categories with scores, for the review view. */
  alternatives: { target: string; score: number }[];
}

/**
 * Classify a transaction against the model. Deterministic; returns a proposed
 * category and/or labels with a confidence, or an empty outcome when the
 * transaction has no precedent (novel) — in which case nothing is proposed.
 */
interface Scored {
  keyExact: string;
  keyMerchant: string;
  amount: number;
  stage: string;
  chosen: StageFilter | null;
  catCands: Pattern[];
  ranked: { target: string; score: number; count: number }[];
  total: number;
  keyCount: number;
  labelDetail: { label: string; count: number; fraction: number }[];
}

/** Shared scoring core used by both classifyWithModel and explainClassification. */
function evaluate(tx: Transaction, model: ClassifierModel, walletId: string): Scored {
  const keyExactVal = keyExact(tx.note);
  const keyMerchantVal = keyMerchant(tx.note);
  const amount = parseAmount(tx.amount);

  let chosen: StageFilter | null = null;
  let stageName = 'none';
  let catCands: Pattern[] = [];
  for (const stage of stages(walletId, keyExactVal, keyMerchantVal)) {
    const found = model.categoryPatterns.filter(stage.filter);
    if (found.length) {
      chosen = stage.filter;
      stageName = stage.name;
      catCands = found;
      break;
    }
  }

  const txKind = amountKind(amount);
  const perCat = new Map<string, { score: number; count: number }>();
  let total = 0;
  for (const p of catCands) {
    // #4: an income transaction only gets income categories and vice versa
    // (transfers are exempt — they can be either sign).
    if (txKind && !p.target.startsWith(TRANSFER_PREFIX)) {
      const pk = patternKind(p);
      if (pk && pk !== txKind) continue;
    }
    const close = p.amounts.length ? Math.max(...p.amounts.map((a) => amountCloseness(amount, a))) : 0;
    const score = p.count + AMOUNT_WEIGHT * close;
    const entry = perCat.get(p.target) ?? { score: 0, count: 0 };
    entry.score += score;
    entry.count += p.count;
    perCat.set(p.target, entry);
    total += score;
  }
  const ranked = [...perCat.entries()]
    .map(([target, { score, count }]) => ({ target, score, count }))
    .sort((a, b) => b.score - a.score);

  const keyCount = catCands.reduce((sum, p) => sum + p.count, 0);
  const labelCounts = new Map<string, number>();
  for (const p of chosen ? model.labelPatterns.filter(chosen) : []) {
    labelCounts.set(p.target, (labelCounts.get(p.target) ?? 0) + p.count);
  }
  const labelDetail = [...labelCounts.entries()].map(([label, count]) => ({
    label,
    count,
    fraction: keyCount > 0 ? count / keyCount : 0,
  }));

  return {
    keyExact: keyExactVal,
    keyMerchant: keyMerchantVal,
    amount,
    stage: stageName,
    chosen,
    catCands,
    ranked,
    total,
    keyCount,
    labelDetail,
  };
}

export function classifyWithModel(
  tx: Transaction,
  model: ClassifierModel,
  walletId: string,
  threshold: number = CONFIDENCE_THRESHOLD,
): ClassifyOutcome {
  const ev = evaluate(tx, model, walletId);
  if (!ev.chosen) return { labels: [], confidence: 0, uncertain: false, stage: 'none', alternatives: [] };

  const winner = ev.ranked[0];
  const confidence = ev.total > 0 ? winner.score / ev.total : 0;
  const uncertain = confidence < threshold;
  const labels = ev.labelDetail.filter((l) => l.fraction >= LABEL_THRESHOLD).map((l) => l.label);

  return {
    category: uncertain ? undefined : winner.target,
    labels,
    confidence,
    uncertain,
    stage: ev.stage,
    alternatives: ev.ranked.slice(0, 4).map((r) => ({ target: r.target, score: r.score })),
  };
}

// ── Explainability (for the debug UI) ──
export interface MatchedPattern {
  walletId: string;
  target: string;
  count: number;
  amounts: number[];
  closeness: number;
  contribution: number;
  /** True when this pattern matched by key but was excluded from scoring because
   *  its income/expense type doesn't match the transaction. */
  excluded?: boolean;
}

export interface CategoryScore {
  target: string;
  score: number;
  count: number;
  share: number;
}

export interface LabelReason {
  label: string;
  count: number;
  fraction: number;
  proposed: boolean;
}

export interface Explanation {
  note: string;
  amount: number;
  currentCategory: string;
  keyExact: string;
  keyMerchant: string;
  stage: string;
  matched: MatchedPattern[];
  categoryScores: CategoryScore[];
  keyCount: number;
  winner?: string;
  confidence: number;
  uncertain: boolean;
  threshold: number;
  labels: LabelReason[];
}

/** Full, human-readable reasoning behind a classification — powers the debug UI. */
export function explainClassification(
  tx: Transaction,
  model: ClassifierModel,
  walletId: string,
  threshold: number = CONFIDENCE_THRESHOLD,
): Explanation {
  const ev = evaluate(tx, model, walletId);
  const winner = ev.ranked[0];
  const confidence = ev.total > 0 && winner ? winner.score / ev.total : 0;

  const txKind = amountKind(ev.amount);
  const matched = ev.catCands
    .map((p) => {
      const closeness = p.amounts.length ? Math.max(...p.amounts.map((a) => amountCloseness(ev.amount, a))) : 0;
      const pk = patternKind(p);
      const excluded = !!txKind && !p.target.startsWith(TRANSFER_PREFIX) && !!pk && pk !== txKind;
      return {
        walletId: p.walletId,
        target: p.target,
        count: p.count,
        amounts: p.amounts,
        closeness,
        contribution: p.count + AMOUNT_WEIGHT * closeness,
        excluded,
      };
    })
    .sort((a, b) => b.contribution - a.contribution);

  return {
    note: tx.note,
    amount: ev.amount,
    currentCategory: tx.categoryName,
    keyExact: ev.keyExact,
    keyMerchant: ev.keyMerchant,
    stage: ev.stage,
    matched,
    categoryScores: ev.ranked.map((r) => ({
      target: r.target,
      score: r.score,
      count: r.count,
      share: ev.total > 0 ? r.score / ev.total : 0,
    })),
    keyCount: ev.keyCount,
    winner: winner?.target,
    confidence,
    uncertain: confidence < threshold,
    threshold,
    labels: ev.labelDetail.map((l) => ({
      label: l.label,
      count: l.count,
      fraction: l.fraction,
      proposed: l.fraction >= LABEL_THRESHOLD,
    })),
  };
}

/** Turn a classification outcome into an applicable change (or null if nothing to do). */
export function outcomeToChange(tx: Transaction, outcome: ClassifyOutcome): TxChange | null {
  const fingerprint: TxFingerprint = {
    date: tx.date,
    note: tx.note,
    amount: tx.amount,
    indexInGroup: tx.indexInGroup,
  };
  const change: TxChange = { fingerprint };
  let meaningful = false;

  if (outcome.category) {
    if (outcome.category.startsWith(TRANSFER_PREFIX)) {
      const toWallet = outcome.category.slice(TRANSFER_PREFIX.length);
      if (normalize(tx.transferTo ?? '') !== normalize(toWallet)) {
        change.transfer = { toWallet };
        meaningful = true;
      }
    } else if (normalize(outcome.category) !== normalize(tx.categoryName)) {
      change.category = outcome.category;
      meaningful = true;
    }
  }
  if (!change.transfer) {
    const current = new Set(tx.labels.map((l) => normalize(l)));
    const missing = outcome.labels.filter((l) => !current.has(normalize(l)));
    if (missing.length) {
      change.labels = missing;
      meaningful = true;
    }
  }
  return meaningful ? change : null;
}

export interface ModelPrediction {
  fingerprint: TxFingerprint;
  transaction: Transaction;
  outcome: ClassifyOutcome;
  change: TxChange | null;
}

/** Run the model over a screen of transactions, returning predictions for review. */
export function predictWithModel(txns: Transaction[], model: ClassifierModel, walletId: string): ModelPrediction[] {
  return txns.map((tx) => {
    const outcome = classifyWithModel(tx, model, walletId);
    return {
      fingerprint: { date: tx.date, note: tx.note, amount: tx.amount, indexInGroup: tx.indexInGroup },
      transaction: tx,
      outcome,
      change: outcomeToChange(tx, outcome),
    };
  });
}
