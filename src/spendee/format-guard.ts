// Fail-fast guard: when Spendee renders something the extractor does not
// understand (e.g. a new date format), stop all automation and say so on the page.

import { AMOUNT_RE, DATE_HEADER_RE, directText, normalize } from './dom';
import { dateLabelToUnix } from './tx-identity';

const MARK = 'data-auto-spendee';

export class UnsupportedFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedFormatError';
  }
}

let haltReason: string | null = null;

export function haltedReason(): string | null {
  return haltReason;
}

/** Stop the extension until the page is reloaded and show why. */
export function halt(reason: string): never {
  if (!haltReason) {
    haltReason = reason;
    showFatalBanner(reason);
  }
  throw new UnsupportedFormatError(reason);
}

export function assertNotHalted(): void {
  if (haltReason) throw new UnsupportedFormatError(haltReason);
}

function leafTexts(el: Element): string[] {
  return [...el.querySelectorAll('*')]
    .filter((e) => !e.closest(`[${MARK}]`) && directText(e).length > 0)
    .map((e) => directText(e));
}

/** A date-group header: label + day total, nothing else. Format-agnostic on purpose. */
function headerLabelOf(block: Element): string | null {
  const texts = leafTexts(block);
  if (texts.length !== 2 || AMOUNT_RE.test(texts[0]) || !AMOUNT_RE.test(texts[1])) return null;
  return texts[0];
}

/** Labels of all date-group headers in the list that holds the given rows. */
function groupHeaderLabels(rows: readonly HTMLElement[]): string[] {
  const outside = (el: Element) => !rows.some((r) => el.contains(r) || r.contains(el));
  for (let list = rows[0]?.parentElement; list; list = list.parentElement) {
    const labels = [...list.children].filter(outside).map(headerLabelOf).filter((l): l is string => l !== null);
    if (labels.length) return labels;
  }
  return [];
}

export function isSupportedDateLabel(label: string): boolean {
  return DATE_HEADER_RE.test(normalize(label)) && !Number.isNaN(dateLabelToUnix(label));
}

/** Throws (and halts) when the list's date headers are not in the expected format. */
export function assertSupportedDates(rows: readonly HTMLElement[], rowDates: readonly string[]): void {
  if (rows.length === 0) return;
  const labels = groupHeaderLabels(rows);
  if (labels.length === 0) halt('No date headers were recognised in the transaction list.');
  const bad = labels.find((l) => !isSupportedDateLabel(l));
  if (bad !== undefined) halt(`Unexpected date format "${bad}" (expected e.g. "Jul 08, 2026").`);
  if (rowDates.some((d) => !d)) halt('A transaction row has no recognisable date header above it.');
}

function showFatalBanner(reason: string): void {
  document.querySelector(`[${MARK}="fatal"]`)?.remove();
  const banner = document.createElement('div');
  banner.setAttribute(MARK, 'fatal');
  banner.setAttribute('role', 'alert');
  banner.style.cssText =
    'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:720px;padding:12px 40px 12px 16px;border-radius:10px;background:#b91c1c;color:#fff;font:13px/1.45 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25);';
  const title = document.createElement('div');
  title.style.fontWeight = '700';
  title.textContent = 'Auto Spendee stopped — the extension needs an update';
  const detail = document.createElement('div');
  detail.textContent = `${reason} Spendee's page changed in a way the extension does not understand, so it made no changes. Reload the page after updating.`;
  const close = document.createElement('button');
  close.textContent = '×';
  close.title = 'Hide (the extension stays stopped)';
  close.style.cssText =
    'position:absolute;top:6px;right:8px;border:0;background:transparent;color:#fff;font-size:18px;cursor:pointer;line-height:1;';
  close.addEventListener('click', (e) => {
    e.stopPropagation();
    banner.remove();
  });
  banner.append(title, detail, close);
  document.body.appendChild(banner);
}
