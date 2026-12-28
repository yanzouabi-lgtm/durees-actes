import { firebaseConfig } from './firebase-config.js';
import {
  initFirebase, onUser, login, logout, setUid, seedIfNeeded, subscribe, setErrorHandler,
  addItem, updateItem, deleteItem, batchWrite, Timestamp, serverTimestamp, deleteField,
} from './db.js';
import {
  fmtDur, fmtSec, ceilMinute, fmtRange, parseHM, splitHM, parseHMS, splitHMS,
  fmtDate, fmtDateShort, dateKey, fmtClock, fmtPct, esc,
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
  selectedActId: null, // acte (ou « acte/étape ») dont le détail est affiché dans Statistiques
  openSteps: new Set(), // actes dont les étapes sont dépliées dans Réglages
  transfer: { from: '', to: '', base: '', pairs: {}, skip: new Set() }, // outil de transfert (Réglages)
  openCats: new Set(), // catégories dépliées dans Réglages > Actes (toutes repliées à chaque arrivée sur la page)
  openStatCats: new Set(), // catégories dépliées dans Statistiques (toutes repliées à chaque arrivée sur la page)
  compare: { type: 'acts', a: '', b: '', actId: '' },
  // Statistiques : à la seconde près, ou arrondies à la minute supérieure. Choix mémorisé dans le navigateur.
  precise: localStorage.precise !== '0',
};

// Valeur affichée dans les statistiques selon le mode choisi (en secondes).
const disp = sec => (state.precise || Number.isNaN(sec) ? sec : ceilMinute(sec));
const F = (sec, opts = {}) => fmtSec(sec, { precise: state.precise, ...opts });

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
const sumSec = list => list.reduce((s, x) => s + x.durationSec, 0);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---- Actes à étapes ----
// Un acte peut avoir des étapes { id, name, personId (proposée, '' = personne par défaut), archived, optional? }.
// optional : étape facultative, faite seulement certaines fois (ex. radio lors d'une consultation pour boiterie).
// Une durée détaillée par étape a steps: [{ stepId, personId, durationSec }] ; son durationSec en est la somme.
const activeSteps = act => (act?.steps ?? []).filter(s => !s.archived);
const hasOptionalSteps = act => activeSteps(act).some(s => s.optional);
const stepName = (act, stepId) => act?.steps?.find(s => s.id === stepId)?.name ?? '(étape supprimée)';
// Personnes ayant travaillé sur une durée.
const recordPeople = r => (r.steps?.length ? [...new Set(r.steps.map(s => s.personId))] : [r.personId]);
const recordPeopleNames = r => recordPeople(r).map(personName).join(', ');
// Durée complète : non détaillée, ou détaillée avec toutes les étapes obligatoires (non archivées) de l'acte.
// Seules les durées complètes comptent dans le total d'un acte ; une durée partielle (ex. préparation seule)
// compte uniquement dans les lignes de ses étapes. Vue « une personne » : son temps compte toujours.
function isComplete(r) {
  if (!r.steps?.length || r.personView) return true;
  return activeSteps(actById(r.actId)).every(s => s.optional || r.steps.some(x => x.stepId === s.id));
}

// Déroulé d'une durée complète d'un acte à étapes facultatives : les étapes faites, sous la forme « =idA+idB »
// (dans l'ordre de l'acte). Vide si la durée n'est pas détaillée, est partielle ou est vue pour une seule personne.
function comboOf(r) {
  const act = actById(r.actId);
  if (!hasOptionalSteps(act) || !r.steps?.length || r.personView || !isComplete(r)) return '';
  const order = id => act.steps.findIndex(s => s.id === id);
  return '=' + r.steps.map(s => s.stepId).sort((a, b) => order(a) - order(b)).join('+');
}

function comboName(act, combo) {
  const names = combo.slice(1).split('+').map(id => stepName(act, id));
  return names.length === 1 ? `${names[0]} uniquement` : names.join(' + ');
}

// Avec une personne choisie : une durée à étapes ne compte que le temps des étapes faites par cette personne.
function forPerson(records, personId) {
  if (!personId) return records;
  const out = [];
  for (const r of records) {
    if (!r.steps?.length) {
      if (r.personId === personId) out.push(r);
      continue;
    }
    const steps = r.steps.filter(s => s.personId === personId);
    if (steps.length) out.push({ ...r, steps, personId, durationSec: sumSec(steps), personView: true });
  }
  return out;
}

// Ce qu'on analyse dans les statistiques : un acte (clé « idActe »), une de ses étapes (« idActe/idÉtape »)
// ou un de ses déroulés (« idActe/=idA+idB », voir comboOf).
function subject(key) {
  const [actId, sub] = key.split('/');
  const combo = sub?.startsWith('=') ? sub : '';
  const stepId = combo ? undefined : sub;
  const act = actById(actId);
  // L'objectif porte sur l'acte entier : il ne s'applique ni à une étape, ni au temps d'une seule personne.
  const partial = sub || (state.filters.personId && act?.steps?.length);
  const subName = combo ? comboName(act, combo) : stepId ? stepName(act, stepId) : '';
  return {
    key, act, actId, stepId, combo,
    name: subName || actName(actId),
    fullName: subName ? `${actName(actId)} › ${subName}` : actName(actId),
    target: !partial && act?.targetMin != null ? act.targetMin * 60 : null,
  };
}

// Durées d'un acte, ou durées d'une de ses étapes (une par durée détaillée, attribuée à la personne de l'étape).
function subjectRecords(key, records) {
  const [actId, stepId] = key.split('/');
  const recs = records.filter(r => r.actId === actId);
  if (!stepId) return recs.filter(isComplete);
  if (stepId.startsWith('=')) return recs.filter(r => comboOf(r) === stepId);
  const out = [];
  for (const r of recs) {
    for (const s of r.steps ?? []) {
      if (s.stepId === stepId) out.push({ ...r, steps: undefined, personId: s.personId, durationSec: s.durationSec });
    }
  }
  return out;
}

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
    if (!skip('personId') && f.personId && !recordPeople(r).includes(f.personId)) return false;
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
      // Les premières durées étaient stockées en minutes (durationMin) : converties en secondes.
      listen('records', r => ({
        ...r,
        durationSec: r.durationSec ?? (r.durationMin ?? 0) * 60,
        pauseSec: r.pauseSec ?? 0,
        date: r.date?.toDate ? r.date.toDate() : new Date(),
      })),
    ];
    route();
  });
}

// ---------------------------------------------------------------------------
// Navigation et rendu
// ---------------------------------------------------------------------------

