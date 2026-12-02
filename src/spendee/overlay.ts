// In-page overlay: runs the learned classifier in the background and, below each
// transaction's note (the wide column), shows the suggested change as individual
// pills — one for the category and one per label — each independently
// Approve (✓) / Decline (✕), plus a transaction-level Debug (?). Approved
// suggestions are queued for processing; declined ones go to retraining.
//
// IMPORTANT: injected nodes are marked `data-auto-spendee` and the extractor
// skips anything under that marker (see cellsOf), so the overlay never affects
// extraction, learning, or editing.

import type { Rule } from './classify';
import { directText, normalize } from './dom';
import { collectTransactionRows } from './extract';
import { emptyModel, explainClassification, type ClassifierModel } from './learn';
import { currentWalletId, isTransactionsPage } from './messages';
import { fingerprintOf, makeSuggestion, upsertSuggestion, type Suggestion, type SuggestionKind } from './review';
import {
  applyIdentityPatch,
  isTxIgnored,
  patchSize,
  queuedCategory,
  queuedExtraLabels,
  reviewRows,
  reviewSignature,
  staleApprovals,
  stateOf,
  autoApproveAllowed,
  toggleReview,
  type IdentityPatch,
  type Queues,
  type ReviewAction,
  type ReviewState,
  type RowReview,
} from './queue-state';
import { defaultSettings, type Settings } from './settings';
import { getStore, setStore } from './storage';
import type { Transaction } from './types';
import {
  isSuppressedTransfer,
  proposedCategoryValue,
  suggestFor as suggestOf,
  type SuggestContext,
  type SuggestionResult,
} from './suggest';
import { closeDebugPanel, showDebugPanel } from './debug-panel';
import { haltedReason, UnsupportedFormatError } from './format-guard';
import { makeTxDebugLine, txDebugInfo, type TxDebugInfo } from './tx-debug';
import { duplicateOrdinals, resolveReactIds } from './tx-identity';
import { identifyRows, refsOf, type IdentifiedRow } from './tx-match';

const MARK = 'data-auto-spendee';

let model: ClassifierModel = emptyModel();
let settings: Settings = defaultSettings();
let rules: Rule[] = [];
let queues: Queues = { approved: [], declined: [], dismissed: [], autoOptOut: [] };
let currentWallet: string | null = null;
let scheduled = false;
let observer: MutationObserver | null = null;
let abortRequested = false;
let processingOverlay: HTMLElement | null = null;
let committing = false;

type State = ReviewState;

function identityOf(review: RowReview) {
  return { txId: review.ref.id, txHash: review.ref.hash };
}

/** The container of the cell whose *own* text equals `value` (matched via
 *  directText so cells that also hold child chips still match). */
function cellParent(row: HTMLElement, value: string): Element | null {
  const target = normalize(value);
  if (!target) return null;
  const cell = [...row.querySelectorAll('*')].find((el) => !el.closest(`[${MARK}]`) && directText(el) === target);
  return cell?.parentElement ?? null;
}

/** Category suggestion + Debug live under the category name. Anchor on the whole
 *  category column block (widest ancestor before the row) so the box fills it. */
function categoryHost(row: HTMLElement, tx: Transaction): Element | null {
  const target = normalize(tx.categoryName);
  if (!target) return null;
  const cell = [...row.querySelectorAll('*')].find((el) => !el.closest(`[${MARK}]`) && directText(el) === target);
  if (!cell) return null;
  let block = cell as HTMLElement;
  while (block.parentElement && block.parentElement !== row && block.parentElement.getBoundingClientRect().width < 700) {
    block = block.parentElement;
  }
  return block;
}

/** Label suggestions live under the note, next to the existing label chips. */
function labelsHost(row: HTMLElement, tx: Transaction): Element | null {
  return cellParent(row, tx.note);
}

function iconButton(role: string, title: string, style: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.setAttribute(MARK, role);
  b.title = title;
  b.style.cssText =
    'box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;padding:0;cursor:pointer;font-size:13px;font-weight:700;line-height:1;flex:0 0 auto;' +
    style;
  return b;
}

