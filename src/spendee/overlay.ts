// In-page overlay: runs the learned classifier in the background and, below each
// transaction's note (the wide column, where label chips already live), shows
// the suggested change (category + labels combined, or a transfer) with
// Approve / Decline / Debug actions. Approved items are queued for processing;
// declined items go to the retraining view.
//
// IMPORTANT: every injected node is marked `data-auto-spendee` and the extractor
// skips anything under that marker (see cellsOf in extract.ts), so the overlay
// never affects extraction, learning, or editing.

import { normalize } from './dom';
import { collectTransactionRows } from './extract';
import {
  classifyWithModel,
  emptyModel,
  explainClassification,
  outcomeToChange,
  type ClassifierModel,
} from './learn';
import { currentWalletId, isTransactionsPage } from './messages';
import { buildReviewItem, removeItem, reviewKey, summarizeChange, upsertItem } from './review';
import { getStore, setStore } from './storage';
import type { Transaction } from './types';
import { showDebugPanel, closeDebugPanel } from './debug-panel';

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

function keyOf(tx: Transaction): string {
  return reviewKey(currentWallet ?? '', fingerprintOf(tx));
}

function stateOf(key: string): State {
  if (approvedKeys.has(key)) return 'approved';
  if (declinedKeys.has(key)) return 'declined';
  return 'pending';
}

/**
 * Where to place the badge: inside the note cell's container (the wide column,
 * next to where label chips render). Falls back to the category cell.
 */
function badgeHost(row: HTMLElement, tx: Transaction): Element | null {
  const own = (el: Element) => !el.closest(`[${MARK}]`) && el.children.length === 0;
  const note = normalize(tx.note);
  if (note) {
    const noteLeaf = [...row.querySelectorAll('*')].find((el) => own(el) && normalize(el.textContent) === note);
    if (noteLeaf?.parentElement) return noteLeaf.parentElement;
  }
  const cat = normalize(tx.categoryName);
  const catLeaf = [...row.querySelectorAll('*')]
    .filter((el) => own(el) && normalize(el.textContent) === cat)
    .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0];
  return catLeaf?.parentElement ?? null;
}

function actionButton(role: string, label: string, title: string, style: string): HTMLElement {
  const b = document.createElement('button');
  b.setAttribute(MARK, role);
  b.title = title;
  b.textContent = label;
  b.style.cssText =
    'border:0;cursor:pointer;height:20px;min-width:20px;padding:0 7px;border-radius:10px;font-size:11px;font-weight:700;line-height:20px;flex:0 0 auto;' +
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

/** Build the badge for one row, or null if there is nothing worth showing. */
function makeBadge(tx: Transaction): HTMLElement {
  const outcome = classifyWithModel(tx, model, currentWallet ?? '');
  const change = outcomeToChange(tx, outcome);
  const state = stateOf(keyOf(tx));

  const badge = document.createElement('div');
  badge.setAttribute(MARK, 'badge');
  badge.style.cssText =
    'display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:5px;padding:3px 8px;border-radius:10px;font-size:11px;font-weight:600;line-height:1.4;max-width:100%;';
  badge.append(logoImg());

  const text = document.createElement('span');
  text.setAttribute(MARK, 'text');
  badge.append(text);

  if (change === null) {
    const agrees = outcome.category !== undefined;
    text.textContent = agrees ? 'matches' : 'unknown';
    badge.style.background = 'rgba(107,114,128,0.12)';
    text.style.color = '#6b7280';
    badge.title = agrees ? 'Classifier agrees with the current category' : 'No confident suggestion';
    badge.append(actionButton('debug', '?', 'Why?', 'background:#fff;color:#6b7280;border:1px solid rgba(107,114,128,0.4);'));
    return badge;
  }

  text.textContent = summarizeChange(change);
  badge.style.background =
    state === 'approved' ? 'rgba(36,198,160,0.16)' : state === 'declined' ? 'rgba(239,68,68,0.12)' : 'rgba(36,198,160,0.10)';
  text.style.color = state === 'declined' ? '#b91c1c' : '#0f9b7d';
  if (state === 'declined') text.style.textDecoration = 'line-through';

  badge.append(
    actionButton(
      'approve',
      state === 'approved' ? '✓ Approved' : '✓ Approve',
      state === 'approved' ? 'Approved (click to undo)' : 'Approve — queue this change',
      state === 'approved' ? 'background:#24c6a0;color:#fff;' : 'background:#fff;color:#0f9b7d;border:1px solid #24c6a0;',
    ),
    actionButton(
      'decline',
      '✕',
      state === 'declined' ? 'Declined (click to undo)' : 'Decline — send to retraining',
      state === 'declined' ? 'background:#ef4444;color:#fff;' : 'background:#fff;color:#b91c1c;border:1px solid #ef4444;',
    ),
    actionButton('debug', '?', 'Why?', 'background:#fff;color:#6b7280;border:1px solid rgba(107,114,128,0.4);'),
  );
  return badge;
}

function renderRow(row: HTMLElement, tx: Transaction): void {
  row.querySelectorAll(`[${MARK}="badge"]`).forEach((b) => b.remove());
  const host = badgeHost(row, tx);
  if (host) host.appendChild(makeBadge(tx));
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

async function setReviewState(tx: Transaction, next: State): Promise<void> {
  if (!currentWallet) return;
  const change = outcomeToChange(tx, classifyWithModel(tx, model, currentWallet));
  if (!change) return;
  const key = keyOf(tx);
  const store = await getStore();
  let approved = removeItem(store.approved, key);
  let declined = removeItem(store.declined, key);
  if (next === 'approved') approved = upsertItem(approved, buildReviewItem(currentWallet, tx, change, Date.now()));
  if (next === 'declined') declined = upsertItem(declined, buildReviewItem(currentWallet, tx, change, Date.now()));
  await setStore({ ...store, approved, declined });
  approvedKeys = new Set(approved.map((i) => i.key));
  declinedKeys = new Set(declined.map((i) => i.key));
}

async function onAction(node: Element, action: 'approve' | 'decline'): Promise<void> {
  const found = findRow(node);
  if (!found) return;
  const current = stateOf(keyOf(found.transaction));
  const target: State =
    action === 'approve'
      ? current === 'approved'
        ? 'pending'
        : 'approved'
      : current === 'declined'
        ? 'pending'
        : 'declined';
  await setReviewState(found.transaction, target);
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
        void onAction(overlayNode, role);
      }
    },
    true,
  );
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDebugPanel();
  });

  schedule();
}
