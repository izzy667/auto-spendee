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
  /** Category identifier from the icon src (e.g. "cat_41"), or "transfer" for transfers. */
  categoryId: string;
  /** Visible category name, e.g. "Koszty firmy" or "Transfer". */
  categoryName: string;
  /** Labels currently attached (empty for transfers, which have no labels). */
  labels: string[];
  /** For a transfer, the destination wallet name shown as "To <wallet>". */
  transferTo?: string;
}

/** A requested change to a single transaction. */
export interface TxChange {
  fingerprint: TxFingerprint;
  /** Target category name to select (omit to leave unchanged). */
  category?: string;
  /** Target labels to ensure are set (omit to leave unchanged). */
  labels?: string[];
  /** Convert the transaction into a wallet-to-wallet transfer to this wallet. */
  transfer?: { toWallet: string };
}

/** Synthetic category id used for transfer transactions (they have no icon id). */
export const TRANSFER_CATEGORY_ID = 'transfer';

export function isTransferTx(tx: Pick<Transaction, 'categoryId'> | undefined): boolean {
  return tx?.categoryId === TRANSFER_CATEGORY_ID;
}

/** A change that creates a transfer or touches an existing one — gated by the transfer setting. */
export function involvesTransfer(tx: Pick<Transaction, 'categoryId'> | undefined, change: TxChange | null | undefined): boolean {
  return !!change?.transfer || isTransferTx(tx);
}
