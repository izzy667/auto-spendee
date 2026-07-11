// Editing primitives that drive Spendee's inline transaction editor through its
// own UI (open row → set category / labels → Save changes). This keeps every
// write on the same code path the app uses (validation, Firestore sync, etc.).
//
// All selectors anchor on visible field labels and option text, never on the
// app's hashed CSS class names.

import { baseLabelText, delay, isVisible, normalize, realClick, waitFor } from './dom';
import { findTransactionRow } from './extract';
import type { TxChange, TxFingerprint } from './types';

/** Find a <button> whose visible text equals `label`. */
function findButton(label: string): HTMLButtonElement | null {
  const target = normalize(label);
  return (
    [...document.querySelectorAll('button')].find((b) => normalize(b.textContent) === target && isVisible(b)) ??
    null
  );
}

/** True while the inline editor is open (its Save/Cancel buttons are present). */
function editorIsOpen(): boolean {
  return !!(findButton('Save changes') || findButton('Cancel'));
}

/**
 * Find the combobox belonging to a field, identified by the field's visible
 * label text (e.g. "Category", "Label (optional)", "To wallet"). Category/Label
 * use an `input[role=combobox]`; the wallet pickers use a `div[role=combobox]`.
 */
function findFieldCombobox(fieldLabel: string): HTMLElement | null {
  const target = normalize(fieldLabel);
  const label = [...document.querySelectorAll('*')].find(
    (el) => el.children.length === 0 && normalize(el.textContent) === target && isVisible(el),
  );
  if (!label) return null;
  let wrap: HTMLElement | null = label as HTMLElement;
  for (let i = 0; i < 4 && wrap; i++) {
    wrap = wrap.parentElement;
    const combo = wrap?.querySelector<HTMLElement>('[role="combobox"]');
    if (combo) return combo;
  }
  return null;
}

/**
 * Find a visible option matching `name` that sits inside `anchor`'s dropdown —
 * i.e. below the anchor and roughly in its column. Scoping by position keeps us
 * from accidentally matching the same wallet name in the dimmed sidebar behind
 * the modal.
 */
function findOptionNear(name: string, anchor: HTMLElement): HTMLElement | null {
  const target = normalize(name);
  const a = anchor.getBoundingClientRect();
  const candidates = [...document.querySelectorAll('span, div, li')].filter((el) => {
    if (!isVisible(el)) return false;
    const t = normalize(el.textContent);
    if (t !== target && baseLabelText(t) !== target) return false;
    const r = el.getBoundingClientRect();
    return r.top >= a.top - 4 && Math.abs(r.left - a.left) < 400;
  });
  return (candidates.sort((x, y) => depth(y) - depth(x))[0] as HTMLElement) ?? null;
}

/**
 * Find a currently-visible dropdown option whose (emoji-stripped) text matches
 * `name`. Used for both category options and label options.
 */
function findVisibleOption(name: string): HTMLElement | null {
  const target = normalize(name);
  const candidates = [...document.querySelectorAll('span, div, li')].filter((el) => {
    if (!isVisible(el)) return false;
    const t = normalize(el.textContent);
    // Exact, emoji-stripped, or "name <emoji>" prefix match.
    return t === target || baseLabelText(t) === target || t.startsWith(`${target} `);
  });
  // Prefer the deepest (most specific) element so the click lands on the option row.
  return (candidates.sort((a, b) => depth(b) - depth(a))[0] as HTMLElement) ?? null;
}

function depth(el: Element): number {
  let d = 0;
  let cur: Element | null = el;
  while ((cur = cur.parentElement)) d++;
  return d;
}

/**
 * Open a field's dropdown and return the option matching `optionName`.
 *
 * react-select opens its menu on the control's mousedown, but which ancestor of
 * the hidden combobox input carries that handler varies per field (the Category
 * field needs the control container, the Label field responds on the input
 * itself). We therefore click the input, then its ancestors in turn, stopping as
 * soon as the option becomes visible — so we never double-toggle a menu that is
 * already open.
 */
async function openMenuAndFindOption(fieldLabel: string, optionName: string): Promise<HTMLElement | null> {
  const combo = findFieldCombobox(fieldLabel);
  if (!combo) return null;
  const targets = [combo, combo.parentElement, combo.parentElement?.parentElement].filter(
    (el): el is HTMLElement => !!el,
  );
  for (const target of targets) {
    realClick(target);
    const option = await waitFor(() => findVisibleOption(optionName), { timeout: 1200 });
    if (option) return option;
  }
  return null;
}

/** Open the inline editor for the transaction matching `fp`. */
export async function openEditor(fp: TxFingerprint): Promise<boolean> {
  const row = findTransactionRow(fp);
  if (!row) return false;
  realClick(row);
  return !!(await waitFor(() => editorIsOpen()));
}

