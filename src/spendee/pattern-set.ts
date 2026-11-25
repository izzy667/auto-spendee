// Mutable view over one wallet's patterns in a (cloned) pattern list: add or
// withdraw single observations. Call `compact` to drop patterns that reach zero.

import { merchantKeyFromExact } from './features';
import type { Pattern } from './learn';

export class WalletPatternSet {
  private readonly index = new Map<string, Pattern>();

  constructor(
    private readonly walletId: string,
    private readonly list: Pattern[],
    private readonly maxAmounts: number,
  ) {
    for (const p of list) if (p.walletId === walletId) this.index.set(this.id(p.keyExact, p.target), p);
  }

  add(keyExact: string, target: string, amount: number | null): void {
    const id = this.id(keyExact, target);
    let pattern = this.index.get(id);
    if (!pattern) {
      pattern = { walletId: this.walletId, keyExact, keyMerchant: merchantKeyFromExact(keyExact), target, count: 0, amounts: [] };
      this.index.set(id, pattern);
      this.list.push(pattern);
    }
    pattern.count += 1;
    if (amount !== null && pattern.amounts.length < this.maxAmounts) pattern.amounts.push(amount);
  }

  /** No-op when the pattern no longer exists (e.g. deleted by the user). */
  remove(keyExact: string, target: string, amount: number | null): void {
    const pattern = this.index.get(this.id(keyExact, target));
    if (!pattern) return;
    pattern.count = Math.max(0, pattern.count - 1);
    const at = amount === null ? -1 : pattern.amounts.indexOf(amount);
    if (at >= 0) pattern.amounts.splice(at, 1);
  }

  /** Number of this wallet's patterns with a positive count. */
  get size(): number {
    let n = 0;
    for (const p of this.index.values()) if (p.count > 0) n += 1;
    return n;
  }

  private id(keyExact: string, target: string): string {
    return `${keyExact}␟${target}`;
  }
}

export const compact = (list: Pattern[]): Pattern[] => list.filter((p) => p.count > 0);
