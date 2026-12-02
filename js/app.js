import { firebaseConfig } from './firebase-config.js';
import {
  initFirebase, onUser, login, logout, setUid, seedIfNeeded, subscribe, setErrorHandler,
  addItem, updateItem, deleteItem, Timestamp, serverTimestamp,
} from './db.js';
import {
  fmtDur, fmtRange, parseHM, splitHM, fmtDate, fmtDateShort, dateKey, fmtClock, fmtPct, esc,
} from './format.js';
import { describe, shareWithin, makeBins, countInBins } from './stats.js';

// ---------------------------------------------------------------------------
// Constantes et état
// ---------------------------------------------------------------------------

const SPECIES = [
  { id: 'chien', label: 'Chien' },
  { id: 'chat', label: 'Chat' },
  { id: 'lapin', label: 'Lapin' },
];
const ROLES = ['Vétérinaire', 'ASV'];
const PERIODS = [
  { id: 'all', label: 'Toute la période' },
  { id: '7', label: '7 derniers jours' },
  { id: '30', label: '30 derniers jours' },
  { id: '90', label: '3 derniers mois' },
  { id: '365', label: '12 derniers mois' },
  { id: 'custom', label: 'Personnalisée…' },
];
const HISTORY_PAGE = 100;

const state = {
  user: null,
  categories: [],
  acts: [],
  people: [],
  records: [],
  route: 'historique',
  filters: { period: 'all', from: '', to: '', categoryId: '', actId: '', species: '', personId: '' },
  historyLimit: HISTORY_PAGE,
  selectedActId: null,
  compare: { type: 'acts', a: '', b: '', actId: '' },
};

let unsubscribers = [];
let charts = [];
let installPrompt = null;

const $ = sel => document.querySelector(sel);
const view = $('#view');

// ---------------------------------------------------------------------------
// Accès aux données
// ---------------------------------------------------------------------------

const speciesLabel = id => SPECIES.find(s => s.id === id)?.label ?? id;
const catById = id => state.categories.find(c => c.id === id);
const actById = id => state.acts.find(a => a.id === id);
const personById = id => state.people.find(p => p.id === id);
const actName = id => actById(id)?.name ?? '(acte inconnu)';
const personName = id => personById(id)?.name ?? '(personne inconnue)';
const catName = id => catById(id)?.name ?? 'Sans catégorie';

const byName = (a, b) => a.name.localeCompare(b.name, 'fr');

function sortedCategories() {
  return [...state.categories].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || byName(a, b));
}

// Actes groupés par catégorie, dans l'ordre des catégories, plus un groupe pour les orphelins.
function actsByCategory(acts) {
  const groups = sortedCategories().map(c => ({ category: c, acts: acts.filter(a => a.categoryId === c.id) }));
  const orphans = acts.filter(a => !catById(a.categoryId));
  if (orphans.length) groups.push({ category: { id: '', name: 'Sans catégorie' }, acts: orphans });
  return groups.filter(g => g.acts.length);
}

function actUsage() {
  const counts = new Map();
  for (const r of state.records) counts.set(r.actId, (counts.get(r.actId) ?? 0) + 1);
  return counts;
}

