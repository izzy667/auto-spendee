// Full-screen settings / configuration page: browse the learned catalog
// (categories, labels, wallets) and manage automation rules.

import type { Rule } from './spendee/classify';
import {
  explainClassification,
  forgetWallet,
  mergeModels,
  reinforceModel,
  removePattern,
  type ClassifierModel,
  type Explanation,
} from './spendee/learn';
import {
  groupByTransaction,
  groupKeyOf,
  makeSuggestion,
  upsertSuggestion,
  type DismissedEntry,
  type Suggestion,
} from './spendee/review';
import { defaultSettings, normalizeSettings, type Settings } from './spendee/settings';
import type { Transaction } from './spendee/types';
import { clearAllData, getModel, getStore, saveModel, saveRules, saveSettings, setStore } from './spendee/storage';
import { buildIgnoredExport, mergeIgnored, parseIgnoredImport, renderIgnoredTable } from './ui/ignored-tab';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

function setStatus(message: string): void {
  const el = $('status');
  if (el) el.textContent = message;
}

// ── Tabs ──
function initTabs(): void {
  const nav = $('tabs');
  nav?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('button[data-tab]') as HTMLElement | null;
    if (!btn) return;
    const tab = btn.dataset.tab;
    nav.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('section').forEach((s) => s.classList.toggle('active', s.id === `tab-${tab}`));
  });
}

// ── Rendering ──
function renderCatalog(catalog: Awaited<ReturnType<typeof getStore>>['catalog']): void {
  const updated = $('updated');
  if (updated) {
    updated.textContent = catalog.updatedAt
      ? `Catalog updated ${new Date(catalog.updatedAt).toLocaleString()}`
      : 'Catalog never refreshed — open Spendee and click “Refresh categories” in the popup.';
  }

  const cats = $('categories');
  if (cats) {
    type Cat = (typeof catalog.categories)[number];
    const chip = (c: Cat) => `<span class="chip">${escapeHtml(c.name)} <small>${escapeHtml(c.id)}</small></span>`;
    const group = (title: string, items: Cat[]) =>
      items.length
        ? `<div class="cat-group"><div class="cat-group-title">${title} <span class="count">${items.length}</span></div><div class="chips">${items.map(chip).join('')}</div></div>`
        : '';
    cats.innerHTML = catalog.categories.length
      ? group('Expenses', catalog.categories.filter((c) => c.kind === 'expense')) +
        group('Income', catalog.categories.filter((c) => c.kind === 'income')) +
        group('Type not yet learned', catalog.categories.filter((c) => !c.kind))
      : '<p class="empty">No categories learned yet.</p>';
  }
  $('cat-count')!.textContent = String(catalog.categories.length);

  const labels = $('labels');
  if (labels) {
    labels.innerHTML = catalog.labels.length
      ? catalog.labels.map((l) => `<span class="chip">${escapeHtml(l.name)}</span>`).join('')
      : '<p class="empty">No labels learned yet.</p>';
  }
  $('label-count')!.textContent = String(catalog.labels.length);

  const wallets = $('wallets');
  if (wallets) {
    wallets.innerHTML = catalog.wallets.length
      ? `<table><thead><tr><th>Name</th><th>Wallet id</th></tr></thead><tbody>${catalog.wallets
          .map((w) => `<tr><td>${escapeHtml(w.name)}</td><td class="muted">${escapeHtml(w.id)}</td></tr>`)
          .join('')}</tbody></table>`
      : '<p class="empty">No wallets learned yet.</p>';
  }
  $('wallet-count')!.textContent = String(catalog.wallets.length);
}

function ruleSummary(rule: Rule): string {
  const conds: string[] = [];
  if (rule.noteContains) conds.push(`note contains “${rule.noteContains}”`);
  if (rule.notePattern) conds.push(`note ~ /${rule.notePattern}/`);
  if (rule.onlyUncategorized) conds.push('only uncategorized');
  const acts: string[] = [];
  if (rule.setCategory) acts.push(`→ ${rule.setCategory}`);
  if (rule.addLabels?.length) acts.push(`+labels ${rule.addLabels.join(', ')}`);
  if (rule.setTransferTo) acts.push(`→ transfer to ${rule.setTransferTo}`);
  return `${conds.join(' & ') || 'always'} ${acts.join(' ')}`.trim();
}

