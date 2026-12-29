// Runs once a day: reads new ratings from your Letterboxd feed, predicts, and writes the Stremio addon to site/.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { readModel, predict } from './model.mjs';
const read = (p, other) => existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : other;
const save = (p, d) => writeFileSync(p, JSON.stringify(d, null, 1));
const cfg = read('config.json'), key = (process.env.TMDB_API_KEY || '').trim(), sleep = ms => new Promise(r => setTimeout(r, ms));
if (!key) { console.error('The secret TMDB_API_KEY is missing.'); process.exit(1); }

async function get(url, headers = {}) {
  let last;
  for (let i = 0; i < 5; i++) {
    try { const r = await fetch(url, { headers: { 'User-Agent': 'film-row/1.0', ...headers }, signal: AbortSignal.timeout(30000) }); if (r.ok || r.status === 404) return r; last = 'HTTP ' + r.status; if (r.status === 401 || r.status === 403) break; }
    catch (e) { last = e.message; }
    await sleep(1000 * 2 ** i);
  }
  throw new Error(`${new URL(url).hostname}: ${last}`);
}
async function tmdb(path, params = {}) {
  const q = new URLSearchParams(params), h = {}; if (key.length > 40) h.Authorization = 'Bearer ' + key; else q.set('api_key', key);
  const r = await get(`https://api.themoviedb.org/3${path}?${q}`, h); return r.status === 404 ? null : r.json();
}
async function pool(list, fn) { let i = 0; await Promise.all(Array.from({ length: 8 }, async () => { while (i < list.length) await fn(list[i++]); })); }
const text = (xml, tag) => { const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)<\/${tag}>`)); return m ? m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null; };

// 1. Your ratings: the export you started with, plus everything the feed has shown since
const feed = read('data/feed.json', {});
try {
  const xml = await (await get(`https://letterboxd.com/${cfg.letterboxd_user}/rss/`)).text(), fresh = {};
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const id = text(item, 'tmdb:movieId'), rating = text(item, 'letterboxd:memberRating');
    if (id && !(id in fresh)) fresh[id] = { title: text(item, 'letterboxd:filmTitle'), rating: rating ? +rating : null }; // newest first
  }
  for (const [id, f] of Object.entries(fresh)) feed[id] = { ...f, rating: f.rating ?? feed[id]?.rating ?? null };
  save('data/feed.json', feed); console.log(`Letterboxd feed: ${Object.keys(fresh).length} films`);
} catch (e) { console.log(`::warning::Letterboxd feed not read today (${e.message})`); }
const mine = new Map(); // tmdb id -> rating
for (const f of read('data/ratings.json')) if (f.tmdb) mine.set(f.tmdb, f.rating);
for (const [id, f] of Object.entries(feed)) mine.set(+id, f.rating ?? mine.get(+id) ?? null);

// 2. Older films: what would people with your taste give them?
const model = readModel(read('data/model.json'), readFileSync('data/model.bin'));
const at = new Map(model.films.map((f, i) => [f.tmdb, i]));
const rated = [...mine].filter(([id, r]) => r && at.has(id)).map(([id, r]) => [at.get(id), r]);
const p = predict(model, rated), avoid = new Set(cfg.avoid_genres), hide = new Set(cfg.hide.map(String));
let films = model.films.map((f, i) => ({ i, tmdb: f.tmdb, imdb: f.imdb, title: f.title, year: f.year, pick: f.pick && !f.genres.some(g => avoid.has(g)) }))
  .filter(f => f.pick && !mine.has(f.tmdb) && !hide.has(f.imdb)).map(f => ({ ...f, score: p.score(f.i) }));

// 3. Newer films: no similar people yet, so the public score, scaled by how far it has matched your own ratings
const averages = read('data/averages.json', {}), missing = [...mine].filter(([id, r]) => r && !(id in averages));
await pool(missing, async ([id]) => { const d = await tmdb(`/movie/${id}`); averages[id] = d?.vote_count >= 50 ? d.vote_average : null; });
save('data/averages.json', averages);
const pairs = [...mine].filter(([id, r]) => r && averages[id]).map(([id, r]) => [averages[id], r]);
if (pairs.length >= 50) {
  const mx = pairs.reduce((s, x) => s + x[0], 0) / pairs.length, my = pairs.reduce((s, x) => s + x[1], 0) / pairs.length;
  const slope = Math.max(0, pairs.reduce((s, x) => s + (x[0] - mx) * (x[1] - my), 0) / pairs.reduce((s, x) => s + (x[0] - mx) ** 2, 0));
  const known = new Set(model.known), until = new Date(Date.now() - cfg.wait_days * 864e5).toISOString().slice(0, 10), found = new Map();
  for (let page = 1; page <= 10; page++) {
    const d = await tmdb('/discover/movie', { 'primary_release_date.gte': '2022-01-01', 'primary_release_date.lte': until, 'vote_count.gte': cfg.min_votes_new, sort_by: 'vote_average.desc', page });
    for (const m of d?.results || []) if (!mine.has(m.id) && !at.has(m.id) && !known.has(m.id)) found.set(m.id, { tmdb: m.id, title: m.title, year: +m.release_date.slice(0, 4), score: my + slope * (m.vote_average - mx), newer: true });
    if (!d || page >= d.total_pages) break;
  }
  films.push(...found.values()); console.log(`Newer films considered: ${found.size}`);
}

