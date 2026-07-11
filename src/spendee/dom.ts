// Low-level DOM helpers for driving Spendee's transaction UI.
// Spendee is a React SPA with hashed class names and no stable selectors, so
// everything here anchors on text content, semantic attributes (icon src) and
// element geometry rather than CSS classes.

/** Matches an amount cell such as "-602.71 PLN" or "+4,070.00 PLN". */
export const AMOUNT_RE = /^[+-]?[\d\s., ]+\s*[A-Z]{3}$/;

/** Matches a date-group header such as "Jul 08, 2026". */
export const DATE_HEADER_RE = /^[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4}$/;

/** Collapses whitespace and trims. */
export function normalize(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Strip a trailing emoji/pictograph (and surrounding spaces) from a label, e.g.
 * "Pudełka 🍲" → "Pudełka". Spendee decorates label names with an emoji; the
 * base text is what we match on and display.
 */
export function baseLabelText(value: string): string {
  // Strip a trailing emoji cluster, including skin-tone modifiers and ZWJ
  // sequences (e.g. "Grześ 🧑🏼‍💻"), which are not all Extended_Pictographic.
  return normalize(value)
    .replace(/[\s‍️\p{Extended_Pictographic}\p{Emoji_Modifier}]+$/u, '')
    .trim();
}

/** Text held directly in an element's own text nodes (ignores descendant text). */
export function directText(el: Element): string {
  let out = '';
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? '';
    }
  }
  return normalize(out);
}

/** Full normalized text content of an element. */
export function text(el: Element): string {
  return normalize(el.textContent);
}

/** True if the element is currently rendered (has a non-zero box). */
export function isVisible(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/** All leaf elements (no element children) whose own text is non-empty. */
export function leafTextElements(root: ParentNode = document): Element[] {
  return [...root.querySelectorAll('*')].filter(
    (el) => el.children.length === 0 && normalize(el.textContent).length > 0,
  );
}

/**
 * Find a leaf element whose normalized text exactly equals `target`.
 * Optionally restrict to visible elements.
 */
export function findLeafByText(target: string, visibleOnly = true): Element | null {
  const t = normalize(target);
  for (const el of leafTextElements()) {
    if (normalize(el.textContent) === t && (!visibleOnly || isVisible(el))) {
      return el;
    }
  }
  return null;
}

/**
 * Dispatch a realistic click sequence. React often listens on pointer/mouse
 * events rather than the native `click`, so we fire the whole sequence.
 */
export function realClick(el: Element): void {
  const opts = { bubbles: true, cancelable: true, view: window } as const;
  el.dispatchEvent(new PointerEvent('pointerdown', opts));
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new PointerEvent('pointerup', opts));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.dispatchEvent(new MouseEvent('click', opts));
}

/** Resolve after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll `predicate` until it returns a truthy value or the timeout elapses.
 * Returns the truthy value, or null on timeout. Uses a MutationObserver-driven
 * retry so it reacts quickly to DOM changes without busy-waiting.
 */
export function waitFor<T>(
  predicate: () => T | null | undefined | false,
  { timeout = 5000, interval = 50 }: { timeout?: number; interval?: number } = {},
): Promise<T | null> {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      let value: T | null | undefined | false = null;
      try {
        value = predicate();
      } catch {
        value = null;
      }
      if (value) {
        cleanup();
        resolve(value);
        return true;
      }
      if (Date.now() - started >= timeout) {
        cleanup();
        resolve(null);
        return true;
      }
      return false;
    };
    const observer = new MutationObserver(() => check());
    const timer = setInterval(check, interval);
    function cleanup() {
      observer.disconnect();
      clearInterval(timer);
    }
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    check();
  });
}
