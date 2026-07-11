// Content script injected into the Spendee web dashboard.
// Skeleton: confirms injection, listens for popup-triggered actions, and pings
// the background service worker. DOM automation will be added during
// implementation.

console.log('[Auto Spendee] Content script loaded on', location.href);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'run-auto-categorize') {
    console.log('[Auto Spendee] run-auto-categorize requested — implementation pending.');
    sendResponse({ ok: true, handled: true });
  }
  return true;
});

void chrome.runtime.sendMessage({ type: 'content-ready', url: location.href });