// 4. Keep the best ones that really are films, then show a different part of them each day
films.sort((a, b) => b.score - a.score);
const checked = read('data/checked.json', {}), best = [];
for (let i = 0; i < films.length && best.length < cfg.pool; i += 40) {
  const batch = films.slice(i, i + 40);
  await pool(batch.filter(f => !checked[f.tmdb]), async f => { const d = await tmdb(`/movie/${f.tmdb}`); checked[f.tmdb] = d ? { imdb: d.imdb_id, minutes: d.runtime, status: d.status, genres: (d.genres || []).map(g => g.name), about: d.overview } : {}; });
  for (const f of batch) {
    const c = checked[f.tmdb]; if (!c.imdb || c.minutes < 60 || c.minutes > 400 || c.status !== 'Released' || (f.imdb && f.imdb !== c.imdb) || hide.has(c.imdb) || c.genres.some(g => avoid.has(g))) continue;
    if (best.length < cfg.pool) best.push({ ...f, imdb: c.imdb, genres: c.genres, about: c.about });
  }
}
save('data/checked.json', checked);
if (!best.length) throw new Error('No films found, so the published row is left as it was.');
let seed = Math.floor(Date.now() / 864e5); const random = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const today = (cfg.change_daily ? best.map((f, i) => ({ f, k: -Math.log(random() || 1e-9) * Math.exp(i / 60) })).sort((a, b) => a.k - b.k).map(x => x.f) : best).slice(0, cfg.row_length);

// 5. The addon itself
const why = f => f.newer ? `Predicted ${f.score.toFixed(1)}. Too new for similar people, so this is based on the public score.` : `Predicted ${f.score.toFixed(1)} by people with your taste.${(b => b.length ? ` Mostly because of ${b.join(', ')}.` : '')(p.because(f.i))}`;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
mkdirSync('site/catalog/movie', { recursive: true });
save('site/manifest.json', { id: `community.film-row.${cfg.letterboxd_user}`, version: '1.0.0', name: cfg.row_name, description: 'Films predicted from your own ratings.', resources: ['catalog'], types: ['movie'], idPrefixes: ['tt'], catalogs: [{ type: 'movie', id: 'for-you', name: cfg.row_name }] });
save('site/catalog/movie/for-you.json', { metas: today.map(f => ({ id: f.imdb, type: 'movie', name: f.title, releaseInfo: String(f.year), poster: `https://images.metahub.space/poster/medium/${f.imdb}/img`, genres: f.genres, description: `${why(f)}\n\n${f.about || ''}` })), cacheMaxAge: 14400 });
writeFileSync('site/index.html', `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(cfg.row_name)}<\/title><style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui;max-width:640px;margin:2rem auto;padding:0 1rem}small{display:block;opacity:.7}<\/style><h1>${esc(cfg.row_name)}<\/h1><p><a id="i">Install in Stremio<\/a><\/p><script>i.href='stremio://'+location.host+location.pathname.replace(/[^/]*$/,'')+'manifest.json'<\/script><ol>${best.map(f => `<li>${esc(f.title)} (${f.year})<small>${esc(why(f))}<\/small><\/li>`).join('')}<\/ol><p><small>This product uses the TMDB API but is not endorsed or certified by TMDB. Uses MovieLens data from GroupLens.<\/small><\/p><\/html>`);
console.log(`Your ratings used: ${rated.length} of ${[...mine.values()].filter(Boolean).length}. Pool: ${best.length} films, ${best.filter(f => f.newer).length} of them too new for similar people.`);
console.log('Best: ' + best.slice(0, 30).map(f => `${f.title} (${f.year}) ${f.score.toFixed(2)}${f.newer ? '*' : ''}`).join('; '));