function renderRules(rules: Rule[]): void {
  $('rule-count')!.textContent = String(rules.length);
  const container = $('rules');
  if (!container) return;
  if (!rules.length) {
    container.innerHTML = '<p class="empty">No rules yet. Add one below.</p>';
    return;
  }
  container.innerHTML = `<table><thead><tr><th></th><th>Rule</th><th></th></tr></thead><tbody>${rules
    .map(
      (r) => `<tr>
        <td><input type="checkbox" data-toggle="${r.id}" ${r.enabled ? 'checked' : ''} /></td>
        <td>${escapeHtml(r.description || ruleSummary(r))}<br><small class="muted">${escapeHtml(ruleSummary(r))}</small></td>
        <td><button class="secondary" data-delete="${r.id}">Delete</button></td>
      </tr>`,
    )
    .join('')}</tbody></table>`;
}

// ── Model (learned classifier) ──
let currentModel: ClassifierModel | null = null;
let testWallet: string | null = null; // wallet context for the tester (full wallet-first → global)

/** Registry size, or a legacy marker for wallets learned before tracking existed. */
function trackedCell(model: ClassifierModel, walletId: string): string {
  const n = Object.keys(model.registry?.[walletId] ?? {}).length;
  return n > 0 ? String(n) : '<span class="muted" title="Learned before per-transaction tracking: re-learning counts these transactions once more">legacy</span>';
}

function renderModel(model: ClassifierModel): void {
  currentModel = model;
  const el = $('model-stats');
  if (!el) return;
  const perWallet = new Map<string, { cat: number; lab: number }>();
  for (const p of model.categoryPatterns) {
    const w = perWallet.get(p.walletId) ?? { cat: 0, lab: 0 };
    w.cat += 1;
    perWallet.set(p.walletId, w);
  }
  for (const p of model.labelPatterns) {
    const w = perWallet.get(p.walletId) ?? { cat: 0, lab: 0 };
    w.lab += 1;
    perWallet.set(p.walletId, w);
  }
  const walletIds = [...perWallet.keys()];
  // Default the tester context to the largest model; keep it valid across changes.
  if (!testWallet || !walletIds.includes(testWallet)) {
    testWallet = [...perWallet.entries()].sort((a, b) => b[1].cat - a[1].cat)[0]?.[0] ?? null;
  }

  if (perWallet.size === 0) {
    el.innerHTML = '<p class="empty">Model is empty. Learn from a Spendee screen to build it.</p>';
  } else {
    const wallets = [...perWallet.entries()]
      .map(([id, w]) => {
        const name = walletNames.get(id) ?? id;
        return `<tr data-select="${escapeHtml(id)}" class="${id === testWallet ? 'sel' : ''}">
          <td title="${escapeHtml(id)}">${escapeHtml(name)}</td>
          <td>${w.cat}</td>
          <td>${w.lab}</td>
          <td title="Transactions tracked by the per-transaction registry">${trackedCell(model, id)}</td>
          <td style="text-align:right"><button class="secondary" data-forget="${escapeHtml(id)}">Delete</button></td>
        </tr>`;
      })
      .join('');
    el.innerHTML = `<p class="muted">Learned ${model.learnedAt ? new Date(model.learnedAt).toLocaleString() : 'never'} · ${model.categoryPatterns.length} category + ${model.labelPatterns.length} label patterns. <span class="muted">Click a wallet to browse its patterns.</span></p>
      <table><thead><tr><th>Wallet</th><th>Category patterns</th><th>Label patterns</th><th>Tracked tx</th><th></th></tr></thead><tbody>${wallets}</tbody></table>`;
  }
  updateCheckLabel();
}

function updateCheckLabel(): void {
  const lbl = $('check-wallet-label');
  if (lbl) lbl.textContent = testWallet ? (walletNames.get(testWallet) ?? testWallet) : '—';
}

function closePatternsModal(): void {
  document.querySelectorAll('[data-patterns-modal]').forEach((n) => n.remove());
}

/** Open a separate modal browsing one wallet's learned patterns. Clicking a
 *  pattern loads it into the tester (with this wallet as context) and runs it. */
