// Popup UI logic.
// Skeleton: shows a ready status and forwards a run request to the active
// Spendee tab's content script.

const statusEl = document.getElementById('status');
const runButton = document.getElementById('run') as HTMLButtonElement | null;

if (statusEl) {
  statusEl.textContent = 'Ready';
}

runButton?.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    return;
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'run-auto-categorize' });
    console.log('[Auto Spendee] Content script responded:', response);
  } catch (error) {
    // Thrown when no content script is present (e.g. not on a Spendee page).
    console.warn('[Auto Spendee] Could not reach the content script:', error);
    if (statusEl) {
      statusEl.textContent = 'Open Spendee first';
    }
  }
});
