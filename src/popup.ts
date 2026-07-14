// Popup UI: quick status, catalog summary, a read-only Scan preview, catalog
// refresh, and a link to the full settings page. No account data is written.

import type { ContentResponse, PopupRequest } from './spendee/messages';
import { clearApproved, getCatalog, getModel } from './spendee/storage';
import type { Transaction } from './spendee/types';

const $ = (id: string) => document.getElementById(id);
const statusEl = $('status');
const resultsEl = $('results');
const scanButton = $('scan') as HTMLButtonElement | null;
const refreshButton = $('refresh') as HTMLButtonElement | null;
const processButton = $('process') as HTMLButtonElement | null;

function setStatus(message: string): void {
  if (statusEl) statusEl.textContent = message;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

async function activeTabId(): Promise<number | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

async function send(tabId: number, request: PopupRequest): Promise<ContentResponse> {
  return chrome.tabs.sendMessage(tabId, request) as Promise<ContentResponse>;
}

async function renderCatalogCounts(): Promise<void> {
  const catalog = await getCatalog();
  $('c-categories')!.textContent = String(catalog.categories.length);
  $('c-labels')!.textContent = String(catalog.labels.length);
  $('c-wallets')!.textContent = String(catalog.wallets.length);
  const model = await getModel();
  $('c-patterns')!.textContent = String(model.categoryPatterns.length + model.labelPatterns.length);
}

function renderTransactions(transactions: Transaction[]): void {
  if (!resultsEl) return;
  if (transactions.length === 0) {
    resultsEl.innerHTML = '<p class="empty">No transactions found on this page.</p>';
    return;
  }
  const rows = transactions
    .map((t) => {
      const labels = t.labels.length ? t.labels.join(', ') : '—';
      return `<tr>
        <td>${escapeHtml(t.date)}</td>
        <td>${escapeHtml(t.categoryName)}</td>
        <td class="note" title="${escapeHtml(t.note)}">${escapeHtml(t.note)}</td>
        <td>${escapeHtml(labels)}</td>
        <td class="amount">${escapeHtml(t.amount)}</td>
      </tr>`;
    })
    .join('');
  resultsEl.innerHTML = `<table>
    <thead><tr><th>Date</th><th>Category</th><th>Note</th><th>Labels</th><th>Amount</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

async function refreshStatus(): Promise<void> {
  const tabId = await activeTabId();
  if (tabId == null) {
    setStatus('No active tab');
    return;
  }
  try {
    const response = await send(tabId, { type: 'PING' });
    if (response.type === 'PONG') {
      setStatus(response.onTransactionsPage ? 'Ready (transactions page)' : 'Open a wallet transactions page');
      if (scanButton) scanButton.disabled = !response.onTransactionsPage;
    }
  } catch {
    setStatus('Open Spendee (app.spendee.com) first');
    if (scanButton) scanButton.disabled = true;
  }
}

scanButton?.addEventListener('click', async () => {
  const tabId = await activeTabId();
  if (tabId == null) return;
  setStatus('Scanning…');
  try {
    const response = await send(tabId, { type: 'SCAN' });
    if (response.type === 'SCAN_RESULT') {
      setStatus(`Found ${response.transactions.length} transaction(s)`);
      renderTransactions(response.transactions);
    } else if (response.type === 'ERROR') {
      setStatus(`Error: ${response.message}`);
    }
  } catch (error) {
    setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }
});

refreshButton?.addEventListener('click', async () => {
  const tabId = await activeTabId();
  if (tabId == null) return;
  setStatus('Refreshing catalog…');
  try {
    const response = await send(tabId, { type: 'REFRESH_CATALOG' });
    if (response.type === 'CATALOG_RESULT') {
      await renderCatalogCounts();
      const a = response.added;
      const total = a.categories.length + a.labels.length + a.wallets.length;
      setStatus(total ? `Learned ${total} new item(s)` : 'Catalog up to date');
    } else if (response.type === 'ERROR') {
      setStatus(`Error: ${response.message}`);
    }
  } catch (error) {
    setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }
});

$('learn')?.addEventListener('click', async () => {
  const tabId = await activeTabId();
  if (tabId == null) return;
  setStatus('Learning this screen…');
  try {
    const response = await send(tabId, { type: 'LEARN' });
    if (response.type === 'LEARN_RESULT') {
      await renderCatalogCounts();
      const s = response.stats;
      setStatus(`Learned ${s.transactions} tx → ${s.categoryPatterns} category + ${s.labelPatterns} label patterns`);
    } else if (response.type === 'ERROR') {
      setStatus(`Error: ${response.message}`);
    }
  } catch (error) {
    setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }
});

async function refreshReviewStats(): Promise<void> {
  const tabId = await activeTabId();
  if (tabId == null) return;
  try {
    const response = await send(tabId, { type: 'REVIEW_STATS' });
    if (response.type === 'REVIEW_STATS_RESULT') {
      $('r-approved-view')!.textContent = String(response.approvedCurrentView);
      $('r-approved-total')!.textContent = String(response.approvedTotal);
      $('r-declined')!.textContent = String(response.declinedTotal);
      if (processButton) processButton.disabled = response.approvedCurrentView === 0;
    }
  } catch {
    // Not on a Spendee tab — leave counts at 0.
  }
}

processButton?.addEventListener('click', async () => {
  const tabId = await activeTabId();
  if (tabId == null) return;
  setStatus('Processing approved changes…');
  try {
    const response = await send(tabId, { type: 'PROCESS_APPROVED' });
    if (response.type === 'PROCESS_RESULT') {
      const firstFail = response.outcomes.find((o) => !o.ok);
      const reason = firstFail ? ` — ${firstFail.message}` : '';
      const prefix = response.aborted ? 'Aborted. ' : '';
      setStatus(`${prefix}Processed ${response.processed}, failed ${response.failed}.${reason}`);
      await refreshReviewStats();
    } else if (response.type === 'ERROR') {
      setStatus(`Error: ${response.message}`);
    }
  } catch (error) {
    setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }
});

$('clear-approved')?.addEventListener('click', async () => {
  await clearApproved();
  setStatus('Cleared the approved queue.');
  await refreshReviewStats();
});

$('retraining')?.addEventListener('click', () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('options.html#retraining') });
});

$('settings')?.addEventListener('click', () => chrome.runtime.openOptionsPage());

void refreshStatus();
void renderCatalogCounts();
void refreshReviewStats();
