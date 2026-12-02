// Learned, data-only classifier. Learning turns a set of already-classified
// transactions into a portable model (a flat list of weighted patterns);
// classification is a deterministic scoring of a transaction against that model.
// No AI at runtime — everything here operates purely on the learned data.

import { normalize } from './dom';
import { amountCloseness, keyExact, keyMerchant, noteTokens, parseAmount } from './features';
import { compact, WalletPatternSet } from './pattern-set';
import { hashKey, idKey, RegistryView, sameObservation, type LearnRegistry, type Observation } from './registry';
import { txHash } from './tx-identity';
import { isTransferTx, type Transaction, type TxChange, type TxFingerprint } from './types';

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
  /**
   * Layer-2 weighting base: token → number of DISTINCT category targets whose
   * patterns contain it. Rebuilt after every learn/tuning. A token spread across
   * many categories (e.g. "transakcja", "kartą") is generic → low weight; one
   * confined to a single category (e.g. "lidl") is discriminative → high weight,
   * regardless of how frequently it occurs.
   */
  tokenCategoryFreq?: Record<string, number>;
  /** Per-transaction learning registry (absent in models learned before it existed). */
  registry?: LearnRegistry;
}

export function emptyModel(): ClassifierModel {
  return { version: 1, learnedAt: 0, categoryPatterns: [], labelPatterns: [], tokenCategoryFreq: {}, registry: {} };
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
/** Layer 2 (weighted-token fallback): minimum weighted-Jaccard similarity to propose. */
const MIN_WEIGHTED_SIM = 0.5;

/**
 * Rebuild the Layer-2 weighting base: for each ≥3-char token, how many DISTINCT
 * category targets its patterns cover. Called after every learn/tuning.
 */
function computeTokenCategoryFreq(categoryPatterns: Pattern[]): Record<string, number> {
  const tokenCats = new Map<string, Set<string>>();
  for (const p of categoryPatterns) {
    for (const t of new Set(p.keyMerchant ? p.keyMerchant.split(' ') : [])) {
      let cats = tokenCats.get(t);
      if (!cats) {
        cats = new Set();
        tokenCats.set(t, cats);
      }
      cats.add(p.target);
    }
  }
  const out: Record<string, number> = {};
  for (const [t, cats] of tokenCats) out[t] = cats.size;
  return out;
}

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
  /** Learnable transactions on screen (uncategorized ones excluded). */
  transactions: number;
  categoryPatterns: number;
  labelPatterns: number;
  /** Learned for the first time. */
  added: number;
  /** Already learned with different data — old evidence replaced. */
  changed: number;
  /** Already learned with the same data — skipped. */
  unchanged: number;
  /** Already learned, now uncategorized — evidence withdrawn. */
  removed: number;
  /** Learnable transactions identified by their Spendee uuid (the rest by content hash). */
  withId: number;
  /** Waiting for "Process approved"; left as learned before. */
  deferred: number;
  /** The wallet had patterns learned before the registry existed (may double-count). */
  legacy: boolean;
}

export interface TxIdentity {
  id?: string;
  excluded?: boolean;
  /** Has a queued change not yet applied; its current state is not learned. */
  deferred?: boolean;
}

/** What a transaction teaches, or null when it must not be learned (uncategorized). */
function observe(tx: Transaction): Observation | null {
  const category = categoryTarget(tx);
  if (!category || isUncategorized(tx.categoryName)) return null;
  const amount = parseAmount(tx.amount);
  return {
    e: keyExact(tx.note),
    c: category,
    l: [...new Set(tx.labels.map((l) => normalize(l)).filter(Boolean))],
    a: Number.isFinite(amount) ? amount : null,
  };
}

const clonePattern = (p: Pattern): Pattern => ({ ...p, amounts: [...p.amounts] });

function applyObservation(cats: WalletPatternSet, labs: WalletPatternSet, o: Observation, sign: 1 | -1): void {
  const op = sign > 0 ? 'add' : 'remove';
  cats[op](o.e, o.c, o.a);
  for (const label of o.l) labs[op](o.e, label, o.a);
}

