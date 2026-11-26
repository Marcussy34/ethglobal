// Recover finalist team members from Wayback Machine snapshots.
// Usage: node scrape-finalist-teams.js [--concurrency=3] [--limit=N]
//
// Why Wayback: ethglobal.com stopped embedding the team list in showcase pages
// between Jan and Mar 2025 (verified on archived copies). Live pages have no team data,
// so we read the last archived copy taken before the cutoff.
// Both page formats carry the list: old Next.js pages in __NEXT_DATA__, newer ones in
// the RSC payload (self.__next_f.push). Each member has a stable user id, so people
// who reached the finals more than once can be counted once.
//
// Reads  data/details.json
// Writes data/finalist-teams.json  (resumable: re-run to retry misses and errors)
const fs = require('fs');
const { sleep } = require('./lib/fetcher');

const OUT = 'data/finalist-teams.json';
// Last snapshot date to try. Team data is gone from copies after this.
const CUTOFF = '20250331';
const MAX_SNAPSHOTS = 4; // newest-first, stop at the first copy that has a team
const concArg = process.argv.find(a => a.startsWith('--concurrency='));
const CONCURRENCY = concArg ? +concArg.split('=')[1] : 3;
const limitArg = process.argv.find(a => a.startsWith('--limit='));
const LIMIT = limitArg ? +limitArg.split('=')[1] : Infinity; // for quick test runs

// Fetch text from archive.org with backoff. Returns null on a hard failure.
async function get(url) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) return null;
      return await res.text();
    } catch (e) {
      console.log(`  retry ${attempt + 1}/5 (${e.message}): ${url.slice(0, 110)}`);
      await sleep(Math.min(3000 * 2 ** attempt, 60000));
    }
  }
  return null;
}

// Timestamps of 200-status snapshots before the cutoff, newest first.
async function snapshots(slug) {
  const url = `https://web.archive.org/cdx/search/cdx?url=ethglobal.com/showcase/${slug}`
    + `&filter=statuscode:200&fl=timestamp&to=${CUTOFF}`;
  const text = await get(url);
  if (text === null) return null;
  return text.split('\n').filter(Boolean).reverse();
}

// Turn RSC pushes back into plain text so both formats look like plain JSON.
function plainText(html) {
  const parts = [html];
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try { parts.push(JSON.parse(m[1])); } catch {}
  }
  return parts.join('\n');
}

// Find the first "members":[...] array whose items have a user, and parse it.
function parseMembers(html) {
  const text = plainText(html);
  let from = 0;
  while (true) {
    const i = text.indexOf('"members":[', from);
    if (i === -1) return null;
    const start = i + '"members":'.length;
    // Walk to the matching bracket, skipping over string contents.
    let depth = 0, inStr = false, end = -1;
    for (let j = start; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (c === '\\') j++; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
    }
    from = start;
    if (end === -1) continue;
    try {
      const arr = JSON.parse(text.slice(start, end));
      if (Array.isArray(arr) && arr.length && arr.every(m => m.user && m.user.id != null)) {
        return arr.map(m => ({ id: m.user.id, name: m.user.name || '' }));
      }
    } catch {}
  }
}

async function scrapeOne(p) {
  const ts = await snapshots(p.slug);
  if (ts === null) return { status: 'error', note: 'cdx failed' };
  if (!ts.length) return { status: 'no-snapshot' };
  for (const t of ts.slice(0, MAX_SNAPSHOTS)) {
    // "id_" asks for the original bytes, without the Wayback toolbar.
    const html = await get(`https://web.archive.org/web/${t}id_/https://ethglobal.com/showcase/${p.slug}`);
    if (!html) continue;
    const members = parseMembers(html);
    if (members) return { status: 'ok', snapshot: t, members };
  }
  return { status: 'no-team-data', note: `tried ${Math.min(ts.length, MAX_SNAPSHOTS)} snapshots` };
}

(async () => {
  const details = JSON.parse(fs.readFileSync('data/details.json', 'utf8'));
  const finalists = details.filter(r => (r.prizes || []).some(p => p.placement === 'finalist'));

  const done = {};
  if (fs.existsSync(OUT)) JSON.parse(fs.readFileSync(OUT, 'utf8')).forEach(r => done[r.slug] = r);
  // Only snapshots can appear later, so retry anything that is not a clean result.
  const todo = finalists.filter(f => !done[f.slug] || !['ok', 'no-snapshot'].includes(done[f.slug].status));
  console.log(`Finalists: ${finalists.length}, to fetch: ${todo.length}, concurrency ${CONCURRENCY}`);

  const save = () => fs.writeFileSync(OUT, JSON.stringify(Object.values(done), null, 2));
  let n = 0;
  const queue = todo.slice(0, LIMIT);
  async function worker() {
    while (queue.length) {
      const f = queue.shift();
      const r = await scrapeOne(f);
      done[f.slug] = { slug: f.slug, name: f.name, event: f.event, ...r };
      if (++n % 20 === 0) { save(); console.log(`[${n}/${todo.length}]`); }
      await sleep(1000); // be polite to archive.org
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  save();

  const recs = Object.values(done);
  const count = s => recs.filter(r => r.status === s).length;
  console.log(`DONE. ok=${count('ok')} no-snapshot=${count('no-snapshot')} `
    + `no-team-data=${count('no-team-data')} error=${count('error')}`);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
