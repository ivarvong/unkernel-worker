// Local-only: emit top-N jq blocks with aot-emit.wasm and pack one module.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pack, selftest } from "./pack-chain.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(ROOT, "..");
const OUT = join(ROOT, "out");
const CORPUS = join(OUT, "jq-aot-corpus");
const TOP = Number(process.env.AOT_TOP ?? 605);
const EMIT = process.env.AOT_EMIT ?? "/tmp/aot-emit-out/bin/aot-emit.wasm";

const CAP_AVAILABLE = 1, CAP_MEM32 = 2, CAP_SIMD = 32;

function uleb(n) {
	const out = [];
	do {
		let b = n & 0x7f;
		n >>>= 7;
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return Uint8Array.from(out);
}
function ulebN(n) {
	let v = 0n, s = 0n, i = n;
	const out = [];
	do {
		let b = Number(i & 0x7fn);
		i >>= 7n;
		if (i) b |= 0x80;
		out.push(b);
	} while (i);
	return Uint8Array.from(out);
}
function concat(...parts) {
	const n = parts.reduce((s, p) => s + p.length, 0);
	const u = new Uint8Array(n);
	let o = 0;
	for (const p of parts) { u.set(p, o); o += p.length; }
	return u;
}
function section(id, body) {
	return concat(Uint8Array.of(id), uleb(body.length), body);
}
function name(s) {
	const b = new TextEncoder().encode(s);
	return concat(uleb(b.length), b);
}

function parseSections(buf) {
	if (buf[0] !== 0 || buf[1] !== 97 || buf[2] !== 115 || buf[3] !== 109) throw new Error("not wasm");
	let i = 8;
	const secs = [];
	const readU = () => {
		let n = 0, s = 0;
		for (;;) {
			const b = buf[i++];
			n |= (b & 0x7f) << s;
			if (!(b & 0x80)) return n;
			s += 7;
		}
	};
	while (i < buf.length) {
		const id = buf[i++];
		const len = readU();
		secs.push({ id, data: buf.subarray(i, i + len) });
		i += len;
	}
	return secs;
}

/** The first (and only) function body of a kwemu emitModule wasm. */
function extractBody(mod) {
	const secs = parseSections(mod);
	const code = secs.find((s) => s.id === 10);
	if (!code) throw new Error("no code section");
	const data = code.data;
	let i = 0;
	const readU = () => {
		let n = 0, s = 0;
		for (;;) {
			const b = data[i++];
			n |= (b & 0x7f) << s;
			if (!(b & 0x80)) return n;
			s += 7;
		}
	};
	const nfn = readU();
	if (nfn !== 1) throw new Error(`expected 1 function, got ${nfn}`);
	const size = readU();
	return data.subarray(i, i + size); // locals + expr, without size prefix
}

function writeCatalog(blocks) {
	// pages: unique hashes in first-seen order, each with its blocks
	const byHash = new Map();
	for (const b of blocks) {
		if (!byHash.has(b.hash)) byHash.set(b.hash, []);
		byHash.get(b.hash).push(b);
	}
	const pages = [...byHash.entries()].map(([hash, blks]) => ({
		hash,
		blocks: blks.sort((a, b) => a.off - b.off),
	})).sort((a, b) => {
		const ah = BigInt("0x" + a.hash), bh = BigInt("0x" + b.hash);
		return ah < bh ? -1 : ah > bh ? 1 : 0;
	});
	const nPages = pages.length;
	const nBlks = blocks.length;
	// header: magic "AOTC", ver u32=1, n_pages u32, n_blocks u32
	const buf = new ArrayBuffer(16 + nPages * 16 + nBlks * 8);
	const dv = new DataView(buf);
	dv.setUint32(0, 0x43544f41, true); // 'AOTC'
	dv.setUint32(4, 1, true);
	dv.setUint32(8, nPages, true);
	dv.setUint32(12, nBlks, true);
	let boff = 16 + nPages * 16;
	let poff = 16;
	for (const p of pages) {
		const h = BigInt("0x" + p.hash);
		dv.setBigUint64(poff, h, true);
		dv.setUint32(poff + 8, p.blocks.length, true);
		dv.setUint32(poff + 12, (boff - (16 + nPages * 16)) / 8, true); // first block index
		poff += 16;
		for (const b of p.blocks) {
			dv.setUint16(boff, b.off, true);
			dv.setUint16(boff + 2, b.fn_id, true);
			dv.setUint16(boff + 4, b.ninsn, true);
			dv.setUint16(boff + 6, b.nops ?? b.ninsn, true);
			boff += 8;
		}
	}
	return { bin: Buffer.from(buf), pages: pages.length, blocks: nBlks };
}

async function main() {
	const catalog = JSON.parse(readFileSync(join(CORPUS, "catalog.json"), "utf8"));
	const top = catalog.blocks.slice(0, TOP);
	const wasm = readFileSync(EMIT);
	const importObj = {
		unkernel: {
			kw_host_jit_caps: () => CAP_AVAILABLE | CAP_MEM32 | CAP_SIMD,
			kw_host_jit_compile: () => -1,
			kw_host_jit_free: () => {},
		},
	};
	const inst = await WebAssembly.instantiate(wasm, importObj);
	const ex = inst.instance.exports;
	const mem = ex.memory;
	ex.aot_init();
	const pagePtr = Number(ex.aot_page_ptr());
	// load unique pages
	const hashes = [...new Set(top.map((b) => b.hash))];
	for (const h of hashes) {
		const raw = readFileSync(join(CORPUS, `${h}.page`));
		if (raw.length !== 4096) throw new Error(`bad page ${h} len ${raw.length}`);
		new Uint8Array(mem.buffer, pagePtr, 4096).set(raw);
		const pc = top.find((b) => b.hash === h).pc;
		const va = BigInt(pc) & ~0xfffn;
		const rc = ex.aot_load_page(va);
		if (rc !== 0) throw new Error(`load_page ${h} va=${va.toString(16)} rc=${rc}`);
	}
	const bodies = [];
	const emitted = [];
	const skipped = { unsupported: 0, overflow: 0, lookup: 0, other: 0, partial: 0 };
	for (const b of top) {
		const rc = ex.aot_emit(BigInt(b.pc));
		if (rc < 0) {
			if (rc === -3) skipped.unsupported++;
			else if (rc === -4) skipped.overflow++;
			else if (rc === -2) skipped.lookup++;
			else skipped.other++;
			continue;
		}
		const nops = ex.aot_last_nops();
		const ninsn = ex.aot_last_ninsn();
		if (nops < ninsn) skipped.partial++;
		const ptr = Number(ex.aot_emit_ptr());
		const bytes = new Uint8Array(mem.buffer, ptr, rc).slice();
		if (bytes[0] !== 0 || bytes[1] !== 97) throw new Error("emit not wasm");
		const body = extractBody(bytes);
		const fn_id = bodies.length;
		bodies.push(body);
		emitted.push({ ...b, fn_id, nops, ninsn, bytes: rc, body: body.length });
	}
	if (!bodies.length) throw new Error("no blocks emitted");
	const st = await selftest();
	console.error("pack-chain selftest", st);
	const packed = pack(bodies, emitted);
	// validate
	if (!WebAssembly.validate(packed)) throw new Error("packed module does not validate");
	const cat = writeCatalog(emitted);
	mkdirSync(CORPUS, { recursive: true });
	writeFileSync(join(CORPUS, "jq-aot.wasm"), packed);
	writeFileSync(join(CORPUS, "aot_catalog.bin"), cat.bin);
	const summary = {
		top: TOP,
		attempted: top.length,
		emitted: emitted.length,
		skipped,
		packed_bytes: packed.length,
		catalog_pages: cat.pages,
		mean_body: Math.round(bodies.reduce((s, b) => s + b.length, 0) / bodies.length),
		max_body: Math.max(...bodies.map((b) => b.length)),
		emit_bytes: emitted.reduce((s, b) => s + b.bytes, 0),
		chaining: true,
		partial: emitted.filter((b) => b.nops < b.ninsn).length,
		// coverage of catalog-page insns
		insns_emitted: emitted.reduce((s, b) => s + b.insns, 0),
		insns_attempted: top.reduce((s, b) => s + b.insns, 0),
		insns_catalog: catalog.blocks.reduce((s, b) => s + b.insns, 0),
	};
	writeFileSync(join(CORPUS, "emit-summary.json"), JSON.stringify(summary, null, 2) + "\n");
	console.log(JSON.stringify(summary, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