/**
 * Train from a wallet's already-classified transactions, once per transaction:
 * the registry remembers each one's contribution (by Spendee uuid, else content
 * hash), so re-learning skips unchanged ones and replaces the evidence of changed
 * ones. Other wallets are untouched. Immutable: the previous model is not mutated.
 * `identities[i]` belongs to `transactions[i]`: its Spendee uuid when known, and
 * `excluded` (e.g. dismissed) to withdraw it like an uncategorized one.
 */
export function learnModel(
  transactions: Transaction[],
  walletId: string,
  prev: ClassifierModel,
  at: number,
  identities: readonly TxIdentity[] = [],
): { model: ClassifierModel; stats: LearnStats } {
  const categoryPatterns = prev.categoryPatterns.map(clonePattern);
  const labelPatterns = prev.labelPatterns.map(clonePattern);
  const cats = new WalletPatternSet(walletId, categoryPatterns, MAX_AMOUNTS);
  const labs = new WalletPatternSet(walletId, labelPatterns, MAX_AMOUNTS);
  const registry = new RegistryView(prev.registry?.[walletId]);
  const legacy = registry.size === 0 && prev.categoryPatterns.some((p) => p.walletId === walletId);

  const apply = (o: Observation, sign: 1 | -1) => applyObservation(cats, labs, o, sign);

  const stats = { added: 0, changed: 0, unchanged: 0, removed: 0, withId: 0, transactions: 0, deferred: 0 };
  transactions.forEach((tx, i) => {
    const { id, excluded, deferred } = identities[i] ?? {};
    if (deferred && !excluded) {
      stats.deferred += 1;
      return;
    }
    const hash = txHash(tx);
    const found = registry.find(id, hash);
    const key = id ? idKey(id) : (found?.key ?? hashKey(hash));
    const obs = excluded ? null : observe(tx);
    if (obs) {
      stats.transactions += 1;
      if (id) stats.withId += 1;
    }
    if (found && found.key !== key) registry.delete(found.key);

    if (found && obs && sameObservation(found.entry, obs)) {
      registry.set(key, { ...found.entry, h: hash });
      stats.unchanged += 1;
      return;
    }
    if (found) apply(found.entry, -1);
    if (obs) {
      apply(obs, 1);
      registry.set(key, { ...obs, h: hash, t: at });
      stats[found ? 'changed' : 'added'] += 1;
    } else if (found) {
      registry.delete(key);
      stats.removed += 1;
    }
  });

  const compactCats = compact(categoryPatterns);
  return {
    model: {
      version: 1,
      learnedAt: at,
      categoryPatterns: compactCats,
      labelPatterns: compact(labelPatterns),
      tokenCategoryFreq: computeTokenCategoryFreq(compactCats),
      registry: { ...(prev.registry ?? {}), [walletId]: registry.entries },
    },
    stats: { walletId, ...stats, categoryPatterns: cats.size, labelPatterns: labs.size, legacy },
  };
}

/** Remove a single learned pattern (category or label) by identity. Immutable.
 *  A pattern is uniquely identified by (walletId, keyExact, target). */
export function removePattern(
  model: ClassifierModel,
  spec: { kind: 'category' | 'label'; walletId: string; keyExact: string; target: string },
): ClassifierModel {
  const match = (p: Pattern) =>
    p.walletId === spec.walletId && p.keyExact === spec.keyExact && p.target === spec.target;
  const categoryPatterns = spec.kind === 'category' ? model.categoryPatterns.filter((p) => !match(p)) : model.categoryPatterns;
  const labelPatterns = spec.kind === 'label' ? model.labelPatterns.filter((p) => !match(p)) : model.labelPatterns;
  return { ...model, categoryPatterns, labelPatterns, tokenCategoryFreq: computeTokenCategoryFreq(categoryPatterns) };
}

/** Remove all learned patterns for one wallet from the model. Immutable. */
export function forgetWallet(model: ClassifierModel, walletId: string): ClassifierModel {
  const categoryPatterns = model.categoryPatterns.filter((p) => p.walletId !== walletId);
  const { [walletId]: _forgotten, ...registry } = model.registry ?? {};
  return {
    ...model,
    categoryPatterns,
    labelPatterns: model.labelPatterns.filter((p) => p.walletId !== walletId),
    registry,
    tokenCategoryFreq: computeTokenCategoryFreq(categoryPatterns),
  };
}

