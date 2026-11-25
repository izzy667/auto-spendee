// Content script injected into the Spendee web dashboard.
// Hosts the DOM automation engine and answers requests from the popup / options:
//   • SCAN            — read-only extraction of the transaction list
//   • REFRESH_CATALOG — extract + scan wallets, merge into the learned catalog
//   • PLAN            — apply stored rules to the visible list (dry-run)
//   • APPLY           — drive the inline editor to set categories/labels
// Editing always runs through the app's own UI (Spendee's normal save path).

import { mergeCatalog, scanWallets } from './spendee/catalog';
import { planChanges } from './spendee/classify';
import { delay } from './spendee/dom';
import { applyChange } from './spendee/edit';
import { collectTransactionRows, extractTransactions, loadAllRows } from './spendee/extract';
import { learnModel, predictWithModel } from './spendee/learn';
import {
  beginProcessingOverlay,
  endProcessingOverlay,
  isAbortRequested,
  setProcessingStatus,
  startAutoClassifier,
} from './spendee/overlay';
import {
  currentWalletId,
  isTransactionsPage,
  type ApplyOutcome,
  type ContentResponse,
  type PopupRequest,
} from './spendee/messages';
import {
  changeFromSuggestions,
  distinctTransactions,
  groupByTransaction,
  residualChange,
  txKeyFromSuggestionKey,
  txKeyOf,
} from './spendee/review';
import { getRules, getStore, saveCatalog, saveModel, setStore } from './spendee/storage';
import { involvesTransfer } from './spendee/types';
import { haltedReason } from './spendee/format-guard';

console.log('[Auto Spendee] Content script loaded on', location.href);

// Background preview overlay: annotate rows with the predicted category.
void startAutoClassifier();

function errorResponse(error: unknown): ContentResponse {
  return { type: 'ERROR', ok: false, message: error instanceof Error ? error.message : String(error) };
}

