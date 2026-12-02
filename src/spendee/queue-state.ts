// Per-row review state derived from the approved / declined / ignored queues,
// and the queue edits behind the overlay's approve, decline and dismiss buttons.

import { keySuffix, suggestionSuffix, upsertSuggestion, type DismissedEntry, type Suggestion, type SuggestionKind } from './review';
import { assignToRows, dismissedRef, identityUpdates, type RowRef } from './tx-match';

export type ReviewState = 'pending' | 'approved' | 'declined' | 'dismissed';
export type ReviewAction = 'approve' | 'decline' | 'dismiss';

export interface Queues {
  approved: Suggestion[];
  declined: Suggestion[];
  dismissed: DismissedEntry[];
  /** Category suggestions the user toggled by hand; auto-approve never re-adds them. */
  autoOptOut: DismissedEntry[];
}

/** Suggestion suffixes (kind ␟ value) each queue holds for one row, plus the queued entries. */
export interface RowReview {
  ref: RowRef;
  approved: Set<string>;
  declined: Set<string>;
  dismissed: Set<string>;
  autoOptOut: Set<string>;
  approvedEntries: Suggestion[];
  declinedEntries: Suggestion[];
}

/** Entries whose stored identity should be refreshed, by entry key. */
export interface IdentityPatch {
  approved: Map<string, Suggestion>;
  declined: Map<string, Suggestion>;
  dismissed: Map<string, DismissedEntry>;
}

const self = (s: Suggestion) => s;

function assign(q: Queues, refs: readonly RowRef[]) {
  return {
    approved: assignToRows(q.approved, refs, self),
    declined: assignToRows(q.declined, refs, self),
    dismissed: assignToRows(q.dismissed, refs, dismissedRef),
    autoOptOut: assignToRows(q.autoOptOut, refs, dismissedRef),
  };
}

const suffixes = (entries: readonly { key: string }[] | undefined) => new Set((entries ?? []).map((e) => keySuffix(e.key)));
const byKey = <T extends { key: string }>(updates: Map<T, T>) => new Map([...updates].map(([from, to]) => [from.key, to]));

export function reviewRows(q: Queues, refs: readonly RowRef[]): { rows: RowReview[]; patch: IdentityPatch } {
  const a = assign(q, refs);
  const rows = refs.map((ref, i) => ({
    ref,
    approved: suffixes(a.approved.get(i)),
    declined: suffixes(a.declined.get(i)),
    dismissed: suffixes(a.dismissed.get(i)),
    autoOptOut: suffixes(a.autoOptOut.get(i)),
    approvedEntries: a.approved.get(i) ?? [],
    declinedEntries: a.declined.get(i) ?? [],
  }));
  const patch = {
    approved: byKey(identityUpdates(a.approved, refs)),
    declined: byKey(identityUpdates(a.declined, refs)),
    dismissed: byKey(identityUpdates(a.dismissed, refs)),
  };
  return { rows, patch };
}

export function patchSize(p: IdentityPatch): number {
  return p.approved.size + p.declined.size + p.dismissed.size;
}

export function applyIdentityPatch(q: Queues, p: IdentityPatch): Queues {
  return {
    ...q,
    approved: q.approved.map((e) => p.approved.get(e.key) ?? e),
    declined: q.declined.map((e) => p.declined.get(e.key) ?? e),
    dismissed: q.dismissed.map((e) => p.dismissed.get(e.key) ?? e),
  };
}

export function stateOf(row: RowReview, kind: SuggestionKind, value: string): ReviewState {
  const suffix = suggestionSuffix(kind, value);
  if (row.approved.has(suffix)) return 'approved';
  if (row.declined.has(suffix)) return 'declined';
  if (row.dismissed.has(suffix)) return 'dismissed';
  return 'pending';
}

/** The whole transaction is ignored (dismissed with an empty value). */
export function isTxIgnored(row: RowReview): boolean {
  return row.dismissed.has(suggestionSuffix('category', ''));
}

/** Approved entries first, then declined. */
function queuedOf(row: RowReview): Suggestion[] {
  return [...row.approvedEntries, ...row.declinedEntries];
}

/** The queued category entry to display: the one for `proposed` if queued, else any other queued one. */
export function queuedCategory(row: RowReview, proposed: string | undefined): Suggestion | undefined {
  const categories = queuedOf(row).filter((e) => e.kind === 'category');
  return categories.find((e) => e.value === proposed) ?? categories[0];
}

/** Queued label entries the current proposal no longer contains. */
export function queuedExtraLabels(row: RowReview, proposed: readonly string[]): Suggestion[] {
  const seen = new Set<string>();
  return queuedOf(row).filter((e) => e.kind === 'label' && !proposed.includes(e.value) && !seen.has(e.value) && seen.add(e.value));
}

/**
 * Approved entries of a row that should be dropped: all of them when the whole
 * transaction is ignored, else auto-approved categories the classifier no longer proposes.
 */
export function staleApprovals(row: RowReview, proposed: string | undefined): Suggestion[] {
  if (isTxIgnored(row)) return row.approvedEntries;
  return row.approvedEntries.filter((e) => e.auto && e.kind === 'category' && e.value !== proposed);
}

/** Changes whenever the row's identity or any of its review states changes. */
export function reviewSignature(row: RowReview): string {
  const list = (s: Set<string>) => [...s].sort().join(',');
  return [row.ref.txKey, row.ref.id ?? '', list(row.approved), list(row.declined), list(row.dismissed)].join('|');
}

/** Toggle `suggestion` on the row at `index`: drop every stored copy for that row
 *  (under any txKey), then add the action unless it was already the current state. */
export function toggleReview(q: Queues, refs: readonly RowRef[], index: number, suggestion: Suggestion, action: ReviewAction): Queues {
  const suffix = keySuffix(suggestion.key);
  const a = assign(q, refs);
  const mine = <T extends { key: string }>(m: Map<number, T[]>) =>
    new Set((m.get(index) ?? []).filter((e) => keySuffix(e.key) === suffix));
  const ap = mine(a.approved);
  const de = mine(a.declined);
  const di = mine(a.dismissed);
  const current: ReviewState = ap.size ? 'approved' : de.size ? 'declined' : di.size ? 'dismissed' : 'pending';

  let approved = q.approved.filter((e) => !ap.has(e) && e.key !== suggestion.key);
  let declined = q.declined.filter((e) => !de.has(e) && e.key !== suggestion.key);
  let dismissed = q.dismissed.filter((e) => !di.has(e) && e.key !== suggestion.key);
  if (action === 'approve' && current !== 'approved') approved = upsertSuggestion(approved, suggestion);
  else if (action === 'decline' && current !== 'declined') declined = upsertSuggestion(declined, suggestion);
  else if (action === 'dismiss' && current !== 'dismissed') dismissed = [...dismissed, entryOf(suggestion)];

  const optedOut = mine(a.autoOptOut).size > 0;
  const autoOptOut = suggestion.kind === 'category' && suggestion.value && !optedOut ? [...q.autoOptOut, entryOf(suggestion)] : q.autoOptOut;
  return { approved, declined, dismissed, autoOptOut };
}

/** False once the user has toggled this category suggestion on the row by hand. */
export function autoApproveAllowed(row: RowReview, value: string): boolean {
  return !row.autoOptOut.has(suggestionSuffix('category', value));
}

function entryOf({ key, txId, txHash }: Suggestion): DismissedEntry {
  return { key, ...(txId && { txId }), ...(txHash && { txHash }) };
}