/** Merge for import: every wallet present in `b` (patterns and registry) replaces that wallet in `a`. */
export function mergeModels(a: ClassifierModel, b: ClassifierModel): ClassifierModel {
  const wallets = new Set([...b.categoryPatterns.concat(b.labelPatterns).map((p) => p.walletId), ...Object.keys(b.registry ?? {})]);
  const registry = Object.fromEntries(Object.entries(a.registry ?? {}).filter(([w]) => !wallets.has(w)));
  const keep = <T extends Pattern>(list: T[]) => list.filter((p) => !wallets.has(p.walletId));
  const categoryPatterns = [...keep(a.categoryPatterns), ...b.categoryPatterns];
  return {
    version: 1,
    learnedAt: Math.max(a.learnedAt, b.learnedAt),
    categoryPatterns,
    labelPatterns: [...keep(a.labelPatterns), ...b.labelPatterns],
    tokenCategoryFreq: computeTokenCategoryFreq(categoryPatterns),
    registry: { ...registry, ...(b.registry ?? {}) },
  };
}

export interface Correction {
  note: string;
  amount: string;
  /** Corrected category; empty keeps `fromCategory`. */
  category: string;
  fromCategory: string;
  labels: string[];
}

/**
 * Record a user's correction as this transaction's learned evidence, replacing
 * what it contributed before; the next Learn reconciles it with Spendee. Immutable.
 */
export function recordCorrection(
  model: ClassifierModel,
  walletId: string,
  identity: { id?: string; hash: string },
  fix: Correction,
  at: number,
): ClassifierModel {
  const category = normalize(fix.category || fix.fromCategory);
  if (!category || isUncategorized(category) || category === 'Transfer') return model;
  const categoryPatterns = model.categoryPatterns.map(clonePattern);
  const labelPatterns = model.labelPatterns.map(clonePattern);
  const cats = new WalletPatternSet(walletId, categoryPatterns, MAX_AMOUNTS);
  const labs = new WalletPatternSet(walletId, labelPatterns, MAX_AMOUNTS);
  const registry = new RegistryView(model.registry?.[walletId]);

  const found = registry.find(identity.id, identity.hash);
  const key = identity.id ? idKey(identity.id) : (found?.key ?? hashKey(identity.hash));
  if (found) {
    applyObservation(cats, labs, found.entry, -1);
    if (found.key !== key) registry.delete(found.key);
  }
  const amount = parseAmount(fix.amount);
  const obs: Observation = {
    e: keyExact(fix.note),
    c: category,
    l: [...new Set(fix.labels.map((l) => normalize(l)).filter(Boolean))],
    a: Number.isFinite(amount) ? amount : null,
  };
  applyObservation(cats, labs, obs, 1);
  registry.set(key, { ...obs, h: identity.hash, t: at });

  const compactCats = compact(categoryPatterns);
  return {
    ...model,
    learnedAt: at,
    categoryPatterns: compactCats,
    labelPatterns: compact(labelPatterns),
    tokenCategoryFreq: computeTokenCategoryFreq(compactCats),
    registry: { ...(model.registry ?? {}), [walletId]: registry.entries },
  };
}

type StageFilter = (p: Pattern) => boolean;

/**
 * Precision first, wallet first within each precision tier: an EXACT match wins
 * over a fuzzy MERCHANT match, and the current wallet wins over other wallets.
 * So a 100% (exact) match learned on another wallet still applies here, and only
 * a broad merchant match on *this* wallet is beaten by it.
 */
function stages(walletId: string, kE: string, kM: string, crossWallet: boolean): { name: string; filter: StageFilter }[] {
  const all: { name: string; filter: StageFilter }[] = [
    { name: 'wallet-exact', filter: (p) => p.walletId === walletId && p.keyExact === kE },
    { name: 'global-exact', filter: (p) => p.keyExact === kE },
    { name: 'wallet-merchant', filter: (p) => p.walletId === walletId && p.keyMerchant === kM },
    { name: 'global-merchant', filter: (p) => p.keyMerchant === kM },
  ];
  return crossWallet ? all : all.filter((s) => s.name.startsWith('wallet-'));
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
  catCands: Pattern[];
  ranked: { target: string; score: number; count: number }[];
  total: number;
  keyCount: number;
  labelDetail: { label: string; count: number; fraction: number }[];
  /** 1 = exact/merchant-key match, 2 = weighted-token fallback, 0 = nothing. */
  layer: 0 | 1 | 2;
  winner?: string;
  confidence: number;
  uncertain: boolean;
  /** The gate applied to confidence (config threshold for layer 1, MIN_WEIGHTED_SIM for layer 2). */
  threshold: number;
  /** Layer 2 only: per-pattern weighted-Jaccard similarity, for the debug evidence table. */
  simByPattern?: Map<Pattern, number>;
}

