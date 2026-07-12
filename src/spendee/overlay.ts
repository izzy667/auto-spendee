// In-page preview overlay: runs the learned classifier in the background and
// annotates each transaction row's category with a small badge (plugin logo +
// predicted category, or "unknown"). This is a read-only visual hint only.
//
// IMPORTANT: injected nodes are marked with `data-auto-spendee` and the
// extractor skips anything under that marker (see cellsOf in extract.ts), so the
// overlay never affects extraction, learning, or editing.

import { normalize } from './dom';
import { collectTransactionRows } from './extract';
import {
  classifyWithModel,
  emptyModel,
  explainClassification,
  type ClassifierModel,
  type ClassifyOutcome,
  type Explanation,
} from './learn';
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

  badge.style.cursor = 'pointer';
  badge.title = 'Click to see why the classifier chose this';
  badge.append(icon, label);
  return badge;
}

// ── Debug panel: explains a classification on badge click ──
function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}
const pct = (n: number) => `${Math.round(n * 100)}%`;
const num = (n: number) => (Math.round(n * 100) / 100).toString();
const amt = (n: number) => (isFinite(n) ? n.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—');

function closeDebugPanel(): void {
  document.querySelectorAll(`[${MARK}="panel"]`).forEach((p) => p.remove());
}

function amountsSummary(amounts: number[]): string {
  if (!amounts.length) return '—';
  const shown = amounts.slice(0, 6).map(amt).join(', ');
  return amounts.length > 6 ? `${shown}, … (${amounts.length})` : shown;
}

function showDebugPanel(x: Explanation): void {
  closeDebugPanel();
  const verdict = x.stage === 'none'
    ? 'No matching precedent (novel) → unknown'
    : x.uncertain
      ? `Uncertain → unknown (confidence ${pct(x.confidence)} < threshold ${pct(x.threshold)})`
      : `Proposed: ${esc(x.winner ?? '')} (confidence ${pct(x.confidence)} ≥ ${pct(x.threshold)})`;

  const matchedRows = x.matched.length
    ? x.matched
        .map(
          (m) => `<tr>
            <td>${esc(m.target)}</td>
            <td style="text-align:right">${m.count}</td>
            <td style="text-align:right">${pct(m.closeness)}</td>
            <td style="text-align:right">${num(m.contribution)}</td>
            <td style="color:#6b7280">${esc(amountsSummary(m.amounts))}</td>
            <td style="color:#6b7280">${esc(m.walletId.slice(0, 8))}</td>
          </tr>`,
        )
        .join('')
    : '<tr><td colspan="6" style="color:#6b7280">no matching patterns</td></tr>';

  const scoreRows = x.categoryScores.length
    ? x.categoryScores
        .map(
          (s) => `<tr>
            <td>${esc(s.target)}</td>
            <td style="text-align:right">${num(s.score)}</td>
            <td style="text-align:right">${pct(s.share)}</td>
          </tr>`,
        )
        .join('')
    : '<tr><td colspan="3" style="color:#6b7280">—</td></tr>';

  const labelRows = x.labels.length
    ? x.labels
        .map(
          (l) => `<tr>
            <td>${esc(l.label)}</td>
            <td style="text-align:right">${l.count}/${x.keyCount}</td>
            <td style="text-align:right">${pct(l.fraction)}</td>
            <td>${l.proposed ? '✓' : '·'}</td>
          </tr>`,
        )
        .join('')
    : '<tr><td colspan="4" style="color:#6b7280">no labels for this key</td></tr>';

  const backdrop = document.createElement('div');
  backdrop.setAttribute(MARK, 'panel');
  backdrop.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.35);z-index:2147483646;';

  const panel = document.createElement('div');
  panel.setAttribute(MARK, 'panel');
  panel.style.cssText =
    'position:fixed;right:20px;top:20px;width:460px;max-height:88vh;overflow:auto;z-index:2147483647;background:#fff;color:#111827;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,0.3);padding:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:12px;line-height:1.5;';
  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <strong style="font-size:13px;">Auto Spendee — classifier debug</strong>
      <button ${MARK}="close" style="border:0;background:transparent;font-size:18px;cursor:pointer;color:#6b7280;line-height:1;">×</button>
    </div>
    <div style="padding:8px;border-radius:8px;background:${x.uncertain || x.stage === 'none' ? 'rgba(107,114,128,0.12)' : 'rgba(36,198,160,0.14)'};margin-bottom:10px;font-weight:600;">${esc(verdict)}</div>
    <div style="color:#6b7280;margin-bottom:2px;"><b style="color:#111827;">Note:</b> ${esc(x.note.slice(0, 160))}${x.note.length > 160 ? '…' : ''}</div>
    <div style="color:#6b7280;margin-bottom:2px;"><b style="color:#111827;">Amount:</b> ${amt(x.amount)} &nbsp; <b style="color:#111827;">Current:</b> ${esc(x.currentCategory)}</div>
    <div style="color:#6b7280;margin-bottom:2px;"><b style="color:#111827;">Matched stage:</b> ${esc(x.stage)} &nbsp; (${x.keyCount} training tx on this key)</div>
    <div style="color:#6b7280;margin-bottom:10px;"><b style="color:#111827;">keyExact:</b> ${esc(x.keyExact) || '∅'}<br><b style="color:#111827;">keyMerchant:</b> ${esc(x.keyMerchant) || '∅'}</div>
    <div style="font-weight:600;margin:8px 0 4px;">Matched patterns (evidence)</div>
    <table style="width:100%;border-collapse:collapse;"><thead><tr style="color:#6b7280;text-align:left;"><th>Category</th><th style="text-align:right">Count</th><th style="text-align:right">Amt fit</th><th style="text-align:right">Score</th><th>Amounts</th><th>Wallet</th></tr></thead><tbody>${matchedRows}</tbody></table>
    <div style="font-weight:600;margin:12px 0 4px;">Category scores</div>
    <table style="width:100%;border-collapse:collapse;"><thead><tr style="color:#6b7280;text-align:left;"><th>Category</th><th style="text-align:right">Score</th><th style="text-align:right">Share</th></tr></thead><tbody>${scoreRows}</tbody></table>
    <div style="font-weight:600;margin:12px 0 4px;">Labels</div>
    <table style="width:100%;border-collapse:collapse;"><thead><tr style="color:#6b7280;text-align:left;"><th>Label</th><th style="text-align:right">Seen</th><th style="text-align:right">Fraction</th><th>Set</th></tr></thead><tbody>${labelRows}</tbody></table>`;

  backdrop.addEventListener('click', closeDebugPanel);
  panel.querySelector(`[${MARK}="close"]`)?.addEventListener('click', closeDebugPanel);
  document.body.append(backdrop, panel);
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

  // Clicking a badge opens the debug panel (and must not open the row editor).
  document.addEventListener(
    'click',
    (event) => {
      const badge = (event.target as HTMLElement | null)?.closest?.(`[${MARK}="badge"]`);
      if (!badge) return;
      event.stopPropagation();
      event.preventDefault();
      const walletId = currentWalletId();
      if (!walletId) return;
      const entry = collectTransactionRows().find((r) => r.element.contains(badge));
      if (entry) showDebugPanel(explainClassification(entry.transaction, model, walletId));
    },
    true,
  );
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDebugPanel();
  });

  schedule();
}
