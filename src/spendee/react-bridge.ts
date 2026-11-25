// DOM-attribute protocol between the content script (isolated world) and the
// main-world script, which alone can read React's internal per-element data.

/** Set by the content script on each transaction row it wants resolved. */
export const ROW_ATTR = 'data-as-row';
/** Set by the main-world script: the Spendee transaction uuid of that row. */
export const ID_ATTR = 'data-as-txid';
/** Set by the main-world script: the amount from the same React record. */
export const AMOUNT_ATTR = 'data-as-txamount';
/** Dispatched on `document`; listeners in every world run synchronously. */
export const RESOLVE_EVENT = 'auto-spendee:resolve-ids';
