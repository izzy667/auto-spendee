// In-page preview overlay: runs the learned classifier in the background and
// annotates each transaction row's category with a small badge (plugin logo +
// predicted category, or "unknown"). This is a read-only visual hint only.
//
// IMPORTANT: injected nodes are marked with `data-auto-spendee` and the
// extractor skips anything under that marker (see cellsOf in extract.ts), so the
// overlay never affects extraction, learning, or editing.

import { normalize } from './dom';
import { collectTransactionRows } from './extract';
import { classifyWithModel, emptyModel, type ClassifierModel, type ClassifyOutcome } from './learn';
import { currentWalletId, isTransactionsPage } from './messages';
import { getModel } from './storage';

const MARK = 'data-auto-spendee';

let model: ClassifierModel = emptyModel();
let lastWalletId: string | null = null;
let scheduled = false;
let observer: MutationObserver | null = null;

/** What the badge shows: the predicted category (or transfer), else "unknown". */
function badgeText(outcome: ClassifyOutcome): string {
  return outcome.category ?? 'unknown';
}

function makeBadge(text: string, confident: boolean): HTMLElement {
  const badge = document.createElement('span');
  badge.setAttribute(MARK, 'badge');
  const bg = confident ? 'rgba(36,198,160,0.14)' : 'rgba(107,114,128,0.14)';
  const fg = confident ? '#1a9c80' : '#6b7280';
  badge.style.cssText = `display:inline-flex;align-items:center;gap:3px;margin-left:6px;padding:1px 6px;border-radius:8px;background:${bg};color:${fg};font-size:10px;font-weight:600;vertical-align:middle;line-height:1.5;white-space:nowrap;`;

  const icon = document.createElement('img');
  icon.setAttribute(MARK, 'icon');
  icon.src = chrome.runtime.getURL('icons/icon16.png');
  icon.width = 11;
  icon.height = 11;
  icon.style.cssText = 'border-radius:2px;flex:0 0 auto;';

  const label = document.createElement('span');
  label.setAttribute(MARK, 'text');
  label.textContent = text;

  badge.append(icon, label);
  return badge;
}

/** The leftmost leaf element whose own text is the category name (ignoring our badges). */
function categoryAnchor(row: HTMLElement, categoryName: string): Element | null {
  const target = normalize(categoryName);
  const matches = [...row.querySelectorAll('*')].filter(
    (el) => !el.closest(`[${MARK}]`) && el.children.length === 0 && normalize(el.textContent) === target,
  );
  return matches.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0] ?? null;
}

function clearBadges(): void {
  document.querySelectorAll(`[${MARK}="badge"]`).forEach((b) => b.remove());
}

/** Annotate every not-yet-annotated row. Runs with the observer detached so our
 *  own insertions don't retrigger it. */
function annotate(): void {
  scheduled = false;
  if (!isTransactionsPage()) return;
  const walletId = currentWalletId();
  if (!walletId) return;

  observer?.disconnect();
  try {
    if (walletId !== lastWalletId) {
      clearBadges();
      lastWalletId = walletId;
    }
    for (const { element, transaction } of collectTransactionRows()) {
      if (element.querySelector(`[${MARK}="badge"]`)) continue;
      const anchor = categoryAnchor(element, transaction.categoryName);
      if (!anchor) continue;
      const outcome = classifyWithModel(transaction, model, walletId);
      anchor.insertAdjacentElement('afterend', makeBadge(badgeText(outcome), !!outcome.category));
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

/**
 * Start the background auto-classifier overlay. Annotates current rows, re-runs
 * as rows lazy-load (MutationObserver), and re-annotates when the learned model
 * changes (e.g. after "Learn this screen").
 */
export async function startAutoClassifier(): Promise<void> {
  model = await getModel();
  observer = new MutationObserver(() => schedule());
  observer.observe(document.documentElement, { childList: true, subtree: true });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.autoSpendee) {
      void getModel().then((next) => {
        model = next;
        clearBadges();
        schedule();
      });
    }
  });

  schedule();
}
