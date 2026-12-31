// Runs once a day: reads new ratings from your Letterboxd feed, predicts, and writes the Stremio addon to site/.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { readModel, predict, chosen } from './model.mjs';
import { rebuildIfNew } from './build.mjs';
import { imdbGenres } from './genres.mjs';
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
const text = (xml, tag) => { const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return m ? m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null; };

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
const norm = t => (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
let start = read('data/ratings.json');
const csv = ['data/ratings.csv', 'ratings.csv'].find(existsSync); // a newer export from Letterboxd, if you upload one
if (csv) {
  const cells = l => [...l.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map(m => m[1].replace(/^"|"$/g, '').replace(/""/g, '"')), [head, ...rows] = readFileSync(csv, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(cells);
  const col = n => head.indexOf(n), old = new Map(start.map(f => [`${f.title}|${f.year}`, f]));
  for (const c of rows) { const title = c[col('Name')], year = +c[col('Year')], rating = +c[col('Rating')]; if (title && rating) old.set(`${title}|${year}`, { tmdb: 0, ...old.get(`${title}|${year}`), title, year, rating }); }
  console.log(`Letterboxd export: ${rows.length} ratings, ${old.size - start.length} of them new`); start = [...old.values()];
}
const matches = read('data/matches.json', {}), seenTitles = new Map();
const remember = (t, y) => { const k = norm(t); seenTitles.set(k, [...(seenTitles.get(k) || []), y]); };
await pool(start.filter(f => !f.tmdb && !matches[`${f.title}|${f.year}`]), async f => { // films the MovieLens data doesn't have, mostly newer ones
  for (const q of [{ query: f.title, year: f.year }, { query: f.title }]) {
    const hits = ((await tmdb('/search/movie', q))?.results || []).filter(m => Math.abs(+(m.release_date || '').slice(0, 4) - f.year) <= 1 && [m.title, m.original_title].some(t => norm(t) === norm(f.title))).sort((a, b) => b.vote_count - a.vote_count);
    if (hits[0]) { matches[`${f.title}|${f.year}`] = hits[0].id; break; }
  }
});
save('data/matches.json', matches);
for (const f of start) { remember(f.title, f.year); const id = f.tmdb || matches[`${f.title}|${f.year}`]; if (id) mine.set(id, f.rating); else console.log(`Not found on TMDB, hidden by title instead: ${f.title} (${f.year})`); }
for (const f of cfg.also_seen || []) remember(f.title, f.year); // seen, but not rated as a film of its own
const seen = f => mine.has(f.tmdb) || (seenTitles.get(norm(f.title)) || []).some(y => Math.abs(y - f.year) <= 1);
for (const [id, f] of Object.entries(feed)) mine.set(+id, f.rating ?? mine.get(+id) ?? null);

// 2. What would people with your taste give the films you haven't seen?
try { if (await rebuildIfNew(start.map(f => ({ ...f, tmdb: f.tmdb || matches[`${f.title}|${f.year}`] || 0 })))) console.log('Rebuilt with the new dataset.'); }
catch (e) { console.log(`::warning::Kept the model from last time (${e.message})`); }
const model = readModel(read('data/model.json'), readFileSync('data/model.bin'));
const at = new Map(model.films.map((f, i) => [f.tmdb, i]));
const byTitle = new Map(model.films.map((f, i) => [`${f.title}|${f.year}`, i])), ratedAt = new Map();
for (const f of start) { const i = byTitle.get(`${f.title}|${f.year}`) ?? at.get(f.tmdb || matches[`${f.title}|${f.year}`]); if (i !== undefined) ratedAt.set(i, f.rating); }
for (const [id, f] of Object.entries(feed)) if (f.rating && at.has(+id)) ratedAt.set(at.get(+id), f.rating);
const rated = [...ratedAt];
const p = predict(model, rated), avoid = new Set(cfg.avoid_genres);
let films = model.films.map((f, i) => ({ i, tmdb: f.tmdb, imdb: f.imdb, title: f.title, year: f.year, pick: f.pick && !f.genres.some(g => avoid.has(g)) }))
  .filter(f => f.pick && !ratedAt.has(f.i) && !seen(f)).map(f => ({ ...f, score: p.score(f.i), taste: p.taste(f.i), average: p.average(f.i) }));
// The order: your predicted rating, plus what you choose to watch: who likes the film, its genres and its age. The weight comes from hiding your 4+ films one at a time.
const all = model.films.map((f, i) => i).filter(i => model.films[i].pick && !model.films[i].genres.some(g => avoid.has(g)));
const looks = chosen(model, all, await imdbGenres(all.map(i => model.films[i])), all.map(i => ratedAt.has(i) || seen(model.films[i])));
const choice = new Map(all.map((i, a) => [i, (cfg.fans_weight ?? .1) * looks[a].fans + (cfg.kind_weight ?? .2) * looks[a].kind]));
films = films.map(f => ({ ...f, rank: f.score + choice.get(f.i) }));
const usual = [...films].sort((a, b) => b.rank - a.rank).slice(0, 200).map(f => choice.get(f.i)).sort((a, b) => a - b)[Math.min(100, films.length >> 1)] ?? 0; // for films too new to compare

// 3. Films newer than the dataset: no similar people yet. The public score alone let in anything popular, so a film must also be
// linked by TMDB to several films you loved, and to more films you loved than films you didn't.
const averages = read('data/averages.json', {}), links = read('data/links.json', {}), newer = [];
await pool([...mine].filter(([id, r]) => r && !(id in averages)), async ([id]) => { const d = await tmdb(`/movie/${id}`); averages[id] = d?.vote_count >= 50 ? d.vote_average : null; });
save('data/averages.json', averages);
const related = async id => { const out = []; for (const page of [1, 2]) { const d = await tmdb(`/movie/${id}/recommendations`, { page }); out.push(...(d?.results || [])); if (!d || d.total_pages < 2) break; } return out; };
const pairs = [...mine].filter(([id, r]) => r && averages[id]).map(([id, r]) => [averages[id], r]);
if (pairs.length >= 50) {
  const mx = pairs.reduce((s, x) => s + x[0], 0) / pairs.length, my = pairs.reduce((s, x) => s + x[1], 0) / pairs.length;
  const slope = Math.max(0, pairs.reduce((s, x) => s + (x[0] - mx) * (x[1] - my), 0) / pairs.reduce((s, x) => s + (x[0] - mx) ** 2, 0));
  const known = new Set(model.known), today = new Date().toISOString().slice(0, 10), yearAgo = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
  // Out digitally, on disc or on TV in any country. TMDB sometimes lacks those dates, so films over a year old pass anyway.
  const canBeWatched = d => (d.release_date && d.release_date <= yearAgo) || (d.release_dates?.results || []).some(c => c.release_dates.some(x => [4, 5, 6].includes(x.type) && x.release_date.slice(0, 10) <= today));
  const week = Math.floor(Date.now() / 6048e5); // each list is read again about once a month, a few per day
  await pool([...mine].filter(([id, r]) => r && (!links[id] || week - links[id].week >= 4)).map(x => x[0]), async id => {
    links[id] = { week, films: (await related(id)).filter(m => m.release_date >= '2022-01-01').map(m => m.id) };
  });
  save('data/links.json', links);
  const votes = new Map(); // newer film -> your films linked to it
  for (const [id, r] of mine) if (r) for (const m of links[id]?.films || []) (votes.get(m) || votes.set(m, new Map()).get(m)).set(id, r);
  await pool([...votes].filter(([id, v]) => !mine.has(id) && !at.has(id) && !known.has(id) && [...v.values()].some(r => r >= 4)).map(x => x[0]), async id => {
    const d = await tmdb(`/movie/${id}`, { append_to_response: 'release_dates' }); if (!d || d.vote_count < cfg.min_votes_new || !canBeWatched(d)) return;
    const f = { tmdb: id, title: d.title, year: +d.release_date.slice(0, 4), score: my + slope * (d.vote_average - mx), newer: true }; f.rank = f.score + usual; if (seen(f)) return;
    const v = votes.get(id); for (const m of await related(id)) if (mine.get(m.id)) v.set(m.id, mine.get(m.id));
    const loved = [...v].filter(x => x[1] >= 4).sort((a, b) => b[1] - a[1]);
    if (loved.length >= 3 && loved.length / v.size >= .6) newer.push({ ...f, loved: loved.map(x => x[0]) });
  });
  newer.sort((a, b) => b.score - a.score); console.log(`Newer films linked to enough films you loved: ${newer.length}`);
  if (cfg.newer_films === true) films.push(...newer);
}
const titleOf = id => model.films[at.get(id)]?.title || start.find(f => (f.tmdb || matches[`${f.title}|${f.year}`]) === id)?.title || feed[id]?.title;

// 4. Keep the best ones that really are films, then show a different part of them each day
films.sort((a, b) => b.rank - a.rank);
const checked = read('data/checked.json', {}), best = [];
async function keep(list, size, best) {
for (let i = 0; i < list.length && best.length < size; i += 40) {
  const batch = list.slice(i, i + 40);
  await pool(batch.filter(f => checked[f.tmdb]?.stage === undefined), async f => { const d = await tmdb(`/movie/${f.tmdb}`, { append_to_response: 'keywords' }); checked[f.tmdb] = d ? { imdb: d.imdb_id, minutes: d.runtime, status: d.status, genres: (d.genres || []).map(g => g.name), about: d.overview, stage: (d.genres?.length > 0 && d.genres.every(g => ['Music', 'Documentary'].includes(g.name))) || (d.keywords?.keywords || []).some(k => /^(stand.?up comedy|concert film|live concert|filmed theat(er|re)|live theat(er|re))$/i.test(k.name)) } : { stage: true }; });
  for (const f of batch) {
    const c = checked[f.tmdb]; if (!c.imdb || c.stage || c.minutes < 60 || c.minutes > 400 || c.status !== 'Released' || (f.imdb && f.imdb !== c.imdb) || c.stage === undefined || c.genres.some(g => avoid.has(g))) continue;
    if (best.length < size) best.push({ ...f, imdb: c.imdb, genres: c.genres, about: c.about });
  }
}
return best;
}
await keep(films, cfg.pool, best); const trial = cfg.newer_films === true ? [] : await keep(newer, 40, []);
save('data/checked.json', checked);
if (!best.length) throw new Error('No films found, so the published row is left as it was.');
let seed = Math.floor(Date.now() / 864e5); const random = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const today = (cfg.change_daily ? best.map((f, i) => ({ f, k: -Math.log(random() || 1e-9) * Math.exp(i / 60) })).sort((a, b) => a.k - b.k).map(x => x.f) : best).slice(0, cfg.row_length);

// 5. The addon itself, with the same IMDb ratings, directors and genres as Stremio's own catalogue
const details = read('data/details.json', {}); let unread = 0;
await pool(today, async f => {
  const d = details[f.imdb] ||= {};
  try { const m = (await (await get(`https://v3-cinemeta.strem.io/meta/movie/${f.imdb}.json`)).json()).meta; if (m) { if (m.imdbRating) d.rating = String(m.imdbRating); const by = [m.director || []].flat().filter(Boolean); if (by.length) d.directors = by; if (m.genres?.length) d.genres = m.genres; } } catch { unread++; }
  if (!d.directors) { const c = await tmdb(`/movie/${f.tmdb}/credits`).catch(() => null), by = (c?.crew || []).filter(x => x.job === 'Director').map(x => x.name); if (by.length) d.directors = by; }
});
save('data/details.json', details); console.log(`IMDb ratings: ${today.filter(f => details[f.imdb].rating).length}, directors: ${today.filter(f => details[f.imdb].directors).length} of ${today.length}${unread ? `, ${unread} not updated today` : ''}`);
const linksOf = f => { const d = details[f.imdb], search = n => `stremio:///search?search=${encodeURIComponent(n)}`; return [
  ...(d.rating ? [{ name: d.rating, category: 'imdb', url: `https://imdb.com/title/${f.imdb}` }] : []),
  ...(d.directors || []).map(n => ({ name: n, category: 'Directors', url: search(n) })),
  ...(d.genres || f.genres).map(n => ({ name: n, category: 'Genres', url: `stremio:///discover/${encodeURIComponent('https://v3-cinemeta.strem.io/manifest.json')}/movie/top?genre=${encodeURIComponent(n)}` }))]; };
const why = f => f.newer ? `Predicted ${f.score.toFixed(1)}. Too new for similar people. Linked to films you loved: ${f.loved.slice(0, 3).map(titleOf).join(', ')}.` : `Predicted ${f.score.toFixed(1)}. Letterboxd average ${f.average.toFixed(1)}, your taste ${f.taste < 0 ? '−' : '+'}${Math.abs(f.taste).toFixed(2)}.`;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
mkdirSync('site/catalog/movie', { recursive: true });
save('site/manifest.json', { id: `community.film-row.${cfg.letterboxd_user}`, version: '1.0.0', name: cfg.row_name, description: 'Films predicted from your own ratings.', resources: ['catalog'], types: ['movie'], idPrefixes: ['tt'], catalogs: [{ type: 'movie', id: 'for-you', name: cfg.row_name }] });
save('site/catalog/movie/for-you.json', { metas: today.map(f => ({ id: f.imdb, type: 'movie', name: f.title, releaseInfo: String(f.year), poster: `https://images.metahub.space/poster/medium/${f.imdb}/img`, genres: details[f.imdb].genres || f.genres, ...(details[f.imdb].rating && { imdbRating: details[f.imdb].rating }), ...(details[f.imdb].directors && { director: details[f.imdb].directors }), links: linksOf(f), runtime: `${checked[f.tmdb].minutes} min`, description: `${why(f)}\n\n${f.about || ''}` })), cacheMaxAge: 14400 });
writeFileSync('site/index.html', `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(cfg.row_name)}</title><style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui;max-width:640px;margin:2rem auto;padding:0 1rem}small{display:block;opacity:.7}</style><h1>${esc(cfg.row_name)}</h1><p><a id="i">Install in Stremio</a></p><script>i.href='stremio://'+location.host+location.pathname.replace(/[^/]*$/,'')+'manifest.json'</script><ol>${best.map(f => `<li>${esc(f.title)} (${f.year})<small>${esc(why(f))}</small></li>`).join('')}</ol>${trial.length ? `<h2>Newer films, not in Stremio yet</h2><p>To let these compete for a place in the row, add "newer_films": true to config.json.</p><ol>${trial.map(f => `<li>${esc(f.title)} (${f.year})<small>${esc(why(f))}</small></li>`).join('')}</ol>` : ''}<p><small>This product uses the TMDB API but is not endorsed or certified by TMDB. Predictions use Letterboxd Ratings by Titouan Mokrani (CC BY-NC 4.0). Not affiliated with Letterboxd.</small></p></html>`);
console.log(`Your ratings used: ${rated.length} of ${[...mine.values()].filter(Boolean).length}. Pool: ${best.length} films, ${best.filter(f => f.newer).length} of them too new for similar people.`);
if (trial.length) console.log('Newer, waiting: ' + trial.map(f => `${f.title} (${f.year}) ${f.score.toFixed(2)}`).join('; '));
console.log('Best: ' + best.slice(0, 30).map(f => `${f.title} (${f.year}) ${f.score.toFixed(2)}${f.newer ? '*' : ` taste ${f.taste.toFixed(2)}, order ${f.rank.toFixed(2)}`}`).join('; '));
