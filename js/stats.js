// Calculs statistiques (fonctions pures, sans dépendance).

// Quantile par interpolation linéaire (même méthode que QUARTILE.INCLURE d'Excel).
export function quantile(sorted, p) {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

// Statistiques descriptives. Écart-type d'échantillon (n − 1), comme ECARTYPE d'Excel.
export function describe(values) {
  const n = values.length;
  if (!n) return { n: 0, mean: NaN, median: NaN, sd: NaN, min: NaN, max: NaN, q1: NaN, q3: NaN };
  const s = [...values].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(s.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1)) : NaN;
  return {
    n, mean, sd,
    median: quantile(s, 0.5),
    min: s[0], max: s[n - 1],
    q1: quantile(s, 0.25), q3: quantile(s, 0.75),
  };
}

// Part des valeurs inférieures ou égales à l'objectif.
export function shareWithin(values, target) {
  if (!values.length || target == null) return NaN;
  return values.filter(v => v <= target).length / values.length;
}

const NICE_WIDTHS = [1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360];

// Classes de largeur "ronde" (en minutes) couvrant toutes les valeurs.
export function makeBins(values) {
  if (!values.length) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const target = Math.min(12, Math.max(4, Math.ceil(Math.sqrt(values.length))));
  const raw = (max - min) / target;
  const width = NICE_WIDTHS.find(w => w >= raw) ?? NICE_WIDTHS[NICE_WIDTHS.length - 1];
  const start = Math.floor(min / width) * width;
  const count = Math.floor((max - start) / width) + 1;
  return Array.from({ length: count }, (_, i) => ({ lo: start + i * width, hi: start + (i + 1) * width }));
}

export function countInBins(values, bins) {
  const counts = bins.map(() => 0);
  for (const v of values) {
    const i = bins.findIndex(b => v >= b.lo && v < b.hi);
    if (i >= 0) counts[i]++;
  }
  return counts;
}
