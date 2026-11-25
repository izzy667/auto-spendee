// Per-transaction learning registry: what each learned transaction contributed
// to the model, so re-learning skips it and a change replaces its old evidence.

/** One transaction's contribution: keyExact, category target, labels, amount. */
export interface Observation {
  e: string;
  c: string;
  l: string[];
  a: number | null;
}

export interface LearnedTx extends Observation {
  /** Content hash (date + amount + note), the fallback identity. */
  h: string;
  /** When this entry was last written. */
  t: number;
}

/** Entry key → entry. Keys are `i:<spendee uuid>` or, without React, `h:<content hash>`. */
export type WalletRegistry = Record<string, LearnedTx>;
/** walletId → that wallet's registry. */
export type LearnRegistry = Record<string, WalletRegistry>;

export const idKey = (id: string): string => `i:${id}`;
export const hashKey = (hash: string): string => `h:${hash}`;

export function sameObservation(a: Observation, b: Observation): boolean {
  if (a.e !== b.e || a.c !== b.c || a.a !== b.a || a.l.length !== b.l.length) return false;
  const labels = new Set(a.l);
  return b.l.every((l) => labels.has(l));
}

/** Mutable working copy of one wallet's registry with a content-hash index. */
export class RegistryView {
  readonly entries: WalletRegistry;
  private readonly byHash = new Map<string, Set<string>>();

  constructor(source: WalletRegistry | undefined) {
    this.entries = { ...(source ?? {}) };
    for (const [key, entry] of Object.entries(this.entries)) this.index(key, entry.h);
  }

  get size(): number {
    return Object.keys(this.entries).length;
  }

  /**
   * By uuid first; a uuid also adopts an entry learned by hash alone. Without a
   * uuid, any entry with the same content hash counts as this transaction.
   */
  find(id: string | undefined, hash: string): { key: string; entry: LearnedTx } | null {
    const candidates = id ? [idKey(id), hashKey(hash)] : [hashKey(hash), ...(this.byHash.get(hash) ?? [])];
    for (const key of candidates) {
      const entry = this.entries[key];
      if (entry) return { key, entry };
    }
    return null;
  }

  set(key: string, entry: LearnedTx): void {
    const previous = this.entries[key];
    if (previous) this.byHash.get(previous.h)?.delete(key);
    this.entries[key] = entry;
    this.index(key, entry.h);
  }

  delete(key: string): void {
    const previous = this.entries[key];
    if (!previous) return;
    this.byHash.get(previous.h)?.delete(key);
    delete this.entries[key];
  }

  private index(key: string, hash: string): void {
    const keys = this.byHash.get(hash) ?? new Set<string>();
    keys.add(key);
    this.byHash.set(hash, keys);
  }
}