function openPatternsModal(walletId: string): void {
  if (!currentModel) return;
  const model = currentModel;
  closePatternsModal();
  const name = walletNames.get(walletId) ?? walletId;
  const row = (kind: 'category' | 'label', target: string, keyExact: string, count: number, amounts: number[]) => {
    const sum = amounts.reduce((a, b) => a + b, 0);
    const sign = sum > 0 ? 'income' : sum < 0 ? 'expense' : '';
    const tag = sign ? ` <span class="kind-tag ${sign}">${sign}</span>` : '';
    const search = escapeHtml(`${keyExact} ${target}`.toLowerCase());
    const sample = amounts.find((a) => Number.isFinite(a));
    const dataAmount = sample !== undefined ? String(sample) : '';
    const del = `<button class="pat-del" title="Delete this pattern" data-del-kind="${kind}" data-del-key="${escapeHtml(keyExact)}" data-del-target="${escapeHtml(target)}">×</button>`;
    return `<tr data-search="${search}" data-note="${escapeHtml(keyExact)}" data-amount="${escapeHtml(dataAmount)}"><td>${escapeHtml(target)}${tag}</td><td class="muted">${escapeHtml(keyExact)}</td><td style="text-align:right">${count}</td><td style="text-align:right">${del}</td></tr>`;
  };
  const rowsFor = (patterns: typeof model.categoryPatterns, kind: 'category' | 'label') =>
    patterns
      .filter((p) => p.walletId === walletId)
      .sort((a, b) => b.count - a.count)
      .map((p) => row(kind, p.target, p.keyExact, p.count, p.amounts))
      .join('');
  const cats = rowsFor(model.categoryPatterns, 'category');
  const labs = rowsFor(model.labelPatterns, 'label');

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.dataset.patternsModal = '1';
  backdrop.innerHTML = `<div class="modal">
    <div class="modal-head"><h3>Patterns — ${escapeHtml(name)}</h3><button class="modal-close" title="Close">×</button></div>
    <div class="muted" style="font-size:12px;">Click a row to test it; click × to delete a single pattern.</div>
    <input class="filter" placeholder="Filter by note key or category…" />
    <div class="pat-scroll"><table><thead><tr><th>Category</th><th>Note key (keyExact)</th><th style="text-align:right">Count</th><th></th></tr></thead><tbody>${cats || '<tr><td colspan="4" class="muted">no category patterns</td></tr>'}</tbody></table></div>
    <h4 style="font-size:12px;margin:14px 0 4px;">Label patterns</h4>
    <div class="pat-scroll"><table><thead><tr><th>Label</th><th>Note key (keyExact)</th><th style="text-align:right">Count</th><th></th></tr></thead><tbody>${labs || '<tr><td colspan="4" class="muted">no label patterns</td></tr>'}</tbody></table></div>
  </div>`;

  backdrop.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === backdrop || t.closest('.modal-close')) {
      closePatternsModal();
      return;
    }
    // Delete a single pattern.
    const del = t.closest('button[data-del-target]') as HTMLElement | null;
    if (del && currentModel) {
      const next = removePattern(currentModel, {
        kind: del.dataset.delKind as 'category' | 'label',
        walletId,
        keyExact: del.dataset.delKey ?? '',
        target: del.dataset.delTarget ?? '',
      });
      void saveModel(next).then(() => {
        renderModel(next);
        openPatternsModal(walletId);
      });
      return;
    }
    const prow = t.closest('tr[data-note]') as HTMLElement | null;
    if (!prow) return;
    testWallet = walletId;
    const noteInput = $<HTMLInputElement>('check-note');
    const amtInput = $<HTMLInputElement>('check-amount');
    if (noteInput) noteInput.value = prow.dataset.note ?? '';
    if (amtInput) amtInput.value = prow.dataset.amount ?? '';
    closePatternsModal();
    updateCheckLabel();
    $<HTMLButtonElement>('check-run')?.click();
    $('check-result')?.scrollIntoView({ block: 'nearest' });
  });
  backdrop.addEventListener('input', (e) => {
    const inp = e.target as HTMLElement;
    if (!inp.classList.contains('filter')) return;
    const term = (inp as HTMLInputElement).value.toLowerCase().trim();
    backdrop.querySelectorAll<HTMLElement>('tr[data-search]').forEach((r) => {
      r.style.display = !term || (r.dataset.search ?? '').includes(term) ? '' : 'none';
    });
  });

  document.body.appendChild(backdrop);
}