function glyphButton(role: string, glyph: string, title: string, style: string): HTMLButtonElement {
  const b = iconButton(role, title, style);
  b.textContent = glyph;
  return b;
}

const TRASH_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m1 0v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V7"/></svg>';

function trashButton(active: boolean): HTMLButtonElement {
  const title = active
    ? 'Dismissed — ignored, excluded from learning (click to undo)'
    : 'Dismiss — ignore this suggestion (no retraining, excluded from learning)';
  const style = active
    ? 'background:#6b7280;color:#fff;border:1px solid #6b7280;'
    : 'background:#fff;color:#9ca3af;border:1px solid rgba(107,114,128,0.4);';
  const b = iconButton('dismiss', title, style);
  b.innerHTML = TRASH_SVG;
  return b;
}

function logoImg(): HTMLElement {
  const icon = document.createElement('img');
  icon.setAttribute(MARK, 'icon');
  icon.src = chrome.runtime.getURL('icons/icon16.png');
  icon.width = 14;
  icon.height = 14;
  icon.style.cssText = 'border-radius:3px;flex:0 0 auto;';
  return icon;
}

/** Light box wrapping the overlay so it stands apart from the row. */
const BADGE_BOX = 'margin-top:8px;background:rgba(107,114,128,0.08);padding:4px 8px;border-radius:8px;';
const NO_MATCH_BG = 'rgba(253,186,116,0.3)';
const NO_MATCH_TEXT = '#7c2d12';

/** State-coloured chip holding just the suggestion text (no buttons inside).
 *  Categories show the full name (no leading arrow, kept on one line — the font
 *  is auto-shrunk to fit the column); labels keep the "+ " prefix. */
function pillText(kind: SuggestionKind, value: string, state: State): HTMLElement {
  const pill = document.createElement('span');
  pill.setAttribute(MARK, 'pill');
  const dim = state === 'dismissed';
  const border = state === 'approved' ? '#24c6a0' : state === 'declined' ? '#ef4444' : 'rgba(107,114,128,0.45)';
  const bg =
    state === 'approved'
      ? 'rgba(36,198,160,0.14)'
      : state === 'declined'
        ? 'rgba(239,68,68,0.10)'
        : dim
          ? 'rgba(107,114,128,0.12)'
          : '#fff';
  const col = state === 'approved' ? '#0f9b7d' : state === 'declined' ? '#b91c1c' : dim ? '#9ca3af' : '#374151';
  const strike = state === 'declined' || dim;
  pill.style.cssText = `display:inline-flex;align-items:center;padding:2px 9px;border-radius:13px;border:1px solid ${border};background:${bg};font-size:11px;font-weight:600;color:${col};white-space:nowrap;${strike ? 'text-decoration:line-through;' : ''}`;
  pill.textContent = kind === 'category' ? value : `+ ${value}`;
  pill.title = value;
  return pill;
}

/** Action buttons for one suggestion — outside the pill. Approve/Decline show
 *  only in their relevant states; a dismissed suggestion collapses to just the
 *  (filled) trash toggle so it can be un-dismissed. */
function buttonGroup(state: State): HTMLElement {
  const group = document.createElement('span');
  group.setAttribute(MARK, 'actions');
  group.style.cssText = 'display:inline-flex;align-items:center;gap:4px;';
  if (state === 'pending' || state === 'approved') {
    group.append(
      glyphButton(
        'approve', '✓',
        state === 'approved' ? 'Approved (click to undo)' : 'Approve',
        state === 'approved' ? 'background:#24c6a0;color:#fff;border:1px solid #24c6a0;' : 'background:#fff;color:#0f9b7d;border:1px solid #24c6a0;',
      ),
    );
  }
  if (state === 'pending' || state === 'declined') {
    group.append(
      glyphButton(
        'decline', '✕',
        state === 'declined' ? 'Declined — sent to retraining (click to undo)' : 'Decline — send to retraining',
        state === 'declined' ? 'background:#ef4444;color:#fff;border:1px solid #ef4444;' : 'background:#fff;color:#b91c1c;border:1px solid #ef4444;',
      ),
    );
  }
  group.append(trashButton(state === 'dismissed'));
  return group;
}

