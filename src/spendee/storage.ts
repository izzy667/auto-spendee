// Persistent state in chrome.storage.local, accessible from every extension
// context (content script, popup, options page). Holds the learned catalog and
// the user's automation rules.

import { emptyCatalog, type Catalog } from './catalog';
import type { Rule } from './classify';
import { emptyModel, type ClassifierModel } from './learn';
import type { Suggestion } from './review';

const STORE_KEY = 'autoSpendee';

export interface Store {
  catalog: Catalog;
  rules: Rule[];
  model: ClassifierModel;
  /** Suggestions the user approved — queued to apply to Spendee. */
  approved: Suggestion[];
  /** Suggestions the user declined — kept for the retraining view. */
  declined: Suggestion[];
  /** Suggestion keys the user dismissed — ignored (not shown, not retrained). */
  dismissed: string[];
}

function defaults(): Store {
  return { catalog: emptyCatalog(), rules: [], model: emptyModel(), approved: [], declined: [], dismissed: [] };
}

export async function getStore(): Promise<Store> {
  const data = await chrome.storage.local.get(STORE_KEY);
  const raw = (data[STORE_KEY] ?? {}) as Partial<Store>;
  return {
    catalog: raw.catalog ?? emptyCatalog(),
    rules: raw.rules ?? [],
    model: raw.model ?? emptyModel(),
    approved: raw.approved ?? [],
    declined: raw.declined ?? [],
    dismissed: raw.dismissed ?? [],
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

export { defaults as defaultStore };
