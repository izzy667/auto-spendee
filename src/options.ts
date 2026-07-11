// Full-screen settings / configuration page: browse the learned catalog
// (categories, labels, wallets) and manage automation rules.

import type { Rule } from './spendee/classify';
import { getStore, saveRules } from './spendee/storage';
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

// ── State ──
let rules: Rule[] = [];

async function load(): Promise<void> {
  const store = await getStore();
  rules = store.rules;
  renderCatalog(store.catalog);
  renderRules(rules);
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

initTabs();
initRuleForm();
initRuleActions();
$('refresh')?.addEventListener('click', refreshFromSpendee);
void load();