/** Weighted-token scoring for one scope (wallet or global). */
interface WeightedRank {
  ranked: { target: string; score: number; count: number }[];
  sim: Map<Pattern, number>;
}

/**
 * Shared Layer-2 scoring core used by both the production fallback and the debug
 * diagnostic: weighted-Jaccard overlap between the note's ≥3-char tokens and each
 * pattern's merchant tokens, weighting each token by **category spread** (a token
 * confined to few categories counts a lot; boilerplate spread across many counts
 * little), so it is immune to how frequently a merchant occurs. NO gate is applied
 * here — callers decide. Both wallet and global scopes are computed. Returns null
 * only when the note has no usable tokens.
 */
function computeWeighted(
  note: string,
  model: ClassifierModel,
  walletId: string,
  txKind: CategoryKind | null,
): { noteToks: string[]; weightOf: (t: string) => number; wallet: WeightedRank; global: WeightedRank } | null {
  const noteToks = [...new Set(noteTokens(note, 3))];
  if (!noteToks.length) return null;
  const categoryCount = new Set(model.categoryPatterns.map((p) => p.target)).size || 1;
  const cf = model.tokenCategoryFreq ?? computeTokenCategoryFreq(model.categoryPatterns);
  const weight = (t: string) => Math.log((categoryCount + 1) / ((cf[t] ?? 0) + 1)) + 1;
  const noteWeights = new Map(noteToks.map((t) => [t, weight(t)] as const));

  const similarity = (p: Pattern): number => {
    const pt = new Set(p.keyMerchant ? p.keyMerchant.split(' ') : []);
    if (!pt.size) return 0;
    let inter = 0;
    let union = 0;
    for (const t of pt) {
      const w = weight(t);
      union += w;
      if (noteWeights.has(t)) inter += w;
    }
    for (const [t, w] of noteWeights) if (!pt.has(t)) union += w;
    return union > 0 ? inter / union : 0;
  };

  const rank = (patterns: Pattern[]): WeightedRank => {
    const per = new Map<string, { score: number; count: number }>();
    const sim = new Map<Pattern, number>();
    for (const p of patterns) {
      if (txKind && !p.target.startsWith(TRANSFER_PREFIX)) {
        const pk = patternKind(p);
        if (pk && pk !== txKind) continue;
      }
      const s = similarity(p);
      if (s <= 0) continue;
      sim.set(p, s);
      const e = per.get(p.target) ?? { score: 0, count: 0 };
      if (s > e.score) e.score = s; // best (max) similarity per category
      e.count += p.count;
      per.set(p.target, e);
    }
    const ranked = [...per.entries()]
      .map(([target, v]) => ({ target, score: v.score, count: v.count }))
      .sort((a, b) => b.score - a.score);
    return { ranked, sim };
  };

  return {
    noteToks,
    weightOf: weight,
    wallet: rank(model.categoryPatterns.filter((p) => p.walletId === walletId)),
    global: rank(model.categoryPatterns),
  };
}

/**
 * Layer 2 — weighted-token fallback. Runs only when Layer 1 (exact/merchant key
 * equality) yields no ranked category. Wallet-first, gated at MIN_WEIGHTED_SIM:
 * below the gate it returns null (discarding all candidates), so nothing is
 * proposed on a weak overlap.
 */
