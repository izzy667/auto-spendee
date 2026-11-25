// Read-only extraction of the transaction list on a Spendee wallet page.
//
// Rows are located by first seeding from category icons (`img[src*="/categories/"]`),
// then reading the shared class signature of those row containers and querying
// every element with it. This also captures **transfer** rows, which render
// without a category icon and would otherwise be missed. Cells are classified by
// horizontal position; transfers are detected by their "Transfer" category and
// their "To <wallet>" destination.

import { AMOUNT_RE, DATE_HEADER_RE, baseLabelText, delay, directText, isVisible, normalize } from './dom';
import { assertNotHalted, assertSupportedDates } from './format-guard';
import { TRANSFER_CATEGORY_ID, type Transaction, type TxFingerprint } from './types';

/** A transaction paired with the DOM row element it was read from. */
export interface TransactionRow {
  element: HTMLElement;
  transaction: Transaction;
}

interface DateHeader {
  top: number;
  label: string;
}

interface Cell {
  x: number;
  width: number;
  text: string;
}

function collectDateHeaders(): DateHeader[] {
  const headers: DateHeader[] = [];
  for (const el of document.querySelectorAll('*')) {
    if (el.children.length === 0 && DATE_HEADER_RE.test(normalize(el.textContent)) && isVisible(el)) {
      headers.push({ top: el.getBoundingClientRect().top, label: normalize(el.textContent) });
    }
  }
  return headers.sort((a, b) => a.top - b.top);
}

/** Category-icon images that belong to the transaction list (not the sidebar, not the open editor's category picker). */
function collectCategoryIcons(): HTMLImageElement[] {
  return [...document.images].filter((img) => {
    const src = img.getAttribute('src') ?? '';
    const rect = img.getBoundingClientRect();
    return /\/categories\//.test(src) && rect.width > 0 && rect.left > 200 && !img.closest('form');
  });
}

/** Walk up from an element to the full-width row container. */
function rowContainerOf(el: Element | null): HTMLElement | null {
  let node = el as HTMLElement | null;
  while (node && node.getBoundingClientRect().width < 700) {
    node = node.parentElement;
  }
  return node;
}

/** Classes shared by every seed row container — the row-container signature. */
function rowSignature(seeds: HTMLElement[]): string[] {
  let shared: string[] | null = null;
  for (const seed of seeds) {
    const classes = new Set(seed.classList);
    shared = shared ? shared.filter((c) => classes.has(c)) : [...classes];
  }
  return (shared ?? []).filter(Boolean);
}

/** All transaction row containers on the page (including transfers, which lack an icon). */
function collectRowElements(): HTMLElement[] {
  const seeds = collectCategoryIcons()
    .map((icon) => rowContainerOf(icon))
    .filter((el): el is HTMLElement => !!el);
  const signature = rowSignature(seeds);
  if (signature.length === 0) return [...new Set(seeds)];

  const selector = '.' + signature.map((c) => CSS.escape(c)).join('.');
  const matched = [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 700 && isVisible(el);
  });
  // Keep only genuine transaction rows: they contain an amount and are either a
  // categorized row (has a category icon) or a transfer (first cell "Transfer").
  // This rejects date-group headers and summary tiles that may share the class
  // signature.
  const rows = matched.filter((el) => {
    const cells = cellsOf(el);
    if (!cells.some((c) => AMOUNT_RE.test(c.text))) return false;
    if (el.querySelector('img[src*="/categories/"]')) return true;
    return cells.find((c) => !AMOUNT_RE.test(c.text))?.text === 'Transfer';
  });
  // A row never contains another row; such a match is a list wrapper sharing the signature.
  return rows.filter((el) => !rows.some((other) => other !== el && el.contains(other)));
}

/**
 * Spendee lazily loads the transaction list on scroll (no pagination controls),
 * so only the first ~8 rows render initially. Scroll to the bottom repeatedly
 * until the row count stops growing, so a full extraction sees every row. Rows
 * are not virtualized — once loaded they stay in the DOM — so any subsequent
 * extraction (at any scroll position) captures them all. Restores scroll to top.
 */
export async function loadAllRows(
  options: { maxIterations?: number; settleRounds?: number; interval?: number } = {},
): Promise<number> {
  const { maxIterations = 80, settleRounds = 3, interval = 250 } = options;
  let lastCount = -1;
  let stable = 0;
  for (let i = 0; i < maxIterations && stable < settleRounds; i++) {
    const els = collectRowElements();
    if (els.length === lastCount) stable += 1;
    else {
      stable = 0;
      lastCount = els.length;
    }
    els[els.length - 1]?.scrollIntoView({ block: 'end' });
    window.scrollBy(0, 1500);
    await delay(interval);
  }
  window.scrollTo(0, 0);
  await delay(150);
  return lastCount;
}

