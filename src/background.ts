// Service worker (Manifest V3 background).
// Skeleton: logs lifecycle events and acknowledges messages from other scripts.
// Real orchestration (reading transactions, applying categories/labels) will be
// added during implementation.

chrome.runtime.onInstalled.addListener((details) => {
  console.log('[Auto Spendee] Extension installed:', details.reason);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log('[Auto Spendee] Background received message:', message, 'from', sender.tab?.url);
  sendResponse({ ok: true });
  // Return true to keep the message channel open for future async responses.
  return true;
});
