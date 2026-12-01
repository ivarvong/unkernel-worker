// SPDX-License-Identifier: MIT
// rebundle.mjs <vmlinux32.wasm> <old bundle> <out>: the new kernel plus the old bundle's
// unkernel.initrd, unkernel.cmdline and unkernel.datadisk custom sections (no SMP patch).
import { readFileSync, writeFileSync } from "node:fs";
const [kern, old, out] = process.argv.slice(2);
function uleb(b, p) { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return [r, p]; }
function sections(b) {
	const out = []; let p = 8;
	while (p < b.length) {
		const id = b[p]; const [size, q] = uleb(b, p + 1); const end = q + size;
		let name = null;
		if (id === 0) { const [nl, r] = uleb(b, q); name = new TextDecoder().decode(b.subarray(r, r + nl)); }
		out.push({ id, name, start: p, end }); p = end;
	}
	return out;
}
const k = readFileSync(kern), o = readFileSync(old);
const keep = new Set(["unkernel.initrd", "unkernel.cmdline", "unkernel.datadisk"]);
const ks = sections(k).filter((s) => !(s.id === 0 && s.name?.startsWith("unkernel.")));
const parts = ks.map((s) => k.subarray(s.start, s.end));
const os = sections(o).filter((s) => s.id === 0 && keep.has(s.name));
for (const s of os) parts.push(o.subarray(s.start, s.end));
writeFileSync(out, Buffer.concat([k.subarray(0, 8), ...parts]));
console.log(`kernel ${k.length} + ${os.map((s) => `${s.name} ${s.end - s.start}`).join(", ")} -> ${out}`);
