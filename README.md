# Auto Spendee

Chrome extension (Manifest V3, TypeScript) that suggests and applies transaction
**categories** and **labels** in the [Spendee](https://www.spendee.com/) web
dashboard (`app.spendee.com`).

It learns from transactions you have already categorized, shows a suggestion
under every row of the wallet's transaction list, and applies the ones you
approve through Spendee's own editor.

> Unofficial project, not affiliated with or endorsed by Spendee.

## Features

- **Learned classifier**: deterministic, data-only matching on the note, amount
  and wallet of transactions you have categorized before. There is no AI or
  network call at runtime; every suggestion comes with a confidence score and a
  `?` explanation of why it was chosen.
- **Manual rules** that take precedence over the classifier, matching on note
  text or a regular expression, optionally limited to uncategorized
  transactions or a given current category.
- **In-page review**: every transaction row gets a suggestion box with
  ✓ approve, ✕ decline and 🗑 ignore actions for the category and each label.
- **Auto-approve** (optional): queues suggestions above a confidence threshold.
  Anything you toggle by hand is never re-approved automatically.
- **Process approved**: applies the approved queue via Spendee's UI, skips
  changes that are already in place, and retries failed edits after 10 seconds
  (number of retries configurable).
- **Tuning**: declined suggestions can be corrected and queued later; each
  correction also reinforces the model.
- **Ignored list**: ignored transactions are excluded from learning and
  suggestions. They are matched by Spendee id and content hash, and can be
  exported or imported.
- **Transfers**: suggestions that would turn a transaction into a transfer can
  be switched off entirely.

## How it works

Spendee saves edits directly to Google Firestore, not through a REST API. The
extension therefore never writes data itself: it opens the transaction editor,
picks the category and labels, and clicks **Save**, exactly as a user would.
Every change goes through Spendee's normal, validated save path, and an edit is
cancelled if any step fails.

All extension data (model, rules, queues, settings) is stored locally in
`chrome.storage.local` and never leaves the browser.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design, selector
strategy and the classifier.

## Usage

1. Open a wallet's **Transactions** page in Spendee.
2. In the extension popup, click **Learn transactions** to build the model from
   that wallet's categorized transactions (repeat for each wallet).
3. Review the suggestion boxes under the transactions: approve, decline or
   ignore.
4. Click **Process approved** in the popup to apply the approved changes.

Settings, rules, the model overview, Tuning and the Ignored list are on the
options page (gear icon in the popup).

## Install from source

```bash
pnpm install       # dev dependencies (esbuild, typescript, @types/chrome)
pnpm build         # bundle src/ and copy public/ into dist/
```

Then load it in Chrome or another Chromium browser such as Brave:

1. Open `chrome://extensions` (or `brave://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `dist/` folder.

After a code change, rebuild and press **Reload** on the extension card, then
reload the Spendee tab.

| Command          | Description                                   |
| ---------------- | --------------------------------------------- |
| `pnpm build`     | Bundle into `dist/`                           |
| `pnpm watch`     | Rebuild on source changes (inline sourcemaps) |
| `pnpm typecheck` | Type-check with `tsc --noEmit`                |
| `pnpm clean`     | Remove `dist/`                                |

## Project layout

```
auto-spendee/
├── public/              # manifest.json, popup.html, options.html, icons
├── src/
│   ├── background.ts    # MV3 service worker
│   ├── content.ts       # content script: message router (learn, process, …)
│   ├── main-world.ts    # page-world bridge reading Spendee transaction ids
│   ├── popup.ts         # popup UI
│   ├── options.ts       # options page (configuration, rules, model, tuning)
│   ├── ui/              # options page tabs
│   └── spendee/         # extraction, editing, classifier, overlay, storage
├── docs/ARCHITECTURE.md # design notes
├── logo/                # source logo assets
└── build.mjs            # esbuild bundler and static asset copy
```

The content script runs on `https://app.spendee.com/*`. If Spendee moves to
another host, update `host_permissions` and `content_scripts[].matches` in
`public/manifest.json`.

## License

Copyright (C) 2026 izzy667

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version. See [LICENSE](LICENSE) for the full text.
