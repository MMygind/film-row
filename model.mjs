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

// How much each film looks like the ones you choose to watch, learned from what you have and haven't seen.
// Each film is judged without its own answer. films: indexes in the model, watched: true/false for each.
export function chosen(model, films, watched) {
  const n = films.length, f = films.map(i => model.films[i]), sd = films.map(i => Math.sqrt(model.cov(i, i))), sets = f.map(x => new Set(x.genres));
  const M = Array.from({ length: n }, () => new Float64Array(n));
  for (let a = 0; a < n; a++) for (let b = 0; b <= a; b++) {
    let same = 0; for (const g of sets[a]) if (sets[b].has(g)) same++;
    const alike = model.cov(films[a], films[b]) / (sd[a] * sd[b]) + same / Math.sqrt(Math.max(1, sets[a].size) * Math.max(1, sets[b].size)) + Math.exp(-((f[a].year - f[b].year) ** 2) / 450);
    M[a][b] = M[b][a] = alike + 10 + (a === b ? 10 : 0);
  }
  for (let k = 0; k < n; k++) { // inverts M in place
    const R = M[k], d = 1 / R[k]; R[k] = 1; for (let j = 0; j < n; j++) R[j] *= d;
    for (let i = 0; i < n; i++) { if (i === k) continue; const Q = M[i], v = Q[k]; if (!v) continue; Q[k] = 0; for (let j = 0; j < n; j++) Q[j] -= v * R[j]; }
  }
  return M.map((row, i) => { let s = 0; for (let j = 0; j < n; j++) if (watched[j]) s += row[j]; const q = Math.min(.97, Math.max(.01, (watched[i] ? 1 : 0) - s / row[i])); return Math.log(q / (1 - q)); });
}