function route() {
  const r = location.hash.slice(1);
  const prev = state.route;
  state.route = ['historique', 'stats', 'reglages'].includes(r) ? r : 'historique';
  // En revenant sur Réglages, toutes les catégories d'actes (et les étapes) sont à nouveau repliées.
  if (state.route === 'reglages' && prev !== 'reglages') {
    state.openCats.clear();
    state.openSteps.clear();
  }
  if (state.route === 'stats' && prev !== 'stats') state.openStatCats.clear();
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

// withSteps : ajoute sous chaque acte à étapes une option par étape (valeur « idActe/idÉtape »).
function actOptions(acts, selected, empty, { withSteps = false } = {}) {
  const groups = actsByCategory([...acts].sort(byName));
  const opt = (value, label) => `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${label}</option>`;
  return `<option value="">${esc(empty)}</option>` + groups.map(g => `<optgroup label="${esc(g.category.name)}">
    ${g.acts.map(a => opt(a.id, `${esc(a.name)}${a.archived ? ' (archivé)' : ''}`)
      + (withSteps ? (a.steps ?? []).map(s => opt(`${a.id}/${s.id}`, `&nbsp;&nbsp;&nbsp;↳ ${esc(s.name)}`)).join('') : '')).join('')}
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
    ${hasActiveFilter() ? '<button type="button" class="btn clear" data-action="clear-filters">✕ Effacer les filtres</button>' : ''}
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
  } else if (el.dataset.pref === 'precise') {
    state.precise = el.checked;
    localStorage.precise = el.checked ? '1' : '0';
    renderView(true);
  } else if (el.dataset.default) {
    setDefaultPerson(el.dataset.id);
  } else if (el.dataset.transfer) {
    state.transfer[el.dataset.transfer] = el.value;
    if (el.dataset.transfer !== 'base') Object.assign(state.transfer, { pairs: {}, skip: new Set() });
    renderView(true);
  } else if (el.dataset.transferPair) {
    state.transfer.pairs[el.dataset.transferPair] = el.value;
    renderView(true);
  } else if (el.dataset.transferInclude) {
    const { skip } = state.transfer;
    if (el.checked) skip.delete(el.dataset.transferInclude); else skip.add(el.dataset.transferInclude);
    renderView(true);
  } else if (el.dataset.stepEdit) {
    saveStepField(el);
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
    case 'clear-compare':
      Object.assign(state.compare, { a: '', b: '', actId: '' });
      renderView(true);
      break;
    case 'clear-transfer':
      state.transfer = { from: '', to: '', base: '', pairs: {}, skip: new Set() };
      renderView(true);
      break;
    case 'close-detail': state.selectedActId = null; renderView(true); break;
    case 'archive': toggleArchive(btn.dataset.col, id); break;
    case 'delete-category': deleteCategory(id); break;
    case 'toggle-steps':
      if (state.openSteps.has(id)) state.openSteps.delete(id); else state.openSteps.add(id);
      renderView(true);
      break;
    case 'toggle-stat-cat':
      if (state.openStatCats.has(id)) state.openStatCats.delete(id); else state.openStatCats.add(id);
      renderView(true);
      break;
    case 'toggle-cat':
      if (state.openCats.has(id)) state.openCats.delete(id); else state.openCats.add(id);
      renderView(true);
      break;
    case 'step-up': moveStep(id, btn.dataset.step, -1); break;
    case 'step-down': moveStep(id, btn.dataset.step, 1); break;
    case 'step-remove': removeStep(id, btn.dataset.step); break;
    case 'transfer-apply': applyTransfer(); break;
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
  const stepForm = e.target.closest('form[data-add-step]');
  if (stepForm) {
    e.preventDefault();
    addStep(stepForm);
    return;
  }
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
  const total = rows.reduce((s, r) => s + r.durationSec, 0);

  view.innerHTML = `
    <div class="page-head">
      <h1>Historique</h1>
      <button type="button" class="btn primary big" data-action="new">+ Nouvelle durée</button>
    </div>
    ${filtersHtml()}
    <div class="toolbar">
      <span class="muted">${rows.length} durée${rows.length > 1 ? 's' : ''}${rows.length ? ` · total ${fmtSec(total)}` : ''}</span>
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
          <td>${esc(recordPeopleNames(r))}</td>
          <td class="num strong">${fmtSec(r.durationSec)}${durationDetail(r)
            ? `<div class="duration-detail">${esc(durationDetail(r))}</div>` : ''}</td>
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
  if (!confirm(`Supprimer cette durée ?\n\n${actName(r.actId)} · ${fmtSec(r.durationSec)} · ${fmtDate(r.date)}`)) return;
  deleteItem('records', id);
  toast('Durée supprimée');
}

function exportCsv() {
  const rows = filterRecords(state.records, state.filters).sort((a, b) => a.date - b.date);
  const q = v => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [
    ['Date', 'Catégorie', 'Acte', 'Espèce', 'Personne', 'Rôle', 'Durée (secondes)', 'Durée (minutes)', 'Durée',
      'Pause (secondes)', 'Total avec pauses (secondes)', 'Détail des parties', 'Détail des étapes'],
    ...rows.map(r => [
      fmtDate(r.date),
      catName(actById(r.actId)?.categoryId),
      actName(r.actId),
      speciesLabel(r.species),
      recordPeopleNames(r),
      recordPeople(r).map(id => personById(id)?.role ?? '').join(', '),
      r.durationSec,
      // Minutes décimales avec virgule, pour les calculs dans Excel en français.
      String(Math.round(r.durationSec / 60 * 100) / 100).replace('.', ','),
      fmtSec(r.durationSec),
      r.pauseSec,
      r.durationSec + r.pauseSec,
      r.parts?.length > 1 ? partsText(r.parts, r.pauses) : '',
      r.steps?.length ? stepsText(r) : '',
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

// Statistiques calculées sur les durées exactes (en secondes) ; l'arrondi éventuel ne s'applique qu'à l'affichage.
// L'écart à l'objectif est calculé sur la moyenne affichée, pour rester cohérent avec ce qu'on lit.
function statsFor(subj, records) {
  const values = records.map(r => r.durationSec);
  const d = describe(values);
  const { target } = subj;
  return {
    ...d, target,
    gap: target != null ? disp(d.mean) - target : NaN,
    within: shareWithin(values, target),
  };
}

function selectAct(actId) {
  state.selectedActId = actId;
  renderView(true);
  $('#act-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderStats() {
  // Personne choisie : pour les actes à étapes, seul le temps de ses étapes compte.
  const recs = forPerson(filterRecords(state.records, state.filters), state.filters.personId);
  const byAct = new Map();
  for (const r of recs) {
    if (!byAct.has(r.actId)) byAct.set(r.actId, []);
    byAct.get(r.actId).push(r);
  }
  const actsWithData = state.acts.filter(a => byAct.has(a.id));
  const groups = actsByCategory([...actsWithData].sort(byName));
  const selected = state.selectedActId;
  if (selected && !subjectRecords(selected, recs).length) state.selectedActId = null;
  // Étapes ayant des durées détaillées, dans l'ordre défini pour l'acte.
  const stepsWithData = a => (a.steps ?? []).filter(s => byAct.get(a.id).some(r => r.steps?.some(x => x.stepId === s.id)));
  // Acte à étapes facultatives : déroulés rencontrés, du plus court (consultation seule) au plus complet.
  const combosOf = a => {
    const rank = c => c.slice(1).split('+').map(id => a.steps.findIndex(s => s.id === id));
    return [...new Set(byAct.get(a.id).map(comboOf).filter(Boolean))].sort((x, y) => {
      const [rx, ry] = [rank(x), rank(y)];
      if (rx.length !== ry.length) return rx.length - ry.length;
      const i = rx.findIndex((v, k) => v !== ry[k]);
      return i < 0 ? 0 : rx[i] - ry[i];
    });
  };
  const anySteps = actsWithData.some(a => stepsWithData(a).length);
  const anyCombos = actsWithData.some(a => combosOf(a).length);
  const personSteps = state.filters.personId && actsWithData.some(a => a.steps?.length);

  const statRow = (key, isStep = false) => {
    const subj = subject(key);
    const s = statsFor(subj, subjectRecords(key, recs));
    return `<tr data-act="${esc(key)}" tabindex="0" class="clickable ${isStep ? 'step-row' : ''} ${key === state.selectedActId ? 'selected' : ''}">
      <th scope="row">${isStep ? '↳ ' : ''}${esc(subj.name)}</th>
      <td class="num">${s.n}</td>
      <td class="num strong">${F(s.median)}</td>
      <td class="num">${F(s.mean)}</td>
      <td class="num">${F(s.sd)}</td>
      <td class="num">${F(s.min)}</td>
      <td class="num">${F(s.q1)}</td>
      <td class="num">${F(s.q3)}</td>
      <td class="num">${F(s.max)}</td>
      <td class="num">${s.target != null ? F(s.target) : '<span class="muted">—</span>'}</td>
      <td class="num">${s.target != null ? F(s.gap, { signed: true }) : '<span class="muted">—</span>'}</td>
      <td class="num">${s.target != null ? fmtPct(s.within) : '<span class="muted">—</span>'}</td>
    </tr>`;
  };
  const caption = text => `<tr class="step-caption"><td colspan="12">${text}</td></tr>`;
  const actRows = a => {
    const combos = combosOf(a);
    const steps = stepsWithData(a).map(s => statRow(`${a.id}/${s.id}`, true)).join('');
    return statRow(a.id) + (combos.length
      ? caption('Selon les étapes faites') + combos.map(c => statRow(`${a.id}/${c}`, true)).join('') + caption('Par étape') + steps
      : steps);
  };

  view.innerHTML = `
    <div class="page-head">
      <h1>Statistiques</h1>
      <label class="toggle" title="Décoché : chaque statistique est arrondie à la minute supérieure">
        <input type="checkbox" data-pref="precise" ${state.precise ? 'checked' : ''}>
        Afficher les secondes
      </label>
    </div>
    ${filtersHtml()}
    ${groups.length ? `
    <p class="hint">Cliquez sur un acte pour voir la répartition de ses durées et leur évolution.${anySteps
      ? ' Les lignes ↳ détaillent les étapes : seules les durées saisies étape par étape y sont comptées.'
        + ' La ligne de l\'acte ne compte que les durées complètes (toutes les étapes obligatoires remplies, ou non détaillées).' : ''}${anyCombos
      ? ' « Selon les étapes faites » sépare les durées d\'un même acte d\'après les étapes réellement réalisées.' : ''}${personSteps
      ? ` Pour les actes à étapes, seul le temps des étapes faites par ${esc(personName(state.filters.personId))} est compté.` : ''}</p>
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
        <tbody>${groups.map(g => {
          // Dépliée si ouverte à la main, ou si c'est la seule catégorie affichée (filtre Catégorie ou Acte).
          const open = state.openStatCats.has(g.category.id) || groups.length === 1;
          return `<tr class="group"><th colspan="12">
            <button type="button" class="group-toggle" data-action="toggle-stat-cat" data-id="${esc(g.category.id)}" aria-expanded="${open}">
              <span class="chevron">${open ? '▾' : '▸'}</span> ${esc(g.category.name)}
              <span class="group-count">${g.acts.length} acte${g.acts.length > 1 ? 's' : ''}</span>
            </button></th></tr>
          ${open ? g.acts.map(actRows).join('') : ''}`;
        }).join('')}
        </tbody>
      </table>
    </div>
    ${state.selectedActId ? detailHtml(subject(state.selectedActId), subjectRecords(state.selectedActId, recs)) : ''}
    ` : `<div class="empty card">${state.records.length ? 'Aucune durée ne correspond aux filtres.' : 'Aucune durée enregistrée pour le moment.'}</div>`}
    ${compareHtml()}
  `;

  if (state.selectedActId) drawDetailCharts(subject(state.selectedActId), subjectRecords(state.selectedActId, recs));
  drawCompareChart();
}

function tile(label, value, sub = '') {
  return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${value}</div>${sub ? `<div class="tile-sub">${sub}</div>` : ''}</div>`;
}

function detailHtml(subj, records) {
  const s = statsFor(subj, records);
  const act = subj.act;
  // Pour un acte à étapes : rappel de la durée de chaque étape.
  const steps = subj.stepId ? [] : (act?.steps ?? [])
    .map(st => ({ st, recs: subjectRecords(`${subj.actId}/${st.id}`, records) }))
    .filter(x => x.recs.length);
  const targetTile = s.target != null
    ? tile('Objectif', F(s.target), `${fmtPct(s.within)} des durées dans l'objectif`)
    : subj.stepId || subj.combo || (state.filters.personId && act?.steps?.length)
      ? tile('Objectif', '—', "l'objectif porte sur l'acte entier")
      : tile('Objectif', '—', 'à définir dans Réglages');
  return `<section class="card detail" id="act-detail">
    <div class="detail-head">
      <div>
        <h2>${esc(subj.fullName)}</h2>
        <p class="muted">${esc(catName(act?.categoryId))}${subj.stepId ? ' · étape' : subj.combo ? ' · selon les étapes faites' : ''}${hasActiveFilter() ? ' · filtres appliqués' : ''}</p>
      </div>
      <button type="button" class="btn ghost" data-action="close-detail">Fermer</button>
    </div>
    <div class="tiles">
      ${tile('Mesures', s.n)}
      ${tile('Médiane', F(s.median), `Q1 ${F(s.q1)} · Q3 ${F(s.q3)}`)}
      ${tile('Moyenne', F(s.mean), `écart-type ${F(s.sd)}`)}
      ${targetTile}
    </div>
    ${steps.length ? `<h3 class="sub-title">Par étape <small class="muted">(médiane, durées saisies étape par étape)</small></h3>
    <div class="tiles">${steps.map(({ st, recs }) => {
      const d = describe(recs.map(r => r.durationSec));
      return tile(st.name, F(d.median), `${d.n} mesure${d.n > 1 ? 's' : ''} · moyenne ${F(d.mean)}`);
    }).join('')}</div>` : ''}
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
  // Un choix peut être un acte ou une de ses étapes (« idActe/idÉtape »).
  if (c.type === 'acts') {
    return {
      a: c.a ? { label: subject(c.a).fullName, records: subjectRecords(c.a, base) } : null,
      b: c.b ? { label: subject(c.b).fullName, records: subjectRecords(c.b, base) } : null,
    };
  }
  // Deux personnes : pour les actes à étapes, chacune avec le temps de ses propres étapes.
  const scoped = c.actId ? subjectRecords(c.actId, base) : base;
  return {
    a: c.a ? { label: personName(c.a), records: forPerson(scoped, c.a) } : null,
    b: c.b ? { label: personName(c.b), records: forPerson(scoped, c.b) } : null,
  };
}

function compareHtml() {
  const c = state.compare;
  const people = [...state.people].sort(byName);
  const pick = (key, label) => c.type === 'acts'
    ? `<label><span>${label}</span><select data-compare="${key}">${actOptions(state.acts, c[key], 'Choisir…', { withSteps: true })}</select></label>`
    : `<label><span>${label}</span><select data-compare="${key}">${options(people, c[key], { empty: 'Choisir…' })}</select></label>`;

  const { a, b } = compareSets();
  let result = '<p class="muted">Choisissez deux éléments à comparer.</p>';
  if (a && b) {
    const sa = describe(a.records.map(r => r.durationSec));
    const sb = describe(b.records.map(r => r.durationSec));
    // Différence calculée sur les valeurs affichées (arrondies ou non), pour rester cohérente avec le tableau.
    const row = (label, key) => `<tr><th scope="row">${label}</th>
      <td class="num">${key === 'n' ? sa.n : F(sa[key])}</td>
      <td class="num">${key === 'n' ? sb.n : F(sb[key])}</td>
      <td class="num muted">${key === 'n' ? sb.n - sa.n : F(disp(sb[key]) - disp(sa[key]), { signed: true })}</td></tr>`;
    result = `${compareSubjectHtml()}
    <div class="compare-result">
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
        ${compareStepsHtml(a, b)}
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
      ${c.type === 'people' ? `<label><span>Pour l'acte</span><select data-compare="actId">${actOptions(state.acts, c.actId, 'Tous les actes', { withSteps: true })}</select></label>` : ''}
      ${pick('a', 'Élément A')}
      ${pick('b', 'Élément B')}
      ${c.a || c.b || c.actId ? '<button type="button" class="btn clear" data-action="clear-compare">✕ Effacer la sélection</button>' : ''}
    </div>
    ${result}
  </section>`;
}

// Deux personnes : rappelle en clair ce qui est comparé (la liste n'affiche que le nom de l'étape).
function compareSubjectHtml() {
  const c = state.compare;
  if (c.type !== 'people') return '';
  if (!c.actId) return '<p class="compare-subject">Tous les actes</p>';
  const subj = subject(c.actId);
  const note = subj.stepId
    ? 'étape seule'
    : subj.act?.steps?.length ? 'acte à étapes : temps des étapes faites par chaque personne' : '';
  return `<p class="compare-subject"><strong>${esc(subj.fullName)}</strong>${note ? ` <span class="muted">· ${note}</span>` : ''}</p>`;
}

// Deux personnes sur un acte à étapes : détail des étapes faites par chacune.
function compareStepsHtml(a, b) {
  const c = state.compare;
  if (c.type !== 'people' || !c.actId || c.actId.includes('/')) return '';
  const act = actById(c.actId);
  if (!act?.steps?.length) return '';
  // Toutes les durées détaillées, y compris partielles (ex. préparation seule).
  const base = filterRecords(state.records, state.filters, ['categoryId', 'actId', 'personId']);
  const forStep = (personId, stepId) => subjectRecords(`${act.id}/${stepId}`, base)
    .filter(r => r.personId === personId).map(r => r.durationSec);
  const rows = act.steps
    .map(st => ({ st, da: describe(forStep(c.a, st.id)), db: describe(forStep(c.b, st.id)) }))
    .filter(x => x.da.n || x.db.n);
  if (!rows.length) return '';
  const cell = d => d.n ? `${F(d.median)} <small class="muted">(${d.n})</small>` : '<span class="muted">—</span>';
  return `<h3 class="sub-title">Par étape <small class="muted">(médiane, nombre de mesures)</small></h3>
    <table class="data compare-table">
      <thead><tr><th>Étape</th>
        <th class="num"><span class="swatch s1"></span>${esc(a.label)}</th>
        <th class="num"><span class="swatch s2"></span>${esc(b.label)}</th>
        <th class="num">Différence</th></tr></thead>
      <tbody>${rows.map(({ st, da, db }) => `<tr><th scope="row">${esc(st.name)}</th>
        <td class="num">${cell(da)}</td><td class="num">${cell(db)}</td>
        <td class="num muted">${da.n && db.n ? F(disp(db.median) - disp(da.median), { signed: true }) : '—'}</td></tr>`).join('')}
      </tbody>
    </table>`;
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
        // Graduations en minutes ; les graduations non entières (durées courtes) sont affichées avec les secondes.
        ...(yIsDuration ? { callback: v => fmtSec(v * 60, { precise: !Number.isInteger(v) }) } : {}),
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

function drawDetailCharts(subj, records) {
  if (!chartsAvailable(['chart-hist', 'chart-time'])) return;
  const t = chartTheme();
  Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", sans-serif';

  // Histogramme (axe en minutes, valeurs exactes)
  const values = records.map(r => r.durationSec / 60);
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
    x: r.date.getTime(), y: r.durationSec / 60, sec: r.durationSec,
    person: recordPeopleNames(r), species: speciesLabel(r.species),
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
  if (subj.target != null) {
    const y = subj.target / 60;
    datasets.push({
      type: 'line',
      label: `Objectif (${fmtDur(y)})`,
      data: [{ x: minX, y }, { x: maxX, y }],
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
            label: ctx => `${F(ctx.raw.sec)} · ${ctx.raw.person} · ${ctx.raw.species}`,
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
  const va = a.records.map(r => r.durationSec / 60);
  const vb = b.records.map(r => r.durationSec / 60);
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
          <thead><tr><th>Nom</th><th>Catégorie</th><th>Objectif de durée</th><th title="Parties de l'acte faites par des personnes différentes">Étapes</th><th class="num">Mesures</th><th></th></tr></thead>
          <tbody>
            ${actGroups.map(g => {
              const catOpen = state.openCats.has(g.category.id);
              return `<tr class="group"><th colspan="6">
                <button type="button" class="group-toggle" data-action="toggle-cat" data-id="${esc(g.category.id)}" aria-expanded="${catOpen}">
                  <span class="chevron">${catOpen ? '▾' : '▸'}</span> ${esc(g.category.name)}
                  <span class="group-count">${g.acts.length} acte${g.acts.length > 1 ? 's' : ''}</span>
                </button></th></tr>
              ${!catOpen ? '' : g.acts.map(a => {
                const open = state.openSteps.has(a.id);
                const n = activeSteps(a).length;
                return `<tr class="${a.archived ? 'archived' : ''}">
                <td><input type="text" data-edit="acts" data-field="name" data-id="${esc(a.id)}" value="${esc(a.name)}" aria-label="Nom de l'acte"></td>
                <td><select data-edit="acts" data-field="categoryId" data-id="${esc(a.id)}" aria-label="Catégorie">${catOptions(a.categoryId)}</select></td>
                <td>${targetInputs(a)}</td>
                <td><button type="button" class="btn small ${n ? '' : 'ghost'}" data-action="toggle-steps" data-id="${esc(a.id)}" aria-expanded="${open}">
                  ${n ? `${n} étape${n > 1 ? 's' : ''}` : 'Aucune'} ${open ? '▴' : '▾'}</button></td>
                <td class="num muted">${usage.get(a.id) ?? 0}</td>
                <td class="actions">${archiveBtn('acts', a)}</td>
              </tr>
              ${open ? `<tr class="steps-row"><td colspan="6">${stepsEditorHtml(a)}</td></tr>` : ''}`;
              }).join('')}`;
            }).join('')}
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

    ${transferHtml()}

    <section class="card">
      <h2>Personnes</h2>
      ${people.length ? `<div class="table-wrap">
        <table class="data settings-table">
          <thead><tr><th>Nom</th><th>Rôle</th><th title="Personne pré-remplie à chaque nouvelle durée">Par défaut</th><th></th></tr></thead>
          <tbody>${people.map(p => `<tr class="${p.archived ? 'archived' : ''}">
            <td><input type="text" data-edit="people" data-field="name" data-id="${esc(p.id)}" value="${esc(p.name)}" aria-label="Nom"></td>
            <td><select data-edit="people" data-field="role" data-id="${esc(p.id)}" aria-label="Rôle">
              ${ROLES.map(r => `<option ${r === p.role ? 'selected' : ''}>${r}</option>`).join('')}
            </select></td>
            <td class="center"><input type="radio" name="default-person" data-default="1" data-id="${esc(p.id)}"
              ${p.isDefault ? 'checked' : ''} ${p.archived ? 'disabled' : ''} aria-label="Personne par défaut : ${esc(p.name)}"></td>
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

// ---- Transfert de durées vers une étape d'un autre acte (Réglages) ----
// Ex. : les durées de « Préparation ovariectomie » deviennent l'étape « Préparation » de « Ovariectomie chatte »,
// soit fusionnées avec la durée de cet acte du même jour et de la même espèce, soit en durée partielle.

function transferPlan() {
  const t = state.transfer;
  const [toAct, toStep] = t.to.split('/');
  if (!t.from || !toStep || t.from === toAct) return null;
  // Seules les durées non détaillées de l'acte de départ sont transférées.
  const sources = state.records.filter(r => r.actId === t.from && !r.steps?.length).sort((a, b) => a.date - b.date);
  const targets = state.records.filter(r => r.actId === toAct && !r.steps?.some(s => s.stepId === toStep));
  const rows = sources.map(src => ({
    src,
    include: !t.skip.has(src.id),
    cands: targets.filter(r => dateKey(r.date) === dateKey(src.date) && r.species === src.species),
  }));
  // Associations choisies à la main d'abord, puis proposition automatique : la seule durée possible ce jour-là,
  // si elle n'est pas déjà prise par une autre ligne.
  const taken = new Set();
  for (const row of rows) {
    const chosen = t.pairs[row.src.id];
    row.pair = chosen !== undefined && (chosen === '' || row.cands.some(c => c.id === chosen)) ? chosen : undefined;
    if (row.pair && row.include) taken.add(row.pair);
  }
  for (const row of rows) {
    if (row.pair !== undefined) continue;
    const free = row.cands.filter(c => !taken.has(c.id));
    row.pair = row.cands.length === 1 && free.length === 1 ? free[0].id : '';
    if (row.pair && row.include) taken.add(row.pair);
  }
  return { toAct, toStep, rows };
}

function stepTargetOptions(selected) {
  const acts = state.acts.filter(a => activeSteps(a).length).sort(byName);
  return '<option value="">Choisir une étape…</option>' + acts.map(a => `<optgroup label="${esc(a.name)}">
    ${activeSteps(a).map(s => `<option value="${esc(`${a.id}/${s.id}`)}" ${`${a.id}/${s.id}` === selected ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
  </optgroup>`).join('');
}

function transferHtml() {
  const t = state.transfer;
  const plan = transferPlan();
  const toAct = plan ? actById(plan.toAct) : null;
  const recById = id => state.records.find(r => r.id === id);
  const active = plan ? plan.rows.filter(r => r.include) : [];
  const merges = active.filter(r => r.pair);
  const needBase = merges.some(r => !recById(r.pair)?.steps?.length);
  const otherSteps = toAct ? activeSteps(toAct).filter(s => s.id !== plan.toStep) : [];
  // Étape proposée pour la durée déjà enregistrée dans l'acte cible : la dernière autre étape (souvent la chirurgie).
  if (plan && !otherSteps.some(s => s.id === t.base)) t.base = otherSteps[otherSteps.length - 1]?.id ?? '';

  let body = '';
  if (!t.from || !t.to) {
    body = '<p class="muted">Choisissez l\'acte de départ et l\'étape d\'arrivée.</p>';
  } else if (!plan) {
    body = '<p class="error">L\'étape d\'arrivée doit appartenir à un autre acte que l\'acte de départ.</p>';
  } else if (!plan.rows.length) {
    body = '<p class="muted">Aucune durée non détaillée à transférer pour cet acte.</p>';
  } else {
    body = `
    ${needBase ? `<label class="transfer-base"><span>Pour les fusions, la durée déjà enregistrée dans « ${esc(toAct.name)} » va dans l'étape</span>
      <select data-transfer="base">${otherSteps.map(s => `<option value="${esc(s.id)}" ${s.id === t.base ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
    </label>` : ''}
    <div class="table-wrap">
      <table class="data transfer-table">
        <thead><tr><th><span class="sr-only">Transférer</span></th><th>Date</th><th>Espèce</th><th>Personne</th><th class="num">Durée</th>
          <th>Devient</th></tr></thead>
        <tbody>${plan.rows.map(({ src, include, cands, pair }) => `<tr class="${include ? '' : 'archived'}">
          <td><input type="checkbox" data-transfer-include="${esc(src.id)}" ${include ? 'checked' : ''} aria-label="Transférer cette durée"></td>
          <td>${fmtDate(src.date)}</td>
          <td>${esc(speciesLabel(src.species))}</td>
          <td>${esc(personName(src.personId))}</td>
          <td class="num">${fmtSec(src.durationSec)}</td>
          <td>${cands.length ? `<select data-transfer-pair="${esc(src.id)}" ${include ? '' : 'disabled'}>
              <option value="">Durée partielle (étape seule)</option>
              ${cands.map(c => `<option value="${esc(c.id)}" ${c.id === pair ? 'selected' : ''}>Fusionner avec : ${esc(fmtSec(c.durationSec))} · ${esc(recordPeopleNames(c))}${c.steps?.length ? ' (détaillée)' : ''}</option>`).join('')}
            </select>` : '<span class="muted">Durée partielle (rien d\'autre ce jour-là)</span>'}</td>
        </tr>`).join('')}</tbody>
      </table>
    </div>
    <p class="button-row transfer-actions">
      <button type="button" class="btn primary" data-action="transfer-apply" ${active.length ? '' : 'disabled'}>
        Transférer ${active.length} durée${active.length > 1 ? 's' : ''}</button>
      <span class="muted">${merges.length} fusion${merges.length > 1 ? 's' : ''} · ${active.length - merges.length} durée${active.length - merges.length > 1 ? 's' : ''} partielle${active.length - merges.length > 1 ? 's' : ''}</span>
    </p>`;
  }

  return `<section class="card">
    <h2>Transférer des durées vers une étape</h2>
    <p class="hint">Pour rattacher les durées d'un acte (ex. une préparation) à une étape d'un autre acte (ex. l'ovariectomie).
      Une durée peut être <strong>fusionnée</strong> avec la durée de l'autre acte du même jour et de la même espèce
      (association proposée automatiquement quand il n'y en a qu'une : à vérifier), ou devenir une <strong>durée partielle</strong>,
      comptée seulement dans les statistiques de son étape. Conseil : exportez l'historique en CSV avant, comme sauvegarde.</p>
    <div class="filters">
      <label><span>Durées de l'acte</span><select data-transfer="from">${actOptions(state.acts, t.from, 'Choisir un acte…')}</select></label>
      <label><span>Vers l'étape</span><select data-transfer="to">${stepTargetOptions(t.to)}</select></label>
      ${t.from || t.to ? '<button type="button" class="btn clear" data-action="clear-transfer">✕ Effacer la sélection</button>' : ''}
    </div>
    ${state.acts.some(a => activeSteps(a).length) ? body
      : '<p class="muted">Aucun acte n\'a d\'étapes : créez d\'abord les étapes de l\'acte d\'arrivée (colonne Étapes ci-dessus).</p>'}
  </section>`;
}

function applyTransfer() {
  const plan = transferPlan();
  if (!plan) return;
  const rows = plan.rows.filter(r => r.include);
  if (!rows.length) return;
  const pairs = rows.filter(r => r.pair).map(r => r.pair);
  if (new Set(pairs).size !== pairs.length) {
    toast('Une même durée est choisie pour deux fusions : corrigez la colonne « Devient ».', true);
    return;
  }
  const { base } = state.transfer;
  const act = actById(plan.toAct);
  const targetOf = id => state.records.find(r => r.id === id);
  if (rows.some(r => r.pair && !targetOf(r.pair).steps?.length) && !base) {
    toast("Choisissez l'étape de la durée déjà enregistrée.", true);
    return;
  }
  const merges = pairs.length;
  if (!confirm(`Transférer ${rows.length} durée${rows.length > 1 ? 's' : ''} vers « ${act.name} › ${stepName(act, plan.toStep)} » ?\n\n`
    + `${merges} fusion${merges > 1 ? 's' : ''} (la durée de départ est réunie avec l'autre puis supprimée), `
    + `${rows.length - merges} durée${rows.length - merges > 1 ? 's' : ''} partielle${rows.length - merges > 1 ? 's' : ''}.\n`
    + 'Cette opération ne peut pas être annulée automatiquement.')) return;

  const order = id => act.steps.findIndex(s => s.id === id);
  // Le détail des parties du chronomètre ne correspond plus aux étapes : il est retiré.
  const clean = { durationMin: deleteField(), parts: deleteField(), pauses: deleteField() };
  const ops = [];
  for (const { src, pair } of rows) {
    const step = { stepId: plan.toStep, personId: src.personId, durationSec: src.durationSec };
    if (!pair) {
      ops.push({ type: 'update', name: 'records', id: src.id,
        data: { ...clean, actId: plan.toAct, steps: [step], durationSec: src.durationSec } });
      continue;
    }
    const tgt = targetOf(pair);
    const existing = tgt.steps?.length ? tgt.steps : [{ stepId: base, personId: tgt.personId, durationSec: tgt.durationSec }];
    const steps = [...existing, step].sort((a, b) => order(a.stepId) - order(b.stepId));
    const pause = (tgt.pauseSec ?? 0) + (src.pauseSec ?? 0);
    ops.push({ type: 'update', name: 'records', id: tgt.id, data: {
      ...clean, steps, durationSec: sumSec(steps), personId: steps[0].personId, pauseSec: pause > 0 ? pause : deleteField(),
    } });
    ops.push({ type: 'delete', name: 'records', id: src.id });
  }
  batchWrite(ops);
  Object.assign(state.transfer, { pairs: {}, skip: new Set() });
  toast(`${rows.length} durée${rows.length > 1 ? 's' : ''} transférée${rows.length > 1 ? 's' : ''}`);
}

// ---- Étapes d'un acte (Réglages) ----

function stepPersonOptions(selected) {
  const people = state.people.filter(p => !p.archived || p.id === selected).sort(byName);
  return `<option value="">Personne par défaut</option>`
    + people.map(p => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)} (${esc(p.role)})</option>`).join('');
}

// Étapes déjà utilisées dans des durées : archivées plutôt que supprimées.
function usedStepIds(actId) {
  const ids = new Set();
  for (const r of state.records) if (r.actId === actId) for (const s of r.steps ?? []) ids.add(s.stepId);
  return ids;
}

function stepsEditorHtml(a) {
  const steps = a.steps ?? [];
  const used = usedStepIds(a.id);
  const attrs = s => `data-id="${esc(a.id)}" data-step="${esc(s.id)}"`;
  return `<div class="steps-editor">
    <p class="hint">Pour un acte fait en plusieurs parties par des personnes différentes (ex. injection par le vétérinaire, puis tonte par un ASV).
      À la saisie, chaque étape a sa durée et sa personne ; la personne choisie ici est proposée par défaut.<br>
      <strong>Facultative</strong> : étape qui n'est pas faite à chaque fois (ex. radio lors d'une consultation pour boiterie).
      Elle est à cocher à la saisie quand elle a eu lieu, et la durée est complète même sans elle.</p>
    ${steps.length ? `<ol class="steps-list">${steps.map((s, i) => `<li class="${s.archived ? 'archived' : ''}">
      <input type="text" data-step-edit="name" ${attrs(s)} value="${esc(s.name)}" aria-label="Nom de l'étape">
      <select data-step-edit="personId" ${attrs(s)} aria-label="Personne proposée">${stepPersonOptions(s.personId ?? '')}</select>
      <label class="toggle"><input type="checkbox" data-step-edit="optional" ${attrs(s)} ${s.optional ? 'checked' : ''}> Facultative</label>
      <span class="step-buttons">
        <button type="button" class="icon-btn" data-action="step-up" ${attrs(s)} ${i ? '' : 'disabled'} title="Monter" aria-label="Monter">↑</button>
        <button type="button" class="icon-btn" data-action="step-down" ${attrs(s)} ${i < steps.length - 1 ? '' : 'disabled'} title="Descendre" aria-label="Descendre">↓</button>
        <button type="button" class="btn small ghost ${used.has(s.id) ? '' : 'danger'}" data-action="step-remove" ${attrs(s)}>
          ${used.has(s.id) ? (s.archived ? 'Réactiver' : 'Archiver') : 'Supprimer'}</button>
      </span>
    </li>`).join('')}</ol>` : ''}
    <form class="add-form" data-add-step="${esc(a.id)}">
      <input type="text" name="name" placeholder="Nouvelle étape (ex. Tonte et désinfection)" required aria-label="Nom de la nouvelle étape">
      <select name="personId" aria-label="Personne proposée">${stepPersonOptions('')}</select>
      <label class="toggle"><input type="checkbox" name="optional"> Facultative</label>
      <button type="submit" class="btn primary">Ajouter l'étape</button>
    </form>
  </div>`;
}

function setSteps(actId, steps) {
  updateItem('acts', actId, { steps });
}

function addStep(form) {
  const act = actById(form.dataset.addStep);
  const fd = new FormData(form);
  const name = String(fd.get('name') ?? '').trim();
  if (!act || !name) return;
  setSteps(act.id, [...(act.steps ?? []), {
    id: newId(), name, personId: String(fd.get('personId') ?? ''), archived: false, optional: fd.has('optional'),
  }]);
  form.reset();
  toast('Étape ajoutée');
}

function saveStepField(el) {
  const act = actById(el.dataset.id);
  if (!act) return;
  const field = el.dataset.stepEdit;
  let value = el.type === 'checkbox' ? el.checked : el.value;
  if (field === 'name') {
    value = value.trim();
    if (!value) { toast('Le nom ne peut pas être vide.', true); renderView(true); return; }
  }
  setSteps(act.id, (act.steps ?? []).map(s => (s.id === el.dataset.step ? { ...s, [field]: value } : s)));
  toast('Enregistré');
}

function moveStep(actId, stepId, delta) {
  const steps = [...(actById(actId)?.steps ?? [])];
  const i = steps.findIndex(s => s.id === stepId);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= steps.length) return;
  [steps[i], steps[j]] = [steps[j], steps[i]];
  setSteps(actId, steps);
}

function removeStep(actId, stepId) {
  const act = actById(actId);
  if (!act) return;
  if (usedStepIds(actId).has(stepId)) {
    setSteps(actId, act.steps.map(s => (s.id === stepId ? { ...s, archived: !s.archived } : s)));
  } else {
    setSteps(actId, act.steps.filter(s => s.id !== stepId));
  }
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
    state.openCats.add(fd.get('categoryId'));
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
  if (!item) return;
  const data = { archived: !item.archived };
  if (col === 'people' && item.isDefault && !item.archived) data.isDefault = false; // une personne archivée n'est plus par défaut
  updateItem(col, id, data);
}

// Une seule personne par défaut : elle est pré-remplie à chaque nouvelle durée, sur tous les appareils.
function setDefaultPerson(id) {
  for (const p of state.people) {
    if (p.id === id && !p.isDefault) updateItem('people', p.id, { isDefault: true });
    else if (p.id !== id && p.isDefault) updateItem('people', p.id, { isDefault: false });
  }
  toast(`Personne par défaut : ${personName(id)}`);
}

// Personne proposée pour une nouvelle durée : celle par défaut, sinon la seule existante, sinon la dernière utilisée.
function defaultPersonId(people) {
  const def = people.find(p => p.isDefault);
  if (def) return def.id;
  if (people.length === 1) return people[0].id;
  return people.some(p => p.id === localStorage.lastPersonId) ? localStorage.lastPersonId : '';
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

// chronoId : ouvre la fenêtre liée à un chronomètre déjà lancé (acte, espèce, personne et temps retrouvés).
function openEntry(record = null, chronoId = null) {
  editing = record;
  boundChronoId = null;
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
  actChoices = { frequent, groups };
  closeActList();

  // Personnes actives, plus celles de la durée modifiée même si elles sont archivées.
  const keep = new Set(record ? recordPeople(record) : []);
  const people = state.people.filter(p => !p.archived || keep.has(p.id)).sort(byName);
  entryPeople = people;
  form.personId.innerHTML = personOptionsHtml();
  $('#no-person').hidden = people.length > 0;

  if (record) {
    $('#entry-title').textContent = 'Modifier la durée';
    form.actId.value = record.actId;
    form.personId.value = record.personId;
    setSpecies(record.species);
    fillDuration(record.durationSec);
    fillPause(record.pauseSec);
    form.date.value = dateKey(record.date);
  } else {
    $('#entry-title').textContent = 'Nouvelle durée';
    form.actId.value = '';
    form.personId.value = defaultPersonId(people);
    setSpecies(localStorage.lastSpecies ?? '');
    form.hours.value = '';
    form.minutes.value = '';
    form.seconds.value = '';
    fillPause(0);
  }
  chronoResult = null;
  showPartsInfo(record);

  const c = chronoId ? chronos.find(chronoId) : null;
  if (c) {
    boundChronoId = c.id;
    if (c.form.actId && form.actId.querySelector(`option[value="${CSS.escape(c.form.actId)}"]`)) form.actId.value = c.form.actId;
    if (c.form.personId && form.personId.querySelector(`option[value="${CSS.escape(c.form.personId)}"]`)) form.personId.value = c.form.personId;
    setSpecies(c.form.species ?? '');
  }
  setupSteps(record);
  if (c) {
    setStepPersons(c.form.stepPersons);
    stepRows().forEach(row => { if (c.form.stepsDone?.includes(row.dataset.stepId)) setRowDone(row, true); });
    if (c.status === 'stopped') applyChronoResult(c.result);
  }

  syncActSearch();
  $('#date-field').hidden = !record;
  $('#chrono-box').hidden = !!record;
  $('#entry-error').hidden = true;
  updateChronoUi();
  if (!dialog.open) dialog.showModal();
}

function fillDuration(sec) {
  const { h, m, s } = splitHMS(sec);
  form.hours.value = h;
  form.minutes.value = m;
  form.seconds.value = s;
}

// Champ pause : masqué derrière un lien tant qu'il n'y a pas de pause.
function fillPause(sec) {
  const has = sec > 0;
  const { h, m, s } = has ? splitHMS(sec) : { h: '', m: '', s: '' };
  form.pauseHours.value = h;
  form.pauseMinutes.value = m;
  form.pauseSeconds.value = s;
  $('#pause-field').hidden = !has;
  $('#show-pause').hidden = has;
}
$('#show-pause').addEventListener('click', () => {
  $('#pause-field').hidden = false;
  $('#show-pause').hidden = true;
  form.pauseMinutes.focus();
});

// Résumé « Partie 1 · Pause · Partie 2 … » sous les champs.
function showPartsInfo(src) {
  const info = $('#parts-info');
  const text = src?.parts?.length > 1 ? partsText(src.parts, src.pauses) : '';
  info.textContent = text ? `Enregistré en ${src.parts.length} parties : ${text}` : '';
  info.hidden = !text;
}

function partsText(parts, pauses = []) {
  return parts.map((p, i) => `Partie ${i + 1} : ${fmtSec(p)}${i < pauses.length ? ` · pause : ${fmtSec(pauses[i])}` : ''}`).join(' · ');
}

function stepsText(r) {
  const act = actById(r.actId);
  return r.steps.map(s => `${stepName(act, s.stepId)} : ${fmtSec(s.durationSec)} (${personName(s.personId)})`).join(' · ');
}

// Détail affiché dans l'historique sous la durée.
function durationDetail(r) {
  const pause = r.pauseSec ? `pause : ${fmtSec(r.pauseSec)}` : '';
  const head = r.steps?.length ? [stepsText(r), pause, isComplete(r) ? '' : 'durée partielle'].filter(Boolean).join(' · ')
    : r.parts?.length > 1 && r.pauseSec ? partsText(r.parts, r.pauses)
      : pause;
  return r.pauseSec ? `${head} — total avec pauses : ${fmtSec(r.durationSec + r.pauseSec)}` : head;
}

function setSpecies(id) {
  form.querySelectorAll('input[name=species]').forEach(r => { r.checked = r.value === id; });
}

// ---------- Étapes dans la fenêtre de saisie ----------
// Pour un acte à étapes, chaque étape a sa personne et sa durée ; la durée enregistrée en est la somme.
let entryPeople = []; // personnes proposées dans la fenêtre
let entrySteps = []; // étapes de l'acte choisi, affichées dans la fenêtre

function personOptionsHtml(selected = '') {
  return '<option value="">— Choisir —</option>'
    + entryPeople.map(p => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)} (${esc(p.role)})</option>`).join('');
}

const stepRows = () => [...$('#steps-inputs').children];
const stepMode = () => entrySteps.length > 0 && $('#steps-toggle').checked;

// Étape facultative : sa case dit si elle a été faite cette fois ; décochée, ses champs sont masqués et ignorés.
const doneBox = row => row.querySelector('[data-step-done]');
function setRowDone(row, done) {
  if (doneBox(row)) doneBox(row).checked = done;
  row.querySelector('.step-entry-body').hidden = !!doneBox(row) && !done;
}

// ticked : étape facultative cochée (sa durée est alors exigée).
function readSteps() {
  const val = (row, k) => row.querySelector(`[data-step-${k}]`).value;
  return stepRows().map(row => ({
    stepId: row.dataset.stepId,
    personId: val(row, 'person'),
    ticked: !!doneBox(row)?.checked,
    durationSec: doneBox(row)?.checked === false ? 0 : parseHMS(val(row, 'h'), val(row, 'm'), val(row, 's')),
  }));
}

function setRowDuration(row, sec) {
  const { h, m, s } = sec > 0 ? splitHMS(sec) : { h: '', m: '', s: '' };
  row.querySelector('[data-step-h]').value = h;
  row.querySelector('[data-step-m]').value = m;
  row.querySelector('[data-step-s]').value = s;
}

// Affiche les étapes de l'acte choisi. record : durée modifiée (ses étapes sont reprises si elle en a).
function setupSteps(record = null) {
  const act = actById(form.actId.value);
  const saved = record && record.actId === act?.id ? record.steps ?? [] : [];
  entrySteps = (act?.steps ?? []).filter(s => !s.archived || saved.some(x => x.stepId === s.id));
  const flexible = hasOptionalSteps(act);
  const note = $('#steps-note');
  note.hidden = true;
  $('#steps-field').hidden = !entrySteps.length;
  $('#steps-inputs').innerHTML = '';
  if (entrySteps.length) {
    const fallback = record?.personId ?? defaultPersonId(entryPeople);
    const values = new Map(saved.map(x => [x.stepId, x]));
    const num = (k, label) => `<input type="number" data-step-${k} min="0" step="1" inputmode="numeric" placeholder="0" aria-label="${label}">`;
    $('#steps-inputs').innerHTML = entrySteps.map((s, i) => {
      const v = values.get(s.id);
      const personId = v ? v.personId : entryPeople.some(p => p.id === s.personId) ? s.personId : fallback;
      return `<div class="step-entry" data-step-id="${esc(s.id)}">
        ${s.optional
    ? `<label class="step-entry-head"><input type="checkbox" data-step-done><strong>${esc(s.name)}</strong> <small class="muted">facultative</small></label>`
    : `<div class="step-entry-head"><span class="step-num">${i + 1}</span><strong>${esc(s.name)}</strong></div>`}
        <div class="step-entry-body">
          <select data-step-person aria-label="Personne pour : ${esc(s.name)}">${personOptionsHtml(personId)}</select>
          <span class="duration-inputs small">
            ${num('h', 'Heures')}<span>h</span>${num('m', 'Minutes')}<span>min</span>${num('s', 'Secondes')}<span>s</span>
          </span>
        </div>
      </div>`;
    }).join('');
    stepRows().forEach(row => {
      setRowDuration(row, values.get(row.dataset.stepId)?.durationSec ?? 0);
      setRowDone(row, values.has(row.dataset.stepId));
    });

    // Nouvelle durée : case décochée, sauf chronomètre passé par « Étape suivante » ou acte à étapes facultatives
    // (il faut savoir quelles étapes ont été faites).
    // Durée existante : cochée si elle est déjà détaillée.
    let checked = record ? saved.length > 0 : flexible || chronoUsedSteps(chronoResult);
    if (record && !saved.length) {
      // Ancienne durée sans détail. Chronométrée en autant de parties que d'étapes : les parties sont placées
      // dans les étapes, dans l'ordre. Sinon, l'utilisateur coche la case pour la détailler à la main.
      if (!flexible && record.parts?.length === entrySteps.length) {
        checked = true;
        fillStepsFromParts(record.parts, record.parts.map((_, i) => i));
        note.textContent = `Les ${record.parts.length} parties chronométrées ont été placées dans les étapes, dans l'ordre : vérifiez les personnes puis enregistrez.`;
      } else {
        checked = false;
        note.textContent = 'Durée enregistrée sans détail : cochez « Détailler par étape » pour la répartir entre les étapes.';
      }
      note.hidden = false;
    }
    $('#steps-toggle').checked = checked;
    // Chronomètre déjà arrêté puis changement d'acte : ses parties sont réparties dans les nouvelles étapes.
    if (!record && chronoResult) fillChronoSteps(chronoResult);
  }
  applyStepMode();
}

// Répartit des parties mesurées dans les étapes : partSteps[i] = numéro de l'étape de la partie i.
function fillStepsFromParts(parts, partSteps) {
  const rows = stepRows();
  if (!rows.length) return;
  const secs = rows.map(() => 0);
  parts.forEach((p, i) => { secs[Math.min(partSteps[i] ?? 0, rows.length - 1)] += p; });
  rows.forEach((row, i) => {
    setRowDuration(row, secs[i]);
    if (secs[i] > 0) setRowDone(row, true);
  });
  updateStepsTotal();
}

const chronoUsedSteps = result => !!result?.partSteps?.some(s => s > 0);

function fillChronoSteps(result) {
  fillStepsFromParts(result.parts, result.partSteps ?? result.parts.map((_, i) => i));
}

function setStepPersons(map) {
  if (!map) return;
  for (const row of stepRows()) {
    const sel = row.querySelector('[data-step-person]');
    const id = map[row.dataset.stepId];
    if (id && sel.querySelector(`option[value="${CSS.escape(id)}"]`)) sel.value = id;
  }
}

// Mode « par étape » : les étapes remplacent les champs Personne et Durée.
function applyStepMode() {
  const on = stepMode();
  $('#person-field').hidden = on;
  $('#duration-field').hidden = on;
  $('#steps-inputs').hidden = !on;
  $('#steps-total').hidden = !on;
  if (on) updateStepsTotal();
}

function updateStepsTotal() {
  const steps = readSteps();
  $('#steps-total').textContent = steps.some(s => s.durationSec == null)
    ? 'Total : —'
    : `Total : ${fmtSec(steps.reduce((t, s) => t + s.durationSec, 0))}`;
}

$('#steps-inputs').addEventListener('input', e => {
  if ('stepDone' in e.target.dataset) setRowDone(e.target.closest('.step-entry'), e.target.checked);
  updateStepsTotal();
});
$('#steps-toggle').addEventListener('change', () => {
  // En revenant à une durée unique, elle reprend le total des étapes déjà saisies.
  if (!$('#steps-toggle').checked) {
    const steps = readSteps();
    const total = steps.every(s => s.durationSec != null) ? steps.reduce((t, s) => t + s.durationSec, 0) : 0;
    if (total > 0) fillDuration(total);
  }
  applyStepMode();
});

// ---------- Choix de l'acte avec recherche ----------
// Le <select name="actId"> caché garde la valeur enregistrée ; ce champ texte sert à la choisir.
// Chaque mot tapé doit se trouver dans le nom de l'acte ou de sa catégorie (sans tenir compte des accents ni des majuscules).
const actSearch = $('#act-search');
const actList = $('#act-list');
let actChoices = { frequent: [], groups: [] };
let actItems = []; // actes affichés dans la liste, dans l'ordre
let actActive = -1; // index de l'acte surligné (flèches du clavier)

const fold = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Nom de l'acte avec les parties trouvées en <mark>.
function highlight(text, words) {
  let folded = '';
  const map = []; // position dans folded -> position dans text
  [...text].forEach((ch, i) => { for (const c of fold(ch)) { folded += c; map.push(i); } });
  const hit = new Array(text.length).fill(false);
  for (const w of words) {
    for (let p = folded.indexOf(w); p !== -1; p = folded.indexOf(w, p + 1)) {
      for (let k = p; k < p + w.length; k++) hit[map[k]] = true;
    }
  }
  return [...text].map((ch, i) => {
    const open = hit[i] && !hit[i - 1] ? '<mark>' : '';
    const close = hit[i] && !hit[i + 1] ? '</mark>' : '';
    return open + esc(ch) + close;
  }).join('');
}

function actQuery() {
  const v = actSearch.value.trim();
  // Le nom de l'acte déjà choisi n'est pas une recherche : on montre alors toute la liste.
  if (!v || v === actById(form.actId.value)?.name) return [];
  return fold(v).split(/\s+/).filter(Boolean);
}

function renderActList() {
  const words = actQuery();
  const sections = words.length
    ? actChoices.groups.map(g => ({
        label: g.category.name,
        acts: g.acts.filter(a => {
          const text = fold(`${a.name} ${g.category.name}`);
          return words.every(w => text.includes(w));
        }),
      })).filter(s => s.acts.length)
    : [
        ...(actChoices.frequent.length ? [{ label: 'Les plus fréquents', acts: actChoices.frequent }] : []),
        ...actChoices.groups.map(g => ({ label: g.category.name, acts: g.acts })),
      ];
  actItems = [];
  let html = '';
  for (const s of sections) {
    html += `<li class="combo-group" role="presentation">${esc(s.label)}</li>`;
    for (const a of s.acts) {
      const i = actItems.push(a) - 1;
      html += `<li class="combo-option" role="option" id="act-opt-${i}" data-index="${i}"
        aria-selected="${a.id === form.actId.value}">${words.length ? highlight(a.name, words) : esc(a.name)}</li>`;
    }
  }
  actList.innerHTML = html || '<li class="combo-empty" role="presentation">Aucun acte trouvé</li>';
  // En recherche, le premier résultat est surligné : Entrée le choisit.
  setActActive(words.length ? (actItems.length ? 0 : -1) : actItems.findIndex(a => a.id === form.actId.value));
  actList.hidden = false;
  actSearch.setAttribute('aria-expanded', 'true');
  positionActList();
  setActActive(actActive); // remet l'acte surligné en vue une fois la liste à sa taille
}

// La liste s'affiche par-dessus la fenêtre (comme un menu déroulant classique), sous le champ,
// aussi haute que l'écran le permet ; s'il n'y a pas la place en dessous, elle s'ouvre au-dessus.
function positionActList() {
  if (actList.hidden) return;
  const r = actSearch.getBoundingClientRect();
  const margin = 8;
  const below = innerHeight - r.bottom - margin;
  const above = r.top - margin;
  const up = below < 220 && above > below;
  const room = up ? above : below;
  Object.assign(actList.style, {
    left: `${r.left}px`,
    width: `${r.width}px`,
    maxHeight: `${Math.max(120, room - 4)}px`,
    top: up ? '' : `${r.bottom + 4}px`,
    bottom: up ? `${innerHeight - r.top + 4}px` : '',
  });
}
addEventListener('resize', positionActList);
dialog.addEventListener('scroll', positionActList);

function setActActive(i) {
  actActive = i;
  actList.querySelectorAll('.combo-option').forEach(li => li.classList.toggle('active', +li.dataset.index === i));
  const li = i >= 0 ? $(`#act-opt-${i}`) : null;
  if (li) { actSearch.setAttribute('aria-activedescendant', li.id); li.scrollIntoView({ block: 'nearest' }); }
  else actSearch.removeAttribute('aria-activedescendant');
}

function closeActList() {
  actList.hidden = true;
  actActive = -1;
  actSearch.setAttribute('aria-expanded', 'false');
  actSearch.removeAttribute('aria-activedescendant');
}

// Affiche dans le champ le nom de l'acte choisi.
function syncActSearch() {
  actSearch.value = actById(form.actId.value)?.name ?? '';
}

function chooseAct(id) {
  const changed = form.actId.value !== id;
  form.actId.value = id;
  syncActSearch();
  closeActList();
  if (changed) form.actId.dispatchEvent(new Event('change', { bubbles: true }));
}

actSearch.addEventListener('input', renderActList);let actFocusedBefore = false;
actSearch.addEventListener('mousedown', () => { actFocusedBefore = document.activeElement === actSearch; });
actSearch.addEventListener('click', () => {
  // Premier clic : sélectionne le texte, pour que la frappe remplace l'acte affiché.
  if (!actFocusedBefore) actSearch.select();
  if (actList.hidden) renderActList();
});
actSearch.addEventListener('keydown', e => {
  const open = !actList.hidden;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!open) return renderActList();
    if (!actItems.length) return;
    const step = e.key === 'ArrowDown' ? 1 : -1;
    setActActive(actActive < 0 ? (step > 0 ? 0 : actItems.length - 1) : (actActive + step + actItems.length) % actItems.length);
  } else if (e.key === 'Enter') {
    e.preventDefault(); // ne pas enregistrer le formulaire
    if (open && actActive >= 0) chooseAct(actItems[actActive].id);
  } else if (e.key === 'Escape' && open) {
    e.preventDefault(); // ferme la liste, pas la fenêtre
    e.stopPropagation();
    closeActList();
    syncActSearch();
  } else if (e.key === 'Tab' && open && actActive >= 0 && actQuery().length) {
    chooseAct(actItems[actActive].id);
  }
});
actSearch.addEventListener('blur', () => {
  closeActList();
  if (!actSearch.value.trim()) {
    if (form.actId.value) chooseAct('');
  } else {
    syncActSearch(); // texte incomplet : on remet l'acte choisi (ou rien)
  }
});
// mousedown sans effet par défaut : le champ garde le focus pendant le clic dans la liste.
actList.addEventListener('mousedown', e => e.preventDefault());
actList.addEventListener('click', e => {
  const li = e.target.closest('.combo-option');
  if (li) chooseAct(actItems[+li.dataset.index].id);
});
$('#act-toggle').addEventListener('mousedown', e => e.preventDefault());
$('#act-toggle').addEventListener('click', () => {
  if (!actList.hidden) return closeActList();
  actSearch.focus();
  renderActList();
});

function closeEntry() {
  dialog.close();
}
// Fermeture (bouton, Échap ou clic à côté) : le chronomètre lié continue, avec l'acte, l'espèce et la personne choisis.
dialog.addEventListener('close', () => {
  // L'événement « close » arrive un instant après la fermeture : si la fenêtre a déjà été rouverte, ne rien faire.
  if (dialog.open) return;
  saveChronoForm();
  editing = null;
  boundChronoId = null;
  updateChronoUi();
});

$('#entry-cancel').addEventListener('click', closeEntry);
dialog.addEventListener('click', e => {
  if (e.target === dialog) closeEntry(); // clic en dehors de la fenêtre
  if (e.target.closest('[data-close]')) closeEntry();
});
$('#fab').addEventListener('click', () => openEntry());
$('#chrono-badges').addEventListener('click', e => {
  const del = e.target.closest('[data-chrono-del]')?.dataset.chronoDel;
  if (del) {
    const c = chronos.find(del);
    if (c && confirmDeleteChrono(c)) { chronos.remove(del); toast('Chronomètre supprimé'); }
    return;
  }
  const id = e.target.closest('[data-chrono-id]')?.dataset.chronoId;
  if (id) openEntry(null, id);
});
// Acte, espèce et personne choisis sont mémorisés avec le chronomètre lié, pour pouvoir fermer la fenêtre.
form.addEventListener('change', e => {
  if (e.target.name === 'actId') setupSteps(editing);
  if (['actId', 'personId', 'species'].includes(e.target.name) || 'stepPerson' in e.target.dataset
    || 'stepDone' in e.target.dataset) saveChronoForm();
});

form.addEventListener('submit', e => {
  e.preventDefault();
  const species = form.querySelector('input[name=species]:checked')?.value;
  const pause = parseHMS(form.pauseHours.value, form.pauseMinutes.value, form.pauseSeconds.value);
  const errors = [];
  if (!form.actId.value) errors.push("l'acte");
  if (!species) errors.push("l'espèce");
  // Par étape : les étapes laissées vides (non faites cette fois) ne sont pas enregistrées.
  const byStep = stepMode();
  let steps = null;
  let duration;
  if (byStep) {
    const all = readSteps();
    steps = all.filter(s => s.durationSec > 0).map(({ stepId, personId, durationSec }) => ({ stepId, personId, durationSec }));
    const missing = all.filter(s => s.ticked && s.durationSec === 0).map(s => `« ${entrySteps.find(x => x.id === s.stepId).name} »`);
    duration = all.some(s => s.durationSec == null) ? null : sumSec(steps);
    if (duration == null) errors.push("des durées d'étapes valides (nombres entiers)");
    else if (missing.length) errors.push(`la durée de ${missing.join(' et de ')} (ou décochez-la)`);
    else if (!steps.length) errors.push("la durée d'au moins une étape");
    if (steps.some(s => !s.personId)) errors.push('la personne de chaque étape faite');
  } else {
    duration = parseHMS(form.hours.value, form.minutes.value, form.seconds.value);
    if (!form.personId.value) errors.push('la personne');
    if (duration == null) errors.push('une durée valide (nombres entiers)');
    else if (duration <= 0) errors.push('une durée supérieure à 0');
  }
  if (pause == null) errors.push('une pause valide (nombres entiers)');
  if (errors.length) {
    const err = $('#entry-error');
    err.textContent = `Veuillez indiquer ${errors.join(', ')}.`;
    err.hidden = false;
    return;
  }

  // personId : personne de la première étape, pour les durées à étapes (le détail est dans steps).
  const data = {
    actId: form.actId.value, personId: byStep ? steps[0].personId : form.personId.value, species, durationSec: duration,
  };
  if (byStep) data.steps = steps;
  else if (editing?.steps) data.steps = deleteField();
  // Le détail des parties n'est gardé que s'il correspond encore aux totaux saisis
  // (s'ils ont été corrigés à la main, le détail du chronomètre n'est plus valable).
  const sum = a => a.reduce((x, y) => x + y, 0);
  const matches = src => src?.parts?.length > 1 && sum(src.parts) === duration && sum(src.pauses ?? []) === pause;
  if (editing) {
    data.durationMin = deleteField(); // ancien champ en minutes, remplacé par durationSec
    data.pauseSec = pause > 0 ? pause : deleteField();
    if (!matches(editing)) Object.assign(data, { parts: deleteField(), pauses: deleteField() });
    const newKey = form.date.value;
    if (newKey && newKey !== dateKey(editing.date)) {
      const [y, m, d] = newKey.split('-').map(Number);
      data.date = Timestamp.fromDate(new Date(y, m - 1, d, editing.date.getHours(), editing.date.getMinutes()));
    }
    updateItem('records', editing.id, data);
    toast('Durée modifiée');
  } else {
    if (pause > 0) data.pauseSec = pause;
    if (matches(chronoResult)) Object.assign(data, { parts: chronoResult.parts, pauses: chronoResult.pauses });
    addItem('records', { ...data, date: Timestamp.fromDate(new Date()), createdAt: serverTimestamp() });
    if (!byStep) localStorage.lastPersonId = data.personId;
    localStorage.lastSpecies = species;
    toast(`Enregistré : ${actName(data.actId)} · ${fmtSec(duration)}`);
    // Le chronomètre lié a rempli son rôle : il disparaît des chronomètres en cours.
    if (boundChronoId) chronos.remove(boundChronoId);
    boundChronoId = null;
  }
  closeEntry();
});

// --- Chronomètre : son état est gardé dans le navigateur, il survit à un rechargement de la page ---

// Plusieurs chronomètres peuvent tourner en même temps (ex. un acte en pause pendant qu'on en chronomètre un autre).
// Chacun : { id, status: 'running'|'paused'|'stopped', parts: [{ s: début ms, e: fin ms ou null }],
//            form: { actId, species, personId }, result?: { parts, pauses } (après « Arrêter ») }.
// Les pauses sont les intervalles entre deux parties. Une pause suivie d'« Arrêter » (sans reprise) n'est pas comptée.
// Un chronomètre arrêté reste dans la liste jusqu'à l'enregistrement de la durée (ou sa remise à zéro).
const IDLE = { status: 'idle', parts: [], form: {} };
let chronoResult = null; // détail du chronomètre arrêté, enregistré avec la durée
let boundChronoId = null; // chronomètre lié à la fenêtre ouverte

const chronos = {
  all() {
    try {
      const list = JSON.parse(localStorage.chronos ?? 'null');
      if (Array.isArray(list)) return list;
    } catch { /* données illisibles : on repart de zéro */ }
    // Ancien chronomètre unique : repris comme premier chronomètre de la liste.
    const migrated = [];
    try {
      const s = JSON.parse(localStorage.chrono ?? 'null');
      const now = Date.now();
      if (s && s.status !== 'idle') {
        const parts = Array.isArray(s.parts) ? s.parts
          : s.status === 'running' ? [{ s: s.startedAt - s.accMs, e: null }] : [{ s: now - s.accMs, e: now }];
        migrated.push({ id: now.toString(36), status: s.status, parts, form: {} });
      }
    } catch { /* ignoré */ }
    localStorage.removeItem('chrono');
    localStorage.chronos = JSON.stringify(migrated);
    return migrated;
  },
  save(list) { localStorage.chronos = JSON.stringify(list); updateChronoUi(); },
  find(id) { return chronos.all().find(c => c.id === id) ?? null; },
  put(c) {
    const list = chronos.all();
    const i = list.findIndex(x => x.id === c.id);
    if (i >= 0) list[i] = c; else list.push(c);
    chronos.save(list);
  },
  remove(id) { chronos.save(chronos.all().filter(c => c.id !== id)); },
};

function formSnapshot() {
  return {
    actId: form.actId.value,
    species: form.querySelector('input[name=species]:checked')?.value ?? '',
    personId: form.personId.value,
    stepPersons: Object.fromEntries(readSteps().map(s => [s.stepId, s.personId])),
    stepsDone: readSteps().filter(s => s.ticked).map(s => s.stepId),
  };
}

function saveChronoForm() {
  const c = boundChronoId && chronos.find(boundChronoId);
  if (c) chronos.put({ ...c, form: formSnapshot() });
}

function applyChronoResult(result) {
  chronoResult = result;
  fillDuration(result.parts.reduce((a, b) => a + b, 0));
  fillPause(result.pauses.reduce((a, b) => a + b, 0));
  showPartsInfo(result);
  fillChronoSteps(result);
  if (entrySteps.length && chronoUsedSteps(result)) {
    $('#steps-toggle').checked = true;
    applyStepMode();
  }
}

const partMs = p => (p.e ?? Date.now()) - p.s;
const activeMs = st => st.parts.reduce((a, p) => a + partMs(p), 0);
const pauseList = st => st.parts.slice(1).map((p, i) => p.s - st.parts[i].e);
// Acte à étapes : chaque partie du chronomètre porte le numéro de son étape (step).
const chronoSteps = c => activeSteps(actById(c.form?.actId));
const currentStep = c => c.parts[c.parts.length - 1]?.step ?? 0;
const chronoStepName = (c, i) => chronoSteps(c)[i]?.name ?? `Étape ${i + 1}`;

$('#chrono-box').addEventListener('click', e => {
  const action = e.target.closest('[data-chrono]')?.dataset.chrono;
  if (!action) return;
  const now = Date.now();
  const c = (boundChronoId && chronos.find(boundChronoId)) || null;
  if (action === 'start') {
    if (!c) {
      // Nouveau chronomètre, lié à cette fenêtre.
      const fresh = { id: newId(), status: 'running', parts: [{ s: now, e: null, step: 0 }], form: formSnapshot() };
      boundChronoId = fresh.id;
      chronos.put(fresh);
    } else if (c.status !== 'running') {
      // Reprise après une pause (ou après un « Arrêter » prématuré) : nouvelle partie, même étape.
      if (c.status === 'stopped') { chronoResult = null; showPartsInfo(null); }
      chronos.put({ ...c, status: 'running', result: undefined, parts: [...c.parts, { s: now, e: null, step: currentStep(c) }] });
    }
  } else if ((action === 'next' || action === 'goto') && c && (c.status === 'running' || c.status === 'paused')) {
    // Étape suivante, ou étape choisie (acte à étapes facultatives) : termine l'étape en cours (si elle tourne)
    // et démarre aussitôt l'autre. Revenir à une étape déjà faite est possible : ses parties s'additionnent.
    const step = action === 'goto' ? Number(e.target.closest('[data-chrono]').dataset.step) : currentStep(c) + 1;
    const parts = c.parts.map(p => ({ ...p }));
    if (c.status === 'running') parts[parts.length - 1].e = now;
    parts.push({ s: now, e: null, step });
    if (stepRows()[step]) setRowDone(stepRows()[step], true);
    chronos.put({ ...c, status: 'running', parts, form: formSnapshot() });
  } else if (action === 'pause' && c?.status === 'running') {
    const parts = c.parts.map(p => ({ ...p }));
    parts[parts.length - 1].e = now;
    chronos.put({ ...c, status: 'paused', parts });
  } else if (action === 'stop' && c && c.status !== 'stopped') {
    const parts = c.parts.map(p => ({ ...p }));
    if (c.status === 'running') parts[parts.length - 1].e = now;
    // Secondes entières par partie et par pause ; les totaux en sont la somme exacte.
    const partSecs = parts.map(p => Math.round((p.e - p.s) / 1000));
    const pauseSecs = pauseList({ parts }).map(ms => Math.round(ms / 1000));
    if (partSecs.reduce((a, b) => a + b, 0) < 1) partSecs[partSecs.length - 1] = 1;
    const result = { parts: partSecs, pauses: pauseSecs, partSteps: parts.map(p => p.step ?? 0) };
    chronos.put({ ...c, status: 'stopped', parts, result, form: formSnapshot() });
    applyChronoResult(result);
  } else if (action === 'reset' && c) {
    if (confirmDeleteChrono(c)) {
      chronos.remove(c.id);
      boundChronoId = null;
      chronoResult = null;
      showPartsInfo(null);
      fillDuration(0);
      form.minutes.value = '';
      fillPause(0);
      stepRows().forEach(row => setRowDuration(row, 0));
      if (entrySteps.length) updateStepsTotal();
    }
  }
});

function confirmDeleteChrono(c) {
  return confirm(`Supprimer le chronomètre « ${chronoLabel(c)} » (${fmtClock(activeMs(c))}) ?\nLe temps mesuré sera perdu.`);
}

function chronoLabel(c) {
  const act = c.form.actId ? actById(c.form.actId)?.name : null;
  return act ?? 'Acte non choisi';
}

function updateChronoUi() {
  const all = chronos.all();
  const st = (boundChronoId && all.find(c => c.id === boundChronoId)) || IDLE;
  const text = fmtClock(activeMs(st));
  $('#chrono-display').textContent = text;
  $('#chrono-display').classList.toggle('running', st.status === 'running');

  // Acte à étapes : étape en cours (avant le départ : la première étape de l'acte choisi).
  const steps = st.status === 'idle' ? entrySteps : chronoSteps(st);
  const cur = currentStep(st);
  const stepEl = $('#chrono-step');
  stepEl.hidden = !steps.length;
  const flexible = steps.some(s => s.optional);
  const curShown = Math.min(cur, steps.length - 1);
  if (steps.length) stepEl.textContent = `Étape ${flexible ? '' : `${curShown + 1}/${steps.length} `}: ${steps[curShown].name}`;

  // Pause en cours
  const pauseEl = $('#chrono-pause');
  const last = st.parts[st.parts.length - 1];
  pauseEl.hidden = st.status !== 'paused';
  if (st.status === 'paused') pauseEl.textContent = `En pause depuis ${fmtClock(Date.now() - last.e)}`;

  // Liste des parties et des pauses déjà écoulées
  const list = $('#chrono-parts');
  const showList = st.parts.length > 1 || st.status === 'paused';
  list.hidden = !showList;
  if (showList) {
    const pauses = pauseList(st);
    list.innerHTML = st.parts.map((p, i) => `
      <li><span>${steps.length ? esc(chronoStepName(st, p.step ?? 0)) : `Partie ${i + 1}`}${p.e == null ? ' (en cours)' : ''}</span><span>${fmtClock(partMs(p))}</span></li>
      ${i < pauses.length ? `<li class="pause"><span>Pause</span><span>${fmtClock(pauses[i])}</span></li>` : ''}`).join('');
  }

  const show = (name, visible) => { $(`[data-chrono=${name}]`).hidden = !visible; };
  show('start', st.status !== 'running');
  $('[data-chrono=start]').textContent = st.status === 'idle' ? 'Démarrer' : 'Reprendre';
  show('pause', st.status === 'running');
  const active = st.status === 'running' || st.status === 'paused';
  show('next', active && !flexible && cur < steps.length - 1);
  // Étapes facultatives : un bouton par autre étape, pour passer directement à celle qui est faite.
  // (Recréés seulement si la liste change, comme les pastilles.)
  const gotoBox = $('#chrono-goto');
  gotoBox.hidden = !(active && flexible);
  const gotoHtml = gotoBox.hidden ? '' : '<span class="muted">Passer à :</span>' + steps.map((s, i) => (i === curShown ? ''
    : `<button type="button" class="btn" data-chrono="goto" data-step="${i}">${esc(s.name)}</button>`)).join('');
  if (gotoBox.dataset.html !== gotoHtml) {
    gotoBox.dataset.html = gotoHtml;
    gotoBox.innerHTML = gotoHtml;
  }
  $('[data-chrono=next]').textContent = st.status === 'paused' ? 'Reprendre à l\'étape suivante' : 'Étape suivante';
  show('stop', st.status === 'running' || st.status === 'paused');
  show('reset', st.status !== 'idle');
  $('#chrono-stopped').hidden = st.status !== 'stopped';
  $('#chrono-tip').hidden = st.status !== 'running' && st.status !== 'paused';

  // Une pastille par chronomètre en cours, dans l'en-tête : un clic rouvre sa fenêtre.
  // Les boutons ne sont recréés que si la liste change (sinon un clic pendant la mise à jour serait perdu).
  const suffix = { running: '', paused: ' · pause', stopped: ' · à enregistrer' };
  const badgeStep = c => (chronoSteps(c).length && c.status !== 'stopped' ? ` · ${chronoStepName(c, currentStep(c))}` : '');
  const badgeText = c => `⏱ ${chronoLabel(c)}${badgeStep(c)} · ${fmtClock(activeMs(c))}${suffix[c.status] ?? ''}`;
  const box = $('#chrono-badges');
  const key = all.map(c => `${c.id}:${c.status}`).join('|');
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.innerHTML = all.map(c => `<span class="chrono-badge ${c.status}">
      <button type="button" class="chip-open" data-chrono-id="${esc(c.id)}" title="Ouvrir ce chronomètre"></button>
      <button type="button" class="chip-x" data-chrono-del="${esc(c.id)}" title="Supprimer ce chronomètre" aria-label="Supprimer ce chronomètre">×</button>
    </span>`).join('');
  }
  all.forEach((c, i) => { box.children[i].querySelector('.chip-open').textContent = badgeText(c); });
}
setInterval(updateChronoUi, 1000);
window.addEventListener('storage', e => { if (e.key === 'chronos') updateChronoUi(); });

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