chrome.runtime.onMessage.addListener(
  (message: PopupRequest, _sender, sendResponse: (response: ContentResponse) => void) => {
    const kind = (message as { type?: unknown } | undefined)?.type;
    const halted = haltedReason();
    if (halted && kind !== 'PING') {
      sendResponse({ type: 'ERROR', ok: false, message: `Auto Spendee stopped: ${halted}` });
      return false;
    }
    try {
      switch (message?.type) {
        case 'PING':
          sendResponse({
            type: 'PONG',
            onTransactionsPage: isTransactionsPage(),
            url: location.href,
            walletId: currentWalletId(),
          });
          return false;

        case 'SCAN': {
          if (!isTransactionsPage()) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Not on a wallet transactions page.' });
            return false;
          }
          (async () => {
            await loadAllRows();
            sendResponse({ type: 'SCAN_RESULT', ok: true, transactions: extractTransactions() });
          })().catch((error: unknown) => sendResponse(errorResponse(error)));
          return true;
        }

        case 'REFRESH_CATALOG': {
          (async () => {
            beginProcessingOverlay('Refreshing categories…');
            try {
              if (isTransactionsPage()) await loadAllRows();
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
            } finally {
              endProcessingOverlay();
            }
          })().catch((error: unknown) => sendResponse(errorResponse(error)));
          return true;
        }

        case 'PLAN': {
          if (!isTransactionsPage()) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Not on a wallet transactions page.' });
            return false;
          }
          (async () => {
            await loadAllRows();
            const changes = planChanges(extractTransactions(), await getRules());
            sendResponse({ type: 'PLAN_RESULT', ok: true, changes });
          })().catch((error: unknown) => sendResponse(errorResponse(error)));
          return true;
        }

        case 'LEARN': {
          const walletId = currentWalletId();
          if (!isTransactionsPage() || !walletId) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Open a wallet transactions page first.' });
            return false;
          }
          (async () => {
            beginProcessingOverlay('Learning transactions…');
            try {
              await loadAllRows();
              const store = await getStore();
              // #1: never learn from a transaction whose suggestion was dismissed.
              const dismissedTxKeys = new Set(store.dismissed.map(txKeyFromSuggestionKey));
              const txns = extractTransactions().filter((t) => !dismissedTxKeys.has(txKeyOf(walletId, t)));
              const { model, stats } = learnModel(txns, walletId, store.model, Date.now());
              await saveModel(model);
              sendResponse({ type: 'LEARN_RESULT', ok: true, stats });
            } finally {
              endProcessingOverlay();
            }
          })().catch((error: unknown) => sendResponse(errorResponse(error)));
          return true;
        }

        case 'CLASSIFY': {
          const walletId = currentWalletId();
          if (!isTransactionsPage() || !walletId) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Open a wallet transactions page first.' });
            return false;
          }
          (async () => {
            await loadAllRows();
            const { model, settings } = await getStore();
            const predictions = predictWithModel(extractTransactions(), model, walletId, settings.categorizationThreshold, settings.crossWalletMatching);
            sendResponse({ type: 'CLASSIFY_RESULT', ok: true, predictions });
          })().catch((error: unknown) => sendResponse(errorResponse(error)));
          return true;
        }

        case 'REVIEW_STATS': {
          (async () => {
            const store = await getStore();
            const walletId = currentWalletId();
            let approvedCurrentView = 0;
            if (walletId && isTransactionsPage()) {
              const rowKeys = new Set(collectTransactionRows().map((r) => txKeyOf(walletId, r.transaction)));
              approvedCurrentView = distinctTransactions(store.approved.filter((s) => rowKeys.has(s.txKey)));
            }
            sendResponse({
              type: 'REVIEW_STATS_RESULT',
              ok: true,
              approvedCurrentView,
              approvedTotal: distinctTransactions(store.approved),
              declinedTotal: distinctTransactions(store.declined),
            });
          })().catch((error: unknown) => sendResponse(errorResponse(error)));
          return true;
        }

        case 'PROCESS_APPROVED': {
          const walletId = currentWalletId();
          if (!isTransactionsPage() || !walletId) {
            sendResponse({ type: 'ERROR', ok: false, message: 'Open a wallet transactions page first.' });
            return false;
          }
          (async () => {
            await loadAllRows();
            // Re-read the live transaction for a key each time: applying a change
            // re-renders the list, so a snapshot taken once goes stale mid-batch.
            const currentTx = (key: string) =>
              collectTransactionRows().find((r) => txKeyOf(walletId, r.transaction) === key)?.transaction;
            const initialKeys = new Set(collectTransactionRows().map((r) => txKeyOf(walletId, r.transaction)));
            const store = await getStore();
            const groups = groupByTransaction(
              store.approved.filter((s) => s.walletId === walletId && initialKeys.has(s.txKey)),
            );
            const outcomes: ApplyOutcome[] = [];
            let processed = 0;
            let failed = 0;
            const done = new Set<string>();
            const entries = [...groups.entries()];
            const total = entries.length;
            let aborted = false;
            beginProcessingOverlay(`Processing 0 of ${total}…`, { abortable: true });
            try {
              for (let i = 0; i < entries.length; i++) {
                if (isAbortRequested()) {
                  aborted = true;
                  break;
                }
                const [txKey, suggestions] = entries[i];
                setProcessingStatus(`Processing ${i + 1} of ${total}…`);
                const change = changeFromSuggestions(suggestions);
                if (!change) continue;
                // Skip parts already applied so re-processing is idempotent.
                const residual = residualChange(change, currentTx(txKey));
                if (!residual) {
                  processed += 1;
                  done.add(txKey);
                  continue;
                }
                if (!store.settings.transferCategorization && involvesTransfer(currentTx(txKey), residual)) continue;
                let result = await applyChange(residual);
                // A "nothing changed / timed out" failure during a batch is often a
                // false negative: the edit did land but our in-editor detection
                // raced the re-render. Let the list settle and verify against it.
                if (!result.ok) {
                  await delay(500);
                  if (!residualChange(change, currentTx(txKey))) {
                    result = { ok: true, message: 'Applied (verified on the list).' };
                  }
                }
                outcomes.push({ change: residual, ok: result.ok, message: result.message });
                if (result.ok) {
                  processed += 1;
                  done.add(txKey);
                } else {
                  failed += 1;
                }
              }
            } finally {
              endProcessingOverlay();
            }
            const fresh = await getStore();
            await setStore({ ...fresh, approved: fresh.approved.filter((s) => !done.has(s.txKey)) });
            sendResponse({ type: 'PROCESS_RESULT', ok: true, processed, failed, outcomes, aborted });
          })().catch((error: unknown) => sendResponse(errorResponse(error)));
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
          })().catch((error: unknown) => sendResponse(errorResponse(error)));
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