/** One label suggestion: pill + its buttons on the same line (buttons outside the pill). */
function makeLabelUnit(value: string, state: State, stale = false): HTMLElement {
  const unit = document.createElement('span');
  unit.setAttribute(MARK, 'unit');
  unit.dataset.asKind = 'label';
  unit.dataset.asValue = value;
  unit.dataset.asTransfer = '';
  unit.style.cssText = 'display:inline-flex;align-items:center;gap:4px;';
  const pill = pillText('label', value, state);
  if (stale) pill.title = `${value} — queued earlier; the classifier no longer suggests this label`;
  unit.append(pill, buttonGroup(state));
  return unit;
}

function emptyBadge(): HTMLElement {
  const badge = document.createElement('div');
  badge.setAttribute(MARK, 'badge');
  badge.style.cssText = `display:flex;flex-wrap:wrap;align-items:center;gap:6px;${BADGE_BOX}`;
  return badge;
}

function debugButton(): HTMLElement {
  return glyphButton('debug', '?', 'Why did the classifier choose this?', 'background:#fff;color:#6b7280;border:1px solid rgba(107,114,128,0.45);');
}

/** A small "rule" tag marking suggestions that come from a manual rule. */
function ruleTag(description?: string): HTMLElement {
  const tag = document.createElement('span');
  tag.setAttribute(MARK, 'ruletag');
  tag.textContent = 'rule';
  tag.title = description ? `Manual rule: ${description}` : 'Suggested by a manual rule (overrides the learned classifier)';
  tag.style.cssText =
    'font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;padding:1px 5px;border-radius:6px;background:rgba(99,102,241,0.14);color:#4f46e5;flex:0 0 auto;';
  return tag;
}

/** The colour of the active blocks for a given confidence: grey at 50% or below,
 *  pure green reserved for 100%, and orange→yellow→lime shades in between. */
function confidenceColor(c: number): string {
  if (c <= 0.5) return '#9ca3af'; // grey — low confidence, no encouragement
  if (c >= 1) return '#22c55e'; // green only at a perfect 100%
  const t = (c - 0.5) / 0.5; // 0..1 across the 50%→100% band
  const hue = 30 + t * 80; // orange (30°) → lime (110°); true green stays reserved for 100%
  return `hsl(${Math.round(hue)}, 80%, 45%)`;
}

/** A 4px confidence meter for the top of the category box: ten blocks of 10% each.
 *  `floor(confidence*10)` blocks are filled (a full row only at 100%) and coloured
 *  by `confidenceColor`; the rest are a flat track. Stretches to the box's inner
 *  width (minus padding). */
function confidenceBar(confidence: number): HTMLElement {
  const c = Math.max(0, Math.min(1, confidence));
  const active = Math.floor(c * 10 + 1e-9);
  const color = confidenceColor(c);
  const bar = document.createElement('div');
  bar.setAttribute(MARK, 'confbar');
  bar.title = `Confidence ${Math.round(c * 100)}%`;
  bar.style.cssText = 'display:flex;gap:2px;height:4px;flex:0 0 auto;margin-top:1px;margin-bottom:2px;';
  for (let i = 0; i < 10; i += 1) {
    const cell = document.createElement('div');
    cell.style.cssText = `flex:1 1 0;border-radius:1px;background:${i < active ? color : 'rgba(107,114,128,0.2)'};`;
    bar.append(cell);
  }
  return bar;
}

function suggestionContext(): SuggestContext {
  return { model, rules, settings, walletId: currentWallet ?? '' };
}

function suggestFor(tx: Transaction): SuggestionResult {
  return suggestOf(tx, suggestionContext());
}

/** Marks a queued suggestion that differs from what the classifier proposes now. */
function queuedTag(proposed: string | undefined): HTMLElement {
  const tag = document.createElement('span');
  tag.setAttribute(MARK, 'queuedtag');
  tag.textContent = 'queued earlier';
  tag.title = `Queued earlier; the classifier now ${proposed ? `suggests ${proposed}` : 'proposes no change'}`;
  tag.style.cssText =
    'font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;padding:1px 5px;border-radius:6px;background:rgba(234,179,8,0.18);color:#a16207;align-self:flex-start;';
  return tag;
}

