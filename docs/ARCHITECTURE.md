# Architecture

How Auto Spendee works and why it is built the way it is.

## Goal

Automatically update **categories** and **labels** on transactions in the
[Spendee](https://www.spendee.com/) web dashboard (`app.spendee.com`): suggest them from what the user has
already categorized, let the user review the suggestions in place, and apply
the approved ones through the app itself.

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
transaction id in the DOM (the uuid is only reachable through React; see
[Transaction identity](#transaction-identity)). So the engine never selects by class name. Instead:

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


## Transaction identity

A row has no id in the DOM, but suggestions, ignores and learned evidence must
follow the same transaction across reloads, re-sorting and edits. Three
identities are used, strongest first:

- **Spendee uuid.** `main-world.ts` runs in the page's main world (manifest
  `"world": "MAIN"`), reads the React record behind each marked row and writes
  its uuid back as a DOM attribute (`react-bridge.ts`). The content script keeps
  the uuid only when the record's amount agrees with the row (`tx-identity.ts`).
- **Content hash.** cyrb53 over the canonical date + amount + note
  (14 hex characters). Stable while those fields do not change.
- **Legacy `txKey`.** `walletId date amount indexInGroup note`, the key format
  older queue entries were stored with.

Every queue entry (approved, declined, ignored) stores the uuid and hash next to
its key. `tx-match.ts` assigns entries to rows: when both sides have a uuid it
alone decides, else the hash, else the `txKey`, and each entry claims at most
one row. On each overlay pass, entries matched to a row get that row's current
uuid and hash, so legacy entries upgrade themselves.

`format-guard.ts` stops all automation, and says so on the page, when Spendee
renders something the extractor does not understand (for example a new date
format), instead of acting on misread data.

## Suggestion pipeline

`suggest.ts` produces the change proposed for a transaction:

1. **Layer 0: manual rules** (`classify.ts`). User rules match on a note
   substring or regular expression, optionally only for uncategorized
   transactions or a given current category, and set a category, labels or a
   transfer. A matching rule overrides the learned classifier.
2. **Learned classifier** (`learn.ts`, below) when no rule matches.

A suggestion that would create or edit a transfer is suppressed when transfer
categorization is off.

## Learned classifier (data-only)

`learn.ts` and `features.ts` are a statistical classifier built from examples
and run deterministically. There is no AI at runtime; AI was only used to design
the features against real data.

**Features** (identical in learning and classification, from `features.ts`):

- `keyExact`: all letter-only tokens of the note, with IBANs, references, dates
  and amounts stripped. Precise, primary key.
- `keyMerchant`: sorted unique tokens of at least 3 characters. Broader key.

**Model.** A flat list of `Pattern { walletId, keyExact, keyMerchant, target,
count, amounts[] }` for categories and for labels; `target` is a category name,
a `"Transfer → <wallet>"` composite, or a label. The model is portable JSON and
can be exported and imported on the options page.

**Learning** ("Learn transactions" in the popup) reads every row of the open
wallet. A per-transaction **registry** (`registry.ts`, keyed by uuid or hash)
records what each transaction contributed, so each transaction counts once:
re-learning skips unchanged ones, and a changed transaction withdraws its old
evidence before adding the new (`pattern-set.ts`). Ignored transactions are
withdrawn and never learned. Uncategorized transactions are not learned.
Transactions with approved changes still waiting for Process approved are
skipped (deferred), so their outdated state does not overwrite a queued
correction; a correction that is never applied is reverted by the next Learn.

**Classification** of a transaction:

1. **Layer 1: key equality.** The first non-empty stage wins:
   wallet + exact → any wallet + exact → wallet + merchant → any wallet +
   merchant. With cross-wallet matching off, only the wallet stages are used.
   Income transactions only get income categories and vice versa (transfers
   are exempt).
2. Each candidate category scores `Σ count + AMOUNT_WEIGHT × closeness`:
   frequency dominates, amount closeness is a smaller booster. Confidence is
   the winner's share of the total score.
3. **Layer 2: weighted-token fallback.** When no key matches, a weighted Jaccard
   similarity over note tokens; its similarity is the confidence, with a fixed
   minimum of 0.5.
4. The winner is proposed when confidence reaches the categorization threshold
   (configurable, default 65%); otherwise the row shows "none" with the
   confidence meter. Notes with no precedent propose nothing.
5. Labels come from the same matched scope: those present on at least half of
   the matched transactions.

The exact → merchant hybrid with amount was chosen empirically (leave-one-out
on 79 real transactions): about 85% accuracy on covered transactions and 81% on
those auto-proposed at a 0.6 gate. Amount always helped; uncovered items were
genuinely one-off.

## Overlay and review workflow

`overlay.ts` annotates every row of the wallet's transaction list and
re-annotates as rows lazy-load (MutationObserver) and when the model, rules or
settings change (`chrome.storage.onChanged`). Injected nodes carry
`data-auto-spendee`, and extraction skips anything under that marker, so the
overlay never affects extraction, learning or editing.

- **Category column**: the proposed category (or transfer) as a pill, a
  confidence meter, and its actions: ✓ approve, ✕ decline, 🗑 ignore the whole
  transaction, ? explain. A `rule` tag marks suggestions from a manual rule.
- **Note column**: one pill per proposed label, each with its own ✓ / ✕ / 🗑.
- **Other states**: `matches` (the current category already agrees), `none`
  (no confident suggestion; optional orange highlight), `transfer (off)`
  (suppressed transfer) and `ignored`. Each can still be ignored or restored
  with the trash.
- **Queued earlier**: an approved or declined suggestion stays visible with a
  yellow tag when the classifier now proposes something else.

Each suggestion is keyed `txKey ␟ kind ␟ value` and reviewed independently;
clicking the active action toggles it back. An empty value ignores the whole
transaction.

**Auto-approve** (optional) queues category suggestions whose confidence
reaches its own threshold (manual rules always qualify). Category suggestions
the user toggled by hand are recorded in `autoOptOut` and never auto-approved
again. Auto-approvals the classifier no longer proposes, and all approvals of an
ignored transaction, are dropped as stale. Each overlay pass does its queue
updates (identity upgrades, stale removals, auto-approvals) in one store write.

**Process approved** (`PROCESS_APPROVED`):

1. Loads all rows, assigns approved entries to them and drops stale ones.
2. Per transaction: combines its approved suggestions into one change
   (`changeFromSuggestions`), reduces it to the parts not yet applied
   (`residualChange`), and applies it through the editor (`applyChange`). A
   reported failure is re-checked against the list after 500 ms, since the edit
   often landed while detection raced the re-render.
3. Shows progress and a live failure count in an abortable overlay. After a pass
   with failures it waits 10 s and retries only the failed transactions, up to
   the configured number of retries (default 1).
4. Removes applied, already-satisfied and stale entries from the queue; failed
   and skipped ones stay.

**Tuning** (options page) lists declined suggestions per transaction. The user
picks the right category and labels and queues the correction (to approved) or
rejects it. Queuing also records the correction as that transaction's registry
entry (`recordCorrection`), replacing its earlier evidence, so the classifier
uses it at once and it still counts only once.

**Ignored** (options page) lists ignored entries with their identity status
(uuid and/or hash), restores them, and exports or imports the list.

**Debug** (`?`) opens `debug-panel.ts` with the reasoning from
`explainClassification`: matched patterns with counts and amounts, per-category
scores and label fractions.

## Settings

Stored in `store.settings` and edited on the Configuration tab: categorization
threshold, auto-approve and its threshold, transfer categorization,
cross-wallet matching, Process approved retries, highlight for unmatched rows,
and a debug line with each row's uuid and hash.

## Modules

```
src/
├── background.ts            # MV3 service worker
├── content.ts               # message router; learn, process approved, review stats
├── main-world.ts            # main-world script: React uuid per row
├── popup.ts                 # popup: queue counts, Process approved, Learn, Refresh
├── options.ts               # options page: configuration, catalog, model, rules, tuning
├── ui/
│   ├── spendee-tab.ts       # find a Spendee tab and message its content script
│   ├── ignored-tab.ts       # Ignored tab: list, restore, export, import
│   └── learn-summary.ts     # plain-language summary of a learn run
└── spendee/
    ├── types.ts             # Transaction, TxFingerprint, TxChange
    ├── dom.ts               # text/amount helpers, realClick, waitFor, emoji strip
    ├── extract.ts           # list extraction, row location, loadAllRows (lazy-load)
    ├── edit.ts              # openEditor / setCategory / setLabels / setTransfer / applyChange
    ├── catalog.ts           # categories, labels and wallets seen; scanWallets
    ├── classify.ts          # manual rules (Layer 0), planChanges
    ├── features.ts          # note → keys, amount helpers
    ├── learn.ts             # learnModel, classifyWithModel, explainClassification, recordCorrection
    ├── registry.ts          # per-transaction learning registry
    ├── pattern-set.ts       # add / withdraw observations on a wallet's patterns
    ├── suggest.ts           # rule-or-model suggestion for a transaction
    ├── review.ts            # Suggestion model, keys, grouping, residualChange
    ├── queue-state.ts       # per-row review state, toggles, stale approvals, autoOptOut
    ├── tx-identity.ts       # content hash, verified uuids
    ├── tx-match.ts          # assign queue entries to rows (uuid → hash → txKey)
    ├── react-bridge.ts      # DOM-attribute protocol with main-world.ts
    ├── format-guard.ts      # stop automation on unrecognized page format
    ├── overlay.ts           # in-page suggestion boxes, processing overlay
    ├── debug-panel.ts       # "why this suggestion?" panel
    ├── tx-debug.ts          # optional debug line (uuid vs. hash)
    ├── settings.ts          # Settings, defaults, normalization
    ├── storage.ts           # chrome.storage.local store
    └── messages.ts          # popup/options ↔ content protocol
```

## Message protocol (popup/options ↔ content)

| Request | Response | Effect |
| --- | --- | --- |
| `PING` | `PONG { onTransactionsPage, url, walletId }` | Detect readiness |
| `REFRESH_CATALOG` | `CATALOG_RESULT { catalog, added }` | Merge categories, labels and wallets into the catalog |
| `LEARN` | `LEARN_RESULT { stats }` | Learn the open wallet's list into the model |
| `REVIEW_STATS` | `REVIEW_STATS_RESULT { approvedCurrentView, approvedTotal, declinedTotal }` | Queue counts for the popup |
| `PROCESS_APPROVED` | `PROCESS_RESULT { processed, failed, outcomes, aborted, retried }` | Apply approved changes on the open wallet, then dequeue them |
| `SCAN` | `SCAN_RESULT { transactions }` | Read-only list extraction |
| `PLAN` | `PLAN_RESULT { changes }` | Dry-run of the manual rules over the list |
| `CLASSIFY` | `CLASSIFY_RESULT { predictions }` | Run the learned model over the list |
| `APPLY { changes }` | `APPLY_RESULT { outcomes }` | Drive the editor for the given changes |

`SCAN`, `PLAN`, `CLASSIFY` and `APPLY` are low-level messages kept for
debugging; the UI uses the review workflow instead.

## Safety model

- Writes only happen through Spendee's own editor and Save flow, never directly
  to Firestore.
- Nothing is written to Spendee until the user runs **Process approved**;
  approving (manually or automatically) only queues a change.
- `applyChange` is guarded step by step and cancels the edit on any failure.
- Already-applied parts are skipped, so processing again is idempotent.
- Unrecognized page content stops automation (`format-guard.ts`).
- All extension data stays in `chrome.storage.local`.

## Possible next steps

- **Full dropdown catalog scrape** to also learn categories and labels not yet
  used on any transaction (see the react-select caveat above).
- **Amount conditions** (min / max) in manual rules.
