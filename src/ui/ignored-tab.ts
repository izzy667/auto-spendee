// Options "Ignored" tab: list, restore, export and import dismissed suggestion keys.

import { isSuggestionKey, parseSuggestionKey, type ParsedSuggestionKey } from '../spendee/review';

export const IGNORED_FILE_KIND = 'auto-spendee-ignored';

export interface IgnoredExport {
  kind: typeof IGNORED_FILE_KIND;
  version: 1;
  exportedAt: number;
  dismissed: string[];
}

export function buildIgnoredExport(dismissed: readonly string[], now: number): IgnoredExport {
  return { kind: IGNORED_FILE_KIND, version: 1, exportedAt: now, dismissed: [...dismissed] };
}

/** Accepts an export file object (or a bare array of keys); throws on anything else. */
export function parseIgnoredImport(data: unknown): string[] {
  const keys = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && (data as { kind?: unknown }).kind === IGNORED_FILE_KIND
      ? (data as { dismissed?: unknown }).dismissed
      : undefined;
  if (!Array.isArray(keys)) throw new Error('Not an Auto Spendee ignored-transactions file.');
  return keys.filter(isSuggestionKey);
}

export function mergeIgnored(current: readonly string[], incoming: readonly string[]): { merged: string[]; added: number } {
  const seen = new Set(current);
  const fresh = [...new Set(incoming)].filter((k) => !seen.has(k));
  return { merged: [...current, ...fresh], added: fresh.length };
}

interface Row {
  key: string;
  parsed: ParsedSuggestionKey | null;
  wallet: string;
  time: number;
}

function toRows(keys: readonly string[], walletNames: ReadonlyMap<string, string>): Row[] {
  return keys
    .map((key) => {
      const parsed = parseSuggestionKey(key);
      const wallet = parsed ? (walletNames.get(parsed.walletId) ?? parsed.walletId.slice(0, 8)) : '?';
      const time = parsed ? Date.parse(parsed.date) || 0 : 0;
      return { key, parsed, wallet, time };
    })
    .sort((a, b) => a.wallet.localeCompare(b.wallet) || b.time - a.time);
}

function describe(p: ParsedSuggestionKey): string {
  if (!p.value) return 'whole transaction';
  return p.kind === 'category' ? `→ ${p.value}` : `+ ${p.value}`;
}

export function renderIgnoredTable(
  keys: readonly string[],
  walletNames: ReadonlyMap<string, string>,
  escapeHtml: (s: string) => string,
): string {
  if (keys.length === 0) return '<p class="empty">No ignored transactions.</p>';
  const rows = toRows(keys, walletNames)
    .map(({ key, parsed, wallet }) => {
      const restore = `<button class="secondary" data-restore="${escapeHtml(key)}">Restore</button>`;
      if (!parsed) {
        return `<tr><td>?</td><td colspan="4" class="muted" title="${escapeHtml(key)}">Unrecognised key: ${escapeHtml(key.slice(0, 80))}</td><td>${restore}</td></tr>`;
      }
      return `<tr data-search="${escapeHtml(`${wallet} ${parsed.date} ${parsed.note} ${parsed.amount} ${parsed.value}`.toLowerCase())}">
        <td>${escapeHtml(wallet)}</td>
        <td style="white-space:nowrap">${escapeHtml(parsed.date)}</td>
        <td title="${escapeHtml(parsed.note)}">${escapeHtml(parsed.note.slice(0, 60))}</td>
        <td style="white-space:nowrap">${escapeHtml(parsed.amount)}</td>
        <td>${escapeHtml(describe(parsed))}</td>
        <td>${restore}</td>
      </tr>`;
    })
    .join('');
  return `<table>
    <thead><tr><th>Wallet</th><th>Date</th><th>Note</th><th>Amount</th><th>Ignored</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}
