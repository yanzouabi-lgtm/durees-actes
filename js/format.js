// Mise en forme des durées et des dates.

// Durée en minutes -> "45 min" ou "1 h 05". signed: ajoute "+" aux valeurs positives.
export function fmtDur(min, { signed = false } = {}) {
  if (min == null || Number.isNaN(min)) return '—';
  const sign = min < 0 ? '−' : signed && Math.round(min) > 0 ? '+' : '';
  const total = Math.round(Math.abs(min));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return sign + (h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`);
}

const pad2 = n => String(n).padStart(2, '0');

// Arrondi à la minute supérieure, en secondes (la petite marge évite 1200,0000001 s -> 21 min).
export const ceilMinute = sec => Math.ceil(sec / 60 - 1e-9) * 60;

// Durée en secondes.
// precise: "12 min 05 s", "1 h 05 min 12 s", "45 s" ; sinon arrondi à la minute supérieure : "13 min", "1 h 06".
// signed: ajoute "+" aux valeurs positives.
export function fmtSec(sec, { precise = true, signed = false } = {}) {
  if (sec == null || Number.isNaN(sec)) return '—';
  const abs = Math.abs(sec);
  const s = precise ? Math.round(abs) : ceilMinute(abs);
  const sign = sec < 0 && s > 0 ? '−' : signed && s > 0 ? '+' : '';
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const r = s % 60;
  let out;
  if (!precise) out = h ? `${h} h ${pad2(m)}` : `${m} min`;
  else if (h) out = `${h} h ${pad2(m)} min ${pad2(r)} s`;
  else if (m) out = `${m} min ${pad2(r)} s`;
  else out = `${r} s`;
  return sign + out;
}

// Intervalle de durées pour les étiquettes d'histogramme.
export function fmtRange(lo, hi) {
  if (hi <= 60) return `${lo}–${hi} min`;
  return `${fmtDur(lo)} – ${fmtDur(hi)}`;
}

// Lit les champs heures/minutes. Heures vides = 0. Renvoie un nombre de minutes ou null si invalide.
export function parseHM(hStr, mStr) {
  const h = hStr.trim() === '' ? 0 : Number(hStr);
  const m = mStr.trim() === '' ? 0 : Number(mStr);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || m < 0) return null;
  return h * 60 + m;
}

export function splitHM(total) {
  if (total == null) return { h: '', m: '' };
  const h = Math.floor(total / 60);
  return { h: h ? String(h) : '', m: String(total % 60) };
}

// Lit les champs heures/minutes/secondes (vides = 0). Renvoie un nombre de secondes ou null si invalide.
export function parseHMS(hStr, mStr, sStr) {
  const read = v => (v.trim() === '' ? 0 : Number(v));
  const [h, m, s] = [read(hStr), read(mStr), read(sStr)];
  if (![h, m, s].every(x => Number.isInteger(x) && x >= 0)) return null;
  return h * 3600 + m * 60 + s;
}

// Secondes -> champs du formulaire (heures et secondes laissées vides si nulles).
export function splitHMS(total) {
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const s = total % 60;
  return { h: h ? String(h) : '', m: String(m), s: s ? String(s) : '' };
}

export function fmtDate(d) {
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function fmtDateShort(d) {
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

// Date locale -> "AAAA-MM-JJ" (format des champs <input type="date">).
export function dateKey(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}

export function fmtPct(x) {
  return Number.isNaN(x) ? '—' : `${Math.round(x * 100)} %`;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}
