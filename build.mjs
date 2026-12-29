// Rebuilds the model when a new version of the Letterboxd ratings dataset is out. Does nothing on other days.
// Data: Letterboxd Ratings by Titouan Mokrani, CC BY-NC 4.0, https://huggingface.co/datasets/titouann/letterboxd-140M-movies-ratings-2026
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parquetMetadataAsync, parquetRead, compressors } from './parquet.mjs';
import { invert } from './model.mjs';
const NAME = 'titouann/letterboxd-140M-movies-ratings-2026', HUB = 'https://huggingface.co', SCALE = 1 / 16000, SHRINK = 100, MIN = 9500, MAX_FILMS = 5000, FORMAT = 1;

async function get(url) {
  let last;
  for (let i = 0; i < 4; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(1200000) }); if (r.ok) return r; last = 'HTTP ' + r.status; } catch (e) { last = e.message; }
    await new Promise(r => setTimeout(r, 3000 * 2 ** i));
  }
  throw new Error(`${url}: ${last}`);
}
const columns = (file, metadata, names, rowStart, rowEnd) => new Promise((ok, no) => {
  const out = Object.fromEntries(names.map(n => [n, new Array(rowEnd - rowStart)])), seen = {};
  parquetRead({ file, metadata, columns: names, rowStart, rowEnd, compressors, onChunk: c => { const o = out[c.columnName], at = c.rowStart - rowStart; for (let i = 0; i < c.columnData.length; i++) if (at + i >= 0 && at + i < o.length) { o[at + i] = c.columnData[i]; seen[c.columnName] = (seen[c.columnName] || 0) + 1; } } })
    .then(() => { for (const n of names) if (seen[n] !== rowEnd - rowStart) return no(new Error(`${n}: read ${seen[n]} of ${rowEnd - rowStart} rows`)); ok(out); }, no);
});
const open = async name => { const b = await (await get(`${HUB}/datasets/${NAME}/resolve/main/data/${name}`)).arrayBuffer(); const file = { byteLength: b.byteLength, slice: (s, e) => b.slice(s, e) }; return { file, metadata: await parquetMetadataAsync(file) }; };

