// SPDX-License-Identifier: MIT
// Host check of src/nativefn.wasm against the same C built natively (build/nativefn/check),
// against git's own object ids, and against node:zlib's crc32.
// Usage: node tools/nativefn/check.mjs <git repo> [extra files to SHA-1, e.g. git's t/t0013/shattered-1.pdf]
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { crc32 } from "node:zlib";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const [repo, ...files] = process.argv.slice(2);
if (!repo) { console.error("usage: check.mjs <git repo> [files...]"); process.exit(2); }
const batch = execFileSync("git", ["-C", repo, "cat-file", "--batch-all-objects", "--batch"], { maxBuffer: 1 << 30 });
const native = execFileSync(`${root}build/nativefn/check`, files, { input: batch, maxBuffer: 1 << 30 }).toString().trim().split("\n");

const x = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(`${root}src/nativefn.wasm`)), {}).exports;
x._initialize?.();
const mem = () => new Uint8Array(x.memory.buffer);
const put = (b) => { const p = x.kw_malloc(b.length || 1); mem().set(b, p); return p; };
const fnv = (b) => { let h = 0x811c9dc5; for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 16777619); return (h >>> 0).toString(16).padStart(8, "0"); };
const hex = (b) => Buffer.from(b).toString("hex");
const st = x.kw_malloc(112), out = x.kw_malloc(20);
function sha1(hdr, body) {
	x.kw_sha1_init(st);
	for (const b of [hdr, ...Array.from({ length: Math.ceil(body.length / 65536) }, (_, i) => body.subarray(i * 65536, (i + 1) * 65536))]) {
		if (!b.length) continue;
		const p = put(b); x.kw_sha1(st, p, b.length); x.kw_free(p);
	}
	const coll = x.kw_sha1_final(st, out);
	return { hex: hex(mem().slice(out, out + 20)), coll };
}

const lines = [];
let at = 0, prev = null, prevType = "", bad = 0, nodeCrcBad = 0, oidBad = 0;
while (at < batch.length) {
	const nl = batch.indexOf(10, at);
	const [oid, type, sizeS] = batch.subarray(at, nl).toString().split(" ");
	const size = Number(sizeS), buf = batch.subarray(nl + 1, nl + 1 + size);
	at = nl + 2 + size;
	const s = sha1(Buffer.from(`${type} ${size}\0`), buf);
	if (s.hex !== oid) oidBad++;
	const p = put(buf);
	const c = x.kw_crc32(0, p, size) >>> 0;
	if (c !== crc32(buf)) nodeCrcBad++;
	const z = x.kw_deflate(-1, p, size), zn = x.kw_zout(), zb = mem().slice(z, z + zn);
	const u = x.kw_inflate(z, zn, size);
	const ok = u && Buffer.compare(mem().subarray(u, u + size), buf) === 0 ? 1 : 0;
	let dh = "00000000";
	if (prev && prevType === type && prev.length) {
		const q = put(prev), ix = x.kw_index(q, prev.length), d = ix ? x.kw_delta(ix, p, size, 0) : 0;
		if (d) { dh = fnv(mem().subarray(d, d + x.kw_outsz())); x.kw_free(d); }
		if (ix) x.kw_free_index(ix);
		x.kw_free(q);
	}
	lines.push(`${oid} ${s.hex} ${c.toString(16).padStart(8, "0")} ${fnv(zb)} ${ok} ${dh}`);
	x.kw_free(z); if (u) x.kw_free(u); x.kw_free(p);
	prev = buf; prevType = type;
}
for (const f of files) {
	const b = readFileSync(f).subarray(0, 1 << 20), s = sha1(new Uint8Array(0), b);
	lines.push(`file ${b.length} ${s.hex} collision=${s.coll}`);
}
for (let i = 0; i < Math.max(lines.length, native.length); i++) if (lines[i] !== native[i]) { if (bad++ < 5) console.log(`differs:\n wasm   ${lines[i]}\n native ${native[i]}`); }
const objs = lines.filter((l) => !l.startsWith("file")).length;
console.log(JSON.stringify({ objects: objs, linesDiffer: bad, sha1NotOid: oidBad, crc32NotNode: nodeCrcBad, inflateRoundTripFail: lines.filter((l) => l.split(" ")[4] === "0").length, files: lines.filter((l) => l.startsWith("file")) }));
process.exit(bad || oidBad || nodeCrcBad ? 1 : 0);
