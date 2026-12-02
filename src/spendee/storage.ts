// Persistent state in chrome.storage.local, accessible from every extension
// context (content script, popup, options page). Holds the learned catalog and
// the user's automation rules.

import { emptyCatalog, type Catalog } from './catalog';
import type { Rule } from './classify';
import { emptyModel, type ClassifierModel } from './learn';
import { normalizeDismissed, type DismissedEntry, type Suggestion } from './review';
import { normalizeSettings, type Settings } from './settings';

const STORE_KEY = 'autoSpendee';

export interface Store {
  catalog: Catalog;
  rules: Rule[];
  model: ClassifierModel;
  /** User-configurable behaviour (Configuration tab). */
  settings: Settings;
  /** Suggestions the user approved — queued to apply to Spendee. */
  approved: Suggestion[];
  /** Suggestions the user declined — kept for the retraining view. */
  declined: Suggestion[];
  /** Suggestions the user dismissed — ignored (not shown, not retrained). */
  dismissed: DismissedEntry[];
  /** Category suggestions the user toggled by hand; auto-approve leaves them alone. */
  autoOptOut: DismissedEntry[];
}

function defaults(): Store {
  return {
    catalog: emptyCatalog(),
    rules: [],
    model: emptyModel(),
    settings: normalizeSettings(undefined),
    approved: [],
    declined: [],
    dismissed: [],
    autoOptOut: [],
  };
}

export async function getStore(): Promise<Store> {
  const data = await chrome.storage.local.get(STORE_KEY);
  const raw = (data[STORE_KEY] ?? {}) as Partial<Store>;
  return {
    catalog: raw.catalog ?? emptyCatalog(),
    rules: raw.rules ?? [],
    model: raw.model ?? emptyModel(),
    settings: normalizeSettings(raw.settings),
    approved: raw.approved ?? [],
    declined: raw.declined ?? [],
    dismissed: normalizeDismissed(raw.dismissed),
    autoOptOut: normalizeDismissed(raw.autoOptOut),
  };
}

export async function setStore(store: Store): Promise<void> {
  await chrome.storage.local.set({ [STORE_KEY]: store });
}

export async function getCatalog(): Promise<Catalog> {
  return (await getStore()).catalog;
}

export async function saveCatalog(catalog: Catalog): Promise<void> {
  const store = await getStore();
  await setStore({ ...store, catalog });
}

export async function getRules(): Promise<Rule[]> {
  return (await getStore()).rules;
}

export async function saveRules(rules: Rule[]): Promise<void> {
  const store = await getStore();
  await setStore({ ...store, rules });
}

export async function getModel(): Promise<ClassifierModel> {
  return (await getStore()).model;
}

export async function saveModel(model: ClassifierModel): Promise<void> {
  const store = await getStore();
  await setStore({ ...store, model });
}

export async function getSettings(): Promise<Settings> {
  return (await getStore()).settings;
}

export async function saveSettings(settings: Settings): Promise<void> {
  const store = await getStore();
  await setStore({ ...store, settings });
}

export async function saveApproved(approved: Suggestion[]): Promise<void> {
  const store = await getStore();
  await setStore({ ...store, approved });
}

export async function saveDeclined(declined: Suggestion[]): Promise<void> {
  const store = await getStore();
  await setStore({ ...store, declined });
}

/**
 * Empty the approved queue. This is the transient "ready to process" list, so
 * clearing it only discards pending approvals — the declined (retraining) data
 * and dismissed keys are kept. Used to recover from stale/orphaned entries.
 */
export async function clearApproved(): Promise<void> {
  const store = await getStore();
  await setStore({ ...store, approved: [] });
}

/**
 * Delete everything the extension has stored in this browser: the learned model,
 * catalog, automation rules, and the approve/decline/dismiss queues. Irreversible.
 * Does not touch the Spendee account.
 */
export async function clearAllData(): Promise<void> {
  await chrome.storage.local.remove(STORE_KEY);
}

export { defaults as defaultStore };