export async function rebuildIfNew(mine) { // mine: [{ title, year, rating, tmdb }]
  const old = existsSync('data/model.json') ? JSON.parse(readFileSync('data/model.json', 'utf8')) : {};
  const files = await (await get(`${HUB}/api/datasets/${NAME}/tree/main/data`)).json(), f = files.find(x => x.path === 'data/ratings.parquet'), version = `${FORMAT}:${f?.lfs?.oid || f?.oid}`;
  if (!f) throw new Error('the dataset has moved'); if (old.version === version) return false;
  console.log('New dataset version found. Rebuilding, which takes a while.'); const t0 = Date.now(), secs = () => Math.round((Date.now() - t0) / 1000) + ' s';

  const F = await open('films.parquet'), rows = Number(F.metadata.num_rows), c = await columns(F.file, F.metadata, ['film_slug', 'title', 'year', 'runtime_minutes', 'genres', 'imdb_id', 'tmdb_id', 'num_ratings'], 0, rows);
  const byTitle = new Map(), byId = new Map(), put = (m, k, i) => { if (!m.has(k) || Number(c.num_ratings[i]) > Number(c.num_ratings[m.get(k)])) m.set(k, i); };
  for (let i = 0; i < rows; i++) { put(byTitle, c.title[i], i); put(byId, Number(c.tmdb_id[i]), i); }
  const own = new Map(); for (const m of mine) { const i = byTitle.get(`${m.title} (${m.year})`) ?? byId.get(m.tmdb); if (i !== undefined) own.set(i, m.rating); }
  const genres = i => (c.genres[i] || []).map(g => typeof g === 'string' ? g : g?.name || ''), minutes = i => Number(c.runtime_minutes[i] || 0);
  const others = []; for (let i = 0; i < rows; i++) if (!own.has(i) && Number(c.num_ratings[i]) >= MIN && minutes(i) >= 60 && minutes(i) <= 400 && !genres(i).some(g => /tv movie/i.test(g))) others.push(i);
  others.sort((a, b) => Number(c.num_ratings[b]) - Number(c.num_ratings[a]));
  const S = [...own.keys(), ...others.slice(0, MAX_FILMS - own.size)], n = S.length, at = new Map(S.map((i, a) => [c.film_slug[i], a]));

  // For every pair of films: how do people who rated both rate them?
  const N = new Float32Array(n * n), A = new Float32Array(n * n), AB = new Float32Array(n * n), it = new Int32Array(n), va = new Float32Array(n), order = []; let user = -1, k = 0, people = 0;
  const flush = () => {
    if (user >= 0) people++; order.length = 0; for (let i = 0; i < k; i++) order.push(it[i] * 16 + va[i] * 2); order.sort((x, y) => x - y);
    for (let i = 0; i < k; i++) { it[i] = order[i] >> 4; va[i] = (order[i] & 15) / 2; }
    for (let a = 0; a < k; a++) { const row = it[a] * n, x = va[a]; for (let b = 0; b <= a; b++) { const p = row + it[b]; N[p]++; A[p] += x; AB[p] += x * va[b]; } }
    for (let b = 0; b < k; b++) { const row = it[b] * n, x = va[b]; for (let a = b + 1; a < k; a++) A[row + it[a]] += x; }
    k = 0;
  };
  const R = await open('ratings.parquet'); let start = 0, last = 0;
  for (const g of R.metadata.row_groups) {
    const end = start + Number(g.num_rows), o = await columns(R.file, R.metadata, ['user_id', 'film_slug', 'rating'], start, end);
    for (let i = 0; i < end - start; i++) { const u = o.user_id[i]; if (u !== user) { if (u < user) throw new Error('the dataset is no longer sorted by person'); flush(); user = u; } const a = at.get(o.film_slug[i]); if (a !== undefined) { it[k] = a; va[k++] = o.rating[i]; } }
    start = end; const part = Math.floor(10 * start / Number(R.metadata.num_rows)); if (part > last) { last = part; console.log(`Read ${part * 10}%, ${secs()}`); }
  }
  flush();

  let gs = 0, gc = 0; for (let a = 0; a < n; a++) { gs += A[a * n + a]; gc += N[a * n + a]; } const g = gs / gc;
  const mean = S.map((_, a) => (A[a * n + a] + 25 * g) / (N[a * n + a] + 25));
  const cov = (a, b) => { const p = a * n + b, m = N[p]; return m > 1 ? (AB[p] - A[p] * A[b * n + a] / m) / (m - 1) : 0; }; // a >= b
  let cs = 0, cw = 0; for (let a = 0; a < own.size; a++) for (let b = 0; b < a; b++) { const m = N[a * n + b]; cs += cov(a, b) * m; cw += m; } const typical = cs / cw;
  const tri = new Int16Array(n * (n + 1) / 2); let p = 0;
  for (let a = 0; a < n; a++) for (let b = 0; b <= a; b++) { const m = N[a * n + b], v = a === b ? cov(a, a) : (cov(a, b) * m + typical * SHRINK) / (m + SHRINK); tri[p++] = Math.max(-32767, Math.min(32767, Math.round(v / SCALE))); }

  // Hide each of your ratings in turn: choose how cautious to be, and refuse a model that doesn't work
  const mineAt = [...own.values()].map((r, a) => [a, r]).filter(([a]) => N[a * n + a] >= 50), t = mineAt.length, val = (a, b) => (a >= b ? tri[a * (a + 1) / 2 + b] : tri[b * (b + 1) / 2 + a]) * SCALE, y = mineAt.map(([a, r]) => r - mean[a]); let best = null;
  for (let ridge = .1; ridge < 30; ridge *= 2) {
    const M = new Float64Array(t * t); for (let a = 0; a < t; a++) for (let b = 0; b < t; b++) { const v = val(mineAt[a][0], mineAt[b][0]); M[a * t + b] = 25 + (a === b ? v * (1 + ridge) + .01 : v); }
    const I = invert(M, t); if (!I) continue; let err = 0;
    const guess = mineAt.map(([, r], a) => { let s = 0; for (let b = 0; b < t; b++) s += I[a * t + b] * y[b]; const e = s / I[a * t + a]; err += e * e; return [r - e, r]; }); if (!best || err < best.err) best = { err, ridge, guess };
  }
  if (!best) throw new Error('the ratings could not be combined');
  const tops = best.guess.sort((a, b) => b[0] - a[0]).slice(0, Math.round(t / 10)), share = tops.filter(x => x[1] >= 4).length / tops.length;
  console.log(`Tested on ${t} of your ratings: ${Math.round(share * 100)}% of its top 10% were films you gave 4+. People: ${people}, films: ${n}, caution ${best.ridge}, ${secs()}`);
  if (share < .65) throw new Error('the new model failed the test');

  const films = S.map((i, a) => ({ tmdb: Number(c.tmdb_id[i]), imdb: c.imdb_id[i] || '', title: c.title[i].replace(/ \(\d{4}\)$/, ''), year: Number(c.year[i]), genres: genres(i), mean: +mean[a].toFixed(4), pick: Number(c.num_ratings[i]) >= MIN && minutes(i) >= 60 }));
  const known = []; for (let i = 0; i < rows; i++) if (Number(c.year[i]) >= 2022 && !at.has(c.film_slug[i])) known.push(Number(c.tmdb_id[i]));
  writeFileSync('data/model.bin', new Uint8Array(tri.buffer)); writeFileSync('data/model.json', JSON.stringify({ version, films, known, scale: SCALE, ridge: best.ridge }));
  return true;
}
