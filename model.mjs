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
// rated: [[index in the model, your rating]] -> predicted rating per film, and which of your films pulled it up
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
    // What each of your films adds to an average film, so the reasons show what is special about this one
    const step = Math.max(1, Math.floor(model.n / 400)), usual = rated.map(([i]) => { let s = 0, k = 0; for (let c = 0; c < model.n; c += step) { s += model.cov(c, i); k++; } return s / k; });
    return {
      average,
      // How far your own ratings move a film away from what everyone else gave it
      taste: c => { let s = 0; for (let a = 0; a < n; a++) s += model.cov(c, rated[a][0]) * w[a]; return s; },
      score: c => { let s = average(c) + shift; for (let a = 0; a < n; a++) s += model.cov(c, rated[a][0]) * w[a]; return s; },
      because: c => rated.map(([i, r], a) => [(model.cov(c, i) - usual[a]) * w[a], i, r]).filter(x => x[0] > 0).sort((x, y) => y[0] - x[0]).slice(0, 3).map(x => ({ title: model.films[x[1]].title, rating: x[2] }))
    };
  }
  throw new Error('the ratings could not be combined');
}