/** Bind the badge's trash to a transaction-level ignore (empty value); returns whether it is ignored. */
function ignoredText(title: string): HTMLElement {
  const text = document.createElement('span');
  text.style.cssText = 'color:#6b7280;font-size:11px;font-weight:600;text-decoration:line-through;';
  text.textContent = 'ignored';
  text.title = title;
  return text;
}

/** Point the category trash at the whole transaction, as in the "none" box. */
function trashIgnoresTx(group: HTMLElement): void {
  const trash = group.querySelector<HTMLElement>(`[${MARK}="dismiss"]`);
  if (!trash) return;
  trash.dataset.asKind = 'category';
  trash.dataset.asValue = '';
  trash.dataset.asTransfer = '';
  trash.title = 'Ignore the whole transaction: no suggestions, excluded from learning';
}

function makeTxDismissable(badge: HTMLElement, review: RowReview): boolean {
  badge.dataset.asKind = 'category';
  badge.dataset.asValue = '';
  badge.dataset.asTransfer = '';
  return stateOf(review, 'category', '') === 'dismissed';
}

/** Category column: category/transfer pill on the first line, its buttons on a new line. */
function makeCategoryBadge(tx: Transaction, review: RowReview): HTMLElement {
  const s = suggestFor(tx);
  const change = s.change;
  const suppressedTransfer = isSuppressedTransfer(tx, change, settings);

  const badge = document.createElement('div');
  badge.setAttribute(MARK, 'badge');
  badge.style.cssText = `display:flex;flex-direction:column;align-items:stretch;gap:3px;${BADGE_BOX}`;

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;flex-wrap:nowrap;align-items:center;gap:5px;overflow:hidden;min-width:0;';
  head.append(logoImg());

  const txIgnored = isTxIgnored(review);
  const proposed = txIgnored ? undefined : proposedCategoryValue(tx, s, settings);
  // Anything already queued for this row stays visible, even if the classifier now proposes otherwise.
  const queued = txIgnored ? undefined : queuedCategory(review, proposed);
  const stale = !!queued && queued.value !== proposed;
  const value = queued?.value ?? proposed;

  const state = value ? stateOf(review, 'category', value) : 'pending';
  if (value && state === 'dismissed') {
    // Only this suggestion was dismissed; its trash undoes that dismissal.
    badge.dataset.asKind = 'category';
    badge.dataset.asValue = value;
    badge.dataset.asTransfer = '';
    head.append(ignoredText(`Suggestion “${value}” is ignored, excluded from learning (click the trash to undo)`), trashButton(true), debugButton());
    badge.append(head);
  } else if (value) {
    badge.dataset.asKind = 'category';
    badge.dataset.asValue = value;
    badge.dataset.asTransfer = (queued && stale ? queued.transfer : !!change?.transfer) ? '1' : '';
    head.append(pillText('category', value, state));
    const actions = buttonGroup(state);
    trashIgnoresTx(actions);
    if (s.source === 'model') actions.append(debugButton()); // ? shares the buttons line
    if (s.source === 'rule' && !stale) actions.append(ruleTag(s.rule)); // "rule" tag shares the buttons line
    // Confidence meter on top — only the model carries a confidence (rules are deterministic).
    if (s.source === 'model' && s.outcome && !stale) badge.append(confidenceBar(s.outcome.confidence));
    badge.append(head, actions);
    if (stale) badge.append(queuedTag(proposed));
  } else {
    const text = document.createElement('span');
    text.style.cssText = 'color:#6b7280;font-size:11px;font-weight:600;';
    if (txIgnored) {
      makeTxDismissable(badge, review);
      text.textContent = 'ignored';
      text.title = 'The whole transaction is ignored: no suggestions, excluded from learning (click the trash to undo)';
      text.style.textDecoration = 'line-through';
      head.append(text, trashButton(true), debugButton());
    } else if (suppressedTransfer) {
      const dismissed = makeTxDismissable(badge, review);
      const destination = change?.transfer ? ` to ${change.transfer.toWallet}` : '';
      text.textContent = dismissed ? 'ignored' : 'transfer (off)';
      text.title = dismissed
        ? 'Excluded from learning (click the trash to undo)'
        : `Suggests a transfer${destination}, but transfer categorization is disabled in Configuration — trash to exclude from learning`;
      if (dismissed) text.style.textDecoration = 'line-through';
      head.append(text, trashButton(dismissed), debugButton());
    } else if (s.source === 'rule') {
      // A manual rule matches but the transaction already satisfies it.
      text.textContent = 'matches';
      text.title = 'A manual rule matches; nothing to change';
      head.append(text, ruleTag(s.rule));
    } else if (s.outcome?.category !== undefined) {
      // Classifier agrees with the current category — a good training example.
      text.textContent = 'matches';
      text.title = 'Classifier agrees with the current category';
      head.append(text, debugButton());
    } else {
      // Unknown: no suggestion, but the transaction can still be excluded from learning.
      const dismissed = makeTxDismissable(badge, review);
      text.textContent = dismissed ? 'ignored' : 'none';
      text.title = dismissed
        ? 'Excluded from learning (click the trash to undo)'
        : 'No confident suggestion — trash to exclude from learning';
      if (dismissed) {
        text.style.textDecoration = 'line-through';
      } else if (settings.highlightNoMatch) {
        badge.style.background = NO_MATCH_BG;
        text.style.color = NO_MATCH_TEXT;
        text.style.fontWeight = '700';
      } else {
        text.style.color = '#a16207'; // dark yellow — draws the eye to unclassified rows
        text.style.fontWeight = '700';
      }
      head.append(text, trashButton(dismissed), debugButton());
      // Below-threshold match → category fell to "none", but we still have classifier
      // evidence: show the confidence meter. A truly novel note (no precedent,
      // stage "none") has no data to meter, so it gets no bar.
      if (s.source === 'model' && s.outcome && s.outcome.stage !== 'none') {
        badge.append(confidenceBar(s.outcome.confidence));
      }
    }
    badge.append(head);
  }
  return badge;
}

