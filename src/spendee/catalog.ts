// The catalog is the extension's learned knowledge of the Spendee account:
// which categories, labels and wallets exist. It is built by *observation* —
// every transaction scan merges the categories/labels it sees, and the wallet
// list is read from the sidebar. This is robust (no fragile dropdown scraping)
// and grows as the user works; a category/label enters the catalog the moment
// it appears on any transaction.

import { normalize } from './dom';
import { parseAmount } from './features';
import type { Transaction } from './types';

/** Whether a category holds expenses or income — inferred from the sign of the
 *  amounts it was observed with (Spendee splits categories into these two types). */
export type CategoryKind = 'income' | 'expense';

export interface CategoryInfo {
  /** Category id from the icon src, e.g. "cat_41". */
  id: string;
  name: string;
  /** Expense/income type, learned from observed amounts (undefined until seen). */
  kind?: CategoryKind;
}

export interface LabelInfo {
  name: string;
}

export interface WalletInfo {
  /** Wallet uuid from its /wallet/<uuid> link. */
  id: string;
  name: string;
}

export interface Catalog {
  categories: CategoryInfo[];
  labels: LabelInfo[];
  wallets: WalletInfo[];
  /** Epoch ms of the last update, 0 if never. */
  updatedAt: number;
}

export interface CatalogAdditions {
  categories: CategoryInfo[];
  labels: LabelInfo[];
  wallets: WalletInfo[];
}

export function emptyCatalog(): Catalog {
  return { categories: [], labels: [], wallets: [], updatedAt: 0 };
}

export function isEmptyAdditions(a: CatalogAdditions): boolean {
  return a.categories.length === 0 && a.labels.length === 0 && a.wallets.length === 0;
}

/**
 * Merge observed transactions and wallets into a catalog. Pure/immutable:
 * returns a new catalog and the set of newly-learned entries.
 */
export function mergeCatalog(
  base: Catalog,
  input: { transactions?: Transaction[]; wallets?: WalletInfo[]; at: number },
): { catalog: Catalog; added: CatalogAdditions } {
  const categories = [...base.categories];
  const labels = [...base.labels];
  const wallets = [...base.wallets];
  const added: CatalogAdditions = { categories: [], labels: [], wallets: [] };

  const catById = new Map(categories.map((c) => [c.id, c] as const));
  for (const tx of input.transactions ?? []) {
    const id = normalize(tx.categoryId);
    const name = normalize(tx.categoryName);
    if (!id) continue;
    const amount = parseAmount(tx.amount);
    const kind: CategoryKind | undefined = amount > 0 ? 'income' : amount < 0 ? 'expense' : undefined;
    const existing = catById.get(id);
    if (!existing) {
      const info: CategoryInfo = { id, name, ...(kind ? { kind } : {}) };
      catById.set(id, info);
      categories.push(info);
      added.categories.push(info);
    } else {
      // Rename in place and/or fill in the kind the first time we can determine it.
      const nextName = name && existing.name !== name ? name : existing.name;
      const nextKind = existing.kind ?? kind;
      if (nextName !== existing.name || nextKind !== existing.kind) {
        const idx = categories.indexOf(existing);
        const info: CategoryInfo = { id, name: nextName, ...(nextKind ? { kind: nextKind } : {}) };
        categories[idx] = info;
        catById.set(id, info);
      }
    }
  }

  const labelNames = new Set(labels.map((l) => l.name));
  for (const tx of input.transactions ?? []) {
    for (const raw of tx.labels) {
      const name = normalize(raw);
      if (name && !labelNames.has(name)) {
        labelNames.add(name);
        const info = { name };
        labels.push(info);
        added.labels.push(info);
      }
    }
  }

  const walletById = new Map(wallets.map((w) => [w.id, w] as const));
  for (const w of input.wallets ?? []) {
    const id = normalize(w.id);
    const name = normalize(w.name);
    if (!id) continue;
    const existing = walletById.get(id);
    if (!existing) {
      const info = { id, name };
      walletById.set(id, info);
      wallets.push(info);
      added.wallets.push(info);
    } else if (name && existing.name !== name) {
      const idx = wallets.indexOf(existing);
      wallets[idx] = { id, name };
      walletById.set(id, wallets[idx]);
    }
  }

  const sortByName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);
  return {
    catalog: {
      categories: [...categories].sort(sortByName),
      labels: [...labels].sort(sortByName),
      wallets: [...wallets].sort(sortByName),
      updatedAt: input.at,
    },
    added,
  };
}

/**
 * Read the wallet list from the Spendee sidebar. A wallet card links to exactly
 * `/wallet/<uuid>` (nav links like Transactions/Overview have a suffix and are
 * excluded). Runs in the content script.
 */
export function scanWallets(): WalletInfo[] {
  const byId = new Map<string, WalletInfo>();
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') ?? '';
    const match = href.match(/^\/wallet\/([0-9a-f-]{36})$/);
    if (!match) continue;
    const id = match[1];
    const name = normalize(anchor.textContent).replace(/(Account|Cash)[\s\S]*/, '').trim();
    if (!byId.has(id)) byId.set(id, { id, name });
  }
  return [...byId.values()];
}