/** "Cell" elements (those holding their own text) sorted left→right.
 *  Skips anything under our own injected overlay (`data-auto-spendee`) so the
 *  preview badges never leak into extraction. */
function cellsOf(row: Element): Cell[] {
  return [...row.querySelectorAll('*')]
    .filter((el) => !el.closest('[data-auto-spendee]') && directText(el).length > 0)
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left), width: Math.round(r.width), text: directText(el) };
    })
    .filter((c) => c.width > 0)
    .sort((a, b) => a.x - b.x);
}

/** Category id from an icon src, e.g. ".../categories/cat_41.svg" → "cat_41". */
function categoryIdOf(icon: Element | null): string {
  const src = icon?.getAttribute('src') ?? '';
  const tail = src.split('/categories/')[1] ?? '';
  return tail.split('?')[0].replace(/\.svg$/i, '');
}

function dateForTop(top: number, headers: DateHeader[]): string {
  let label = '';
  for (const h of headers) {
    if (h.top <= top + 4) label = h.label;
    else break;
  }
  return label;
}

/** Extract one transaction from its row element. */
function extractRow(row: HTMLElement, date: string, indexInGroup: number): Transaction {
  const cells = cellsOf(row);
  const amountCell = [...cells].reverse().find((c) => AMOUNT_RE.test(c.text));
  const nonAmount = cells.filter((c) => c !== amountCell && !AMOUNT_RE.test(c.text));
  const categoryName = nonAmount[0]?.text ?? '';
  const amount = amountCell?.text ?? '';
  const base = { date, note: '', amount, indexInGroup, categoryName } as const;

  // Transfer rows: "Transfer" category with a "To <wallet>" destination, no icon, no labels.
  if (categoryName === 'Transfer') {
    const rest = nonAmount.slice(1);
    const toIdx = rest.findIndex((c) => c.text === 'To' || /^To\s+/.test(c.text));
    let transferTo = '';
    if (toIdx >= 0) {
      transferTo = rest[toIdx].text === 'To' ? rest[toIdx + 1]?.text ?? '' : rest[toIdx].text.replace(/^To\s+/, '');
    }
    // Note is the longest remaining cell that is not the "To"/destination markers.
    const noteCandidates = rest.filter((_, i) => i !== toIdx && i !== toIdx + 1);
    const note = [...noteCandidates].sort((a, b) => b.text.length - a.text.length)[0]?.text ?? '';
    return { ...base, note, categoryId: TRANSFER_CATEGORY_ID, labels: [], transferTo };
  }

  // Normal rows: [category, note, …label chips].
  const icon = row.querySelector('img[src*="/categories/"]');
  const rest = nonAmount.slice(1);
  const noteCell = [...rest].sort((a, b) => b.text.length - a.text.length)[0];
  const note = noteCell?.text ?? '';
  const labels = rest
    .filter((c) => c !== noteCell)
    .map((c) => baseLabelText(c.text))
    .filter((t) => t.length > 0 && t !== '---');

  return { ...base, note, categoryId: categoryIdOf(icon), labels };
}

/**
 * Collect every transaction row currently rendered, paired with its DOM
 * element, in visual (top-to-bottom) order. Read-only.
 */
export function collectTransactionRows(): TransactionRow[] {
  assertNotHalted();
  const headers = collectDateHeaders();
  const seen = new Set<HTMLElement>();
  const rows = collectRowElements()
    .filter((row) => !seen.has(row) && seen.add(row))
    .map((row) => ({ row, top: row.getBoundingClientRect().top }))
    .sort((a, b) => a.top - b.top);

  const dates = rows.map(({ top }) => dateForTop(top, headers));
  assertSupportedDates(
    rows.map((r) => r.row),
    dates,
  );
  const groupCounts = new Map<string, number>();
  return rows.map(({ row }, i) => {
    const date = dates[i];
    const indexInGroup = groupCounts.get(date) ?? 0;
    groupCounts.set(date, indexInGroup + 1);
    return { element: row, transaction: extractRow(row, date, indexInGroup) };
  });
}

/** Extract all transactions currently rendered in the list, in visual order. Read-only. */
export function extractTransactions(): Transaction[] {
  return collectTransactionRows().map((r) => r.transaction);
}

/** Locate the DOM row element matching a fingerprint, or null if absent/ambiguous. */
export function findTransactionRow(fp: TxFingerprint): HTMLElement | null {
  const matches = collectTransactionRows().filter(
    (r) => r.transaction.date === fp.date && r.transaction.amount === fp.amount && r.transaction.note === fp.note,
  );
  if (matches.length === 1) return matches[0].element;
  return matches.find((r) => r.transaction.indexInGroup === fp.indexInGroup)?.element ?? null;
}