/** Note column: one pill (+ its buttons) per suggested label, plus labels queued earlier. */
function makeLabelsBadge(tx: Transaction, review: RowReview): HTMLElement | null {
  if (isTxIgnored(review)) return null;
  const { change } = suggestFor(tx);
  const labels = change?.labels ?? [];
  const extra = queuedExtraLabels(review, labels);
  if (labels.length === 0 && extra.length === 0) return null;
  const badge = emptyBadge();
  badge.append(logoImg());
  for (const label of labels) badge.append(makeLabelUnit(label, stateOf(review, 'label', label)));
  for (const { value } of extra) badge.append(makeLabelUnit(value, stateOf(review, 'label', value), true));
  return badge;
}

/** Shrink the category pill's font (down to a floor) so the full name fits on
 *  one line in its column instead of being truncated or wrapping. Must run after
 *  the badge is in the DOM so widths are measurable. */
function fitCategoryPill(badge: HTMLElement): void {
  const pill = badge.querySelector<HTMLElement>(`[${MARK}="pill"]`);
  const head = pill?.parentElement;
  if (!pill || !head) return;
  let font = 11;
  let guard = 0;
  while (head.scrollWidth > head.clientWidth && font > 7 && guard < 40) {
    font -= 0.5;
    pill.style.fontSize = `${font}px`;
    guard += 1;
  }
}

function renderRow(row: HTMLElement, tx: Transaction, review: RowReview, debug?: TxDebugInfo | null): void {
  // `debug` undefined keeps the current debug line; null removes it.
  const stale = debug === undefined ? `[${MARK}="badge"]` : `[${MARK}="badge"], [${MARK}="txdebug"]`;
  row.querySelectorAll(stale).forEach((b) => b.remove());
  const signature = reviewSignature(review);
  const categoryBadge = makeCategoryBadge(tx, review);
  categoryBadge.dataset.asRow = signature;
  const catHost = categoryHost(row, tx);
  if (catHost) {
    catHost.appendChild(categoryBadge);
    fitCategoryPill(categoryBadge);
  }
  const labelsBadge = makeLabelsBadge(tx, review);
  if (labelsBadge) {
    labelsBadge.dataset.asRow = signature;
    labelsHost(row, tx)?.appendChild(labelsBadge);
  }
  if (debug) (labelsHost(row, tx) ?? catHost)?.appendChild(makeTxDebugLine(debug, MARK));
}

