# Architecture

How Auto Spendee works and why it is built the way it is.

## Goal

Automatically update **categories** and **labels** on transactions in the
[Spendee](https://www.spendee.com/) web dashboard (`app.spendee.com`).

## Key finding: Spendee saves to Firestore, not a REST API

Network capture while changing a transaction category showed that the web app
persists edits **directly to Google Firestore** via the Firebase JS SDK:

```
POST https://firestore.googleapis.com/.../Firestore/Write/channel
     ?database=projects/spendee-app/databases/(default)...   → 200 OK
```

- Firebase JS SDK v7.14.1, Firestore project `spendee-app`.
- Auth is Firebase Authentication (a `securetoken.google.com/spendee-app` JWT).
- `api.spendee.com` only serves static assets now (e.g. category icons
  `/categories/cat_NN.svg`).

There is no clean REST endpoint to call. Three options were considered:

| Approach | Verdict |
| --- | --- |
| **A. DOM automation** — drive the app's own UI | **Chosen.** Safe: every write goes through Spendee's own validation and Firestore sync. |
| B. Reuse the page's Firebase SDK and write Firestore directly | Rejected: bypasses app validation, risks corrupting the account/data. |
| C. Reimplement the raw Firestore WebChannel protocol | Rejected: batched/streaming with RID/SID/AID sequencing, very brittle. |

**Decision: DOM automation.** The extension clicks through the same flow a user
would (open transaction → pick category / labels → Save), so no Firestore
protocol or auth token handling is required.

## Selector strategy: no stable hooks

Spendee is a React SPA with **hashed, per-deploy CSS class names** (e.g. `LB4I`,
`_3J0T`, `KKUC`) and **no `id` / `data-*` attributes** on rows, and no
transaction id in the DOM. So the engine never selects by class name. Instead:

- **Rows** are found by their **category icon** `img[src*="/categories/"]`, then
  walking up to the full-width row container.
- **Category id** is read from the icon `src` (`cat_41` → id `41`).
- **Cells** (category name / note / amount / label chips) are classified by
  horizontal position and text shape (amount regex, longest-text = note).
- A transaction is identified by a **content fingerprint**: `date + note +
  amount`, disambiguated by `indexInGroup` (its position within the date group)
  for otherwise-identical rows.
- The list **lazy-loads on scroll** (only ~8 rows render initially; no pagination
  controls). Rows are not virtualized, so before any extraction the content
  script calls `loadAllRows()` — scroll to the bottom until the count stabilizes —
  and then reads every row. Without this, SCAN/LEARN/CLASSIFY would only see the
  first page.

## Editor interaction details (validated live)

- The inline editor opens on a click of the row container.
- **Category** and **Label** are react-select comboboxes that open differently:
  the Label menu opens on the combobox `input`, the Category menu only on the
  input's **control container**. The engine clicks the input, then its ancestors
  in turn, stopping when the target option appears (never double-toggling).
- A **set label renders as a chip below the note** (the two `---` columns are
  people-style placeholders, not labels).
- Option text carries a trailing emoji whose cluster can include skin-tone
  modifiers and ZWJ (e.g. `Grześ 🧑🏼‍💻`); it is stripped with
  `\p{Extended_Pictographic}` + `\p{Emoji_Modifier}`, or matched by `"<name> "`.
- **Save changes** is disabled until something changes; a successful save closes
  the editor — used as the completion signal. On any failure the engine clicks
  **Cancel**, leaving data untouched.

### Transfers

Setting the **Transfer** category is a distinct flow:

- It is chosen via the **"Transfer" tab** in the category menu (not a list
  option); this swaps the form — the Label field is replaced by **From wallet**
  (pre-filled) and **To wallet** (`div[role=combobox]`) pickers.
- On save, Spendee may show a **"Transfer Destination" dialog** to pick the
  matching transaction on the other wallet (pre-selecting the best candidate);
  the engine confirms it with **Continue**.
- Transfer rows have **no category icon** and show "To <wallet>". So the
  extractor anchors rows on the **shared class signature** of the icon-seeded row
  containers (rather than the icons themselves), which also captures transfer
  rows; a transfer gets synthetic `categoryId: "transfer"`, empty labels, and a
  parsed `transferTo`.
- Primitives: `setTransfer(toWallet)` + `saveTransfer()` in `edit.ts`; rule
  action `setTransferTo` in `classify.ts`; `TxChange.transfer` carries it.

## Catalog & learning

The **catalog** is the extension's learned knowledge of the account: which
**categories**, **labels** and **wallets** exist. It is built by *observation*,
not by scraping dropdowns:

- Every `SCAN`/`REFRESH_CATALOG` merges the categories (`id`+name) and labels
  seen on the visible transactions into a persisted catalog, and reads the
  wallet list from the sidebar. New entries are detected as a diff ("learning").
- A category/label enters the catalog the moment it appears on any transaction —
  i.e. exactly when it starts to matter. The catalog grows as the user works.

Why not scrape the full category/label dropdowns? Spendee uses react-select,
which keeps **all** options mounted and merely toggles their visibility, and the
dimmed transaction list behind the edit modal still has non-zero bounding boxes.
So synthetic events can't reliably isolate menu options from the background —
`setCategory`/`setLabels` work because they look up **one named** option, but
blind enumeration is unreliable. Observation-based learning avoids this entirely.
The catalog is persisted in `chrome.storage.local`.

## Classifier (automation rules)

`classify.ts` is the hand-written decision layer: a list of user **rules**
("schemas") that map a transaction (by note substring/regex, optionally
only-if-uncategorized) to a target category, labels, or a transfer.
`planChanges(transactions, rules)` produces a dry-run list of proposed
`TxChange`s (dropping parts already satisfied); those feed `APPLY`.

## Learned classifier (data-only)

`learn.ts` + `features.ts` are the **learned**, statistical classifier — built
by example, run deterministically (no AI at runtime). AI was used only to design
the features against real data.

**Learning.** "Learn this screen" on a wallet's already-classified list turns
each transaction into weighted **patterns**. Feature keys (identical in learn
and classify, from `features.ts`):
- `keyExact` — all letter-only tokens of the note (strips IBANs/refs/dates/
  amounts). Precise, primary key.
- `keyMerchant` — sorted unique tokens ≥3 chars. Broader, fallback key.

A `Pattern` is `{ walletId, keyExact, keyMerchant, target, count, amounts[] }`;
`target` is a category, a `"Transfer → <wallet>"` composite, or a label. Learning
**replaces** a wallet's slice (idempotent re-learn). The model is a flat pattern
list → portable JSON, **exported/imported** from the options page.

**Classifying** a transaction (deterministic scoring):
1. Pick the first non-empty **stage**: wallet+exact → wallet+merchant →
   global+exact → global+merchant (wallet-first, then cross-wallet fallback —
   "global" is just the same per-wallet patterns, unfiltered by wallet).
2. Score each candidate category by `Σ count + AMOUNT_WEIGHT × closeness`, where
   frequency dominates and amount closeness (graded, tolerant of "similar"
   amounts) is a smaller booster. Confidence = winner share of total score.
3. Propose the winner if confidence ≥ threshold; otherwise mark **uncertain**
   (surfaced for review). Novel notes (no precedent) propose nothing.
4. Labels: same matched scope; propose labels present on ≥ 50% of matched txns.

**Chosen empirically** (leave-one-out on 79 real Alior LBS transactions): the
exact→merchant hybrid with amount gave the best precision/coverage trade-off
(~85% accuracy on covered, ~81% on auto-proposed at the 0.6 gate); amount always
helped. Uncovered items are genuinely one-off transactions, correctly skipped.

## Modules

```
src/
├── content.ts               # message router (SCAN / REFRESH_CATALOG / PLAN / APPLY)
├── popup.ts / popup.html     # popup: status, catalog counts, Scan preview, Refresh, Settings
├── options.ts / options.html # full-screen settings: browse catalog + manage rules
├── background.ts             # MV3 service worker (lifecycle only for now)
├── ui/
│   └── spendee-tab.ts        # find a Spendee tab + send it a message
└── spendee/
    ├── types.ts              # Transaction, TxFingerprint, TxChange
    ├── dom.ts                # text/amount helpers, realClick, waitFor, emoji strip
    ├── extract.ts            # read-only list extraction, row location, loadAllRows (lazy-load)
    ├── edit.ts               # openEditor / setCategory / setLabels / save / applyChange
    ├── catalog.ts            # Catalog types, mergeCatalog (learning), scanWallets
    ├── classify.ts           # Rule type, matchRule, classifyTransaction, planChanges
    ├── features.ts           # shared note→key normalization + amount helpers
    ├── learn.ts              # learned model: learnModel, classifyWithModel, explainClassification, reinforceModel, mergeModels
    ├── review.ts             # per-suggestion model (category + each label separately) + queue helpers
    ├── overlay.ts            # in-page badges: suggested change + Approve/Decline/Debug actions
    ├── debug-panel.ts        # floating "why did it choose this?" explanation panel
    ├── storage.ts            # chrome.storage.local wrapper (catalog + rules + model)
    └── messages.ts           # popup/options ↔ content message protocol
```

## Message protocol (popup/options ↔ content)

| Request | Response | Effect |
| --- | --- | --- |
| `PING` | `PONG { onTransactionsPage, url, walletId }` | Detect readiness |
| `SCAN` | `SCAN_RESULT { transactions }` | **Read-only** list extraction |
| `REFRESH_CATALOG` | `CATALOG_RESULT { catalog, added }` | Learn categories/labels/wallets into storage |
| `PLAN` | `PLAN_RESULT { changes }` | Dry-run: apply stored **rules** to the visible list |
| `LEARN` | `LEARN_RESULT { stats }` | Learn the visible list into the model for this wallet |
| `CLASSIFY` | `CLASSIFY_RESULT { predictions }` | Run the **learned model** over the visible list |
| `REVIEW_STATS` | `REVIEW_STATS_RESULT { approvedCurrentView, approvedTotal, declinedTotal }` | Counts for the popup |
| `PROCESS_APPROVED` | `PROCESS_RESULT { processed, failed, outcomes }` | Apply approved changes for this wallet, then dequeue them |
| `APPLY { changes }` | `APPLY_RESULT { outcomes }` | Drive the editor to write category/labels/transfer |

## Safety model

- Writes only ever happen through the app's own Save flow (never direct
  Firestore).