function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ── Tuning (declined suggestions, grouped per transaction) ──
const selectStyle = 'padding:4px 6px;border:1px solid var(--border);border-radius:6px;background:transparent;color:inherit;max-width:160px;';

function renderDeclined(items: Suggestion[]): void {
  const groups = groupByTransaction(items);
  $('retrain-count')!.textContent = String(groups.size);
  const el = $('declined');
  if (!el) return;
  if (groups.size === 0) {
    el.innerHTML = '<p class="empty">No declined transactions.</p>';
    return;
  }
  const rows = [...groups.entries()]
    .map(([txKey, sugs]) => {
      const base = sugs[0];
      const declinedCat = sugs.find((s) => s.kind === 'category')?.value ?? '';
      const declinedLabels = sugs.filter((s) => s.kind === 'label').map((s) => s.value);
      const wallet = walletNames.get(base.walletId) ?? base.walletId.slice(0, 8);

      const catOptions = [...new Set([...(declinedCat ? [declinedCat] : []), ...availableCategories])];
      const categorySelect = `<select data-field="category" style="${selectStyle}"><option value="">— none —</option>${catOptions
        .map((c) => `<option value="${escapeHtml(c)}" ${c === declinedCat ? 'selected' : ''}>${escapeHtml(c)}</option>`)
        .join('')}</select>`;

      const labelOptions = [...new Set([...declinedLabels, ...availableLabels])];
      const labelChecks = labelOptions.length
        ? labelOptions
            .map(
              (l) =>
                `<label style="display:inline-flex;align-items:center;gap:3px;margin:0 8px 3px 0;white-space:nowrap;"><input type="checkbox" data-label="${escapeHtml(l)}" ${declinedLabels.includes(l) ? 'checked' : ''} /> ${escapeHtml(l)}</label>`,
            )
            .join('')
        : '<span class="muted">no labels learned yet</span>';

      return `<tr data-txkey="${escapeHtml(txKey)}">
        <td>${escapeHtml(wallet)}</td>
        <td title="${escapeHtml(base.note)}">${escapeHtml(base.note.slice(0, 44))}</td>
        <td>${escapeHtml(base.amount)}</td>
        <td class="muted">${escapeHtml(base.fromCategory)}</td>
        <td>${categorySelect}</td>
        <td style="max-width:280px;">${labelChecks}</td>
        <td style="white-space:nowrap"><button data-approve="${escapeHtml(txKey)}">Queue</button> <button class="secondary" data-reject="${escapeHtml(txKey)}">Reject</button></td>
      </tr>`;
    })
    .join('');
  el.innerHTML = `<table>
    <thead><tr><th>Wallet</th><th>Note</th><th>Amount</th><th>Current</th><th>Category</th><th>Labels</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

function initRetraining(): void {
  $('declined')?.addEventListener('click', async (e) => {
    const approveBtn = (e.target as HTMLElement).closest('button[data-approve]') as HTMLElement | null;
    const rejectBtn = (e.target as HTMLElement).closest('button[data-reject]') as HTMLElement | null;
    const txKey = approveBtn?.dataset.approve ?? rejectBtn?.dataset.reject;
    if (!txKey) return;

    const store = await getStore();
    const group = store.declined.filter((s) => groupKeyOf(s) === txKey);
    const stillDeclined = store.declined.filter((s) => groupKeyOf(s) !== txKey);

    if (rejectBtn) {
      declined = stillDeclined;
      await setStore({ ...store, declined });
      renderDeclined(declined);
      return;
    }

    const base = group[0];
    const row = approveBtn!.closest('tr');
    if (!base || !row) return;
    const category = (row.querySelector('[data-field="category"]') as HTMLSelectElement).value.trim();
    const labels = [...row.querySelectorAll<HTMLInputElement>('input[data-label]:checked')].map((i) => i.dataset.label ?? '');
    if (!category && labels.length === 0) {
      setStatus('Pick a category or at least one label before queuing.');
      return;
    }
    const meta = { note: base.note, amount: base.amount, fromCategory: base.fromCategory };
    const identity = { txId: base.txId, txHash: base.txHash };
    const queue = (kind: 'category' | 'label', value: string) =>
      makeSuggestion(base.walletId, base.fingerprint, meta, kind, value, false, Date.now(), identity);
    let approved = store.approved;
    if (category) approved = upsertSuggestion(approved, queue('category', category));
    for (const label of labels) approved = upsertSuggestion(approved, queue('label', label));
    // Learn from the correction: reinforce the model with the fixed category/labels.
    const model = reinforceModel(store.model, base.walletId, base.note, base.amount, category || undefined, labels, Date.now());

    declined = stillDeclined;
    await setStore({ ...store, declined, approved, model });
    renderDeclined(declined);
    setStatus('Queued and learned — run “Process approved” on the wallet screen to apply it.');
  });
}

// ── Ignored (dismissed suggestions) ──
function renderIgnored(entries: readonly DismissedEntry[]): void {
  $('ignored-count')!.textContent = String(entries.length);
  const el = $('ignored');
  if (el) el.innerHTML = renderIgnoredTable(entries, walletNames, escapeHtml);
  applyIgnoredFilter();
}

function applyIgnoredFilter(): void {
  const term = ($<HTMLInputElement>('ignored-search')?.value ?? '').toLowerCase().trim();
  $('ignored')?.querySelectorAll<HTMLElement>('tr[data-search]').forEach((r) => {
    r.style.display = !term || (r.dataset.search ?? '').includes(term) ? '' : 'none';
  });
}

async function saveDismissed(dismissed: DismissedEntry[]): Promise<void> {
  const store = await getStore();
  await setStore({ ...store, dismissed });
  renderIgnored(dismissed);
}

function initIgnored(): void {
  $('ignored-search')?.addEventListener('input', applyIgnoredFilter);
  $('ignored')?.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('button[data-restore]') as HTMLElement | null;
    if (!btn) return;
    const key = btn.dataset.restore ?? '';
    await saveDismissed((await getStore()).dismissed.filter((d) => d.key !== key));
    setStatus('Restored — the suggestion is shown again on the wallet screen.');
  });
  $('ignored-restore-all')?.addEventListener('click', async () => {
    const count = (await getStore()).dismissed.length;
    if (count === 0) return;
    if (!confirm(`Restore all ${count} ignored suggestions? Export the list first if you may want it back.`)) return;
    await saveDismissed([]);
    setStatus(`Restored ${count} ignored suggestions.`);
  });
  $('ignored-export')?.addEventListener('click', async () => {
    const { dismissed } = await getStore();
    download('auto-spendee-ignored.json', JSON.stringify(buildIgnoredExport(dismissed, Date.now()), null, 2));
  });
  $('ignored-import-btn')?.addEventListener('click', () => $<HTMLInputElement>('ignored-import')?.click());
  $('ignored-import')?.addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      const incoming = parseIgnoredImport(JSON.parse(await file.text()));
      const { merged, added } = mergeIgnored((await getStore()).dismissed, incoming);
      await saveDismissed(merged);
      setStatus(`Imported ${added} new ignored suggestions (${incoming.length - added} already present).`);
    } catch (error) {
      setStatus(`Import failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

function activateTab(name: string): void {
  const nav = $('tabs');
  nav?.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('section').forEach((s) => s.classList.toggle('active', s.id === `tab-${name}`));
}

// ── State ──
let rules: Rule[] = [];
let declined: Suggestion[] = [];
let settings: Settings = defaultSettings();
let availableCategories: string[] = [];
let availableLabels: string[] = [];
let walletNames = new Map<string, string>();

const TRANSFER_PREFIX = 'Transfer → ';

async function load(): Promise<void> {
  const store = await getStore();
  rules = store.rules;
  declined = store.declined;
  settings = store.settings;
  walletNames = new Map(store.catalog.wallets.map((w) => [w.id, w.name]));
  availableCategories = [
    ...new Set([
      ...store.catalog.categories.map((c) => c.name),
      ...store.model.categoryPatterns.map((p) => p.target).filter((t) => !t.startsWith(TRANSFER_PREFIX)),
    ]),
  ].sort((a, b) => a.localeCompare(b));
  availableLabels = [
    ...new Set([...store.catalog.labels.map((l) => l.name), ...store.model.labelPatterns.map((p) => p.target)]),
  ].sort((a, b) => a.localeCompare(b));
  const dlCat = $('dl-categories');
  if (dlCat) dlCat.innerHTML = availableCategories.map((c) => `<option value="${escapeHtml(c)}"></option>`).join('');
  const dlWal = $('dl-wallets');
  if (dlWal) dlWal.innerHTML = [...walletNames.values()].map((n) => `<option value="${escapeHtml(n)}"></option>`).join('');
  renderConfig(settings);
  renderCatalog(store.catalog);
  renderRules(rules);
  renderModel(store.model);
  renderDeclined(declined);
  renderIgnored(store.dismissed);
  if (location.hash === '#tuning') activateTab('tuning');
}

function initRuleForm(): void {
  const form = $('rule-form') as HTMLFormElement | null;
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const str = (k: string) => String(data.get(k) ?? '').trim();
    const setCategory = str('setCategory');
    const addLabels = str('addLabels').split(',').map((s) => s.trim()).filter(Boolean);
    const setTransferTo = str('setTransferTo');
    if (!setCategory && addLabels.length === 0 && !setTransferTo) {
      setStatus('A rule needs a category, a label, or a transfer destination to set.');
      return;
    }
    const rule: Rule = {
      id: crypto.randomUUID(),
      enabled: true,
      description: str('description') || undefined,
      noteContains: str('noteContains') || undefined,
      notePattern: str('notePattern') || undefined,
      onlyUncategorized: data.get('onlyUncategorized') === 'on',
      setCategory: setCategory || undefined,
      addLabels: addLabels.length ? addLabels : undefined,
      setTransferTo: setTransferTo || undefined,
    };
    rules = [...rules, rule];
    await saveRules(rules);
    renderRules(rules);
    form.reset();
    setStatus('Rule added.');
  });
}

