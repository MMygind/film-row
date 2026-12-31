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

// How likely you are to pick each film, learned from what you have and haven't seen: who else likes it, its genres, and whether it's very old.
// films: indexes in the model, watched: true/false for each. Returns log odds per film.
export function chosen(model, films, watched) {
  const n = films.length, f = films.map(i => model.films[i]), sd = films.map(i => Math.sqrt(model.cov(i, i))), y = watched.map(v => v ? 1 : 0);
  // 1. Who likes it: films whose fans also like films you've seen. Each film is judged without its own answer.
  const M = Array.from({ length: n }, () => new Float64Array(n));
  for (let a = 0; a < n; a++) for (let b = 0; b <= a; b++) M[a][b] = M[b][a] = model.cov(films[a], films[b]) / (sd[a] * sd[b]) + 10 + (a === b ? 10 : 0);
  for (let k = 0; k < n; k++) { // inverts M in place
    const R = M[k], d = 1 / R[k]; R[k] = 1; for (let j = 0; j < n; j++) R[j] *= d;
    for (let i = 0; i < n; i++) { if (i === k) continue; const Q = M[i], v = Q[k]; if (!v) continue; Q[k] = 0; for (let j = 0; j < n; j++) Q[j] -= v * R[j]; }
  }
  const fans = M.map((row, i) => { let s = 0; for (let j = 0; j < n; j++) if (y[j]) s += row[j]; return y[i] - s / row[i]; });
  // 2. How much each genre raises or lowers the odds, on top of that, and how fast they drop for films from before 1950 (logistic regression)
  const genres = [...new Set(f.flatMap(x => x.genres))].sort();
  const X = f.map((x, i) => [1, fans[i], fans[i] ** 2, fans[i] ** 3, ...genres.map(g => x.genres.includes(g) ? 1 : 0), Math.max(0, 1950 - x.year) / 10]), w = X[0].length;
  for (let c = 1; c < w; c++) {
    let mu = 0, v = 0; for (const x of X) mu += x[c] / n; for (const x of X) v += (x[c] - mu) ** 2 / n;
    const d = Math.sqrt(v) || 1; for (const x of X) x[c] = (x[c] - mu) / d;
  }
  const b = new Float64Array(w), odds = x => { let s = 0; for (let c = 0; c < w; c++) s += x[c] * b[c]; return s; };
  for (let round = 0; round < 40; round++) {
    const H = new Float64Array(w * w), g = new Float64Array(w);
    X.forEach((x, i) => { const p = 1 / (1 + Math.exp(-odds(x))), q = p * (1 - p); for (let c = 0; c < w; c++) { g[c] += x[c] * (y[i] - p); for (let e = 0; e < w; e++) H[c * w + e] += q * x[c] * x[e]; } });
    for (let c = 0; c < w; c++) { const l = c ? 2 : 1e-6; H[c * w + c] += l; g[c] -= l * b[c]; }
    const I = invert(H, w); for (let c = 0; c < w; c++) for (let e = 0; e < w; e++) b[c] += I[c * w + e] * g[e];
  }
  return X.map(x => Math.min(Math.log(.97 / .03), Math.max(Math.log(.01 / .99), odds(x))));
}
