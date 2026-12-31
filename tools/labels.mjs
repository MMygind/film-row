// For testing: TMDB genres and keywords for every film in the model -> data/labels.json
import { readFileSync, writeFileSync } from 'node:fs';
const key = (process.env.TMDB_API_KEY || '').trim(), v4 = key.length > 40, todo = JSON.parse(readFileSync('data/model.json', 'utf8')).films.map(f => f.tmdb).filter(Boolean), out = {}, total = todo.length;
let failed = 0;
async function one(id) {
  for (let t = 0; t < 4; t++) {
    try {
      const r = await fetch(`https://api.themoviedb.org/3/movie/${id}?append_to_response=keywords${v4 ? '' : `&api_key=${key}`}`, { headers: v4 ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20000) });
      if (r.ok) { const d = await r.json(); out[id] = { g: d.genres.map(g => g.name), k: d.keywords.keywords.map(k => k.name) }; return; }
      if (r.status === 404 || r.status === 401) break;
    } catch {}
    await new Promise(r => setTimeout(r, 1500 * (t + 1)));
  }
  failed++;
}
await Promise.all(Array.from({ length: 8 }, async () => { while (todo.length) await one(todo.pop()); }));
console.log(`${Object.keys(out).length} of ${total}, failed ${failed}`);
if (Object.keys(out).length < total * .9) process.exit(1);
writeFileSync('data/labels.json', JSON.stringify(out));