function filterRecords(records, f, ignore = []) {
  const skip = k => ignore.includes(k);
  let from = null;
  let to = null;
  if (!skip('period')) {
    if (f.period === 'custom') {
      from = f.from || null;
      to = f.to || null;
    } else if (f.period !== 'all') {
      const d = new Date();
      d.setDate(d.getDate() - Number(f.period) + 1);
      from = dateKey(d);
    }
  }
  return records.filter(r => {
    const k = dateKey(r.date);
    if (from && k < from) return false;
    if (to && k > to) return false;
    if (!skip('categoryId') && f.categoryId && actById(r.actId)?.categoryId !== f.categoryId) return false;
    if (!skip('actId') && f.actId && r.actId !== f.actId) return false;
    if (!skip('species') && f.species && r.species !== f.species) return false;
    if (!skip('personId') && f.personId && r.personId !== f.personId) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Démarrage et connexion
// ---------------------------------------------------------------------------

function showScreen(name) {
  $('#loading').hidden = name !== 'loading';
  $('#login').hidden = name !== 'login';
  $('#app').hidden = name !== 'app';
}

function start() {
  if (String(firebaseConfig.apiKey).startsWith('A_REMPLACER')) {
    $('#loading').innerHTML = `<div class="card login-card"><h1>Configuration manquante</h1>
      <p>Renseignez les informations de votre projet Firebase dans le fichier <code>js/firebase-config.js</code>
      (voir le README).</p></div>`;
    return;
  }
  initFirebase(firebaseConfig);
  setErrorHandler(e => {
    console.error(e);
    toast(e.code === 'permission-denied'
      ? 'Accès refusé par Firestore : vérifiez les règles de sécurité.'
      : `Erreur d'enregistrement : ${e.message}`, true);
  });

  $('#btn-login').addEventListener('click', async () => {
    const err = $('#login-error');
    err.hidden = true;
    try {
      await login();
    } catch (e) {
      if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') return;
      err.textContent = e.code === 'auth/unauthorized-domain'
        ? "Ce site n'est pas autorisé : ajoutez son domaine dans Firebase > Authentication > Paramètres > Domaines autorisés."
        : `Connexion impossible : ${e.message}`;
      err.hidden = false;
    }
  });

  onUser(user => {
    unsubscribers.forEach(u => u());
    unsubscribers = [];
    state.user = user;
    if (!user) {
      Object.assign(state, { categories: [], acts: [], people: [], records: [] });
      showScreen('login');
      return;
    }
    setUid(user.uid);
    showScreen('app');
    seedIfNeeded().catch(e => console.warn('Initialisation des données reportée :', e));
    const onError = e => {
      console.error(e);
      toast(e.code === 'permission-denied'
        ? 'Accès refusé par Firestore : vérifiez les règles de sécurité.'
        : `Erreur de lecture : ${e.message}`, true);
    };
    const listen = (name, map = x => x) => subscribe(name, items => {
      state[name] = items.map(map);
      renderView();
    }, onError);
    unsubscribers = [
      listen('categories'),
      listen('acts'),
      listen('people'),
      listen('records', r => ({ ...r, date: r.date?.toDate ? r.date.toDate() : new Date() })),
    ];
    route();
  });
}

// ---------------------------------------------------------------------------
// Navigation et rendu
// ---------------------------------------------------------------------------

function route() {
  const r = location.hash.slice(1);
  state.route = ['historique', 'stats', 'reglages'].includes(r) ? r : 'historique';
  document.querySelectorAll('.topbar nav a').forEach(a => {
    a.classList.toggle('active', a.dataset.route === state.route);
  });
  renderView(true);
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

// Ne pas reconstruire la page pendant qu'un champ est en cours de saisie : on attend qu'il perde le focus.
let pendingRender = false;
function renderView(force = false) {
  if (!state.user) return;
  const active = document.activeElement;
  if (!force && active && view.contains(active) && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName)) {
    pendingRender = true;
    return;
  }
  pendingRender = false;
  const scroll = window.scrollY;
  charts.forEach(c => c.destroy());
  charts = [];
  if (state.route === 'stats') renderStats();
  else if (state.route === 'reglages') renderSettings();
  else renderHistory();
  if (!force) window.scrollTo(0, scroll);
}
view.addEventListener('focusout', () => {
  setTimeout(() => { if (pendingRender) renderView(); }, 0);
});

function options(items, selected, { empty } = {}) {
  const head = empty != null ? `<option value="">${esc(empty)}</option>` : '';
  return head + items.map(i => `<option value="${esc(i.id)}" ${i.id === selected ? 'selected' : ''}>${esc(i.label ?? i.name)}</option>`).join('');
}

function actOptions(acts, selected, empty) {
  const groups = actsByCategory([...acts].sort(byName));
  return `<option value="">${esc(empty)}</option>` + groups.map(g => `<optgroup label="${esc(g.category.name)}">
    ${g.acts.map(a => `<option value="${esc(a.id)}" ${a.id === selected ? 'selected' : ''}>${esc(a.name)}${a.archived ? ' (archivé)' : ''}</option>`).join('')}
  </optgroup>`).join('');
}

function filtersHtml({ withAct = true } = {}) {
  const f = state.filters;
  const people = [...state.people].sort(byName);
  return `<div class="filters" data-filters>
    <label><span>Période</span><select data-filter="period">${options(PERIODS, f.period)}</select></label>
    ${f.period === 'custom' ? `
      <label><span>Du</span><input type="date" data-filter="from" value="${esc(f.from)}"></label>
      <label><span>Au</span><input type="date" data-filter="to" value="${esc(f.to)}"></label>` : ''}
    <label><span>Catégorie</span><select data-filter="categoryId">${options(sortedCategories(), f.categoryId, { empty: 'Toutes' })}</select></label>
    ${withAct ? `<label><span>Acte</span><select data-filter="actId">${actOptions(state.acts, f.actId, 'Tous')}</select></label>` : ''}
    <label><span>Espèce</span><select data-filter="species">${options(SPECIES, f.species, { empty: 'Toutes' })}</select></label>
    <label><span>Personne</span><select data-filter="personId">${options(people, f.personId, { empty: 'Toutes' })}</select></label>
    ${hasActiveFilter() ? '<button type="button" class="btn ghost" data-action="clear-filters">Effacer les filtres</button>' : ''}
  </div>`;
}

function hasActiveFilter() {
  const f = state.filters;
  return f.period !== 'all' || f.categoryId || f.actId || f.species || f.personId;
}

view.addEventListener('change', e => {
  const el = e.target;
  if (el.dataset.filter) {
    state.filters[el.dataset.filter] = el.value;
    state.historyLimit = HISTORY_PAGE;
    renderView(true);
  } else if (el.dataset.compare) {
    state.compare[el.dataset.compare] = el.value;
    if (el.dataset.compare === 'type') Object.assign(state.compare, { a: '', b: '', actId: '' });
    renderView(true);
  } else if (el.dataset.edit) {
    saveSettingsField(el);
  }
});

view.addEventListener('click', e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) {
    const row = e.target.closest('tr[data-act]');
    if (row) selectAct(row.dataset.act);
    return;
  }
  const { action, id } = btn.dataset;
  switch (action) {
    case 'new': openEntry(); break;
    case 'edit': openEntry(state.records.find(r => r.id === id)); break;
    case 'delete': confirmDelete(id); break;
    case 'more': state.historyLimit += HISTORY_PAGE; renderView(true); break;
    case 'export': exportCsv(); break;
    case 'clear-filters':
      state.filters = { period: 'all', from: '', to: '', categoryId: '', actId: '', species: '', personId: '' };
      renderView(true);
      break;
    case 'close-detail': state.selectedActId = null; renderView(true); break;
    case 'archive': toggleArchive(btn.dataset.col, id); break;
    case 'delete-category': deleteCategory(id); break;
    case 'logout': logout(); break;
    case 'install': installApp(); break;
  }
});

view.addEventListener('keydown', e => {
  const row = e.target.closest?.('tr[data-act]');
  if (row && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    selectAct(row.dataset.act);
  }
});

view.addEventListener('submit', e => {
  const form = e.target.closest('form[data-add]');
  if (!form) return;
  e.preventDefault();
  addSettingsItem(form);
});

// ---------------------------------------------------------------------------
// Historique
// ---------------------------------------------------------------------------

function renderHistory() {
  const rows = filterRecords(state.records, state.filters).sort((a, b) => b.date - a.date);
  const shown = rows.slice(0, state.historyLimit);
  const total = rows.reduce((s, r) => s + r.durationMin, 0);

  view.innerHTML = `
    <div class="page-head">
      <h1>Historique</h1>
      <button type="button" class="btn primary big" data-action="new">+ Nouvelle durée</button>
    </div>
    ${filtersHtml()}
    <div class="toolbar">
      <span class="muted">${rows.length} durée${rows.length > 1 ? 's' : ''}${rows.length ? ` · total ${fmtDur(total)}` : ''}</span>
      <button type="button" class="btn" data-action="export" ${rows.length ? '' : 'disabled'}>Exporter en CSV</button>
    </div>
    ${rows.length ? `
    <div class="table-wrap card">
      <table class="data">
        <thead><tr>
          <th>Date</th><th>Acte</th><th class="hide-mobile">Catégorie</th><th>Espèce</th><th>Personne</th>
          <th class="num">Durée</th><th class="actions"><span class="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>${shown.map(r => `<tr>
          <td>${fmtDate(r.date)}</td>
          <td>${esc(actName(r.actId))}</td>
          <td class="muted hide-mobile">${esc(catName(actById(r.actId)?.categoryId))}</td>
          <td>${esc(speciesLabel(r.species))}</td>
          <td>${esc(personName(r.personId))}</td>
          <td class="num strong">${fmtDur(r.durationMin)}</td>
          <td class="actions">
            <button type="button" class="icon-btn" data-action="edit" data-id="${esc(r.id)}" title="Modifier" aria-label="Modifier">✎</button>
            <button type="button" class="icon-btn danger" data-action="delete" data-id="${esc(r.id)}" title="Supprimer" aria-label="Supprimer">🗑</button>
          </td>
        </tr>`).join('')}</tbody>
      </table>
    </div>
    ${rows.length > shown.length ? `<p class="center"><button type="button" class="btn" data-action="more">Afficher plus (${rows.length - shown.length} restantes)</button></p>` : ''}
    ` : `<div class="empty card">${state.records.length
      ? 'Aucune durée ne correspond aux filtres.'
      : 'Aucune durée enregistrée pour le moment.<br>Cliquez sur <strong>+ Nouvelle durée</strong> pour commencer.'}</div>`}
  `;
}

function confirmDelete(id) {
  const r = state.records.find(x => x.id === id);
  if (!r) return;
  if (!confirm(`Supprimer cette durée ?\n\n${actName(r.actId)} · ${fmtDur(r.durationMin)} · ${fmtDate(r.date)}`)) return;
  deleteItem('records', id);
  toast('Durée supprimée');
}

function exportCsv() {
  const rows = filterRecords(state.records, state.filters).sort((a, b) => a.date - b.date);
  const q = v => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [
    ['Date', 'Catégorie', 'Acte', 'Espèce', 'Personne', 'Rôle', 'Durée (min)', 'Durée (h min)'],
    ...rows.map(r => [
      fmtDate(r.date),
      catName(actById(r.actId)?.categoryId),
      actName(r.actId),
      speciesLabel(r.species),
      personName(r.personId),
      personById(r.personId)?.role ?? '',
      r.durationMin,
      fmtDur(r.durationMin),
    ]),
  ].map(l => l.map(q).join(';'));
  // BOM + point-virgule : ouverture directe et correcte dans Excel en français.
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `durees-actes-${dateKey(new Date())}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------------------
// Statistiques
// ---------------------------------------------------------------------------

function statsForAct(act, records) {
  const values = records.map(r => r.durationMin);
  const d = describe(values);
  const target = act?.targetMin ?? null;
  return { ...d, target, gap: target != null ? d.mean - target : NaN, within: shareWithin(values, target), values };
}

function selectAct(actId) {
  state.selectedActId = actId;
  renderView(true);
  $('#act-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderStats() {
  const recs = filterRecords(state.records, state.filters);
  const byAct = new Map();
  for (const r of recs) {
    if (!byAct.has(r.actId)) byAct.set(r.actId, []);
    byAct.get(r.actId).push(r);
  }
  const actsWithData = state.acts.filter(a => byAct.has(a.id));
  const groups = actsByCategory([...actsWithData].sort(byName));
  if (state.selectedActId && !byAct.has(state.selectedActId)) state.selectedActId = null;

  const statRow = a => {
    const s = statsForAct(a, byAct.get(a.id));
    return `<tr data-act="${esc(a.id)}" tabindex="0" class="clickable ${a.id === state.selectedActId ? 'selected' : ''}">
      <th scope="row">${esc(a.name)}</th>
      <td class="num">${s.n}</td>
      <td class="num strong">${fmtDur(s.median)}</td>
      <td class="num">${fmtDur(s.mean)}</td>
      <td class="num">${fmtDur(s.sd)}</td>
      <td class="num">${fmtDur(s.min)}</td>
      <td class="num">${fmtDur(s.q1)}</td>
      <td class="num">${fmtDur(s.q3)}</td>
      <td class="num">${fmtDur(s.max)}</td>
      <td class="num">${s.target != null ? fmtDur(s.target) : '<span class="muted">—</span>'}</td>
      <td class="num">${s.target != null ? fmtDur(s.gap, { signed: true }) : '<span class="muted">—</span>'}</td>
      <td class="num">${s.target != null ? fmtPct(s.within) : '<span class="muted">—</span>'}</td>
    </tr>`;
  };

  view.innerHTML = `
    <div class="page-head"><h1>Statistiques</h1></div>
    ${filtersHtml()}
    ${groups.length ? `
    <p class="hint">Cliquez sur un acte pour voir la répartition de ses durées et leur évolution.</p>
    <div class="table-wrap card">
      <table class="data stats-table">
        <thead><tr>
          <th>Acte</th><th class="num">Mesures</th><th class="num">Médiane</th><th class="num">Moyenne</th>
          <th class="num" title="Écart-type">Écart-type</th><th class="num">Min</th>
          <th class="num" title="1er quartile : 25 % des durées sont en dessous">Q1</th>
          <th class="num" title="3e quartile : 75 % des durées sont en dessous">Q3</th>
          <th class="num">Max</th><th class="num">Objectif</th>
          <th class="num" title="Moyenne moins objectif">Écart moyen</th>
          <th class="num" title="Part des durées inférieures ou égales à l'objectif">Dans l'objectif</th>
        </tr></thead>
        <tbody>${groups.map(g => `
          <tr class="group"><th colspan="12">${esc(g.category.name)}</th></tr>
          ${g.acts.map(statRow).join('')}`).join('')}
        </tbody>
      </table>
    </div>
    ${state.selectedActId ? detailHtml(actById(state.selectedActId), byAct.get(state.selectedActId)) : ''}
    ` : `<div class="empty card">${state.records.length ? 'Aucune durée ne correspond aux filtres.' : 'Aucune durée enregistrée pour le moment.'}</div>`}
    ${compareHtml()}
  `;

  if (state.selectedActId) drawDetailCharts(actById(state.selectedActId), byAct.get(state.selectedActId));
  drawCompareChart();
}

function tile(label, value, sub = '') {
  return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${value}</div>${sub ? `<div class="tile-sub">${sub}</div>` : ''}</div>`;
}

function detailHtml(act, records) {
  const s = statsForAct(act, records);
  return `<section class="card detail" id="act-detail">
    <div class="detail-head">
      <div>
        <h2>${esc(act.name)}</h2>
        <p class="muted">${esc(catName(act.categoryId))}${hasActiveFilter() ? ' · filtres appliqués' : ''}</p>
      </div>
      <button type="button" class="btn ghost" data-action="close-detail">Fermer</button>
    </div>
    <div class="tiles">
      ${tile('Mesures', s.n)}
      ${tile('Médiane', fmtDur(s.median), `Q1 ${fmtDur(s.q1)} · Q3 ${fmtDur(s.q3)}`)}
      ${tile('Moyenne', fmtDur(s.mean), `écart-type ${fmtDur(s.sd)}`)}
      ${s.target != null
        ? tile('Objectif', fmtDur(s.target), `${fmtPct(s.within)} des durées dans l'objectif`)
        : tile('Objectif', '—', 'à définir dans Réglages')}
    </div>
    <div class="chart-grid">
      <figure class="chart-card">
        <figcaption>Répartition des durées</figcaption>
        <div class="chart-box"><canvas id="chart-hist" role="img" aria-label="Histogramme des durées"></canvas></div>
      </figure>
      <figure class="chart-card">
        <figcaption>Évolution dans le temps</figcaption>
        <div class="chart-box"><canvas id="chart-time" role="img" aria-label="Durées dans le temps"></canvas></div>
      </figure>
    </div>
  </section>`;
}

// --- Comparaison ---

function compareSets() {
  const c = state.compare;
  // Seuls les filtres Période et Espèce s'appliquent à la comparaison.
  const base = filterRecords(state.records, state.filters, ['categoryId', 'actId', 'personId']);
  if (c.type === 'acts') {
    return {
      a: c.a ? { label: actName(c.a), records: base.filter(r => r.actId === c.a) } : null,
      b: c.b ? { label: actName(c.b), records: base.filter(r => r.actId === c.b) } : null,
    };
  }
  const scoped = c.actId ? base.filter(r => r.actId === c.actId) : base;
  return {
    a: c.a ? { label: personName(c.a), records: scoped.filter(r => r.personId === c.a) } : null,
    b: c.b ? { label: personName(c.b), records: scoped.filter(r => r.personId === c.b) } : null,
  };
}

function compareHtml() {
  const c = state.compare;
  const people = [...state.people].sort(byName);
  const pick = (key, label) => c.type === 'acts'
    ? `<label><span>${label}</span><select data-compare="${key}">${actOptions(state.acts, c[key], 'Choisir…')}</select></label>`
    : `<label><span>${label}</span><select data-compare="${key}">${options(people, c[key], { empty: 'Choisir…' })}</select></label>`;

  const { a, b } = compareSets();
  let result = '<p class="muted">Choisissez deux éléments à comparer.</p>';
  if (a && b) {
    const sa = describe(a.records.map(r => r.durationMin));
    const sb = describe(b.records.map(r => r.durationMin));
    const row = (label, key, signed = true) => `<tr><th scope="row">${label}</th>
      <td class="num">${key === 'n' ? sa.n : fmtDur(sa[key])}</td>
      <td class="num">${key === 'n' ? sb.n : fmtDur(sb[key])}</td>
      <td class="num muted">${key === 'n' ? sb.n - sa.n : fmtDur(sb[key] - sa[key], { signed })}</td></tr>`;
    result = `<div class="compare-result">
      <div class="table-wrap">
        <table class="data compare-table">
          <thead><tr><th></th>
            <th class="num"><span class="swatch s1"></span>${esc(a.label)}</th>
            <th class="num"><span class="swatch s2"></span>${esc(b.label)}</th>
            <th class="num">Différence</th></tr></thead>
          <tbody>
            ${row('Mesures', 'n')}${row('Médiane', 'median')}${row('Moyenne', 'mean')}${row('Écart-type', 'sd')}
            ${row('Min', 'min')}${row('Q1', 'q1')}${row('Q3', 'q3')}${row('Max', 'max')}
          </tbody>
        </table>
      </div>
      ${sa.n && sb.n ? `<figure class="chart-card">
        <figcaption>Répartition des durées</figcaption>
        <div class="chart-box"><canvas id="chart-compare" role="img" aria-label="Histogrammes comparés"></canvas></div>
      </figure>` : ''}
    </div>`;
  }

  return `<section class="card compare">
    <h2>Comparer</h2>
    <p class="hint">Les filtres Période et Espèce ci-dessus s'appliquent aussi à la comparaison.</p>
    <div class="filters">
      <label><span>Comparer</span><select data-compare="type">
        <option value="acts" ${c.type === 'acts' ? 'selected' : ''}>Deux actes</option>
        <option value="people" ${c.type === 'people' ? 'selected' : ''}>Deux personnes</option>
      </select></label>
      ${c.type === 'people' ? `<label><span>Pour l'acte</span><select data-compare="actId">${actOptions(state.acts, c.actId, 'Tous les actes')}</select></label>` : ''}
      ${pick('a', 'Élément A')}
      ${pick('b', 'Élément B')}
    </div>
    ${result}
  </section>`;
}

// --- Graphiques (Chart.js) ---

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function chartTheme() {
  return {
    s1: cssVar('--series-1'),
    s2: cssVar('--series-2'),
    text: cssVar('--text-secondary'),
    grid: cssVar('--grid'),
    axis: cssVar('--axis'),
    surface: cssVar('--surface'),
    ref: cssVar('--text-primary'),
  };
}

function baseScales(t, { xTitle, yTitle, yIsDuration = false, xTicks = {} } = {}) {
  return {
    x: {
      grid: { display: false },
      border: { color: t.axis },
      ticks: { color: t.text, ...xTicks },
      title: xTitle ? { display: true, text: xTitle, color: t.text } : undefined,
    },
    y: {
      beginAtZero: true,
      grid: { color: t.grid },
      border: { display: false },
      ticks: {
        color: t.text,
        precision: 0,
        ...(yIsDuration ? { callback: v => fmtDur(v) } : {}),
      },
      title: yTitle ? { display: true, text: yTitle, color: t.text } : undefined,
    },
  };
}

function chartsAvailable(canvasIds) {
  if (window.Chart) return true;
  canvasIds.forEach(id => {
    const c = document.getElementById(id);
    if (c) c.parentElement.innerHTML = '<p class="muted">Graphique indisponible (bibliothèque non chargée, vérifiez la connexion).</p>';
  });
  return false;
}

function drawDetailCharts(act, records) {
  if (!chartsAvailable(['chart-hist', 'chart-time'])) return;
  const t = chartTheme();
  Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", sans-serif';

  // Histogramme
  const values = records.map(r => r.durationMin);
  const bins = makeBins(values);
  const counts = countInBins(values, bins);
  charts.push(new Chart($('#chart-hist'), {
    type: 'bar',
    data: {
      labels: bins.map(b => fmtRange(b.lo, b.hi)),
      datasets: [{
        label: 'Nombre de durées',
        data: counts,
        backgroundColor: t.s1,
        borderRadius: { topLeft: 4, topRight: 4 },
        borderSkipped: 'bottom',
        borderColor: t.surface,
        borderWidth: { left: 1, right: 1 },
        categoryPercentage: 1,
        barPercentage: 1,
      }],
    },
    options: {
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: ctx => `${ctx.parsed.y} durée${ctx.parsed.y > 1 ? 's' : ''}` } },
      },
      scales: baseScales(t, { yTitle: 'Nombre' }),
    },
  }));

  // Évolution : un point par durée, et la ligne d'objectif si définie.
  const points = [...records].sort((a, b) => a.date - b.date).map(r => ({
    x: r.date.getTime(), y: r.durationMin, person: personName(r.personId), species: speciesLabel(r.species),
  }));
  const datasets = [{
    type: 'scatter',
    label: 'Durée',
    data: points,
    backgroundColor: t.s1,
    borderColor: t.surface,
    borderWidth: 2,
    pointRadius: 5,
    pointHoverRadius: 7,
    pointHitRadius: 10,
  }];
  // Axe des dates limité à la plage des données (+ une petite marge).
  let minX = points[0].x;
  let maxX = points[points.length - 1].x;
  const pad = Math.max(86400000, (maxX - minX) * 0.03);
  minX -= pad;
  maxX += pad;
  if (act.targetMin != null) {
    datasets.push({
      type: 'line',
      label: `Objectif (${fmtDur(act.targetMin)})`,
      data: [{ x: minX, y: act.targetMin }, { x: maxX, y: act.targetMin }],
      borderColor: t.ref,
      borderWidth: 1.5,
      borderDash: [6, 4],
      pointRadius: 0,
      pointHitRadius: 0,
    });
  }
  charts.push(new Chart($('#chart-time'), {
    type: 'scatter',
    data: { datasets },
    options: {
      maintainAspectRatio: false,
      parsing: false,
      plugins: {
        legend: { display: datasets.length > 1, labels: { color: t.text, usePointStyle: true, boxHeight: 8 } },
        tooltip: {
          filter: item => item.datasetIndex === 0,
          callbacks: {
            title: items => fmtDate(new Date(items[0].parsed.x)),
            label: ctx => `${fmtDur(ctx.parsed.y)} · ${ctx.raw.person} · ${ctx.raw.species}`,
          },
        },
      },
      scales: {
        ...baseScales(t, { yIsDuration: true }),
        x: {
          type: 'linear',
          min: minX,
          max: maxX,
          grid: { display: false },
          border: { color: t.axis },
          ticks: { color: t.text, maxTicksLimit: 6, callback: v => fmtDateShort(new Date(v)) },
        },
      },
    },
  }));
}

function drawCompareChart() {
  const canvas = $('#chart-compare');
  if (!canvas || !chartsAvailable(['chart-compare'])) return;
  const t = chartTheme();
  const { a, b } = compareSets();
  const va = a.records.map(r => r.durationMin);
  const vb = b.records.map(r => r.durationMin);
  const bins = makeBins([...va, ...vb]);
  const ds = (label, values, color) => ({
    label,
    data: countInBins(values, bins),
    backgroundColor: color,
    borderColor: t.surface,
    borderWidth: { left: 1, right: 1 },
    borderRadius: { topLeft: 4, topRight: 4 },
    borderSkipped: 'bottom',
    categoryPercentage: 0.85,
    barPercentage: 1,
  });
  charts.push(new Chart(canvas, {
    type: 'bar',
    data: {
      labels: bins.map(x => fmtRange(x.lo, x.hi)),
      datasets: [ds(a.label, va, t.s1), ds(b.label, vb, t.s2)],
    },
    options: {
      maintainAspectRatio: false,
      plugins: {
        legend: { labels: { color: t.text, boxWidth: 12, boxHeight: 12 } },
        tooltip: { callbacks: { label: ctx => `${ctx.dataset.label} : ${ctx.parsed.y} durée${ctx.parsed.y > 1 ? 's' : ''}` } },
      },
      scales: baseScales(t, { yTitle: 'Nombre' }),
    },
  }));
}

// Redessiner les graphiques si le thème clair/sombre du système change.
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => renderView(true));

// ---------------------------------------------------------------------------
// Réglages
// ---------------------------------------------------------------------------

function renderSettings() {
  const cats = sortedCategories();
  const usage = actUsage();
  const people = [...state.people].sort((a, b) => (a.archived ? 1 : 0) - (b.archived ? 1 : 0) || byName(a, b));
  const actGroups = actsByCategory([...state.acts].sort((a, b) => (a.archived ? 1 : 0) - (b.archived ? 1 : 0) || byName(a, b)));
  const catOptions = sel => cats.map(c => `<option value="${esc(c.id)}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  const targetInputs = (a = {}) => {
    const { h, m } = splitHM(a.targetMin ?? null);
    return `<span class="duration-inputs small">
      <input type="number" min="0" step="1" ${a.id ? 'data-edit="acts" data-field="targetH"' : 'name="targetH"'} data-id="${esc(a.id ?? '')}" value="${esc(h)}" placeholder="0" aria-label="Heures"><span>h</span>
      <input type="number" min="0" step="1" ${a.id ? 'data-edit="acts" data-field="targetM"' : 'name="targetM"'} data-id="${esc(a.id ?? '')}" value="${esc(m)}" placeholder="—" aria-label="Minutes"><span>min</span>
    </span>`;
  };
  const archiveBtn = (col, item) => `<button type="button" class="btn small ghost" data-action="archive" data-col="${col}" data-id="${esc(item.id)}">${item.archived ? 'Réactiver' : 'Archiver'}</button>`;

  view.innerHTML = `
    <div class="page-head"><h1>Réglages</h1></div>
    <p class="hint">Les modifications sont enregistrées automatiquement. Un élément archivé n'apparaît plus dans la saisie mais reste dans l'historique et les statistiques.</p>

    <section class="card">
      <h2>Actes</h2>
      <div class="table-wrap">
        <table class="data settings-table">
          <thead><tr><th>Nom</th><th>Catégorie</th><th>Objectif de durée</th><th class="num">Mesures</th><th></th></tr></thead>
          <tbody>
            ${actGroups.map(g => `<tr class="group"><th colspan="5">${esc(g.category.name)}</th></tr>
              ${g.acts.map(a => `<tr class="${a.archived ? 'archived' : ''}">
                <td><input type="text" data-edit="acts" data-field="name" data-id="${esc(a.id)}" value="${esc(a.name)}" aria-label="Nom de l'acte"></td>
                <td><select data-edit="acts" data-field="categoryId" data-id="${esc(a.id)}" aria-label="Catégorie">${catOptions(a.categoryId)}</select></td>
                <td>${targetInputs(a)}</td>
                <td class="num muted">${usage.get(a.id) ?? 0}</td>
                <td class="actions">${archiveBtn('acts', a)}</td>
              </tr>`).join('')}`).join('')}
          </tbody>
        </table>
      </div>
      <form class="add-form" data-add="acts">
        <input type="text" name="name" placeholder="Nouvel acte" required aria-label="Nom du nouvel acte">
        <select name="categoryId" aria-label="Catégorie">${catOptions(cats[0]?.id)}</select>
        <span class="muted">Objectif</span>${targetInputs()}
        <button type="submit" class="btn primary">Ajouter</button>
      </form>
    </section>

    <section class="card">
      <h2>Personnes</h2>
      ${people.length ? `<div class="table-wrap">
        <table class="data settings-table">
          <thead><tr><th>Nom</th><th>Rôle</th><th></th></tr></thead>
          <tbody>${people.map(p => `<tr class="${p.archived ? 'archived' : ''}">
            <td><input type="text" data-edit="people" data-field="name" data-id="${esc(p.id)}" value="${esc(p.name)}" aria-label="Nom"></td>
            <td><select data-edit="people" data-field="role" data-id="${esc(p.id)}" aria-label="Rôle">
              ${ROLES.map(r => `<option ${r === p.role ? 'selected' : ''}>${r}</option>`).join('')}
            </select></td>
            <td class="actions">${archiveBtn('people', p)}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>` : '<p class="muted">Aucune personne pour le moment. Ajoutez les vétérinaires et ASV de la clinique.</p>'}
      <form class="add-form" data-add="people">
        <input type="text" name="name" placeholder="Nom (ex. Dr Martin)" required aria-label="Nom de la personne">
        <select name="role" aria-label="Rôle">${ROLES.map(r => `<option>${r}</option>`).join('')}</select>
        <button type="submit" class="btn primary">Ajouter</button>
      </form>
    </section>

    <section class="card">
      <h2>Catégories</h2>
      <div class="table-wrap">
        <table class="data settings-table">
          <thead><tr><th>Nom</th><th class="num">Actes</th><th></th></tr></thead>
          <tbody>${cats.map(c => {
            const n = state.acts.filter(a => a.categoryId === c.id).length;
            return `<tr>
              <td><input type="text" data-edit="categories" data-field="name" data-id="${esc(c.id)}" value="${esc(c.name)}" aria-label="Nom de la catégorie"></td>
              <td class="num muted">${n}</td>
              <td class="actions">${n ? '' : `<button type="button" class="btn small ghost danger" data-action="delete-category" data-id="${esc(c.id)}">Supprimer</button>`}</td>
            </tr>`;
          }).join('')}</tbody>
        </table>
      </div>
      <form class="add-form" data-add="categories">
        <input type="text" name="name" placeholder="Nouvelle catégorie" required aria-label="Nom de la nouvelle catégorie">
        <button type="submit" class="btn primary">Ajouter</button>
      </form>
    </section>

    <section class="card">
      <h2>Compte et application</h2>
      <p>Connecté : <strong>${esc(state.user.email)}</strong></p>
      <p class="button-row">
        ${installPrompt ? '<button type="button" class="btn primary" data-action="install">Installer l\'application</button>' : ''}
        <button type="button" class="btn" data-action="logout">Se déconnecter</button>
      </p>
      ${installPrompt ? '' : `<p class="hint">Pour installer l'application sur un téléphone : iPhone : bouton Partager puis « Sur l'écran d'accueil » ;
        Android : menu ⋮ puis « Installer l'application » (ou « Ajouter à l'écran d'accueil »).</p>`}
    </section>
  `;
}

function readTarget(hStr, mStr) {
  if (hStr.trim() === '' && mStr.trim() === '') return { ok: true, value: null };
  const v = parseHM(hStr, mStr);
  return v == null ? { ok: false } : { ok: true, value: v || null };
}

function saveSettingsField(el) {
  const { edit: col, field, id } = el.dataset;
  if (field === 'name') {
    const name = el.value.trim();
    if (!name) { toast('Le nom ne peut pas être vide.', true); renderView(true); return; }
    updateItem(col, id, { name });
  } else if (field === 'targetH' || field === 'targetM') {
    const row = el.closest('tr');
    const t = readTarget(row.querySelector('[data-field=targetH]').value, row.querySelector('[data-field=targetM]').value);
    if (!t.ok) { toast('Objectif invalide : nombres entiers positifs uniquement.', true); return; }
    updateItem(col, id, { targetMin: t.value });
  } else {
    updateItem(col, id, { [field]: el.value });
  }
  toast('Enregistré');
}

function addSettingsItem(form) {
  const col = form.dataset.add;
  const fd = new FormData(form);
  const name = String(fd.get('name') ?? '').trim();
  if (!name) return;
  if (col === 'acts') {
    const t = readTarget(String(fd.get('targetH') ?? ''), String(fd.get('targetM') ?? ''));
    if (!t.ok) { toast('Objectif invalide : nombres entiers positifs uniquement.', true); return; }
    addItem('acts', { name, categoryId: fd.get('categoryId'), targetMin: t.value, archived: false });
  } else if (col === 'people') {
    addItem('people', { name, role: fd.get('role'), archived: false });
  } else if (col === 'categories') {
    const order = Math.max(0, ...state.categories.map(c => c.order ?? 0)) + 1;
    addItem('categories', { name, order });
  }
  form.reset();
  toast('Ajouté');
}

function toggleArchive(col, id) {
  const item = state[col].find(x => x.id === id);
  if (item) updateItem(col, id, { archived: !item.archived });
}

function deleteCategory(id) {
  if (state.acts.some(a => a.categoryId === id)) return;
  if (confirm(`Supprimer la catégorie « ${catName(id)} » ?`)) deleteItem('categories', id);
}

// ---------------------------------------------------------------------------
// Saisie d'une durée (fenêtre + chronomètre)
// ---------------------------------------------------------------------------

const dialog = $('#entry-dialog');
const form = $('#entry-form');
let editing = null;

$('#species-group').innerHTML = SPECIES.map(s => `<label class="seg">
  <input type="radio" name="species" value="${s.id}"><span>${s.label}</span></label>`).join('');

function openEntry(record = null) {
  editing = record;
  const usage = actUsage();
  const byUse = (a, b) => (usage.get(b.id) ?? 0) - (usage.get(a.id) ?? 0) || byName(a, b);
  // Actes actifs, plus l'acte de la durée modifiée même s'il est archivé.
  const acts = state.acts.filter(a => !a.archived || a.id === record?.actId);
  const frequent = [...acts].filter(a => usage.get(a.id)).sort(byUse).slice(0, 5);
  const groups = actsByCategory([...acts].sort(byUse));
  const opt = a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`;
  form.actId.innerHTML = '<option value="">— Choisir un acte —</option>'
    + (frequent.length ? `<optgroup label="Les plus fréquents">${frequent.map(opt).join('')}</optgroup>` : '')
    + groups.map(g => `<optgroup label="${esc(g.category.name)}">${g.acts.map(opt).join('')}</optgroup>`).join('');

  const people = state.people.filter(p => !p.archived || p.id === record?.personId).sort(byName);
  form.personId.innerHTML = '<option value="">— Choisir —</option>'
    + people.map(p => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.role)})</option>`).join('');
  $('#no-person').hidden = people.length > 0;

  if (record) {
    $('#entry-title').textContent = 'Modifier la durée';
    form.actId.value = record.actId;
    form.personId.value = record.personId;
    setSpecies(record.species);
    const { h, m } = splitHM(record.durationMin);
    form.hours.value = h;
    form.minutes.value = m;
    form.date.value = dateKey(record.date);
  } else {
    $('#entry-title').textContent = 'Nouvelle durée';
    form.actId.value = '';
    form.personId.value = people.some(p => p.id === localStorage.lastPersonId) ? localStorage.lastPersonId : '';
    setSpecies(localStorage.lastSpecies ?? '');
    form.hours.value = '';
    form.minutes.value = '';
  }
  $('#date-field').hidden = !record;
  $('#chrono-box').hidden = !!record;
  $('#entry-error').hidden = true;
  updateChronoUi();
  if (!dialog.open) dialog.showModal();
}

function setSpecies(id) {
  form.querySelectorAll('input[name=species]').forEach(r => { r.checked = r.value === id; });
}

function closeEntry() {
  dialog.close();
  editing = null;
}

$('#entry-cancel').addEventListener('click', closeEntry);
dialog.addEventListener('click', e => {
  if (e.target === dialog) closeEntry(); // clic en dehors de la fenêtre
  if (e.target.closest('[data-close]')) closeEntry();
});
$('#fab').addEventListener('click', () => openEntry());
$('#chrono-badge').addEventListener('click', () => openEntry());

form.addEventListener('submit', e => {
  e.preventDefault();
  const species = form.querySelector('input[name=species]:checked')?.value;
  const duration = parseHM(form.hours.value, form.minutes.value);
  const errors = [];
  if (!form.actId.value) errors.push("l'acte");
  if (!species) errors.push("l'espèce");
  if (!form.personId.value) errors.push('la personne');
  if (duration == null) errors.push('une durée valide (nombres entiers)');
  else if (duration <= 0) errors.push('une durée supérieure à 0');
  if (errors.length) {
    const err = $('#entry-error');
    err.textContent = `Veuillez indiquer ${errors.join(', ')}.`;
    err.hidden = false;
    return;
  }

  const data = { actId: form.actId.value, personId: form.personId.value, species, durationMin: duration };
  if (editing) {
    const newKey = form.date.value;
    if (newKey && newKey !== dateKey(editing.date)) {
      const [y, m, d] = newKey.split('-').map(Number);
      data.date = Timestamp.fromDate(new Date(y, m - 1, d, editing.date.getHours(), editing.date.getMinutes()));
    }
    updateItem('records', editing.id, data);
    toast('Durée modifiée');
  } else {
    addItem('records', { ...data, date: Timestamp.fromDate(new Date()), createdAt: serverTimestamp() });
    localStorage.lastPersonId = data.personId;
    localStorage.lastSpecies = species;
    toast(`Enregistré : ${actName(data.actId)} · ${fmtDur(duration)}`);
  }
  closeEntry();
});

// --- Chronomètre : son état est gardé dans le navigateur, il survit à un rechargement de la page ---

const chrono = {
  get() {
    try { return JSON.parse(localStorage.chrono) ?? { status: 'idle', startedAt: null, accMs: 0 }; }
    catch { return { status: 'idle', startedAt: null, accMs: 0 }; }
  },
  set(s) { localStorage.chrono = JSON.stringify(s); updateChronoUi(); },
  elapsed(s = chrono.get()) { return s.accMs + (s.status === 'running' ? Date.now() - s.startedAt : 0); },
};

$('#chrono-box').addEventListener('click', e => {
  const action = e.target.closest('[data-chrono]')?.dataset.chrono;
  if (!action) return;
  const s = chrono.get();
  if (action === 'start' && s.status !== 'running') {
    chrono.set({ status: 'running', startedAt: Date.now(), accMs: s.accMs });
  } else if (action === 'pause' && s.status === 'running') {
    chrono.set({ status: 'paused', startedAt: null, accMs: chrono.elapsed(s) });
  } else if (action === 'stop') {
    const minutes = Math.max(1, Math.round(chrono.elapsed(s) / 60000));
    const { h, m } = splitHM(minutes);
    form.hours.value = h;
    form.minutes.value = m;
    chrono.set({ status: 'idle', startedAt: null, accMs: 0 });
  } else if (action === 'reset') {
    if (confirm('Remettre le chronomètre à zéro ?')) chrono.set({ status: 'idle', startedAt: null, accMs: 0 });
  }
});

function updateChronoUi() {
  const s = chrono.get();
  const text = fmtClock(chrono.elapsed(s));
  $('#chrono-display').textContent = text;
  $('#chrono-display').classList.toggle('running', s.status === 'running');
  const show = (name, visible) => { $(`[data-chrono=${name}]`).hidden = !visible; };
  show('start', s.status !== 'running');
  $('[data-chrono=start]').textContent = s.status === 'paused' ? 'Reprendre' : 'Démarrer';
  show('pause', s.status === 'running');
  show('stop', s.status !== 'idle');
  show('reset', s.status === 'paused');
  const badge = $('#chrono-badge');
  badge.hidden = s.status === 'idle';
  badge.classList.toggle('paused', s.status === 'paused');
  badge.querySelector('span').textContent = s.status === 'paused' ? `${text} (pause)` : text;
}
setInterval(updateChronoUi, 1000);
window.addEventListener('storage', e => { if (e.key === 'chrono') updateChronoUi(); });

// ---------------------------------------------------------------------------
// Divers : messages, installation, hors ligne
// ---------------------------------------------------------------------------

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 2500);
}

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  installPrompt = e;
  if (state.route === 'reglages') renderView();
});

async function installApp() {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  renderView(true);
}

window.addEventListener('offline', () => toast('Hors ligne : les saisies seront synchronisées au retour du réseau.'));
window.addEventListener('online', () => toast('Connexion rétablie.'));

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('Service worker non enregistré :', e));
}

updateChronoUi();
start();
