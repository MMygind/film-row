// The method that passed the test: predict your rating from how ~200,000 people rated the same films.
export const BIAS = 25;
export function readModel(meta, bytes) {
  const n = meta.films.length, tri = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  return { ...meta, n, cov: (a, b) => (a >= b ? tri[a * (a + 1) / 2 + b] : tri[b * (b + 1) / 2 + a]) * meta.scale };
}
function cholesky(M, n) {
  const L = new Float64Array(n * n);
  for (let j = 0; j < n; j++) {
    let d = M[j * n + j]; for (let k = 0; k < j; k++) d -= L[j * n + k] ** 2;
    if (d <= 1e-9) return null; const s = L[j * n + j] = Math.sqrt(d);
    for (let i = j + 1; i < n; i++) { let v = M[i * n + j]; for (let k = 0; k < j; k++) v -= L[i * n + k] * L[j * n + k]; L[i * n + j] = v / s; }
  }
  return L;
}
export function invert(M, n) {
  const L = cholesky(M, n); if (!L) return null; const I = new Float64Array(n * n), R = new Float64Array(n * n);
  for (let c = 0; c < n; c++) for (let i = c; i < n; i++) { let v = i === c ? 1 : 0; for (let k = c; k < i; k++) v -= L[i * n + k] * I[k * n + c]; I[i * n + c] = v / L[i * n + i]; }
  for (let k = 0; k < n; k++) for (let i = 0; i <= k; i++) { const a = I[k * n + i]; if (a) for (let j = 0; j <= i; j++) R[i * n + j] += a * I[k * n + j]; }
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) R[j * n + i] = R[i * n + j];
  return R;
}
// rated: [[index in the model, your rating]] -> predicted rating per film
export function predict(model, rated) {
  const n = rated.length, average = i => model.films[i].mean;
  for (let ridge = model.ridge; ridge < 100; ridge *= 2) {
    const M = new Float64Array(n * n);
    for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) { const v = model.cov(rated[a][0], rated[b][0]); M[a * n + b] = BIAS + (a === b ? v * (1 + ridge) + .01 : v); }
    const L = cholesky(M, n); if (!L) continue;
    const w = rated.map(([i, r]) => r - average(i));
    for (let i = 0; i < n; i++) { for (let k = 0; k < i; k++) w[i] -= L[i * n + k] * w[k]; w[i] /= L[i * n + i]; }
    for (let i = n - 1; i >= 0; i--) { for (let k = i + 1; k < n; k++) w[i] -= L[k * n + i] * w[k]; w[i] /= L[i * n + i]; }
    const shift = BIAS * w.reduce((x, y) => x + y, 0);
    return {
      average,
      // How far your own ratings move a film away from what everyone else gave it
      taste: c => { let s = 0; for (let a = 0; a < n; a++) s += model.cov(c, rated[a][0]) * w[a]; return s; },
      score: c => { let s = average(c) + shift; for (let a = 0; a < n; a++) s += model.cov(c, rated[a][0]) * w[a]; return s; }
    };
  }
  throw new Error('the ratings could not be combined');
}

// Log odds from a logistic regression of y (1/0) on the columns in rows, kept between 1% and 97%
function odds(rows, y) {
  const n = rows.length, X = rows.map(r => [1, ...r]), w = X[0].length;
  for (let c = 1; c < w; c++) {
    let mu = 0, v = 0; for (const x of X) mu += x[c] / n; for (const x of X) v += (x[c] - mu) ** 2 / n;
    const d = Math.sqrt(v) || 1; for (const x of X) x[c] = (x[c] - mu) / d;
  }
  const b = new Float64Array(w), at = x => { let s = 0; for (let c = 0; c < w; c++) s += x[c] * b[c]; return s; };
  for (let round = 0; round < 40; round++) {
    const H = new Float64Array(w * w), g = new Float64Array(w);
    X.forEach((x, i) => { const p = 1 / (1 + Math.exp(-at(x))), q = p * (1 - p); for (let c = 0; c < w; c++) { g[c] += x[c] * (y[i] - p); for (let e = 0; e < w; e++) H[c * w + e] += q * x[c] * x[e]; } });
    for (let c = 0; c < w; c++) { const l = c ? 2 : 1e-6; H[c * w + c] += l; g[c] -= l * b[c]; }
    const I = invert(H, w); for (let c = 0; c < w; c++) for (let e = 0; e < w; e++) b[c] += I[c * w + e] * g[e];
  }
  return X.map(x => Math.min(Math.log(.97 / .03), Math.max(Math.log(.01 / .99), at(x))));
}
// What you choose to watch, learned from what you have and haven't seen. films: indexes in the model, genres: list per film, watched: true/false per film.
// Returns two numbers per film, both in log odds:
//   fans: how likely you are to pick it, judged by which films its fans also like
//   kind: how much its genres and age raise or lower that, compared with other films people rate as highly
export function chosen(model, films, genres, watched) {
  const n = films.length, f = films.map(i => model.films[i]), sd = films.map(i => Math.sqrt(model.cov(i, i))), y = watched.map(v => v ? 1 : 0);
  const M = Array.from({ length: n }, () => new Float64Array(n));
  for (let a = 0; a < n; a++) for (let b = 0; b <= a; b++) M[a][b] = M[b][a] = model.cov(films[a], films[b]) / (sd[a] * sd[b]) + 10 + (a === b ? 10 : 0);
  for (let k = 0; k < n; k++) { // inverts M in place
    const R = M[k], d = 1 / R[k]; R[k] = 1; for (let j = 0; j < n; j++) R[j] *= d;
    for (let i = 0; i < n; i++) { if (i === k) continue; const Q = M[i], v = Q[k]; if (!v) continue; Q[k] = 0; for (let j = 0; j < n; j++) Q[j] -= v * R[j]; }
  }
  const alike = M.map((row, i) => { let s = 0; for (let j = 0; j < n; j++) if (y[j]) s += row[j]; return y[i] - s / row[i]; }); // each film judged without its own answer
  const fans = odds(alike.map(a => [a, a ** 2, a ** 3]), y);
  const count = {}; genres.flat().forEach(g => count[g] = (count[g] || 0) + 1); const names = Object.keys(count).filter(g => count[g] >= 5).sort();
  const liked = f.map(x => [x.mean, x.mean ** 2]), plain = odds(liked, y);
  const full = odds(f.map((x, i) => [...liked[i], ...names.map(g => genres[i].includes(g) ? 1 : 0), Math.max(0, 1950 - x.year) / 10]), y);
  return f.map((_, i) => ({ fans: fans[i], kind: full[i] - plain[i] }));
}
