// Read-only extraction of the transaction list on a Spendee wallet page.
// Validated live against app.spendee.com: rows are anchored on the category
// icon (`img[src*="/categories/"]`), grouped by the nearest date header above
// them, and their cells are classified by horizontal position.

import { AMOUNT_RE, DATE_HEADER_RE, baseLabelText, directText, isVisible, normalize } from './dom';
import type { Transaction, TxFingerprint } from './types';

/** A transaction paired with the DOM row element it was read from. */
export interface TransactionRow {
  element: HTMLElement;
  transaction: Transaction;
}

interface DateHeader {
  top: number;
  label: string;
}

/** Collect date-group headers with their vertical position. */
function collectDateHeaders(): DateHeader[] {
  const headers: DateHeader[] = [];
  for (const el of document.querySelectorAll('*')) {
    if (el.children.length === 0 && DATE_HEADER_RE.test(normalize(el.textContent)) && isVisible(el)) {
      headers.push({ top: el.getBoundingClientRect().top, label: normalize(el.textContent) });
    }
  }
  return headers.sort((a, b) => a.top - b.top);
}

/** Category-icon images that belong to the transaction list (not the sidebar). */
function collectCategoryIcons(): HTMLImageElement[] {
  return [...document.images].filter((img) => {
    const src = img.getAttribute('src') ?? '';
    const rect = img.getBoundingClientRect();
    // left > 200 excludes the off-canvas wallet sidebar rendered to the left.
    return /\/categories\//.test(src) && rect.width > 0 && rect.left > 200;
  });
}

/** Walk up from an icon to the full-width row container. */
function rowContainerOf(icon: Element): HTMLElement | null {
  let el: HTMLElement | null = icon as HTMLElement;
  while (el && el.getBoundingClientRect().width < 700) {
    el = el.parentElement;
  }
  return el;
}

/** Extract "cell" elements (those holding their own text) sorted left→right. */
function cellsOf(row: Element): { x: number; width: number; text: string }[] {
  return [...row.querySelectorAll('*')]
    .filter((el) => directText(el).length > 0)
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left), width: Math.round(r.width), text: directText(el) };
    })
    .filter((c) => c.width > 0)
    .sort((a, b) => a.x - b.x);
}

/** Category id from an icon src, e.g. ".../categories/cat_41.svg" → "cat_41". */
function categoryIdOf(icon: Element): string {
  const src = icon.getAttribute('src') ?? '';
  const tail = src.split('/categories/')[1] ?? '';
  return tail.split('?')[0].replace(/\.svg$/i, '');
}

/** Nearest date-group label at or above a given vertical position. */
function dateForTop(top: number, headers: DateHeader[]): string {
  let label = '';
  for (const h of headers) {
    if (h.top <= top + 4) label = h.label;
    else break;
  }
  return label;
}

/**
 * Collect every transaction row currently rendered, paired with its DOM
 * element, in visual (top-to-bottom) order. Read-only.
 */
export function collectTransactionRows(): TransactionRow[] {
  const headers = collectDateHeaders();
  const seen = new Set<HTMLElement>();
  const rows: { row: HTMLElement; icon: Element; top: number }[] = [];

  for (const icon of collectCategoryIcons()) {
    const row = rowContainerOf(icon);
    if (!row || seen.has(row)) continue;
    seen.add(row);
    rows.push({ row, icon, top: row.getBoundingClientRect().top });
  }
  rows.sort((a, b) => a.top - b.top);

  const groupCounts = new Map<string, number>();
  const result: TransactionRow[] = [];

  for (const { row, icon, top } of rows) {
    const cells = cellsOf(row);
    const amountCell = [...cells].reverse().find((c) => AMOUNT_RE.test(c.text));
    const nonAmount = cells.filter((c) => c !== amountCell && !AMOUNT_RE.test(c.text));
    // Layout per row: [category name, note, …label chips]. Category is the
    // left-most non-amount cell; the note is the longest remaining cell; any
    // other remaining cells are label chips rendered below the note.
    const categoryName = nonAmount[0]?.text ?? '';
    const rest = nonAmount.slice(1);
    const noteCell = [...rest].sort((a, b) => b.text.length - a.text.length)[0];
    const note = noteCell?.text ?? '';
    const labels = rest
      .filter((c) => c !== noteCell)
      .map((c) => baseLabelText(c.text))
      .filter((t) => t.length > 0 && t !== '---');

    const date = dateForTop(top, headers);
    const indexInGroup = groupCounts.get(date) ?? 0;
    groupCounts.set(date, indexInGroup + 1);

    result.push({
      element: row,
      transaction: {
        date,
        note,
        amount: amountCell?.text ?? '',
        indexInGroup,
        categoryId: categoryIdOf(icon),
        categoryName,
        labels,
      },
    });
  }

  return result;
}

/**
 * Extract all transactions currently rendered in the list, in visual order.
 * Read-only: this never mutates the page.
 */
export function extractTransactions(): Transaction[] {
  return collectTransactionRows().map((r) => r.transaction);
}

/** Locate the DOM row element matching a fingerprint, or null if absent/ambiguous. */
export function findTransactionRow(fp: TxFingerprint): HTMLElement | null {
  const matches = collectTransactionRows().filter(
    (r) =>
      r.transaction.date === fp.date &&
      r.transaction.amount === fp.amount &&
      r.transaction.note === fp.note,
  );
  if (matches.length === 1) return matches[0].element;
  // Disambiguate identical rows by their index within the date group.
  return matches.find((r) => r.transaction.indexInGroup === fp.indexInGroup)?.element ?? null;
}
