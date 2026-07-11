// Content script injected into the Spendee web dashboard.
// Hosts the DOM automation engine and answers requests from the popup / options:
//   • SCAN            — read-only extraction of the transaction list
//   • REFRESH_CATALOG — extract + scan wallets, merge into the learned catalog
//   • PLAN            — apply stored rules to the visible list (dry-run)
//   • APPLY           — drive the inline editor to set categories/labels
// Editing always runs through the app's own UI (Spendee's normal save path).

import { mergeCatalog, scanWallets } from './spendee/catalog';
import { planChanges } from './spendee/classify';
import { applyChange } from './spendee/edit';
import { extractTransactions } from './spendee/extract';
import { isTransactionsPage, type ApplyOutcome, type ContentResponse, type PopupRequest } from './spendee/messages';
import { getRules, getStore, saveCatalog } from './spendee/storage';

console.log('[Auto Spendee] Content script loaded on', location.href);

chrome.runtime.onMessage.addListener(
  (message: PopupRequest, _sender, sendResponse: (response: ContentResponse) => void) => {
    const kind = (message as { type?: unknown } | undefined)?.type;
    try {
      switch (message?.type) {
        case 'PING':
          sendResponse({ type: 'PONG', onTransactionsPage: isTransactionsPage(), url: location.href });
          return false;

        case 'SCAN': {
          if (!isTransactionsPage()) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Not on a wallet transactions page.' });
            return false;
          }
          sendResponse({ type: 'SCAN_RESULT', ok: true, transactions: extractTransactions() });
          return false;
        }

        case 'REFRESH_CATALOG': {
          (async () => {
            const transactions = isTransactionsPage() ? extractTransactions() : [];
            const wallets = scanWallets();
            const store = await getStore();
            const { catalog, added } = mergeCatalog(store.catalog, {
              transactions,
              wallets,
              at: Date.now(),
            });
            await saveCatalog(catalog);
            sendResponse({ type: 'CATALOG_RESULT', ok: true, catalog, added });
          })();
          return true;
        }

        case 'PLAN': {
          if (!isTransactionsPage()) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Not on a wallet transactions page.' });
            return false;
          }
          (async () => {
            const changes = planChanges(extractTransactions(), await getRules());
            sendResponse({ type: 'PLAN_RESULT', ok: true, changes });
          })();
          return true;
        }

        case 'APPLY': {
          if (!isTransactionsPage()) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Not on a wallet transactions page.' });
            return false;
          }
          (async () => {
            const outcomes: ApplyOutcome[] = [];
            for (const change of message.changes) {
              const result = await applyChange(change);
              outcomes.push({ change, ok: result.ok, message: result.message });
            }
            sendResponse({ type: 'APPLY_RESULT', ok: true, outcomes });
          })();
          return true;
        }

        default:
          sendResponse({ type: 'ERROR', ok: false, message: `Unknown message: ${String(kind)}` });
          return false;
      }
    } catch (error) {
      sendResponse({ type: 'ERROR', ok: false, message: error instanceof Error ? error.message : String(error) });
      return false;
    }
  },
);
