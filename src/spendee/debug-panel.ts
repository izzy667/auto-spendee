// Floating panel that explains a single classification (opened from a badge's
// "?" button). Injected nodes are marked `data-auto-spendee` so the extractor
// ignores them.

import type { Explanation, Layer2Diagnostic } from './learn';

const MARK = 'data-auto-spendee';

const esc = (v: string): string =>
  v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
const pct = (n: number): string => `${Math.round(n * 100)}%`;
/** One-decimal percentage — Layer 2 similarities sit near the gate, so rounding to
 *  whole percent would blur which side of the threshold they land on. */
const pct1 = (n: number): string => `${(n * 100).toFixed(1)}%`;
const num = (n: number): string => (Math.round(n * 100) / 100).toString();
const amt = (n: number): string =>
  isFinite(n) ? n.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';

function amountsSummary(amounts: number[]): string {
  if (!amounts.length) return '—';
  const shown = amounts.slice(0, 6).map(amt).join(', ');
  return amounts.length > 6 ? `${shown}, … (${amounts.length})` : shown;
}

/** Debug-only segment: what the Layer-2 weighted fallback saw when it ran, including
 *  sub-gate near-misses that the production path discards. Purely informational — the
 *  on-page suggestion is unaffected by anything shown here. */
function renderLayer2(d: Layer2Diagnostic): string {
  const top = Math.max(d.walletTop ?? 0, d.globalTop ?? 0);
  const status = d.passed
    ? `<span style="color:#0f9b7d;font-weight:600;">fired</span> — top ${pct1(top)} ≥ gate ${pct1(d.gate)}`
    : `<span style="color:#b45309;font-weight:600;">below gate</span> — top ${pct1(top)} &lt; gate ${pct1(d.gate)} → discarded, reported as novel`;
  const tokens = d.noteTokens.length
    ? d.noteTokens.map((t) => `${esc(t.token)}&nbsp;<span style="color:#6b7280">×${num(t.weight)}</span>`).join(', ')
    : '∅';
  const rows = d.candidates.length
    ? d.candidates
        .map((c) => {
          const passCell = c.similarity >= d.gate ? '✓' : '·';
          const wallet = c.sameWallet
            ? `<b title="this wallet">${esc(c.walletId.slice(0, 8))}</b>`
            : esc(c.walletId.slice(0, 8));
          return `<tr><td>${esc(c.target)}</td><td style="text-align:right">${pct1(c.similarity)}</td><td style="text-align:center">${passCell}</td><td style="text-align:right">${c.count}</td><td style="color:#6b7280">${wallet}</td><td style="color:#6b7280">${esc(c.keyMerchant).slice(0, 60)}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="6" style="color:#6b7280">no pattern shares a token with this note</td></tr>';
  return `
    <div style="font-weight:600;margin:12px 0 4px;">Layer 2 — weighted fallback</div>
    <div style="color:#6b7280;margin-bottom:2px;">Status: ${status}</div>
    <div style="color:#6b7280;margin-bottom:4px;"><b style="color:#111827;">Note tokens (× weight):</b> ${tokens}</div>
    <table style="width:100%;border-collapse:collapse;"><thead><tr style="color:#6b7280;text-align:left;"><th>Category</th><th style="text-align:right">Similarity</th><th style="text-align:center">≥gate</th><th style="text-align:right">Count</th><th>Wallet</th><th>keyMerchant</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function closeDebugPanel(): void {
  document.querySelectorAll(`[${MARK}="panel"],[${MARK}="backdrop"]`).forEach((p) => p.remove());
}

export function showDebugPanel(x: Explanation): void {
  closeDebugPanel();
  const verdict =
    x.stage === 'none'
      ? 'No matching precedent (novel) → unknown'
      : x.uncertain
        ? `Uncertain → unknown (confidence ${pct(x.confidence)} < threshold ${pct(x.threshold)})`
        : `Proposed: ${esc(x.winner ?? '')} (confidence ${pct(x.confidence)} ≥ ${pct(x.threshold)})`;

  const matchedRows = x.matched.length
    ? x.matched
        .map((m) => {
          const rowStyle = m.excluded ? ' style="opacity:0.55;"' : '';
          const name = m.excluded ? `<span style="text-decoration:line-through">${esc(m.target)}</span>` : esc(m.target);
          const wallet = m.excluded ? '<span style="color:#b45309">wrong type</span>' : esc(m.walletId.slice(0, 8));
          return `<tr${rowStyle}><td>${name}</td><td style="text-align:right">${m.count}</td><td style="text-align:right">${pct(m.closeness)}</td><td style="text-align:right">${num(m.contribution)}</td><td style="color:#6b7280">${esc(amountsSummary(m.amounts))}</td><td style="color:#6b7280">${wallet}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="6" style="color:#6b7280">no matching patterns</td></tr>';

  const scoreRows = x.categoryScores.length
    ? x.categoryScores
        .map(
          (s) =>
            `<tr><td>${esc(s.target)}</td><td style="text-align:right">${num(s.score)}</td><td style="text-align:right">${pct(s.share)}</td></tr>`,
        )
        .join('')
    : '<tr><td colspan="3" style="color:#6b7280">—</td></tr>';

  const layer2Html = x.layer2 ? renderLayer2(x.layer2) : '';

  const labelRows = x.labels.length
    ? x.labels
        .map(
          (l) =>
            `<tr><td>${esc(l.label)}</td><td style="text-align:right">${l.count}/${x.keyCount}</td><td style="text-align:right">${pct(l.fraction)}</td><td>${l.proposed ? '✓' : '·'}</td></tr>`,
        )
        .join('')
    : '<tr><td colspan="4" style="color:#6b7280">no labels for this key</td></tr>';

  const backdrop = document.createElement('div');
  backdrop.setAttribute(MARK, 'backdrop');
  backdrop.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.35);z-index:2147483646;';

  const panel = document.createElement('div');
  panel.setAttribute(MARK, 'panel');
  panel.style.cssText =
    'position:fixed;right:20px;top:20px;width:460px;max-height:88vh;overflow:auto;z-index:2147483647;background:#fff;color:#111827;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,0.3);padding:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:12px;line-height:1.5;';
  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <strong style="font-size:13px;">Auto Spendee — classifier debug</strong>
      <button ${MARK}="close" style="border:0;background:transparent;font-size:18px;cursor:pointer;color:#6b7280;line-height:1;">×</button>
    </div>
    <div style="padding:8px;border-radius:8px;background:${x.uncertain || x.stage === 'none' ? 'rgba(107,114,128,0.12)' : 'rgba(36,198,160,0.14)'};margin-bottom:10px;font-weight:600;">${esc(verdict)}</div>
    <div style="color:#6b7280;margin-bottom:2px;"><b style="color:#111827;">Note:</b> ${esc(x.note.slice(0, 160))}${x.note.length > 160 ? '…' : ''}</div>
    <div style="color:#6b7280;margin-bottom:2px;"><b style="color:#111827;">Amount:</b> ${amt(x.amount)} &nbsp; <b style="color:#111827;">Current:</b> ${esc(x.currentCategory)}</div>
    <div style="color:#6b7280;margin-bottom:2px;"><b style="color:#111827;">Matched stage:</b> ${esc(x.stage)} &nbsp; (${x.keyCount} training tx on this key)</div>
    <div style="color:#6b7280;margin-bottom:10px;"><b style="color:#111827;">keyExact:</b> ${esc(x.keyExact) || '∅'}<br><b style="color:#111827;">keyMerchant:</b> ${esc(x.keyMerchant) || '∅'}</div>
    <div style="font-weight:600;margin:8px 0 4px;">Matched patterns (evidence)</div>
    <table style="width:100%;border-collapse:collapse;"><thead><tr style="color:#6b7280;text-align:left;"><th>Category</th><th style="text-align:right">Count</th><th style="text-align:right">Amt fit</th><th style="text-align:right">Score</th><th>Amounts</th><th>Wallet</th></tr></thead><tbody>${matchedRows}</tbody></table>
    ${layer2Html}
    <div style="font-weight:600;margin:12px 0 4px;">Category scores</div>
    <table style="width:100%;border-collapse:collapse;"><thead><tr style="color:#6b7280;text-align:left;"><th>Category</th><th style="text-align:right">Score</th><th style="text-align:right">Share</th></tr></thead><tbody>${scoreRows}</tbody></table>
    <div style="font-weight:600;margin:12px 0 4px;">Labels</div>
    <table style="width:100%;border-collapse:collapse;"><thead><tr style="color:#6b7280;text-align:left;"><th>Label</th><th style="text-align:right">Seen</th><th style="text-align:right">Fraction</th><th>Set</th></tr></thead><tbody>${labelRows}</tbody></table>`;

  document.body.append(backdrop, panel);
}
