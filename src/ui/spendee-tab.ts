// Helpers for extension UI pages (popup, options) to talk to the content script
// running on a Spendee tab.

import type { ContentResponse, PopupRequest } from '../spendee/messages';

/** Find an open Spendee tab (preferring the active one), or null. */
export async function findSpendeeTab(): Promise<chrome.tabs.Tab | null> {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.url?.startsWith('https://app.spendee.com/')) return active;
  const [any] = await chrome.tabs.query({ url: 'https://app.spendee.com/*' });
  return any ?? null;
}

/** Send a request to the content script on a Spendee tab. Throws if none is open. */
export async function sendToSpendee(request: PopupRequest): Promise<ContentResponse> {
  const tab = await findSpendeeTab();
  if (!tab?.id) {
    throw new Error('No open Spendee tab (app.spendee.com). Open the dashboard and try again.');
  }
  return (await chrome.tabs.sendMessage(tab.id, request)) as ContentResponse;
}
