// Content script injected into the Spendee web dashboard.
// Hosts the DOM automation engine and answers requests from the popup:
//   • SCAN  — read-only extraction of the transaction list
//   • APPLY — drive the inline editor to set categories/labels (writes data)
// Editing runs through the app's own UI, so every write follows Spendee's
// normal save path.

import { applyChange } from './spendee/edit';
import { extractTransactions } from './spendee/extract';
import { isTransactionsPage, type ApplyOutcome, type ContentResponse, type PopupRequest } from './spendee/messages';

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
        case 'APPLY': {
          if (!isTransactionsPage()) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Not on a wallet transactions page.' });
            return false;
          }
          // Apply changes sequentially; respond once all are done.
          (async () => {
            const outcomes: ApplyOutcome[] = [];
            for (const change of message.changes) {
              const result = await applyChange(change);
              outcomes.push({ change, ok: result.ok, message: result.message });
            }
            sendResponse({ type: 'APPLY_RESULT', ok: true, outcomes });
          })();
          return true; // keep the channel open for the async response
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