/** Select a category by its visible name in the open editor. */
export async function setCategory(name: string): Promise<boolean> {
  const option = await openMenuAndFindOption('Category', name);
  if (!option) return false;
  realClick(option);
  // Let react-select settle the selection back into the field.
  await delay(150);
  return true;
}

/**
 * Ensure each label in `names` is checked in the open editor. Labels not listed
 * are left as-is (additive). Creating brand-new labels is out of scope here.
 */
export async function setLabels(names: string[]): Promise<boolean> {
  if (names.length === 0) return true;
  // Open the menu and toggle the first label.
  const first = await openMenuAndFindOption('Label (optional)', names[0]);
  if (!first) return false;
  realClick(first);
  await delay(100);
  // The menu stays open for a multi-select; toggle the remaining labels.
  for (const name of names.slice(1)) {
    const option = findVisibleOption(name);
    if (option) {
      realClick(option);
      await delay(100);
    }
  }
  // Close the menu so the selection commits into the field.
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await delay(100);
  return true;
}

/**
 * Convert the transaction into a transfer to `toWallet`. Selects the "Transfer"
 * category (via its tab in the category menu, which swaps the form to From/To
 * wallet fields), then picks the destination wallet. The counterpart-transaction
 * step is handled at save time (see {@link saveTransfer}).
 */
export async function setTransfer(toWallet: string): Promise<boolean> {
  // The "Transfer" tab lives in the category menu and behaves like an option.
  const tab = await openMenuAndFindOption('Category', 'Transfer');
  if (!tab) return false;
  realClick(tab);

  // The To-wallet combobox appears once the form switches to transfer mode.
  const combo = await waitFor(() => findFieldCombobox('To wallet'));
  if (!combo) return false;
  realClick(combo);
  const option = await waitFor(() => findOptionNear(toWallet, combo));
  if (!option) return false;
  realClick(option);
  await delay(150);
  return true;
}

/**
 * Click "Save changes". Returns false if the button is missing or disabled
 * (disabled means nothing changed). Resolves once the editor has closed.
 */
export async function save(): Promise<boolean> {
  const btn = findButton('Save changes');
  if (!btn || btn.disabled) return false;
  realClick(btn);
  return !!(await waitFor(() => !findButton('Save changes')));
}

/**
 * Save a transfer. After "Save changes", Spendee may show a "Transfer
 * Destination" dialog to pick the matching transaction on the other wallet; it
 * pre-selects the best candidate, so we just confirm with "Continue". If no
 * candidate exists the dialog is skipped and the save completes directly.
 */
export async function saveTransfer(): Promise<boolean> {
  const btn = findButton('Save changes');
  if (!btn || btn.disabled) return false;
  realClick(btn);
  // Either the dialog's Continue button appears, or the editor closes outright.
  await waitFor(() => findButton('Continue') || !editorIsOpen(), { timeout: 5000 });
  const cont = findButton('Continue');
  if (cont) realClick(cont);
  return !!(await waitFor(() => !editorIsOpen() && !findButton('Continue')));
}

/** Cancel/close the editor without saving. */
export function cancel(): void {
  findButton('Cancel')?.click();
}

/** Result of applying a single change. */
export interface ApplyResult {
  ok: boolean;
  message: string;
}

/**
 * Apply one change end-to-end: open the editor, set category and/or labels,
 * then save. Every step is guarded so a failure leaves a clear message.
 */
export async function applyChange(change: TxChange): Promise<ApplyResult> {
  if (!(await openEditor(change.fingerprint))) {
    return { ok: false, message: 'Could not locate/open the transaction row.' };
  }

  // A transfer replaces the category, uses a different form, and has its own
  // save flow (the counterpart-transaction dialog); handle it exclusively.
  if (change.transfer) {
    if (!(await setTransfer(change.transfer.toWallet))) {
      cancel();
      return { ok: false, message: `Could not set transfer to "${change.transfer.toWallet}".` };
    }
    if (!(await saveTransfer())) {
      cancel();
      return { ok: false, message: 'Transfer save did not complete.' };
    }
    return { ok: true, message: 'Applied transfer.' };
  }

  if (change.category && !(await setCategory(change.category))) {
    cancel();
    return { ok: false, message: `Category "${change.category}" not found.` };
  }
  if (change.labels && change.labels.length > 0 && !(await setLabels(change.labels))) {
    cancel();
    return { ok: false, message: 'Could not set labels.' };
  }
  if (!(await save())) {
    cancel();
    return { ok: false, message: 'Save did not complete (nothing changed or timed out).' };
  }
  return { ok: true, message: 'Applied.' };
}