function weightedFallback(
  note: string,
  model: ClassifierModel,
  walletId: string,
  txKind: CategoryKind | null,
  crossWallet: boolean,
): { stage: string; ranked: { target: string; score: number; count: number }[]; matched: Pattern[]; sim: Map<Pattern, number> } | null {
  const w = computeWeighted(note, model, walletId, txKind);
  if (!w) return null;
  const finalize = (stage: string, r: WeightedRank) => ({
    stage,
    ranked: r.ranked,
    // Evidence for the debug UI: top overlapping patterns by similarity.
    matched: [...r.sim.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([p]) => p),
    sim: r.sim,
  });

  // Wallet-first, then all wallets.
  if (w.wallet.ranked[0] && w.wallet.ranked[0].score >= MIN_WEIGHTED_SIM) return finalize('weighted (wallet)', w.wallet);
  if (crossWallet && w.global.ranked[0] && w.global.ranked[0].score >= MIN_WEIGHTED_SIM) return finalize('weighted (global)', w.global);
  return null;
}

/**
 * Debug-only: the full Layer-2 picture WITHOUT the gate — every overlapping
 * candidate with its exact weighted similarity, the note tokens with their
 * category-spread weights, and whether the best candidate would clear the gate.
 * Reveals near-misses that the production fallback discards. Never influences
 * classification; consumed solely by explainClassification.
 */
export function weightedDiagnostic(
  note: string,
  model: ClassifierModel,
  walletId: string,
  txKind: CategoryKind | null,
  crossWallet: boolean,
): Layer2Diagnostic | null {
  const w = computeWeighted(note, model, walletId, txKind);
  if (!w) return null;
  const scope = crossWallet ? w.global : w.wallet;
  const candidates: Layer2Candidate[] = [...scope.sim.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([p, similarity]) => ({
      walletId: p.walletId,
      sameWallet: p.walletId === walletId,
      target: p.target,
      count: p.count,
      keyMerchant: p.keyMerchant,
      similarity,
    }));
  const walletTop = w.wallet.ranked[0]?.score ?? null;
  const globalTop = crossWallet ? (w.global.ranked[0]?.score ?? null) : null;
  return {
    gate: MIN_WEIGHTED_SIM,
    noteTokens: w.noteToks.map((t) => ({ token: t, weight: w.weightOf(t) })),
    walletTop,
    globalTop,
    passed: (walletTop ?? 0) >= MIN_WEIGHTED_SIM || (globalTop ?? 0) >= MIN_WEIGHTED_SIM,
    candidates,
  };
}

/** Shared scoring core used by both classifyWithModel and explainClassification. */
function evaluate(tx: Transaction, model: ClassifierModel, walletId: string, threshold: number, crossWallet: boolean): Scored {
  // Without a wallet context there is nothing to restrict to.
  const cross = crossWallet || !walletId;
  const keyExactVal = keyExact(tx.note);
  const keyMerchantVal = keyMerchant(tx.note);
  const amount = parseAmount(tx.amount);
  const txKind = amountKind(amount);

  // ── Layer 1: exact/merchant key equality (wallet-first → global) ──
  let stageName = 'none';
  let catCands: Pattern[] = [];
  let chosen: StageFilter | null = null;
  for (const stage of stages(walletId, keyExactVal, keyMerchantVal, cross)) {
    const found = model.categoryPatterns.filter(stage.filter);
    if (found.length) {
      chosen = stage.filter;
      stageName = stage.name;
      catCands = found;
      break;
    }
  }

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
  let ranked = [...perCat.entries()]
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

  let layer: 0 | 1 | 2 = 0;
  let winner: string | undefined;
  let confidence = 0;
  let uncertain = false;
  let effectiveThreshold = threshold;
  let simByPattern: Map<Pattern, number> | undefined;

  if (ranked.length) {
    layer = 1;
    winner = ranked[0].target;
    confidence = total > 0 ? ranked[0].score / total : 0;
    uncertain = confidence < threshold;
  } else {
    // ── Layer 2: weighted-token fallback ──
    const l2 = weightedFallback(tx.note, model, walletId, txKind, cross);
    if (l2) {
      layer = 2;
      stageName = l2.stage;
      ranked = l2.ranked;
      total = l2.ranked.reduce((s, r) => s + r.score, 0);
      catCands = l2.matched;
      simByPattern = l2.sim;
      winner = ranked[0].target;
      confidence = ranked[0].score; // = weighted-Jaccard similarity
      effectiveThreshold = MIN_WEIGHTED_SIM;
      uncertain = confidence < MIN_WEIGHTED_SIM;
    }
  }

  return {
    keyExact: keyExactVal,
    keyMerchant: keyMerchantVal,
    amount,
    stage: stageName,
    catCands,
    ranked,
    total,
    keyCount,
    labelDetail,
    layer,
    winner,
    confidence,
    uncertain,
    threshold: effectiveThreshold,
    simByPattern,
  };
}

