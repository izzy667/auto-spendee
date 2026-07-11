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

## Modules

```
src/
├── content.ts               # message router (SCAN / APPLY) in the page
├── popup.ts / popup.html     # popup UI (read-only Scan preview)
├── background.ts             # MV3 service worker (lifecycle only for now)
└── spendee/
    ├── types.ts              # Transaction, TxFingerprint, TxChange
    ├── dom.ts                # text/amount helpers, realClick, waitFor, emoji strip
    ├── extract.ts            # read-only list extraction + row location by fingerprint
    ├── edit.ts               # openEditor / setCategory / setLabels / save / applyChange
    └── messages.ts           # popup↔content message protocol
```

## Message protocol (popup ↔ content)

| Request | Response | Effect |
| --- | --- | --- |
| `PING` | `PONG { onTransactionsPage, url }` | Detect readiness |
| `SCAN` | `SCAN_RESULT { transactions }` | **Read-only** list extraction |
| `APPLY { changes }` | `APPLY_RESULT { outcomes }` | Drive the editor to write category/labels |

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

## Not built yet (next steps)

- **Classifier** — the decision layer that maps a transaction to a target
  category/labels (rules / learned-from-history / AI). Deliberately deferred.
- **Popup Apply UI** — preview proposed changes and apply them via `APPLY`.
