// Domain types shared across the Spendee DOM automation engine.

/**
 * A minimal set of fields that uniquely identifies a transaction row in the
 * DOM. Spendee's web app exposes no stable ids or data-* attributes on rows
 * (class names are hashed and change on every deploy), so we identify a
 * transaction by a content fingerprint plus its index within its date group.
 */
export interface TxFingerprint {
  /** Date-group header label, e.g. "Jul 08, 2026". */
  date: string;
  /** Full note/description text of the transaction. */
  note: string;
  /** Raw amount text as rendered, e.g. "-602.71 PLN". */
  amount: string;
  /** Zero-based index among rows sharing the same date group (disambiguates duplicates). */
  indexInGroup: number;
}

/** A transaction as read from the transaction list. */
export interface Transaction extends TxFingerprint {
  /** Category identifier derived from the icon src, e.g. "cat_41" (or a custom id). */
  categoryId: string;
  /** Visible category name, e.g. "Koszty firmy". */
  categoryName: string;
  /** Labels currently attached (best-effort from the list; empty if none/undetected). */
  labels: string[];
}

/** A requested change to a single transaction. */
export interface TxChange {
  fingerprint: TxFingerprint;
  /** Target category name to select (omit to leave unchanged). */
  category?: string;
  /** Target labels to ensure are set (omit to leave unchanged). */
  labels?: string[];
}
