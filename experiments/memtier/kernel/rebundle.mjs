// SPDX-License-Identifier: MIT
// rebundle.mjs <bundle.wasm> <vmlinux32.wasm> <out.wasm>: the new kernel plus the bundle's unkernel.* custom sections (verbatim).
import { readFileSync, writeFileSync } from "node:fs";
const [b, k, o] = process.argv.slice(2);
const old = readFileSync(b), ker = readFileSync(k);
function* sections(u) { let p = 8; while (p < u.length) { const s = p, id = u[p++]; let n = 0, sh = 0, x; do { x = u[p++]; n |= (x & 127) << sh; sh += 7; } while (x & 128); const body = p; p += n;
  let name = null; if (id === 0) { let q = body, l = 0, s2 = 0; do { x = u[q++]; l |= (x & 127) << s2; s2 += 7; } while (x & 128); name = u.subarray(q, q + l).toString(); } yield { id, name, raw: u.subarray(s, p) }; } }
const keep = [...sections(old)].filter((s) => s.id === 0 && s.name.startsWith("unkernel."));
const base = [...sections(ker)].filter((s) => !(s.id === 0 && s.name.startsWith("unkernel.")));
writeFileSync(o, Buffer.concat([ker.subarray(0, 8), ...base.map((s) => s.raw), ...keep.map((s) => s.raw)]));
console.log(keep.map((s) => `${s.name} ${s.raw.length}`).join(", "));