function clearBadges(): void {
  document.querySelectorAll(`[${MARK}="badge"], [${MARK}="txdebug"]`).forEach((b) => b.remove());
}

/** Queue writes decided by one annotation pass, saved together so they cannot overwrite each other. */
interface PassWrites {
  add: Suggestion[];
  remove: Set<string>;
  patch: IdentityPatch;
}

/**
 * Drop stale approvals (see `staleApprovals`) and auto-approve confident category
 * suggestions for rows with nothing else queued. Nothing reaches Spendee until "Process approved".
 */
function planQueueWrites(rows: readonly IdentifiedRow[], reviews: readonly RowReview[], patch: IdentityPatch): PassWrites {
  const add: Suggestion[] = [];
  const remove = new Set<string>();
  rows.forEach(({ transaction }, index) => {
    const review = reviews[index];
    const s = suggestFor(transaction);
    const proposed = isTxIgnored(review) ? undefined : proposedCategoryValue(transaction, s, settings);
    const stale = staleApprovals(review, proposed);
    stale.forEach((e) => remove.add(e.key));
    if (!settings.autoApprove || !proposed || !currentWallet) return;
    const keptCategory = [...review.approvedEntries, ...review.declinedEntries].some((e) => e.kind === 'category' && !stale.includes(e));
    if (keptCategory || !autoApproveAllowed(review, proposed) || stateOf(review, 'category', proposed) === 'dismissed') return;
    // A matching manual rule is deterministic (Layer 0); the model must clear the auto-approve threshold.
    if (s.source === 'model' && (!s.outcome || s.outcome.confidence < settings.autoApproveThreshold)) return;
    const suggestion = makeSuggestion(
      currentWallet,
      fingerprintOf(transaction),
      { note: transaction.note, amount: transaction.amount, fromCategory: transaction.categoryName },
      'category',
      proposed,
      !!s.change?.transfer,
      Date.now(),
      identityOf(review),
    );
    add.push({ ...suggestion, auto: true });
  });
  return { add, remove, patch };
}

async function saveQueueWrites(writes: PassWrites, rows: readonly IdentifiedRow[]): Promise<void> {
  if (committing || (writes.add.length === 0 && writes.remove.size === 0 && patchSize(writes.patch) === 0)) return;
  committing = true;
  try {
    const store = await getStore();
    const patched = applyIdentityPatch(store, writes.patch);
    let approved = patched.approved.filter((e) => !writes.remove.has(e.key));
    const optedOut = new Set(store.autoOptOut.map((e) => e.key));
    for (const s of writes.add) if (!optedOut.has(s.key)) approved = upsertSuggestion(approved, s);
    queues = { ...patched, approved };
    await setStore({ ...store, ...queues });
  } finally {
    committing = false;
  }
  const fresh = reviewRows(queues, refsOf(rows)).rows;
  observer?.disconnect();
  rows.forEach((r, i) => renderRow(r.element, r.transaction, fresh[i]));
  observer?.observe(document.documentElement, { childList: true, subtree: true });
}

