// Popup UI: scans the active Spendee transactions tab and shows a read-only
// preview of what the extractor sees. No changes are written to the account.

import type { ContentResponse, PopupRequest } from './spendee/messages';
import type { Transaction } from './spendee/types';

const statusEl = document.getElementById('status');
const resultsEl = document.getElementById('results');
const scanButton = document.getElementById('scan') as HTMLButtonElement | null;

function setStatus(message: string): void {
  if (statusEl) statusEl.textContent = message;
}

async function activeTabId(): Promise<number | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

async function send(tabId: number, request: PopupRequest): Promise<ContentResponse> {
  return chrome.tabs.sendMessage(tabId, request) as Promise<ContentResponse>;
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
        <td>${escapeHtml(t.categoryName)}<br><small>${escapeHtml(t.categoryId)}</small></td>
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

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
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

void refreshStatus();
