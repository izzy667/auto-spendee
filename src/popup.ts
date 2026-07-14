// Popup UI: quick status, catalog summary, learning, catalog refresh, and the
// review queue (process / clear / retraining). No account data is written here.

import type { ContentResponse, PopupRequest } from './spendee/messages';
import { clearApproved, getCatalog, getModel } from './spendee/storage';

const $ = (id: string) => document.getElementById(id);
const statusEl = $('status');
const refreshButton = $('refresh') as HTMLButtonElement | null;
const processButton = $('process') as HTMLButtonElement | null;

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

async function renderCatalogCounts(): Promise<void> {
  const catalog = await getCatalog();
  $('c-categories')!.textContent = String(catalog.categories.length);
  $('c-labels')!.textContent = String(catalog.labels.length);
  $('c-wallets')!.textContent = String(catalog.wallets.length);
  const model = await getModel();
  $('c-patterns')!.textContent = String(model.categoryPatterns.length + model.labelPatterns.length);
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
    }
  } catch {
    setStatus('Open Spendee (app.spendee.com) first');
  }
}

refreshButton?.addEventListener('click', async () => {
  const tabId = await activeTabId();
  if (tabId == null) return;
  setStatus('Refreshing categories…');
  try {
    const response = await send(tabId, { type: 'REFRESH_CATALOG' });
    if (response.type === 'CATALOG_RESULT') {
      await renderCatalogCounts();
      const a = response.added;
      const total = a.categories.length + a.labels.length + a.wallets.length;
      setStatus(total ? `Added ${total} new item(s) to the catalog` : 'Catalog up to date');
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
  setStatus('Learning transactions…');
  try {
    const response = await send(tabId, { type: 'LEARN' });
    if (response.type === 'LEARN_RESULT') {
      await renderCatalogCounts();
      const s = response.stats;
      setStatus(`Learned from ${s.transactions} transactions → ${s.categoryPatterns} category + ${s.labelPatterns} label patterns`);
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
      if (processButton) {
        processButton.disabled = response.approvedCurrentView === 0;
        processButton.textContent = response.approvedCurrentView
          ? `▶ Process approved (${response.approvedCurrentView})`
          : '▶ Process approved';
      }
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
  if (!confirm('Clear the approved queue? (retraining data is kept)')) return;
  await clearApproved();
  setStatus('Cleared the approved queue.');
  await refreshReviewStats();
});

$('tuning')?.addEventListener('click', () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('options.html#tuning') });
});

$('settings')?.addEventListener('click', () => chrome.runtime.openOptionsPage());

void refreshStatus();
void renderCatalogCounts();
void refreshReviewStats();
