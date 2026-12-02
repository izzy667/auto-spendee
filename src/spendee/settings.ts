// User-configurable behaviour, persisted in the store and surfaced on the
// options page's Configuration tab. Kept small and serialisable.

export interface Settings {
  /**
   * Minimum classifier confidence (0.4–1.0) for a category to be *proposed* at
   * all. Below it the transaction is left as "uncertain" (no suggestion). This
   * is the single most important knob — it decides what the classifier offers.
   */
  categorizationThreshold: number;
  /** Auto-approve confident category suggestions during scanning (queue only —
   *  changes are still applied only when the user runs "Process approved"). */
  autoApprove: boolean;
  /** Confidence (0.6–1.0) at/above which a category suggestion is auto-approved. */
  autoApproveThreshold: number;
  /** When off, transfer suggestions are never proposed nor processed. */
  transferCategorization: boolean;
  /** When off, the classifier uses only patterns learned on the current wallet. */
  crossWalletMatching: boolean;
  /** Debug: show the React uuid and content hash under each transaction. */
  debugTxIds: boolean;
  /** Give the whole "none" (no match) box an orange background. */
  highlightNoMatch: boolean;
  /** How many times "Process approved" retries failed changes (0–5). */
  processRetries: number;
}

export function defaultSettings(): Settings {
  return {
    categorizationThreshold: 0.65,
    autoApprove: false,
    autoApproveThreshold: 0.97,
    transferCategorization: true,
    crossWalletMatching: true,
    debugTxIds: false,
    highlightNoMatch: false,
    processRetries: 1,
  };
}

/** Clamp a 0–1 threshold into the supported [0.4, 1.0] range. */
export function clampThreshold(value: number): number {
  if (!Number.isFinite(value)) return 0.65;
  return Math.min(1, Math.max(0.4, value));
}

/** Fill any missing fields from defaults (forward-compatible load). */
export function normalizeSettings(raw: Partial<Settings> | undefined): Settings {
  const d = defaultSettings();
  return {
    categorizationThreshold: clampThreshold(raw?.categorizationThreshold ?? d.categorizationThreshold),
    autoApprove: raw?.autoApprove ?? d.autoApprove,
    autoApproveThreshold: clampThreshold(raw?.autoApproveThreshold ?? d.autoApproveThreshold),
    transferCategorization: raw?.transferCategorization ?? d.transferCategorization,
    crossWalletMatching: raw?.crossWalletMatching ?? d.crossWalletMatching,
    debugTxIds: raw?.debugTxIds ?? d.debugTxIds,
    highlightNoMatch: raw?.highlightNoMatch ?? d.highlightNoMatch,
    processRetries: clampRetries(raw?.processRetries ?? d.processRetries),
  };
}

export const MAX_PROCESS_RETRIES = 5;

export function clampRetries(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_PROCESS_RETRIES, Math.max(0, Math.round(value)));
}
