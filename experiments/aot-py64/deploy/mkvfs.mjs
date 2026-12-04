// mkvfs.mjs ROOT BENCHDIR PROBED.json OUT.bin : pack the read-only VFS that pyrun.js serves.
// Format: u32le jsonLen, JSON {path: entry}, then file bytes. Entries:
//   ["f", mode, size, off]  file with bytes at blob[off, off+size)   (every probed regular file)
//   ["s", mode, size]       stat-only stub (a sibling in a listed dir; open -> EACCES)
//   ["d", mode, [[name, dtype], ...]]  directory with its full listing (probed dirs)
//   ["l", target]           symlink
import fs from 'node:fs';
const [ROOT, BENCH, PROBED, OUT] = process.argv.slice(2);
const { probed } = JSON.parse(fs.readFileSync(PROBED, 'utf8'));
const H = (p) => (p === '/bench' || p.startsWith('/bench/')) ? BENCH + p.slice(6) : ROOT + p;
const man = {}, blobs = []; let off = 0;
const dt = (s) => s.isDirectory() ? 4 : s.isSymbolicLink() ? 10 : 8;
const want = new Set(['/', ...probed]);
for (const p of [...want].sort()) {
  const st = fs.lstatSync(H(p));
  if (st.isSymbolicLink()) { man[p] = ['l', fs.readlinkSync(H(p))]; continue; }
  if (st.isDirectory()) {
    const names = p === '/bench' ? fs.readdirSync(H(p)).filter((n) => want.has('/bench/' + n)) : fs.readdirSync(H(p));
    const ents = names.map((n) => [n, dt(fs.lstatSync(H(p === '/' ? '/' + n : p + '/' + n)))]);
    man[p] = ['d', st.mode & 0o7777, ents];
    for (const [n] of ents) { const c = p === '/' ? '/' + n : p + '/' + n; if (want.has(c)) continue; const cs = fs.lstatSync(H(c)); man[c] = cs.isSymbolicLink() ? ['l', fs.readlinkSync(H(c))] : cs.isDirectory() ? ['s', 0o040000 | (cs.mode & 0o7777), 0] : ['s', 0o100000 | (cs.mode & 0o7777), cs.size]; }
    continue;
  }
  const b = fs.readFileSync(H(p)); man[p] = ['f', st.mode & 0o7777, b.length, off]; blobs.push(b); off += b.length;
}
const j = Buffer.from(JSON.stringify(man)); const hd = Buffer.alloc(4); hd.writeUInt32LE(j.length);
fs.writeFileSync(OUT, Buffer.concat([hd, j, ...blobs]));
console.log(JSON.stringify({ entries: Object.keys(man).length, files: blobs.length, json: j.length, bytes: 4 + j.length + off }));
