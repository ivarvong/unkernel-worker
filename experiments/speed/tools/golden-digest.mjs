// golden-digest.mjs <dir>: the diskDigest() of a disk that is exactly this golden (rows in block order)
import { readFileSync } from "node:fs"; import { gunzipSync } from "node:zlib"; import { createHash } from "node:crypto";
const dir = process.argv[2], m = JSON.parse(readFileSync(`${dir}/manifest.json`, "utf8"));
const rows = [];
for (let i = 0; i < m.chunks; i++) { const b = gunzipSync(readFileSync(`${dir}/c${i}`)), dv = new DataView(b.buffer, b.byteOffset, b.byteLength); const n = dv.getUint32(0, true); let off = 4 + n * 8;
  for (let k = 0; k < n; k++) { const blk = dv.getUint32(4 + k * 8, true), len = dv.getUint32(8 + k * 8, true); rows.push([blk, b.subarray(off, off + len)]); off += len; } }
rows.sort((a, b) => a[0] - b[0]);
const parts = [];
for (let i = 0; i < rows.length; i += 1024) { const h = createHash("sha256"); for (const [n, d] of rows.slice(i, i + 1024)) { const hd = Buffer.alloc(8); hd.writeUInt32LE(n, 0); hd.writeUInt32LE(d.length, 4); h.update(hd); h.update(d); } parts.push(h.digest()); }
console.log(JSON.stringify({ rows: rows.length, sha256: createHash("sha256").update(Buffer.concat(parts)).digest("hex"), gen: m.gen }));