function initRuleActions(): void {
  $('rules')?.addEventListener('click', async (e) => {
    const del = (e.target as HTMLElement).closest('button[data-delete]') as HTMLElement | null;
    if (del) {
      rules = rules.filter((r) => r.id !== del.dataset.delete);
      await saveRules(rules);
      renderRules(rules);
    }
  });
  $('rules')?.addEventListener('change', async (e) => {
    const toggle = (e.target as HTMLElement).closest('input[data-toggle]') as HTMLInputElement | null;
    if (toggle) {
      rules = rules.map((r) => (r.id === toggle.dataset.toggle ? { ...r, enabled: toggle.checked } : r));
      await saveRules(rules);
    }
  });
}

function initModelActions(): void {
  $('model-export')?.addEventListener('click', async () => {
    const model = await getModel();
    download('auto-spendee-model.json', JSON.stringify(model, null, 2));
  });
  $('model-import-btn')?.addEventListener('click', () => ($('model-import') as HTMLInputElement | null)?.click());
  $('model-import')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const imported = JSON.parse(await file.text()) as ClassifierModel;
      if (imported.version !== 1 || !Array.isArray(imported.categoryPatterns)) {
        throw new Error('Not a valid Auto Spendee model file.');
      }
      const merged = mergeModels(await getModel(), imported);
      await saveModel(merged);
      renderModel(merged);
      setStatus('Model imported and merged.');
    } catch (error) {
      setStatus(`Import failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  // Delegated: delete one wallet's learned model (the table is re-rendered).
  $('model-stats')?.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('button[data-forget]') as HTMLElement | null;
    if (!btn) return;
    const walletId = btn.dataset.forget ?? '';
    const name = walletNames.get(walletId) ?? walletId;
    if (!confirm(`Delete the learned model for “${name}”? This removes its patterns from the extension's memory (it does not touch Spendee).`)) return;
    const model = forgetWallet(await getModel(), walletId);
    await saveModel(model);
    renderModel(model);
    setStatus(`Deleted the learned model for ${name}.`);
  });
}

