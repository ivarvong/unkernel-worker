// bench.mjs: the wp-bench request mix (same PRNG, mix and URL lists as bench-client.php), sequential
// (conc 1), one request per connection, against BASE. Prints one JSON line with p50/p95 per type.
// usage: node bench.mjs <base-url> <lists-dir> [--n 100] [--warm 20] [--seed 1] [--label x]
import fs from 'node:fs';
const [base, L, ...rest] = process.argv.slice(2);
const opt = { n: 100, warm: 20, seed: 1, label: '' };
for (let i = 0; i < rest.length; i += 2) opt[rest[i].replace(/^--/, '')] = isNaN(+rest[i + 1]) ? rest[i + 1] : +rest[i + 1];
const lines = f => fs.readFileSync(f, 'utf8').split('\n').map(s => s.trim()).filter(Boolean);
const posts = lines(`${L}/posts.txt`).map(l => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]);
const cats = lines(`${L}/categories.txt`), words = lines(`${L}/search.txt`);
let st = BigInt(1 + (opt.seed * 7919 + 104729) % 2147483646);
const rnd = n => { st = (st * 48271n) % 2147483647n; return Number(st % BigInt(n)); };
const MIX = [['home', 20], ['post', 40], ['category', 10], ['search', 10], ['rest', 10], ['comment', 10]];
const pick = () => { let r = rnd(100); for (const [k, w] of MIX) { if (r < w) return k; r -= w; } return 'home'; };
const q = o => Object.entries(o).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&').replace(/%20/g, '+');
function make(i) {
  const k = pick();
  switch (k) {
    case 'home': return [k, 'GET', rnd(4) == 0 ? '/page/' + (2 + rnd(5)) + '/' : '/', null];
    case 'post': return [k, 'GET', posts[rnd(posts.length)][1], null];
    case 'category': return [k, 'GET', cats[rnd(cats.length)], null];
    case 'search': return [k, 'GET', '/?s=' + encodeURIComponent(words[rnd(words.length)]), null];
    case 'rest': return rnd(2) == 0 ? [k, 'GET', '/wp-json/wp/v2/posts?per_page=10&page=' + (1 + rnd(20)), null]
      : [k, 'GET', '/wp-json/wp/v2/posts/' + posts[rnd(posts.length)][0], null];
    case 'comment': {
      const p = posts[rnd(posts.length)][0];
      const body = q({ comment_post_ID: p, comment_parent: 0, author: `Bench Reader ${i}`, email: `reader${i}.s${opt.seed}@example.invalid`, url: '',
        comment: `Benchmark comment ${i} (seed ${opt.seed}) on post ${p}: the quick brown fox jumps over the lazy dog ${rnd(1000000)}.`, submit: 'Post Comment' });
      return [k, 'POST', '/wp-comments-post.php', body];
    }
  }
}
const reqs = []; for (let i = 0; i < opt.warm + opt.n; i++) reqs.push(make(i));
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))].toFixed(1); };
const by = {}, all = []; let errors = 0; const codes = {}; let bytes = 0;
const t0 = performance.now();
for (let i = 0; i < reqs.length; i++) {
  const [k, m, path, body] = reqs[i];
  const s = performance.now();
  let status = 0;
  try {
    const r = await fetch(base + path, { method: m, body, redirect: 'manual', headers: { connection: 'close', ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) } });
    const t = await r.arrayBuffer(); status = r.status; if (i >= opt.warm) bytes += t.byteLength;
  } catch (e) { status = 0; }
  const ms = performance.now() - s;
  const ok = k == 'comment' ? (status == 302 || status == 200) : status == 200;
  if (i < opt.warm) { if (process.env.V) console.error('warm', i, k, path, status, ms.toFixed(0)); continue; }
  if (!ok) { errors++; console.error('ERR', k, m, path, status); }
  codes[status] = (codes[status] || 0) + 1;
  (by[k] ??= []).push(ms); all.push(ms);
}
const secs = (performance.now() - t0) / 1000;
const byType = Object.fromEntries(Object.entries(by).map(([k, a]) => [k, { n: a.length, p50: pct(a, 50), p95: pct(a, 95), mean: +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(1) }]));
console.log(JSON.stringify({ label: opt.label, base, n: opt.n, warm: opt.warm, seed: opt.seed, errors, codes, avgBytes: Math.round(bytes / opt.n),
  latencyMs: { p50: pct(all, 50), p95: pct(all, 95), mean: +(all.reduce((x, y) => x + y, 0) / all.length).toFixed(1) }, byType, totalSec: +secs.toFixed(1) }));