- `applyChange` is guarded step-by-step and **cancels (no-op) on any failure**.
- The intended UX is dry-run first: the popup previews proposed changes and the
  user explicitly applies them (Apply UI lands with the classifier).

## Validation status

The extraction and editing logic in `src/spendee/` has been validated live on
`app.spendee.com` (an identical port of the modules was injected into the page):

- Extraction: 6/6 rows, correct date grouping, category id/name, amount, labels,
  duplicate disambiguation.
- Editing: category-only, label-only, and combined category+label changes all
  applied successfully; failures rolled back cleanly.

> Note: those live changes were driven by the injected port for validation, not
> yet by the loaded extension. To exercise the real extension, reload it in
> `chrome://extensions` after `pnpm build`.

## Preview overlay & review workflow

`overlay.ts` runs the learned classifier in the background and, next to each
row's category, shows the **suggested change** (category + labels combined, or a
transfer) with three actions: **Approve (✓)**, **Decline (✕)**, and **Debug (?)**.
It re-annotates as rows lazy-load (MutationObserver) and when the model changes
(`chrome.storage.onChanged`). **Injected nodes are marked `data-auto-spendee` and
`cellsOf` skips anything under that marker**, so the overlay never affects
extraction, learning, or editing (verified live). The logo is a
`web_accessible_resources` icon loaded via `chrome.runtime.getURL`.

