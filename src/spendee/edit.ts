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
    if (!isVisible(el) || el.closest('[data-auto-spendee]')) return false;
    const t = normalize(el.textContent);
    if (t !== target && baseLabelText(t) !== target) return false;
    const r = el.getBoundingClientRect();
    return r.top >= a.top - 4 && Math.abs(r.left - a.left) < 400;
  });
  return (candidates.sort((x, y) => depth(y) - depth(x))[0] as HTMLElement) ?? null;
}

/**
 * Set a controlled (React) input's value so the framework registers the change:
 * use the native value setter, then dispatch an `input` event. Used to drive
 * Spendee's type-to-search selects (the label field only renders its options
 * once text is typed into the input — a plain click never opens the menu).
 */
function typeInto(input: HTMLInputElement, value: string): void {
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Find a currently-visible dropdown option whose (emoji-stripped) text matches
 * `name`. Used for both category options and label options.
 */
function findVisibleOption(name: string): HTMLElement | null {
  const target = normalize(name);
  // Scope strictly to an OPEN react-select dropdown (`Select-menu-outer`). The
  // same category/label text also appears elsewhere on the page — transaction
  // rows behind the modal, the field's own current value, our overlay pills — and
  // matching those would click a dead element (no change → "nothing changed").
  const menus = [...document.querySelectorAll<HTMLElement>('[class*="Select-menu-outer"]')].filter(isVisible);
  const candidates = menus
    .flatMap((menu) => [...menu.querySelectorAll<HTMLElement>('*')])
    .filter((el) => {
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
  // Spendee's Category and Label selects are **type-to-search**: a click never
  // opens the menu — options render only once text is typed into the input. So
  // for an `<input>` combobox, type first and wait for the option to appear.
  if (combo instanceof HTMLInputElement) {
    typeInto(combo, optionName);
    const typed = await waitFor(() => findVisibleOption(optionName), { timeout: 1500 });
    if (typed) return typed;
  }
  // Click-to-open fallback (the wallet `div[role=combobox]` pickers open on click).
  const targets = [combo, combo.parentElement, combo.parentElement?.parentElement].filter(
    (el): el is HTMLElement => !!el,
  );
  for (const target of targets) {
    realClick(target);
    const option = await waitFor(() => findVisibleOption(optionName), { timeout: 700 });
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
  // The label field is a type-to-search multi-select: for each label we type its
  // name to surface the option, then click it. (The input is cleared by the app
  // after each selection, so we re-find it and re-type per label.)
  for (const name of names) {
    const combo = findFieldCombobox('Label (optional)');
    if (!(combo instanceof HTMLInputElement)) return false;
    typeInto(combo, name);
    const option = await waitFor(() => findVisibleOption(name), { timeout: 1500 });
    if (!option) return false;
    realClick(option);
    await delay(150);
  }
  // Close the menu so the selection commits into the field.
  const combo = findFieldCombobox('Label (optional)');
  combo?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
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
 * Click "Save changes". After react-select commits a category/label selection
 * the button flips from disabled to enabled a beat later, so we wait briefly for
 * it to become enabled rather than reading its state the instant we're called.
 * Returns false if it never enables (nothing actually changed) or the save
 * times out. Resolves once the editor has closed.
 */
export async function save(): Promise<boolean> {
  const btn = await waitFor(
    () => {
      const b = findButton('Save changes');
      return b && !b.disabled ? b : null;
    },
    { timeout: 1500 },
  );
  if (!btn) return false;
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

/** Ensure no inline editor is open before we start a fresh one, so a leftover
 *  editor from a previous change can't make us edit the wrong row. */
async function ensureNoEditorOpen(): Promise<void> {
  if (!editorIsOpen()) return;
  cancel();
  await waitFor(() => !editorIsOpen(), { timeout: 2000 });
}

/**
 * Apply one change end-to-end: open the editor, set category and/or labels,
 * then save. Every step is guarded so a failure leaves a clear message.
 */
async function applyChangeOnce(change: TxChange): Promise<ApplyResult> {
  // Start from a clean slate — the app may still be showing (or tearing down)
  // the editor from a previous change in a batch.
  await ensureNoEditorOpen();

  if (!(await openEditor(change.fingerprint))) {
    return { ok: false, message: 'Could not locate/open the transaction row.' };
  }
  // Let the freshly-opened form's fields (react-select) finish mounting.
  await delay(150);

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

/**
 * Apply a change, retrying once. Applying many changes back-to-back is racy:
 * right after a save, Spendee writes to Firestore and re-renders the list, so
 * the next edit can catch the app mid-update (menu doesn't open, a click is
 * dropped, the row briefly re-mounts). On failure we return to a clean slate,
 * let it settle, and try again — which clears the transient without the caller
 * having to re-run the whole batch.
 */
export async function applyChange(change: TxChange): Promise<ApplyResult> {
  const first = await applyChangeOnce(change);
  if (first.ok) return first;
  await ensureNoEditorOpen();
  await delay(600);
  return applyChangeOnce(change);
}