function initDangerZone(): void {
  $('delete-all')?.addEventListener('click', async () => {
    if (!confirm('Delete ALL Auto Spendee data (model, catalog, rules, queues)? This cannot be undone.')) return;
    await clearAllData();
    await load();
    setStatus('All extension data deleted.');
  });
}

// ── Classifier tester (Model tab) ──
const num = (n: number): string => (Math.round(n * 100) / 100).toString();

function renderCheckResult(x: Explanation): string {
  const verdict =
    x.stage === 'none'
      ? 'No matching precedent (novel) → none'
      : x.uncertain
        ? `Uncertain → none (confidence ${pct(x.confidence)} < threshold ${pct(x.threshold)})`
        : `Proposed: ${escapeHtml(x.winner ?? '')} (confidence ${pct(x.confidence)} ≥ ${pct(x.threshold)})`;
  const dim = x.uncertain || x.stage === 'none';
  const matched = x.matched.length
    ? x.matched
        .map((m) => {
          const name = m.excluded ? `<s>${escapeHtml(m.target)}</s>` : escapeHtml(m.target);
          const src = m.excluded ? 'wrong type' : escapeHtml(m.walletId.slice(0, 8));
          return `<tr${m.excluded ? ' style="opacity:.55"' : ''}><td>${name}</td><td style="text-align:right">${m.count}</td><td style="text-align:right">${pct(m.closeness)}</td><td style="text-align:right">${num(m.contribution)}</td><td class="muted">${src}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="5" class="muted">no matching patterns</td></tr>';
  const scores = x.categoryScores.length
    ? x.categoryScores
        .map((s) => `<tr><td>${escapeHtml(s.target)}</td><td style="text-align:right">${num(s.score)}</td><td style="text-align:right">${pct(s.share)}</td></tr>`)
        .join('')
    : '<tr><td colspan="3" class="muted">—</td></tr>';
  const labels = x.labels.length
    ? x.labels
        .map(
          (l) =>
            `<tr><td>${escapeHtml(l.label)}</td><td style="text-align:right">${l.count}/${x.keyCount}</td><td style="text-align:right">${pct(l.fraction)}</td><td>${l.proposed ? '✓' : '·'}</td></tr>`,
        )
        .join('')
    : '<tr><td colspan="4" class="muted">no labels for this key</td></tr>';
  return `
    <div class="verdict${dim ? ' dim' : ''}">${escapeHtml(verdict)}</div>
    <div class="sub">Stage: <b>${escapeHtml(x.stage)}</b> · ${x.keyCount} training tx on this key · keyExact: ${escapeHtml(x.keyExact) || '∅'} · keyMerchant: ${escapeHtml(x.keyMerchant) || '∅'}</div>
    <h4>Matched patterns (evidence)</h4>
    <table><thead><tr><th>Category</th><th style="text-align:right">Count</th><th style="text-align:right">Amt fit</th><th style="text-align:right">Score</th><th>Wallet</th></tr></thead><tbody>${matched}</tbody></table>
    <h4>Category scores</h4>
    <table><thead><tr><th>Category</th><th style="text-align:right">Score</th><th style="text-align:right">Share</th></tr></thead><tbody>${scores}</tbody></table>
    <h4>Labels</h4>
    <table><thead><tr><th>Label</th><th style="text-align:right">Seen</th><th style="text-align:right">Fraction</th><th>Set</th></tr></thead><tbody>${labels}</tbody></table>`;
}

function initModelCheck(): void {
  const run = async () => {
    const note = ($<HTMLInputElement>('check-note')?.value ?? '').trim();
    const amount = ($<HTMLInputElement>('check-amount')?.value ?? '').trim();
    const walletId = testWallet ?? ''; // wallet context; full wallet-first → global hierarchy
    const out = $('check-result');
    if (!out) return;
    if (!note) {
      out.innerHTML = '<p class="muted">Enter a transaction note first.</p>';
      return;
    }
    const model = await getModel();
    if (model.categoryPatterns.length === 0 && model.labelPatterns.length === 0) {
      out.innerHTML = '<p class="muted">Model is empty — use “Learn transactions” in the popup first.</p>';
      return;
    }
    const tx: Transaction = { date: '', note, amount, indexInGroup: 0, categoryId: '', categoryName: '', labels: [] };
    const x = explainClassification(tx, model, walletId, settings.categorizationThreshold, settings.crossWalletMatching);
    out.innerHTML = renderCheckResult(x);
  };
  $('check-run')?.addEventListener('click', () => void run());
  for (const id of ['check-note', 'check-amount']) {
    $(id)?.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter') void run();
    });
  }
}

function initModelBrowse(): void {
  // Click a wallet row → open its patterns in a separate modal.
  $('model-stats')?.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t.closest('button[data-forget]')) return; // delete is handled separately
    const row = t.closest('tr[data-select]') as HTMLElement | null;
    if (row?.dataset.select) openPatternsModal(row.dataset.select);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePatternsModal();
  });
}

// ── Configuration ──
const pct = (v: number): string => `${Math.round(v * 100)}%`;

function renderConfig(s: Settings): void {
  const catT = $<HTMLInputElement>('cfg-cat-threshold');
  if (catT) catT.value = String(Math.round(s.categorizationThreshold * 100));
  $('cfg-cat-threshold-val')!.textContent = pct(s.categorizationThreshold);

  const autoT = $<HTMLInputElement>('cfg-auto-threshold');
  if (autoT) {
    autoT.value = String(Math.round(s.autoApproveThreshold * 100));
    autoT.disabled = !s.autoApprove; // read-only unless auto approve is on
  }
  $('cfg-auto-threshold-val')!.textContent = pct(s.autoApproveThreshold);
  $('cfg-auto-threshold-row')?.classList.toggle('disabled', !s.autoApprove);

  const auto = $<HTMLInputElement>('cfg-auto-approve');
  if (auto) auto.checked = s.autoApprove;
  $('cfg-auto-approve-state')!.textContent = s.autoApprove ? 'Enabled' : 'Disabled';

  const transfer = $<HTMLInputElement>('cfg-transfer');
  if (transfer) transfer.checked = s.transferCategorization;
  $('cfg-transfer-state')!.textContent = s.transferCategorization ? 'Enabled' : 'Disabled';

  const cross = $<HTMLInputElement>('cfg-cross-wallet');
  if (cross) cross.checked = s.crossWalletMatching;
  $('cfg-cross-wallet-state')!.textContent = s.crossWalletMatching ? 'Enabled' : 'Disabled';

  const debugIds = $<HTMLInputElement>('cfg-debug-txids');
  if (debugIds) debugIds.checked = s.debugTxIds;
  $('cfg-debug-txids-state')!.textContent = s.debugTxIds ? 'Enabled' : 'Disabled';

  const retries = $<HTMLInputElement>('cfg-retries');
  if (retries) retries.value = String(s.processRetries);

  const highlight = $<HTMLInputElement>('cfg-highlight-none');
  if (highlight) highlight.checked = s.highlightNoMatch;
  $('cfg-highlight-none-state')!.textContent = s.highlightNoMatch ? 'Enabled' : 'Disabled';
}

async function updateSettings(patch: Partial<Settings>): Promise<void> {
  settings = normalizeSettings({ ...settings, ...patch });
  await saveSettings(settings);
  renderConfig(settings);
  setStatus('Configuration saved.');
}

function initConfig(): void {
  // Sliders: update the label live while dragging, persist on release.
  const liveLabel = (id: string, valId: string) =>
    $(id)?.addEventListener('input', (e) => {
      $(valId)!.textContent = pct(Number((e.target as HTMLInputElement).value) / 100);
    });
  liveLabel('cfg-cat-threshold', 'cfg-cat-threshold-val');
  liveLabel('cfg-auto-threshold', 'cfg-auto-threshold-val');

  $('cfg-cat-threshold')?.addEventListener('change', (e) =>
    void updateSettings({ categorizationThreshold: Number((e.target as HTMLInputElement).value) / 100 }),
  );
  $('cfg-auto-threshold')?.addEventListener('change', (e) =>
    void updateSettings({ autoApproveThreshold: Number((e.target as HTMLInputElement).value) / 100 }),
  );
  $('cfg-auto-approve')?.addEventListener('change', (e) =>
    void updateSettings({ autoApprove: (e.target as HTMLInputElement).checked }),
  );
  $('cfg-transfer')?.addEventListener('change', (e) =>
    void updateSettings({ transferCategorization: (e.target as HTMLInputElement).checked }),
  );
  $('cfg-cross-wallet')?.addEventListener('change', (e) =>
    void updateSettings({ crossWalletMatching: (e.target as HTMLInputElement).checked }),
  );
  $('cfg-debug-txids')?.addEventListener('change', (e) =>
    void updateSettings({ debugTxIds: (e.target as HTMLInputElement).checked }),
  );
  $('cfg-retries')?.addEventListener('change', (e) =>
    void updateSettings({ processRetries: Number((e.target as HTMLInputElement).value) }),
  );
  $('cfg-highlight-none')?.addEventListener('change', (e) =>
    void updateSettings({ highlightNoMatch: (e.target as HTMLInputElement).checked }),
  );
}

initTabs();
initConfig();
initRuleForm();
initRuleActions();
initModelActions();
initRetraining();
initIgnored();
initDangerZone();
initModelCheck();
initModelBrowse();
void load();
