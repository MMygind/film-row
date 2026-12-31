// Saves the IMDb genres (from Stremio's own film data) for every film in the model: data/genres.json
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const films = JSON.parse(readFileSync('data/model.json', 'utf8')).films.filter(f => /^tt\d+$/.test(f.imdb));
const known = existsSync('data/genres.json') ? JSON.parse(readFileSync('data/genres.json', 'utf8')) : {}, todo = films.filter(f => !known[f.imdb]);
let failed = 0;
async function one(f) {
  for (let t = 0; t < 3; t++) {
    try {
      const r = await fetch(`https://v3-cinemeta.strem.io/meta/movie/${f.imdb}.json`, { signal: AbortSignal.timeout(20000) });
      if (r.ok) { const m = (await r.json()).meta, g = m?.genres ?? m?.genre; if (g?.length) known[f.imdb] = g; else failed++; return; }
      if (r.status === 404) break;
    } catch {}
    await new Promise(r => setTimeout(r, 1500 * (t + 1)));
  }
  failed++;
}
await Promise.all(Array.from({ length: 6 }, async () => { while (todo.length) await one(todo.pop()); }));
writeFileSync('data/genres.json', JSON.stringify(known));
console.log(`${films.length} films, genres for ${films.filter(f => known[f.imdb]).length}, missing ${failed}`);
