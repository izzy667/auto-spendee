// In-page overlay: runs the learned classifier in the background and, below each
// transaction's note (the wide column), shows the suggested change as individual
// pills — one for the category and one per label — each independently
// Approve (✓) / Decline (✕), plus a transaction-level Debug (?). Approved
// suggestions are queued for processing; declined ones go to retraining.
//
// IMPORTANT: injected nodes are marked `data-auto-spendee` and the extractor
// skips anything under that marker (see cellsOf), so the overlay never affects
// extraction, learning, or editing.

import { directText, normalize } from './dom';
import { collectTransactionRows } from './extract';
import {
  classifyWithModel,
  emptyModel,
  explainClassification,
  outcomeToChange,
  type ClassifierModel,
} from './learn';
import { currentWalletId, isTransactionsPage } from './messages';
import {
  makeSuggestion,
  removeSuggestion,
  suggestionKey,
  summarizeSuggestion,
  txKeyOf,
  upsertSuggestion,
  type SuggestionKind,
} from './review';
import { getStore, setStore } from './storage';
import type { Transaction } from './types';
import { closeDebugPanel, showDebugPanel } from './debug-panel';

const MARK = 'data-auto-spendee';

let model: ClassifierModel = emptyModel();
let approvedKeys = new Set<string>();
let declinedKeys = new Set<string>();
let currentWallet: string | null = null;
let scheduled = false;
let observer: MutationObserver | null = null;

type State = 'pending' | 'approved' | 'declined';

function fingerprintOf(tx: Transaction) {
  return { date: tx.date, note: tx.note, amount: tx.amount, indexInGroup: tx.indexInGroup };
}
function txKeyFor(tx: Transaction): string {
  return txKeyOf(currentWallet ?? '', fingerprintOf(tx));
}
function stateOfKey(sugKey: string): State {
  if (approvedKeys.has(sugKey)) return 'approved';
  if (declinedKeys.has(sugKey)) return 'declined';
  return 'pending';
}

/** The container of the cell whose *own* text equals `value` (matched via
 *  directText so cells that also hold child chips still match). */
function cellParent(row: HTMLElement, value: string): Element | null {
  const target = normalize(value);
  if (!target) return null;
  const cell = [...row.querySelectorAll('*')].find((el) => !el.closest(`[${MARK}]`) && directText(el) === target);
  return cell?.parentElement ?? null;
}

/** Category suggestion + Debug live under the category name. */
function categoryHost(row: HTMLElement, tx: Transaction): Element | null {
  return cellParent(row, tx.categoryName);
}

/** Label suggestions live under the note, next to the existing label chips. */
function labelsHost(row: HTMLElement, tx: Transaction): Element | null {
  return cellParent(row, tx.note);
}

