// Options "Ignored" tab: list, restore, export and import dismissed suggestions.

import { normalizeDismissed, parseSuggestionKey, type DismissedEntry, type ParsedSuggestionKey } from '../spendee/review';

export const IGNORED_FILE_KIND = 'auto-spendee-ignored';

export interface IgnoredExport {
  kind: typeof IGNORED_FILE_KIND;
  version: 2;
  exportedAt: number;
  dismissed: DismissedEntry[];
}

export function buildIgnoredExport(dismissed: readonly DismissedEntry[], now: number): IgnoredExport {
  return { kind: IGNORED_FILE_KIND, version: 2, exportedAt: now, dismissed: [...dismissed] };
}

/** Accepts an export file (v1 keys or v2 entries) or a bare array; throws on anything else. */
export function parseIgnoredImport(data: unknown): DismissedEntry[] {
  const items = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && (data as { kind?: unknown }).kind === IGNORED_FILE_KIND
      ? (data as { dismissed?: unknown }).dismissed
      : undefined;
  if (!Array.isArray(items)) throw new Error('Not an Auto Spendee ignored-transactions file.');
  return normalizeDismissed(items);
}

/** Adds new keys; an existing entry gains the identity it was missing. */
export function mergeIgnored(
  current: readonly DismissedEntry[],
  incoming: readonly DismissedEntry[],
): { merged: DismissedEntry[]; added: number } {
  const byKey = new Map(incoming.map((e) => [e.key, e]));
  const merged = current.map((e) => {
    const other = byKey.get(e.key);
    return other ? { ...e, txId: e.txId ?? other.txId, txHash: e.txHash ?? other.txHash } : e;
  });
  const seen = new Set(current.map((e) => e.key));
  const fresh = [...byKey.values()].filter((e) => !seen.has(e.key));
  return { merged: [...merged, ...fresh], added: fresh.length };
}

interface Row {
  entry: DismissedEntry;
  parsed: ParsedSuggestionKey | null;
  wallet: string;
  time: number;
}

function toRows(entries: readonly DismissedEntry[], walletNames: ReadonlyMap<string, string>): Row[] {
  return entries
    .map((entry) => {
      const parsed = parseSuggestionKey(entry.key);
      const wallet = parsed ? (walletNames.get(parsed.walletId) ?? parsed.walletId.slice(0, 8)) : '?';
      const time = parsed ? Date.parse(parsed.date) || 0 : 0;
      return { entry, parsed, wallet, time };
    })
    .sort((a, b) => a.wallet.localeCompare(b.wallet) || b.time - a.time);
}

export interface IdentityStatus {
  label: string;
  tone: 'ok' | 'partial' | 'none';
  hint: string;
}

/** How precisely an ignored entry can be matched back to its transaction. */
export function identityStatus(e: DismissedEntry): IdentityStatus {
  if (e.txId && e.txHash) return { label: 'ID + hash', tone: 'ok', hint: `Spendee ID ${e.txId}\nHash ${e.txHash}` };
  if (e.txId) return { label: 'ID only', tone: 'partial', hint: `Spendee ID ${e.txId}\nThe hash is added when the transaction is shown on its wallet screen.` };
  if (e.txHash) return { label: 'Hash only', tone: 'partial', hint: `Hash ${e.txHash}\nSpendee did not expose the transaction ID; matched by date, amount and description.` };
  return {
    label: 'Not yet',
    tone: 'none',
    hint: 'Saved by an older version: matched by its position in the day until the transaction is shown on its wallet screen, which adds the ID and hash.',
  };
}

/** e.g. "Identity: 12 ID + hash · 3 not yet". */
export function identitySummary(entries: readonly DismissedEntry[]): string {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const { label } = identityStatus(e);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const names: [string, string][] = [['ID + hash', 'ID + hash'], ['ID only', 'ID only'], ['Hash only', 'hash only'], ['Not yet', 'not yet']];
  const parts = names.filter(([l]) => counts.has(l)).map(([l, name]) => `${counts.get(l)} ${name}`);
  const pending = counts.get('Not yet') ? ' — “not yet” entries get their ID and hash once shown on their wallet screen.' : '';
  return `Identity: ${parts.join(' · ')}${pending}`;
}

const TONE_STYLE: Record<IdentityStatus['tone'], string> = {
  ok: 'color:#0f9b7d;font-weight:600;',
  partial: 'color:#a16207;font-weight:600;',
  none: 'color:var(--muted);',
};

function describe(p: ParsedSuggestionKey): string {
  if (!p.value) return 'whole transaction';
  return p.kind === 'category' ? `→ ${p.value}` : `+ ${p.value}`;
}

export function renderIgnoredTable(
  entries: readonly DismissedEntry[],
  walletNames: ReadonlyMap<string, string>,
  escapeHtml: (s: string) => string,
): string {
  if (entries.length === 0) return '<p class="empty">No ignored transactions.</p>';
  const rows = toRows(entries, walletNames)
    .map(({ entry, parsed, wallet }) => {
      const { key } = entry;
      const restore = `<button class="secondary" data-restore="${escapeHtml(key)}">Restore</button>`;
      const status = identityStatus(entry);
      const identity = `<td class="nowrap" style="${TONE_STYLE[status.tone]}" title="${escapeHtml(status.hint)}">${escapeHtml(status.label)}</td>`;
      if (!parsed) {
        return `<tr><td>?</td><td colspan="4" class="muted" title="${escapeHtml(key)}">Unrecognised key: ${escapeHtml(key.slice(0, 80))}</td>${identity}<td>${restore}</td></tr>`;
      }
      const search = `${wallet} ${parsed.date} ${parsed.note} ${parsed.amount} ${parsed.value} ${status.label}`.toLowerCase();
      return `<tr data-search="${escapeHtml(search)}">
        <td>${escapeHtml(wallet)}</td>
        <td class="nowrap">${escapeHtml(parsed.date)}</td>
        <td title="${escapeHtml(parsed.note)}">${escapeHtml(parsed.note.slice(0, 60))}</td>
        <td class="nowrap" title="${escapeHtml(parsed.amount)}">${escapeHtml(parsed.amount)}</td>
        <td>${escapeHtml(describe(parsed))}</td>
        ${identity}
        <td>${restore}</td>
      </tr>`;
    })
    .join('');
  return `<p class="muted" style="margin:0 0 8px;">${escapeHtml(identitySummary(entries))}</p>
  <table class="ignored-table">
    <colgroup><col style="width:13%"><col style="width:13%"><col><col style="width:14%"><col style="width:15%"><col style="width:11%"><col style="width:92px"></colgroup>
    <thead><tr><th>Wallet</th><th>Date</th><th>Note</th><th>Amount</th><th>Ignored</th><th title="What the extension uses to recognise this transaction">Identity</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}
