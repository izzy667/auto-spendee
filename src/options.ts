// Full-screen settings / configuration page: browse the learned catalog
// (categories, labels, wallets) and manage automation rules.

import type { Rule } from './spendee/classify';
import { mergeModels, reinforceModel, type ClassifierModel } from './spendee/learn';
import { groupByTransaction, makeSuggestion, upsertSuggestion, type Suggestion } from './spendee/review';
import { getModel, getStore, saveModel, saveRules, setStore } from './spendee/storage';
import { sendToSpendee } from './ui/spendee-tab';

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
      : 'Catalog never refreshed — open Spendee and click “Refresh from Spendee”.';
  }

  const cats = $('categories');
  if (cats) {
    cats.innerHTML = catalog.categories.length
      ? catalog.categories.map((c) => `<span class="chip">${escapeHtml(c.name)} <small>${escapeHtml(c.id)}</small></span>`).join('')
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
function renderModel(model: ClassifierModel): void {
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
  if (perWallet.size === 0) {
    el.innerHTML = '<p class="empty">Model is empty. Learn from a Spendee screen to build it.</p>';
    return;
  }
  const wallets = [...perWallet.entries()]
    .map(([id, w]) => `<tr><td class="muted">${escapeHtml(id)}</td><td>${w.cat}</td><td>${w.lab}</td></tr>`)
    .join('');
  el.innerHTML = `<p class="muted">Learned ${model.learnedAt ? new Date(model.learnedAt).toLocaleString() : 'never'} · ${model.categoryPatterns.length} category + ${model.labelPatterns.length} label patterns.</p>
    <table><thead><tr><th>Wallet</th><th>Category patterns</th><th>Label patterns</th></tr></thead><tbody>${wallets}</tbody></table>`;
}

function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function confidencePct(c: number): string {
  return `${Math.round(c * 100)}%`;
}

function renderPredictions(predictions: Awaited<ReturnType<typeof classifyScreen>>): void {
  const el = $('model-predictions');
  if (!el || !predictions) return;
  const proposed = predictions.filter((p) => p.change && !p.outcome.uncertain);
  const uncertain = predictions.filter((p) => p.outcome.uncertain);
  const row = (p: (typeof predictions)[number]) => {
    const target = p.change?.transfer ? `Transfer → ${p.change.transfer.toWallet}` : p.outcome.category ?? '—';
    const labels = p.outcome.labels.length ? ` +[${p.outcome.labels.join(', ')}]` : '';
    return `<tr><td class="note" title="${escapeHtml(p.transaction.note)}">${escapeHtml(p.transaction.note)}</td>
      <td>${escapeHtml(p.transaction.categoryName)}</td>
      <td>${escapeHtml(target + labels)}</td>
      <td>${confidencePct(p.outcome.confidence)}</td></tr>`;
  };
  el.innerHTML = `
    <h2>Proposed <span class="count">${proposed.length}</span></h2>
    ${proposed.length ? `<table><thead><tr><th>Note</th><th>Current</th><th>Proposed</th><th>Conf.</th></tr></thead><tbody>${proposed.map(row).join('')}</tbody></table>` : '<p class="empty">Nothing confidently proposed.</p>'}
    <h2>Uncertain — needs your review <span class="count">${uncertain.length}</span></h2>
    ${uncertain.length ? `<table><thead><tr><th>Note</th><th>Current</th><th>Top candidates</th><th>Conf.</th></tr></thead><tbody>${uncertain.map((p) => `<tr><td class="note" title="${escapeHtml(p.transaction.note)}">${escapeHtml(p.transaction.note)}</td><td>${escapeHtml(p.transaction.categoryName)}</td><td>${escapeHtml(p.outcome.alternatives.map((a) => a.target).join(' / '))}</td><td>${confidencePct(p.outcome.confidence)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">No uncertain transactions.</p>'}`;
}

async function classifyScreen() {
  const response = await sendToSpendee({ type: 'CLASSIFY' });
  if (response.type === 'CLASSIFY_RESULT') return response.predictions;
  if (response.type === 'ERROR') setStatus(`Error: ${response.message}`);
  return null;
}

// ── Retraining (declined suggestions, grouped per transaction) ──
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
    const group = store.declined.filter((s) => s.txKey === txKey);
    const stillDeclined = store.declined.filter((s) => s.txKey !== txKey);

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
    let approved = store.approved;
    if (category) {
      approved = upsertSuggestion(approved, makeSuggestion(base.walletId, base.fingerprint, meta, 'category', category, false, Date.now()));
    }
    for (const label of labels) {
      approved = upsertSuggestion(approved, makeSuggestion(base.walletId, base.fingerprint, meta, 'label', label, false, Date.now()));
    }
    // Learn from the correction: reinforce the model with the fixed category/labels.
    const model = reinforceModel(store.model, base.walletId, base.note, base.amount, category || undefined, labels, Date.now());

    declined = stillDeclined;
    await setStore({ ...store, declined, approved, model });
    renderDeclined(declined);
    setStatus('Queued and learned — run “Process approved” on the wallet screen to apply it.');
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
let availableCategories: string[] = [];
let availableLabels: string[] = [];
let walletNames = new Map<string, string>();

const TRANSFER_PREFIX = 'Transfer → ';

async function load(): Promise<void> {
  const store = await getStore();
  rules = store.rules;
  declined = store.declined;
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
  renderCatalog(store.catalog);
  renderRules(rules);
  renderModel(store.model);
  renderDeclined(declined);
  if (location.hash === '#retraining') activateTab('retraining');
}

async function refreshFromSpendee(): Promise<void> {
  setStatus('Refreshing from Spendee…');
  try {
    const response = await sendToSpendee({ type: 'REFRESH_CATALOG' });
    if (response.type === 'CATALOG_RESULT') {
      renderCatalog(response.catalog);
      const a = response.added;
      const parts = [
        a.categories.length ? `${a.categories.length} categories` : '',
        a.labels.length ? `${a.labels.length} labels` : '',
        a.wallets.length ? `${a.wallets.length} wallets` : '',
      ].filter(Boolean);
      setStatus(parts.length ? `Learned new: ${parts.join(', ')}.` : 'Catalog up to date — nothing new.');
    } else if (response.type === 'ERROR') {
      setStatus(`Error: ${response.message}`);
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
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
  $('model-classify')?.addEventListener('click', async () => {
    setStatus('Classifying current Spendee screen… (loading the full list can take a few seconds)');
    try {
      const predictions = await classifyScreen();
      if (!predictions) return; // classifyScreen already reported an ERROR response
      renderPredictions(predictions);
      const proposed = predictions.filter((p) => p.change && !p.outcome.uncertain).length;
      const uncertain = predictions.filter((p) => p.outcome.uncertain).length;
      setStatus(
        `Classified ${predictions.length} transaction(s): ${proposed} proposed, ${uncertain} uncertain.` +
          (proposed + uncertain === 0 ? ' Nothing to change — this screen may already be classified, or has no learned precedent.' : ''),
      );
    } catch (error) {
      setStatus(
        `Cannot reach a Spendee transactions tab. Open app.spendee.com, reload that page (extension reloads don't update already-open tabs), then retry. [${error instanceof Error ? error.message : String(error)}]`,
      );
    }
  });
}

initTabs();
initRuleForm();
initRuleActions();
initModelActions();
initRetraining();
$('refresh')?.addEventListener('click', refreshFromSpendee);
void load();