function miniButton(role: string, glyph: string, title: string, style: string): HTMLElement {
  const b = document.createElement('button');
  b.setAttribute(MARK, role);
  b.title = title;
  b.textContent = glyph;
  b.style.cssText =
    'border:0;cursor:pointer;width:17px;height:17px;border-radius:50%;font-size:11px;line-height:17px;text-align:center;padding:0;flex:0 0 auto;font-weight:700;' +
    style;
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

function makePill(kind: SuggestionKind, value: string, transfer: boolean, state: State): HTMLElement {
  const pill = document.createElement('span');
  pill.setAttribute(MARK, 'pill');
  pill.dataset.asKind = kind;
  pill.dataset.asValue = value;
  pill.dataset.asTransfer = transfer ? '1' : '';
  const border = state === 'approved' ? '#24c6a0' : state === 'declined' ? '#ef4444' : 'rgba(107,114,128,0.45)';
  const bg = state === 'approved' ? 'rgba(36,198,160,0.14)' : state === 'declined' ? 'rgba(239,68,68,0.10)' : '#fff';
  const col = state === 'approved' ? '#0f9b7d' : state === 'declined' ? '#b91c1c' : '#374151';
  pill.style.cssText = `display:inline-flex;align-items:center;gap:3px;padding:2px 3px 2px 9px;border-radius:13px;border:1px solid ${border};background:${bg};font-size:11px;font-weight:600;`;

  const text = document.createElement('span');
  text.textContent = summarizeSuggestion({ kind, value });
  text.style.cssText = `color:${col};margin-right:2px;${state === 'declined' ? 'text-decoration:line-through;' : ''}`;
  pill.append(text);

  pill.append(
    miniButton(
      'approve',
      '✓',
      state === 'approved' ? 'Approved (click to undo)' : 'Approve',
      state === 'approved' ? 'background:#24c6a0;color:#fff;' : 'background:transparent;color:#0f9b7d;border:1px solid #24c6a0;',
    ),
    miniButton(
      'decline',
      '✕',
      state === 'declined' ? 'Declined (click to undo)' : 'Decline',
      state === 'declined' ? 'background:#ef4444;color:#fff;' : 'background:transparent;color:#b91c1c;border:1px solid #ef4444;',
    ),
  );
  return pill;
}

function emptyBadge(): HTMLElement {
  const badge = document.createElement('div');
  badge.setAttribute(MARK, 'badge');
  badge.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:5px;margin-top:5px;';
  return badge;
}

function debugButton(): HTMLElement {
  const debug = miniButton('debug', '?', 'Why did the classifier choose this?', 'background:transparent;color:#6b7280;border:1px solid rgba(107,114,128,0.45);');
  debug.style.width = '18px';
  debug.style.height = '18px';
  return debug;
}

/** Category column: the category/transfer suggestion pill (or muted state) + Debug. */
function makeCategoryBadge(tx: Transaction): HTMLElement {
  const outcome = classifyWithModel(tx, model, currentWallet ?? '');
  const change = outcomeToChange(tx, outcome);
  const badge = emptyBadge();
  badge.append(logoImg());

  const value = change?.transfer ? change.transfer.toWallet : change?.category;
  if (value) {
    const transfer = !!change?.transfer;
    const key = suggestionKey(txKeyFor(tx), 'category', value);
    badge.append(makePill('category', value, transfer, stateOfKey(key)));
  } else {
    const text = document.createElement('span');
    text.textContent = outcome.category !== undefined ? 'matches' : 'unknown';
    text.style.cssText = 'color:#6b7280;font-size:11px;font-weight:600;';
    text.title = outcome.category !== undefined ? 'Classifier agrees with the current category' : 'No confident suggestion';
    badge.append(text);
  }

  badge.append(debugButton());
  return badge;
}

/** Note column: one pill per suggested label (or null if none). */
function makeLabelsBadge(tx: Transaction): HTMLElement | null {
  const outcome = classifyWithModel(tx, model, currentWallet ?? '');
  const change = outcomeToChange(tx, outcome);
  const labels = change?.labels ?? [];
  if (labels.length === 0) return null;
  const badge = emptyBadge();
  badge.append(logoImg());
  const txKey = txKeyFor(tx);
  for (const label of labels) {
    badge.append(makePill('label', label, false, stateOfKey(suggestionKey(txKey, 'label', label))));
  }
  return badge;
}

function renderRow(row: HTMLElement, tx: Transaction): void {
  row.querySelectorAll(`[${MARK}="badge"]`).forEach((b) => b.remove());
  categoryHost(row, tx)?.appendChild(makeCategoryBadge(tx));
  const labelsBadge = makeLabelsBadge(tx);
  if (labelsBadge) labelsHost(row, tx)?.appendChild(labelsBadge);
}

function clearBadges(): void {
  document.querySelectorAll(`[${MARK}="badge"]`).forEach((b) => b.remove());
}

function annotate(): void {
  scheduled = false;
  if (!isTransactionsPage()) return;
  const walletId = currentWalletId();
  if (!walletId) return;

  observer?.disconnect();
  try {
    if (walletId !== currentWallet) {
      clearBadges();
      currentWallet = walletId;
    }
    for (const { element, transaction } of collectTransactionRows()) {
      if (element.querySelector(`[${MARK}="badge"]`)) continue;
      renderRow(element, transaction);
    }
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

async function toggleSuggestion(tx: Transaction, kind: SuggestionKind, value: string, transfer: boolean, action: 'approve' | 'decline'): Promise<void> {
  if (!currentWallet) return;
  const s = makeSuggestion(
    currentWallet,
    fingerprintOf(tx),
    { note: tx.note, amount: tx.amount, fromCategory: tx.categoryName },
    kind,
    value,
    transfer,
    Date.now(),
  );
  const current = stateOfKey(s.key);
  const next: State = action === 'approve' ? (current === 'approved' ? 'pending' : 'approved') : current === 'declined' ? 'pending' : 'declined';

  const store = await getStore();
  let approved = removeSuggestion(store.approved, s.key);
  let declined = removeSuggestion(store.declined, s.key);
  if (next === 'approved') approved = upsertSuggestion(approved, s);
  if (next === 'declined') declined = upsertSuggestion(declined, s);
  await setStore({ ...store, approved, declined });
  approvedKeys = new Set(approved.map((i) => i.key));
  declinedKeys = new Set(declined.map((i) => i.key));
}

async function onPillAction(button: Element, action: 'approve' | 'decline'): Promise<void> {
  const pill = button.closest(`[${MARK}="pill"]`) as HTMLElement | null;
  const found = findRow(button);
  if (!pill || !found) return;
  const kind = (pill.dataset.asKind as SuggestionKind) ?? 'category';
  const value = pill.dataset.asValue ?? '';
  const transfer = pill.dataset.asTransfer === '1';
  await toggleSuggestion(found.transaction, kind, value, transfer, action);
  observer?.disconnect();
  renderRow(found.element, found.transaction);
  observer?.observe(document.documentElement, { childList: true, subtree: true });
}

async function refreshFromStore(): Promise<{ modelChanged: boolean }> {
  const store = await getStore();
  const modelChanged =
    store.model.learnedAt !== model.learnedAt ||
    store.model.categoryPatterns.length !== model.categoryPatterns.length ||
    store.model.labelPatterns.length !== model.labelPatterns.length;
  model = store.model;
  approvedKeys = new Set(store.approved.map((i) => i.key));
  declinedKeys = new Set(store.declined.map((i) => i.key));
  return { modelChanged };
}

export async function startAutoClassifier(): Promise<void> {
  await refreshFromStore();
  observer = new MutationObserver(() => schedule());
  observer.observe(document.documentElement, { childList: true, subtree: true });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.autoSpendee) return;
    void refreshFromStore().then(({ modelChanged }) => {
      if (modelChanged) clearBadges();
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
      if (overlayNode.closest(`[${MARK}="backdrop"]`) || overlayNode.getAttribute(MARK) === 'close') {
        closeDebugPanel();
        return;
      }
      const role = overlayNode.getAttribute(MARK);
      if (role === 'debug') {
        const found = findRow(overlayNode);
        if (found && currentWallet) showDebugPanel(explainClassification(found.transaction, model, currentWallet));
      } else if (role === 'approve' || role === 'decline') {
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
