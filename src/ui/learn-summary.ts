// Plain-language summary of a "Learn transactions" run for the popup.

import type { LearnStats } from '../spendee/learn';

export interface LearnSummary {
  tone: 'success' | 'neutral';
  title: string;
  details: string[];
  warning?: string;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function summarizeLearn(s: LearnStats): LearnSummary {
  const updates = s.added + s.changed + s.removed;
  const warning = s.legacy
    ? 'This wallet was learned by an older version, so these transactions were counted twice. For the most accurate suggestions, delete what was learned for this wallet in Settings → Model (your Spendee data is not affected), then learn it again.'
    : undefined;

  const deferred = s.deferred
    ? [`${plural(s.deferred, 'transaction waits', 'transactions wait')} for “Process approved” and will be learned after it.`]
    : [];

  if (s.transactions === 0 && s.removed === 0) {
    return {
      tone: 'neutral',
      title: 'Nothing to learn here',
      details: s.deferred ? deferred : ['Only uncategorized or ignored transactions are visible. Pick another date range and try again.'],
      warning,
    };
  }
  if (updates === 0) {
    return {
      tone: 'neutral',
      title: 'Already up to date',
      details: [`All ${plural(s.transactions, 'transaction', 'transactions')} on this screen were learned before.`, ...deferred],
      warning,
    };
  }

  const title =
    s.changed === 0 && s.removed === 0 ? `Learned ${plural(s.added, 'new transaction', 'new transactions')}` : 'Suggestions updated';
  const parts: string[] = [];
  if (s.added && title === 'Suggestions updated') parts.push(`${s.added} new`);
  if (s.changed) parts.push(`${s.changed} updated after edits in Spendee`);
  if (s.removed) parts.push(`${s.removed} forgotten (now uncategorized or ignored)`);
  if (s.unchanged) parts.push(`${s.unchanged} already known`);

  const details = [...(parts.length ? [parts.join(' · ')] : []), ...deferred];
  const approximate = s.transactions - s.withId;
  if (approximate > 0) {
    details.push(
      `${plural(approximate, 'transaction was', 'transactions were')} matched by date, amount and description, as Spendee didn't expose ${approximate === 1 ? 'its' : 'their'} ID.`,
    );
  }
  return { tone: 'success', title, details, warning };
}