function annotate(): void {
  scheduled = false;
  if (haltedReason() || !isTransactionsPage()) return;
  const walletId = currentWalletId();
  if (!walletId) return;

  observer?.disconnect();
  try {
    if (walletId !== currentWallet) {
      clearBadges();
      currentWallet = walletId;
    }
    const rows = collectTransactionRows();
    // Drop orphaned badges. On re-render (e.g. after processing) the app can
    // recycle a row's DOM, leaving a previously-injected badge stranded on an
    // emptied node that is no longer a transaction row — it never comes back
    // through collectTransactionRows, so remove any badge not inside a live row.
    const rowElements = rows.map((r) => r.element);
    document.querySelectorAll<HTMLElement>(`[${MARK}="badge"], [${MARK}="txdebug"]`).forEach((badge) => {
      if (!rowElements.some((el) => el.contains(badge))) badge.remove();
    });
    const reactRefs = resolveReactIds(rowElements);
    const identified = identifyRows(walletId, rows, reactRefs);
    const { rows: reviews, patch } = reviewRows(queues, refsOf(identified));
    const dups = settings.debugTxIds ? duplicateOrdinals(rows.map((r) => r.transaction)) : [];
    rows.forEach(({ element, transaction }, i) => {
      const debug = settings.debugTxIds ? txDebugInfo(transaction, reactRefs.get(element), dups[i]) : null;
      // Re-render if the badge is missing OR stale: the row's DOM node was reused
      // for a different transaction, or its review state changed.
      const existing = element.querySelector<HTMLElement>(`[${MARK}="badge"]`);
      const debugLine = element.querySelector<HTMLElement>(`[${MARK}="txdebug"]`);
      const debugFresh = (debugLine?.dataset.asSig ?? '') === (debug?.signature ?? '');
      if (existing && existing.dataset.asRow === reviewSignature(reviews[i]) && debugFresh) return;
      renderRow(element, transaction, reviews[i], debug);
    });
    void saveQueueWrites(planQueueWrites(identified, reviews, patch), identified);
  } catch (error) {
    if (!(error instanceof UnsupportedFormatError)) throw error;
    clearBadges();
  } finally {
    observer?.observe(document.documentElement, { childList: true, subtree: true });
  }
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  setTimeout(annotate, 300);
}

function findRow(node: Element): { element: HTMLElement; transaction: Transaction } | null {
  return collectTransactionRows().find((r) => r.element.contains(node)) ?? null;
}

async function onPillAction(button: Element, action: ReviewAction): Promise<void> {
  const holder = button.closest('[data-as-kind]') as HTMLElement | null;
  const walletId = currentWallet;
  if (!holder || !walletId) return;
  const rows = identifyRows(walletId, collectTransactionRows());
  const index = rows.findIndex((r) => r.element.contains(button));
  if (index < 0) return;
  const { element, transaction: tx, ref } = rows[index];
  const kind = (holder.dataset.asKind as SuggestionKind) ?? 'category';
  const suggestion = makeSuggestion(
    walletId,
    fingerprintOf(tx),
    { note: tx.note, amount: tx.amount, fromCategory: tx.categoryName },
    kind,
    holder.dataset.asValue ?? '',
    holder.dataset.asTransfer === '1',
    Date.now(),
    { txId: ref.id, txHash: ref.hash },
  );
  const store = await getStore();
  const refs = refsOf(rows);
  queues = toggleReview(store, refs, index, suggestion, action);
  await setStore({ ...store, ...queues });
  observer?.disconnect();
  renderRow(element, tx, reviewRows(queues, refs).rows[index]);
  observer?.observe(document.documentElement, { childList: true, subtree: true });
}

async function refreshFromStore(): Promise<{ modelChanged: boolean; settingsChanged: boolean }> {
  const store = await getStore();
  const modelChanged =
    store.model.learnedAt !== model.learnedAt ||
    store.model.categoryPatterns.length !== model.categoryPatterns.length ||
    store.model.labelPatterns.length !== model.labelPatterns.length;
  const settingsChanged =
    JSON.stringify(store.settings) !== JSON.stringify(settings) || JSON.stringify(store.rules) !== JSON.stringify(rules);
  model = store.model;
  settings = store.settings;
  rules = store.rules;
  queues = { approved: store.approved, declined: store.declined, dismissed: store.dismissed, autoOptOut: store.autoOptOut };
  return { modelChanged, settingsChanged };
}

// ── Processing overlay (shown while approved changes are applied to Spendee) ──

/** Show a full-screen "working" overlay with a status line (and, when the
 *  operation supports it, an Abort button), pausing auto-annotation meanwhile. */
