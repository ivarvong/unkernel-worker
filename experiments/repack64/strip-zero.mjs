// SPDX-License-Identifier: MIT
// strip-zero.mjs <in.wasm> <out.wasm>: trim leading/trailing zero bytes of every active data segment.
// With --import-memory, lld emits .bss (the 44 MiB arena) as zero data; a fresh or host-zeroed memory makes it redundant.
// The host MUST zero the memory before instantiation (a new WebAssembly.Memory is zeroed). Segment count is kept.
import { readFileSync, writeFileSync } from 'node:fs';
const b = readFileSync(process.argv[2]);
let p = 8; const out = [b.subarray(0, 8)];
const u = (q) => { let r = 0, s = 0, c; do { c = b[q.p++]; r |= (c & 127) << s; s += 7; } while (c & 128); return r >>> 0; };
const leb = (v) => { const a = []; do { let c = v & 127; v >>>= 7; if (v) c |= 128; a.push(c); } while (v); return Buffer.from(a); };
const sleb = (v) => { const a = []; for (;;) { const c = v & 127; v >>= 7; if ((v === 0 && !(c & 64)) || (v === -1 && (c & 64))) { a.push(c); break; } a.push(c | 128); } return Buffer.from(a); };
let before = 0, after = 0;
while (p < b.length) {
  const q = { p: p + 1 }; const id = b[p]; const len = u(q); const body = q.p, end = body + len;
  if (id !== 11) { out.push(b.subarray(p, end)); p = end; continue; }
  const r = { p: body }; const n = u(r); const segs = [leb(n)];
  for (let i = 0; i < n; i++) {
    const fl = u(r); if (fl !== 0) throw new Error('only active segments (flag 0) supported');
    if (b[r.p++] !== 0x41) throw new Error('expected i32.const');
    let off = 0, s = 0, c; do { c = b[r.p++]; off |= (c & 127) << s; s += 7; } while (c & 128); if (s < 32 && (c & 64)) off |= -1 << s;
    if (b[r.p++] !== 0x0b) throw new Error('expected end');
    const sz = u(r); let a = r.p, z = r.p + sz; r.p += sz; before += sz;
    while (a < z && b[a] === 0) a++; while (z > a && b[z - 1] === 0) z--;
    const data = b.subarray(a, z); after += data.length;
    segs.push(Buffer.from([0, 0x41]), sleb(off + (a - (r.p - sz))), Buffer.from([0x0b]), leb(data.length), data);
  }
  const nb = Buffer.concat(segs); out.push(Buffer.from([11]), leb(nb.length), nb); p = end;
}
writeFileSync(process.argv[3], Buffer.concat(out));
process.stderr.write(`strip-zero: data ${before} -> ${after} bytes\n`);
