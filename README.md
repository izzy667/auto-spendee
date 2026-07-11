# Auto Spendee

Chrome extension (Manifest V3, TypeScript) that will automatically update
transaction **categories** and **labels** in the [Spendee](https://www.spendee.com/)
web dashboard.

> Status: **DOM automation engine working**. Reading the transaction list and
> editing categories/labels through the app's own UI is implemented and
> validated live. The classifier (decision layer) and the popup "Apply" UI are
> the next steps. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it
> works and why.

Spendee saves transaction edits **directly to Google Firestore** (not a REST
API), so the extension drives the app's own UI rather than calling a backend —
this keeps every write on Spendee's normal, validated save path.

## Project layout

```
auto-spendee/
├── public/                 # static assets copied verbatim into dist/
│   ├── manifest.json       # Manifest V3
│   ├── popup.html          # popup UI markup
│   └── icons/              # generated placeholder icons (16/48/128)
├── src/
│   ├── background.ts       # MV3 service worker
│   ├── content.ts          # message router (SCAN / APPLY) in the page
│   ├── popup.ts            # popup UI logic (read-only Scan preview)
│   └── spendee/            # DOM automation engine
│       ├── types.ts        # Transaction, TxFingerprint, TxChange
│       ├── dom.ts          # text/amount helpers, realClick, waitFor, emoji strip
│       ├── extract.ts      # read-only transaction-list extraction
│       ├── edit.ts         # openEditor / setCategory / setLabels / save / applyChange
│       └── messages.ts     # popup ↔ content message protocol
├── scripts/
│   └── gen-icons.mjs       # regenerates the placeholder icons
├── docs/
│   └── ARCHITECTURE.md     # design, findings, selector strategy, message protocol
├── build.mjs               # esbuild bundler + static asset copy
└── dist/                   # build output (git-ignored) — load THIS in Chrome
```

## Getting started

```bash
pnpm install       # install dev dependencies (esbuild, typescript, @types/chrome)
pnpm build         # bundle src/ + copy public/ into dist/
```

Other scripts:

| Command            | Description                                        |
| ------------------ | -------------------------------------------------- |
| `pnpm watch`       | Rebuild on source changes (inline sourcemaps)      |
| `pnpm typecheck`   | Type-check with `tsc --noEmit`                     |
| `pnpm icons`       | Regenerate the placeholder PNG icons               |
| `pnpm clean`       | Remove `dist/`                                     |

## Load it in Chrome

1. Run `pnpm build`.
2. Open `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `dist/` folder.
5. Open the Spendee web app — the content script logs `[Auto Spendee] Content
   script loaded` to the page console. Click the toolbar icon for the popup.

After each code change, run `pnpm build` (or keep `pnpm watch` running)
and hit the **refresh** button on the extension card in `chrome://extensions`.

## Notes

- The content script currently matches `https://app.spendee.com/*`. If Spendee's
  web app is served from a different host, update `host_permissions` and
  `content_scripts[].matches` in `public/manifest.json`.
- The service worker is a classic (non-module) worker, so all bundles are emitted
  as self-contained IIFEs.
