// Persistent state in chrome.storage.local, accessible from every extension
// context (content script, popup, options page). Holds the learned catalog and
// the user's automation rules.

import { emptyCatalog, type Catalog } from './catalog';
import type { Rule } from './classify';

const STORE_KEY = 'autoSpendee';

export interface Store {
  catalog: Catalog;
  rules: Rule[];
}

function defaults(): Store {
  return { catalog: emptyCatalog(), rules: [] };
}

export async function getStore(): Promise<Store> {
  const data = await chrome.storage.local.get(STORE_KEY);
  const raw = (data[STORE_KEY] ?? {}) as Partial<Store>;
  return {
    catalog: raw.catalog ?? emptyCatalog(),
    rules: raw.rules ?? [],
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

export { defaults as defaultStore };
