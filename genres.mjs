// IMDb genres (from Stremio's own film data) for every film in the model, kept in data/genres.json. Only asks about films it doesn't know yet.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
export async function imdbGenres(films, file = 'data/genres.json') {
  const known = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}, todo = films.map(f => f.imdb).filter(id => /^tt\d+$/.test(id) && !known[id]);
  const one = async id => {
    for (let t = 0; t < 3; t++) {
      try {
        const r = await fetch(`https://v3-cinemeta.strem.io/meta/movie/${id}.json`, { signal: AbortSignal.timeout(20000) });
        if (r.ok) { const m = (await r.json()).meta, g = m?.genres ?? m?.genre; if (g?.length) known[id] = g; return; }
        if (r.status === 404) return;
      } catch {}
      await new Promise(r => setTimeout(r, 1500 * (t + 1)));
    }
  };
  if (todo.length) { await Promise.all(Array.from({ length: 6 }, async () => { while (todo.length) await one(todo.pop()); })); writeFileSync(file, JSON.stringify(known)); }
  return films.map(f => [...new Set((known[f.imdb] || f.genres).map(g => g === 'Science Fiction' ? 'Sci-Fi' : g))]);
}