- The badge lives in the **note column** (below the note, beside label chips)
  and shows one **pill per suggestion** — the category and each label
  separately — each with its own ✓/✕, plus one transaction-level Debug (?). Rows
  where the model agrees or has no confident suggestion show a muted
  "matches"/"unknown".
- Each **suggestion** is approved/declined **independently** and keyed by
  `txKey ␟ kind ␟ value`; state is persisted (`store.approved` / `store.declined`)
  and restored on load; clicking the active action toggles back to pending.
- **Process approved** groups approved suggestions back **per transaction**
  (`changeFromSuggestions`) into one change and applies it via `applyChange`,
  then dequeues them. The popup shows approved (this screen / total) and declined
  counts as **distinct transactions**.
- The **options → Retraining** tab lists declined items grouped per transaction
  (with wallet, note, amount, current category). The user picks the correct
  category from a dropdown and labels from checkboxes (multi-select, sourced from
  the catalog + learned model), then queues it (→ approved) or rejects it.
  Queuing also **reinforces the model** (`reinforceModel`) with the corrected
  category/labels, so the classifier learns from the fix.
- Debug opens `debug-panel.ts` with the full reasoning (`explainClassification`):
  matched patterns with counts/amounts, per-category scores, label fractions.

## Not built yet (next steps)

- **Apply UI** — a preview of `PLAN` results with a per-row confirm before
  `APPLY` runs (dry-run → apply). The engine and `PLAN`/`APPLY` messages exist;
  the popup/options screen to review-and-apply is the remaining piece.
- **AI classifier** — an alternative to hand-written rules, implementing the same
  `planChanges` contract, constrained to catalog categories/labels.
- **Full dropdown catalog scrape** — optional enrichment to also learn *unused*
  categories/labels (see the react-select caveat above); revisit if needed.
