// Runs in the page's main world (manifest "world": "MAIN"). On request, tags each
// marked transaction row with the uuid of the React record that rendered it.

import { AMOUNT_ATTR, ID_ATTR, RESOLVE_EVENT, ROW_ATTR } from './spendee/react-bridge';

interface Fiber {
  return: Fiber | null;
  memoizedProps: unknown;
}

const MAX_HOPS = 30;

function fiberOf(el: Element): Fiber | null {
  for (const key of Object.keys(el)) {
    if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
      return (el as unknown as Record<string, Fiber>)[key] ?? null;
    }
  }
  return null;
}

/** Reads a field from a plain object or an Immutable.js record/map. */
function field(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  const getter = (obj as { get?: unknown }).get;
  if (typeof getter === 'function') {
    try {
      return (getter as (k: string) => unknown).call(obj, key);
    } catch {
      return undefined;
    }
  }
  return (obj as Record<string, unknown>)[key];
}

function transactionRecord(props: unknown): { id: string; amount: unknown } | null {
  const data = field(props, 'data');
  const id = field(data, 'uuid') ?? field(data, 'id');
  if (typeof id !== 'string' || typeof field(data, 'wallet_id') !== 'string') return null;
  return { id, amount: field(data, 'amount') };
}

function resolveRow(row: Element): { id: string; amount: unknown } | null {
  const leaf = row.querySelector('*:not(:has(*))');
  for (const start of leaf ? [row, leaf] : [row]) {
    let fiber = fiberOf(start);
    for (let hop = 0; fiber && hop < MAX_HOPS; hop += 1, fiber = fiber.return) {
      const record = transactionRecord(fiber.memoizedProps);
      if (record) return record;
    }
  }
  return null;
}

document.addEventListener(RESOLVE_EVENT, () => {
  for (const row of document.querySelectorAll(`[${ROW_ATTR}]`)) {
    const record = resolveRow(row);
    if (record) {
      row.setAttribute(ID_ATTR, record.id);
      row.setAttribute(AMOUNT_ATTR, String(record.amount ?? ''));
    } else {
      row.removeAttribute(ID_ATTR);
      row.removeAttribute(AMOUNT_ATTR);
    }
  }
});