export function classifyWithModel(
  tx: Transaction,
  model: ClassifierModel,
  walletId: string,
  threshold: number = CONFIDENCE_THRESHOLD,
  crossWallet = true,
): ClassifyOutcome {
  const ev = evaluate(tx, model, walletId, threshold, crossWallet);
  const labels = ev.labelDetail.filter((l) => l.fraction >= LABEL_THRESHOLD).map((l) => l.label);

  return {
    category: ev.uncertain || !ev.winner ? undefined : ev.winner,
    labels,
    confidence: ev.confidence,
    uncertain: ev.uncertain,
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

/** One Layer-2 candidate as seen by the debug diagnostic (may be below the gate). */
export interface Layer2Candidate {
  walletId: string;
  sameWallet: boolean;
  target: string;
  count: number;
  keyMerchant: string;
  similarity: number;
}

/** Debug-only view of what the Layer-2 weighted fallback saw when it ran. */
export interface Layer2Diagnostic {
  /** The similarity a candidate must reach for Layer 2 to fire (MIN_WEIGHTED_SIM). */
  gate: number;
  /** The note's ≥3-char tokens with their category-spread weights. */
  noteTokens: { token: string; weight: number }[];
  /** Best weighted similarity within the current wallet (null if no candidate). */
  walletTop: number | null;
  /** Best weighted similarity across all wallets (null if no candidate). */
  globalTop: number | null;
  /** Whether the best candidate cleared the gate (i.e., Layer 2 fired a suggestion). */
  passed: boolean;
  /** Top overlapping candidates by similarity — INCLUDING sub-gate near-misses. */
  candidates: Layer2Candidate[];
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
  /** Debug-only: the Layer-2 weighted-fallback diagnostic, present when Layer 2 ran
   *  (i.e., Layer 1 found no key match). Reveals sub-gate near-misses. */
  layer2?: Layer2Diagnostic;
}

/** Full, human-readable reasoning behind a classification — powers the debug UI. */
export function explainClassification(
  tx: Transaction,
  model: ClassifierModel,
  walletId: string,
  threshold: number = CONFIDENCE_THRESHOLD,
  crossWallet = true,
): Explanation {
  const ev = evaluate(tx, model, walletId, threshold, crossWallet);

  const txKind = amountKind(ev.amount);
  // Layer 2 runs only when Layer 1 yields no key match (ev.layer !== 1). Attach its
  // full, ungated diagnostic for the debug view — this never affects classification.
  const layer2 = ev.layer !== 1 ? (weightedDiagnostic(tx.note, model, walletId, txKind, crossWallet || !walletId) ?? undefined) : undefined;
  const matched = ev.catCands
    .map((p) => {
      if (ev.layer === 2) {
        // Layer 2: "closeness"/"score" columns show the weighted-token similarity.
        const sim = ev.simByPattern?.get(p) ?? 0;
        return { walletId: p.walletId, target: p.target, count: p.count, amounts: p.amounts, closeness: sim, contribution: sim, excluded: false };
      }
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
    winner: ev.winner,
    confidence: ev.confidence,
    uncertain: ev.uncertain,
    threshold: ev.threshold,
    labels: ev.labelDetail.map((l) => ({
      label: l.label,
      count: l.count,
      fraction: l.fraction,
      proposed: l.fraction >= LABEL_THRESHOLD,
    })),
    layer2,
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
  // Transfers carry no labels in Spendee.
  if (!change.transfer && !isTransferTx(tx)) {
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
export function predictWithModel(
  txns: Transaction[],
  model: ClassifierModel,
  walletId: string,
  threshold: number = CONFIDENCE_THRESHOLD,
  crossWallet = true,
): ModelPrediction[] {
  return txns.map((tx) => {
    const outcome = classifyWithModel(tx, model, walletId, threshold, crossWallet);
    return {
      fingerprint: { date: tx.date, note: tx.note, amount: tx.amount, indexInGroup: tx.indexInGroup },
      transaction: tx,
      outcome,
      change: outcomeToChange(tx, outcome),
    };
  });
}
