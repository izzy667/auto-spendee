// In-page overlay: runs the learned classifier in the background and, next to
// each transaction's category, shows the suggested change (category + labels
// combined) with Approve / Decline actions and a Debug (?) button. Approved
// items are queued for processing; declined items go to the retraining view.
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

/** The leftmost leaf element whose own text is the category name (ignoring our nodes). */
function categoryAnchor(row: HTMLElement, categoryName: string): Element | null {
  const target = normalize(categoryName);
  const matches = [...row.querySelectorAll('*')].filter(
    (el) => !el.closest(`[${MARK}]`) && el.children.length === 0 && normalize(el.textContent) === target,
  );
  return matches.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0] ?? null;
}

function iconButton(role: string, glyph: string, title: string, style: string): HTMLElement {
  const b = document.createElement('button');
  b.setAttribute(MARK, role);
  b.title = title;
  b.textContent = glyph;
  b.style.cssText =
    'border:0;cursor:pointer;width:16px;height:16px;border-radius:50%;font-size:11px;line-height:16px;text-align:center;padding:0;margin-left:3px;flex:0 0 auto;' +
    style;
  return b;
}

function logoImg(): HTMLElement {
  const icon = document.createElement('img');
  icon.setAttribute(MARK, 'icon');
  icon.src = chrome.runtime.getURL('icons/icon16.png');
  icon.width = 12;
  icon.height = 12;
  icon.style.cssText = 'border-radius:2px;flex:0 0 auto;';
  return icon;
}

/** Build the badge for one row. */
function makeBadge(tx: Transaction): HTMLElement | null {
  const outcome = classifyWithModel(tx, model, currentWallet ?? '');
  const change = outcomeToChange(tx, outcome);
  const key = keyOf(tx);
  const state = stateOf(key);

  const badge = document.createElement('span');
  badge.setAttribute(MARK, 'badge');
  badge.dataset.asKey = key;
  badge.style.cssText =
    'display:inline-flex;align-items:center;gap:2px;margin-left:6px;padding:1px 4px 1px 6px;border-radius:9px;font-size:10px;font-weight:600;vertical-align:middle;line-height:1.6;white-space:nowrap;';

  const chip = document.createElement('span');
  chip.setAttribute(MARK, 'chip');
  chip.style.cssText = 'display:inline-flex;align-items:center;gap:3px;';
  chip.append(logoImg());
  const text = document.createElement('span');
  text.setAttribute(MARK, 'text');
  chip.append(text);
  badge.append(chip);

  const actionable = change !== null;
  if (!actionable) {
    // Model agrees (already this category) or has no confident suggestion.
    const agrees = outcome.category !== undefined;
    text.textContent = agrees ? '✓' : 'unknown';
    badge.style.background = 'rgba(107,114,128,0.12)';
    badge.style.color = '#6b7280';
    badge.title = agrees ? 'Classifier agrees with the current category' : 'No confident suggestion';
    badge.append(iconButton('debug', '?', 'Why?', 'background:transparent;color:#6b7280;border:1px solid rgba(107,114,128,0.4);'));
    return badge;
  }

  text.textContent = summarizeChange(change);
  // State-dependent styling.
  const tint =
    state === 'approved' ? 'rgba(36,198,160,0.18)' : state === 'declined' ? 'rgba(239,68,68,0.12)' : 'rgba(36,198,160,0.12)';
  const fg = state === 'declined' ? '#b91c1c' : '#1a9c80';
  badge.style.background = tint;
  badge.style.color = fg;
  if (state === 'declined') text.style.textDecoration = 'line-through';

  const approveActive = state === 'approved';
  const declineActive = state === 'declined';
  badge.append(
    iconButton(
      'approve',
      '✓',
      approveActive ? 'Approved (click to undo)' : 'Approve — queue this change',
      approveActive
        ? 'background:#24c6a0;color:#fff;'
        : 'background:transparent;color:#1a9c80;border:1px solid #24c6a0;',
    ),
    iconButton(
      'decline',
      '✕',
      declineActive ? 'Declined (click to undo)' : 'Decline — send to retraining',
      declineActive
        ? 'background:#ef4444;color:#fff;'
        : 'background:transparent;color:#b91c1c;border:1px solid #ef4444;',
    ),
    iconButton('debug', '?', 'Why?', 'background:transparent;color:#6b7280;border:1px solid rgba(107,114,128,0.4);'),
  );
  return badge;
}

function renderRow(row: HTMLElement, tx: Transaction): void {
  row.querySelectorAll(`[${MARK}="badge"]`).forEach((b) => b.remove());
  const anchor = categoryAnchor(row, tx.categoryName);
  if (!anchor) return;
  const badge = makeBadge(tx);
  if (badge) anchor.insertAdjacentElement('afterend', badge);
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
  const outcome = classifyWithModel(tx, model, currentWallet);
  const change = outcomeToChange(tx, outcome);
  if (!change) return;
  const key = keyOf(tx);
  const store = await getStore();
  let { approved, declined } = store;
  approved = removeItem(approved, key);
  declined = removeItem(declined, key);
  if (next === 'approved') approved = upsertItem(approved, buildReviewItem(currentWallet, tx, change, Date.now()));
  if (next === 'declined') declined = upsertItem(declined, buildReviewItem(currentWallet, tx, change, Date.now()));
  await setStore({ ...store, approved, declined });
  approvedKeys = new Set(approved.map((i) => i.key));
  declinedKeys = new Set(declined.map((i) => i.key));
}

async function onAction(node: Element, action: 'approve' | 'decline'): Promise<void> {
  const found = findRow(node);
  if (!found) return;
  const key = keyOf(found.transaction);
  const current = stateOf(key);
  const target: State = action === 'approve' ? (current === 'approved' ? 'pending' : 'approved') : current === 'declined' ? 'pending' : 'declined';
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
