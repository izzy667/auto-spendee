// Popup UI: quick status, catalog summary, learning, catalog refresh, and the
// review queue (process / clear / retraining). No account data is written here.

import type { ContentResponse, PopupRequest } from './spendee/messages';
import { clearApproved, getCatalog, getModel } from './spendee/storage';
import { summarizeLearn, type LearnSummary } from './ui/learn-summary';

const $ = (id: string) => document.getElementById(id);
const statusEl = $('status');
const statusDot = $('status-dot');
const learnButton = $('learn') as HTMLButtonElement | null;
const refreshButton = $('refresh') as HTMLButtonElement | null;
const processButton = $('process') as HTMLButtonElement | null;

function setStatus(message: string): void {
  if (statusEl) statusEl.textContent = message;
}

function showLearnResult(summary: LearnSummary): void {
  const box = $('learn-result');
  if (!box) return;
  box.dataset.tone = summary.tone;
  $('learn-result-title')!.textContent = summary.title;
  const details = $('learn-result-details')!;
  details.replaceChildren(
    ...summary.details.map((text) => {
      const line = document.createElement('div');
      line.textContent = text;
      return line;
    }),
  );
  const warning = $('learn-result-warning')!;
  warning.textContent = summary.warning ?? '';
  warning.hidden = !summary.warning;
  box.hidden = false;
}

$('learn-result-close')?.addEventListener('click', () => {
  const box = $('learn-result');
  if (box) box.hidden = true;
});

function setStatusDot(state: 'ready' | 'idle' | 'off'): void {
  if (statusDot) statusDot.dataset.state = state;
}

/** Learn/Refresh only make sense on a wallet transactions page — disable them
 *  elsewhere so they can't be triggered against the wrong screen. */
function setActionsEnabled(onTransactionsPage: boolean): void {
  if (learnButton) learnButton.disabled = !onTransactionsPage;
  if (refreshButton) refreshButton.disabled = !onTransactionsPage;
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
    setStatusDot('off');
    setActionsEnabled(false);
    return;
  }
  try {
    const response = await send(tabId, { type: 'PING' });
    if (response.type === 'PONG') {
      setStatus(response.onTransactionsPage ? 'Ready (transactions page)' : 'Open a wallet transactions page');
      setStatusDot(response.onTransactionsPage ? 'ready' : 'idle');
      setActionsEnabled(response.onTransactionsPage);
    }
  } catch {
    setStatus('Open Spendee (app.spendee.com) first');
    setStatusDot('off');
    setActionsEnabled(false);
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
      showLearnResult(summarizeLearn(response.stats));
      setStatus('Learning finished');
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
      // The count is shown in the hero card; the button keeps its icon + label.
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
      const retried = response.retried ? ` (after ${response.retried} ${response.retried === 1 ? 'retry' : 'retries'})` : '';
      setStatus(`${prefix}Processed ${response.processed}, failed ${response.failed}${retried}.${reason}`);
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
