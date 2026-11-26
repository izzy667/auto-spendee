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
import { changeFromSuggestions, distinctTransactions, fingerprintOf, residualChange } from './spendee/review';
import { getRules, getStore, saveCatalog, saveModel, setStore } from './spendee/storage';
import { involvesTransfer } from './spendee/types';
import { haltedReason } from './spendee/format-guard';
import { assignToRows, dismissedRef, identifyRows, refsOf, type TxRef } from './spendee/tx-match';
import { isTxIgnored, reviewRows, staleApprovals } from './spendee/queue-state';
import { proposedCategoryValue, suggestFor } from './spendee/suggest';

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
              const rows = identifyRows(walletId, collectTransactionRows());
              // Dismissed transactions are never learned; earlier learning of them is withdrawn.
              const dismissed = assignToRows(store.dismissed, refsOf(rows), dismissedRef);
              const identities = rows.map((r, i) => ({ id: r.ref.id, excluded: dismissed.has(i) }));
              const txns = rows.map((r) => r.transaction);
              const { model, stats } = learnModel(txns, walletId, store.model, Date.now(), identities);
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
              const rows = identifyRows(walletId, collectTransactionRows());
              approvedCurrentView = assignToRows(store.approved, refsOf(rows), (s) => s).size;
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
            // Re-read the live transaction each time: applying a change re-renders
            // the list, so a snapshot taken once goes stale mid-batch.
            const currentTx = (ref: TxRef) => {
              const rows = identifyRows(walletId, collectTransactionRows());
              const [index] = assignToRows([ref], refsOf(rows), (r) => r).keys();
              return index === undefined ? undefined : rows[index].transaction;
            };
            const store = await getStore();
            const initial = identifyRows(walletId, collectTransactionRows());
            const ctx = { model: store.model, rules: store.rules, settings: store.settings, walletId };
            // Never apply what is no longer valid: approvals of ignored transactions and
            // auto-approvals the classifier no longer proposes are dropped instead.
            const stale = new Set<string>();
            const entries = reviewRows(store, refsOf(initial))
              .rows.map((review, i) => {
                const tx = initial[i].transaction;
                const proposed = isTxIgnored(review) ? undefined : proposedCategoryValue(tx, suggestFor(tx, ctx), store.settings);
                const drop = new Set(staleApprovals(review, proposed));
                drop.forEach((e) => stale.add(e.key));
                return review.approvedEntries.filter((e) => !drop.has(e));
              })
              .filter((group) => group.length > 0);
            const outcomes: ApplyOutcome[] = [];
            let processed = 0;
            let failed = 0;
            const done = new Set<string>();
            const total = entries.length;
            let aborted = false;
            beginProcessingOverlay(`Processing 0 of ${total}…`, { abortable: true });
            try {
              for (let i = 0; i < entries.length; i++) {
                if (isAbortRequested()) {
                  aborted = true;
                  break;
                }
                const suggestions = entries[i];
                const ref = suggestions[0];
                const markDone = () => suggestions.forEach((s) => done.add(s.key));
                setProcessingStatus(`Processing ${i + 1} of ${total}…`);
                const change = changeFromSuggestions(suggestions);
                const live = currentTx(ref);
                if (!change || !live) continue;
                // Target the row as rendered now; the stored fingerprint may be stale.
                const target = { ...change, fingerprint: fingerprintOf(live) };
                // Skip parts already applied so re-processing is idempotent.
                const residual = residualChange(target, live);
                if (!residual) {
                  processed += 1;
                  markDone();
                  continue;
                }
                if (!store.settings.transferCategorization && involvesTransfer(live, residual)) continue;
                let result = await applyChange(residual);
                // A "nothing changed / timed out" failure during a batch is often a
                // false negative: the edit did land but our in-editor detection
                // raced the re-render. Let the list settle and verify against it.
                if (!result.ok) {
                  await delay(500);
                  if (!residualChange(target, currentTx(ref))) {
                    result = { ok: true, message: 'Applied (verified on the list).' };
                  }
                }
                outcomes.push({ change: residual, ok: result.ok, message: result.message });
                if (result.ok) {
                  processed += 1;
                  markDone();
                } else {
                  failed += 1;
                }
              }
            } finally {
              endProcessingOverlay();
            }
            const fresh = await getStore();
            await setStore({ ...fresh, approved: fresh.approved.filter((s) => !done.has(s.key) && !stale.has(s.key)) });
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