export function beginProcessingOverlay(message: string, opts: { abortable?: boolean } = {}): void {
  abortRequested = false;
  observer?.disconnect();
  processingOverlay?.remove();

  const backdrop = document.createElement('div');
  backdrop.setAttribute(MARK, 'proc-backdrop');
  backdrop.style.cssText =
    'position:fixed;inset:0;z-index:2147483646;background:rgba(17,24,39,0.55);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';

  const card = document.createElement('div');
  card.style.cssText =
    'background:#fff;color:#111827;border-radius:14px;padding:24px 28px;min-width:300px;max-width:90vw;box-shadow:0 12px 48px rgba(0,0,0,0.35);text-align:center;';

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:8px;font-weight:700;font-size:15px;';
  const logo = logoImg();
  logo.setAttribute('width', '18');
  logo.setAttribute('height', '18');
  head.append(logo, document.createTextNode('Auto Spendee'));

  const spinner = document.createElement('div');
  spinner.style.cssText =
    'width:30px;height:30px;border:3px solid rgba(36,198,160,0.25);border-top-color:#24c6a0;border-radius:50%;margin:16px auto 10px;';
  spinner.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 900, iterations: Infinity });

  const status = document.createElement('div');
  status.setAttribute(MARK, 'proc-status');
  status.style.cssText = 'color:#374151;font-size:13px;';
  status.textContent = message;

  const detail = document.createElement('div');
  detail.setAttribute(MARK, 'proc-detail');
  detail.style.cssText = 'display:none;color:#b91c1c;font-size:12px;font-weight:600;margin-top:4px;';

  card.append(head, spinner, status, detail);

  if (opts.abortable) {
    const abort = document.createElement('button');
    abort.setAttribute(MARK, 'abort');
    abort.textContent = 'Abort';
    abort.style.cssText =
      'margin-top:16px;padding:8px 18px;border:1px solid #ef4444;border-radius:8px;background:#fff;color:#b91c1c;font-size:13px;font-weight:600;cursor:pointer;';
    card.append(abort);
  }

  backdrop.append(card);
  document.body.appendChild(backdrop);
  processingOverlay = backdrop;
}

export function setProcessingStatus(text: string): void {
  const status = processingOverlay?.querySelector<HTMLElement>(`[${MARK}="proc-status"]`);
  if (status) status.textContent = text;
}

/** Second status line (e.g. failure count); hidden when empty. */
export function setProcessingDetail(text: string): void {
  const detail = processingOverlay?.querySelector<HTMLElement>(`[${MARK}="proc-detail"]`);
  if (!detail) return;
  detail.textContent = text;
  detail.style.display = text ? 'block' : 'none';
}

export function endProcessingOverlay(): void {
  processingOverlay?.remove();
  processingOverlay = null;
  // Applied changes don't alter a row's txKey (category/labels aren't part of it),
  // so the stale-badge check would skip re-rendering. Clear all badges and let
  // annotation rebuild them fresh, reflecting the now-applied state.
  clearBadges();
  observer?.observe(document.documentElement, { childList: true, subtree: true });
  schedule();
}

/** True once the user has clicked Abort on the processing overlay. */
export function isAbortRequested(): boolean {
  return abortRequested;
}

export async function startAutoClassifier(): Promise<void> {
  await refreshFromStore();
  observer = new MutationObserver(() => schedule());
  observer.observe(document.documentElement, { childList: true, subtree: true });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.autoSpendee) return;
    void refreshFromStore().then(({ modelChanged, settingsChanged }) => {
      if (modelChanged || settingsChanged) clearBadges();
      schedule();
    });
  });

  document.addEventListener(
    'click',
    (event) => {
      const el = event.target as HTMLElement | null;
      const overlayNode = el?.closest?.(`[${MARK}]`);
      if (!overlayNode) return;
      event.stopPropagation();
      event.preventDefault();
      const role = overlayNode.getAttribute(MARK);
      if (role === 'abort') {
        abortRequested = true;
        setProcessingStatus('Aborting — finishing the current change…');
        return;
      }
      if (role === 'proc-backdrop') return; // swallow clicks on the working overlay
      if (overlayNode.closest(`[${MARK}="backdrop"]`) || role === 'close') {
        closeDebugPanel();
        return;
      }
      if (role === 'debug') {
        const found = findRow(overlayNode);
        if (found && currentWallet) {
          showDebugPanel(explainClassification(found.transaction, model, currentWallet, settings.categorizationThreshold, settings.crossWalletMatching));
        }
      } else if (role === 'approve' || role === 'decline' || role === 'dismiss') {
        void onPillAction(overlayNode, role);
      }
    },
    true,
  );
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDebugPanel();
  });

  schedule();
}
