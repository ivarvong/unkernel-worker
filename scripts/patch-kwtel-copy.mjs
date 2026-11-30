#!/usr/bin/env node
// Offline instrumenter for unkernel.wasm (local kotel / kwtel payload capture).
//
// workerd cannot compile wasm from bytes at runtime, so this rewrites the
// kernel bundle *before* `cf dev` compiles the static import.
//
// What it does (function indices and existing code stay at the same numbers):
//   1. Copies the body of raw_copy_from_user to a new function at the end.
//   2. Replaces raw_copy_from_user with a wrapper that calls the original,
//      then stashes (to, n, remaining) in exported globals and calls
//      wasm_tel_clock so the JS host can copy memory[to .. to+n-remaining]
//      (the kernel destination already holds the user bytes).
//   3. Appends four mutable globals and exports them:
//        kw_tel_cfu_to, kw_tel_cfu_n, kw_tel_cfu_ret, kw_tel_cfu_on
//
// kwtel itself does not record write/sendto payloads; this is the host-side
// addition that supplies them. The original bundle is left in
// src/unkernel.wasm.orig.

import { readFileSync, writeFileSync } from "node:fs";

const FUNC_NAME = "raw_copy_from_user";
const CLOCK_IMPORT = "wasm_tel_clock";
const TYPE_I64 = 0x7e, TYPE_I32 = 0x7f;
const OP_I32_CONST = 0x41, OP_I64_CONST = 0x42, OP_END = 0x0b;
const OP_LOCAL_GET = 0x20, OP_LOCAL_SET = 0x21, OP_CALL = 0x10, OP_DROP = 0x1a;
const OP_GLOBAL_SET = 0x24;

function uleb(b, p) {
	let v = 0n, s = 0n;
	for (;;) {
		const c = b[p++];
		v += BigInt(c & 0x7f) << s;
		if (!(c & 0x80)) return [Number(v), p];
		s += 7n;
		if (s > 63n) throw new Error("uleb overflow");
	}
}
function encodeUleb(v) {
	v = Number(v);
	if (v < 0) throw new Error("uleb of negative");
	const out = [];
	do {
		let b = v & 0x7f;
		v = Math.floor(v / 128);
		if (v) b |= 0x80;
		out.push(b);
	} while (v);
	return Uint8Array.from(out);
}
function encodeSleb(v) {
	// signed LEB128 for i64.const / i32.const
	v = BigInt(v);
	const out = [];
	for (;;) {
		let b = Number(v & 0x7fn);
		v >>= 7n;
		const sign = (b & 0x40) !== 0;
		if ((v === 0n && !sign) || (v === -1n && sign)) {
			out.push(b);
			break;
		}
		out.push(b | 0x80);
	}
	return Uint8Array.from(out);
}
function concat(...parts) {
	const arrs = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
	const n = arrs.reduce((s, a) => s + a.length, 0);
	const out = new Uint8Array(n);
	let i = 0;
	for (const a of arrs) { out.set(a, i); i += a.length; }
	return out;
}
function section(id, payload) {
	return concat([id], encodeUleb(payload.length), payload);
}
function readName(b, p) {
	let n;
	[n, p] = uleb(b, p);
	return [new TextDecoder().decode(b.subarray(p, p + n)), p + n];
}

function parseSections(data) {
	if (data[0] !== 0x00 || data[1] !== 0x61 || data[2] !== 0x73 || data[3] !== 0x6d) {
		throw new Error("not a wasm module");
	}
	const sections = [];
	let p = 8;
	while (p < data.length) {
		const id = data[p++];
		let size;
		[size, p] = uleb(data, p);
		const start = p, end = p + size;
		if (end > data.length) throw new Error(`truncated section ${id}`);
		let name = null;
		if (id === 0) {
			try {
				const [nm] = readName(data, start);
				name = nm;
			} catch { /* ignore */ }
		}
		sections.push({ id, name, payload: data.subarray(start, end) });
		p = end;
	}
	return sections;
}

function findFuncNameIndex(data, sections, want) {
	const name = sections.find((s) => s.id === 0 && s.name === "name");
	if (!name) throw new Error("no name section");
	// payload starts AFTER the custom section name
	let p = 0;
	const b = name.payload;
	let nlen;
	[nlen, p] = uleb(b, p);
	p += nlen; // skip "name"
	while (p < b.length) {
		const id = b[p++];
		let size;
		[size, p] = uleb(b, p);
		const end = p + size;
		if (id === 1) {
			let cnt;
			[cnt, p] = uleb(b, p);
			for (let i = 0; i < cnt && p < end; i++) {
				let idx, nl;
				[idx, p] = uleb(b, p);
				[nl, p] = uleb(b, p);
				const nm = new TextDecoder().decode(b.subarray(p, p + nl));
				p += nl;
				if (nm === want) return idx;
			}
		}
		p = end;
	}
	throw new Error(`function ${want} not in name section`);
}

function importFuncCount(payload) {
	let p = 0, n;
	[n, p] = uleb(payload, p);
	let funcs = 0;
	for (let i = 0; i < n; i++) {
		let ml, nl;
		[ml, p] = uleb(payload, p); p += ml;
		[nl, p] = uleb(payload, p);
		const name = new TextDecoder().decode(payload.subarray(p, p + nl)); p += nl;
		const kind = payload[p++];
		if (kind === 0) {
			let t; [t, p] = uleb(payload, p);
			if (name === CLOCK_IMPORT) /* remember later */;
			funcs++;
			void t;
		} else if (kind === 1) {
			p++; // et
			const flags = payload[p++];
			let mn; [mn, p] = uleb(payload, p); void mn;
			if (flags & 1) { let mx; [mx, p] = uleb(payload, p); void mx; }
		} else if (kind === 2) {
			const flags = payload[p++];
			let mn; [mn, p] = uleb(payload, p); void mn;
			if (flags & 1) { let mx; [mx, p] = uleb(payload, p); void mx; }
		} else if (kind === 3) {
			p += 2; // type, mut
		} else {
			throw new Error(`unknown import kind ${kind} at ${name}`);
		}
	}
	return funcs;
}

function importFuncIndexByName(payload, name) {
	let p = 0, n, fi = 0;
	[n, p] = uleb(payload, p);
	for (let i = 0; i < n; i++) {
		let ml, nl;
		[ml, p] = uleb(payload, p); p += ml;
		[nl, p] = uleb(payload, p);
		const nm = new TextDecoder().decode(payload.subarray(p, p + nl)); p += nl;
		const kind = payload[p++];
		if (kind === 0) {
			let t; [t, p] = uleb(payload, p); void t;
			if (nm === name) return fi;
			fi++;
		} else if (kind === 1) {
			p++; const flags = payload[p++];
			let mn; [mn, p] = uleb(payload, p); void mn;
			if (flags & 1) { let mx; [mx, p] = uleb(payload, p); void mx; }
		} else if (kind === 2) {
			const flags = payload[p++];
			let mn; [mn, p] = uleb(payload, p); void mn;
			if (flags & 1) { let mx; [mx, p] = uleb(payload, p); void mx; }
		} else if (kind === 3) {
			p += 2;
		} else throw new Error(`unknown import kind ${kind}`);
	}
	throw new Error(`import ${name} not found`);
}

function globalCount(payload) {
	const [n] = uleb(payload, 0);
	return n;
}

function appendGlobals(payload, added) {
	// added: array of {type, mut, zero}
	const [n, p0] = uleb(payload, 0);
	const rest = payload.subarray(p0);
	const inits = [];
	for (const g of added) {
		const c = g.type === TYPE_I64 ? OP_I64_CONST : OP_I32_CONST;
		inits.push(concat([g.type, g.mut ? 1 : 0, c, ...encodeSleb(0), OP_END]));
	}
	return concat(encodeUleb(n + added.length), rest, ...inits);
}

function appendExports(payload, added) {
	// added: {name, kind, index}[]
	const [n, p0] = uleb(payload, 0);
	const rest = payload.subarray(p0);
	const enc = new TextEncoder();
	const extras = added.map((e) => {
		const nb = enc.encode(e.name);
		return concat(encodeUleb(nb.length), nb, [e.kind], encodeUleb(e.index));
	});
	return concat(encodeUleb(n + added.length), rest, ...extras);
}

function appendFuncType(payload, typeIdx) {
	const [n, p0] = uleb(payload, 0);
	return concat(encodeUleb(n + 1), payload.subarray(p0), encodeUleb(typeIdx));
}

function splitCodeBodies(payload) {
	let p = 0, n;
	[n, p] = uleb(payload, p);
	const bodies = [];
	for (let i = 0; i < n; i++) {
		const start = p;
		let size;
		[size, p] = uleb(payload, p);
		const body = payload.subarray(p, p + size);
		p += size;
		bodies.push({ size, body, raw: payload.subarray(start, p) });
	}
	if (p !== payload.length) throw new Error(`code section leftover ${payload.length - p}`);
	return bodies;
}

function encodeBodies(bodies) {
	const parts = bodies.map((b) => concat(encodeUleb(b.body.length), b.body));
	return concat(encodeUleb(bodies.length), ...parts);
}

function typeIndexOfFunc(funcPayload, localIdx) {
	let p = 0, n;
	[n, p] = uleb(funcPayload, p);
	for (let i = 0; i < n; i++) {
		let t;
		[t, p] = uleb(funcPayload, p);
		if (i === localIdx) return t;
	}
	throw new Error("func local idx out of range");
}

function makeWrapper(origIdx, clockIdx, gTo, gN, gRet, gOn) {
	// locals: [0]=to, [1]=from, [2]=n, [3]=ret
	// (params are locals 0..2)
	const body = concat(
		[0x01, 0x01, TYPE_I64], // 1 local group: 1 x i64
		[OP_LOCAL_GET, 0, OP_LOCAL_GET, 1, OP_LOCAL_GET, 2],
		[OP_CALL], encodeUleb(origIdx),
		[OP_LOCAL_SET, 3],
		[OP_LOCAL_GET, 0, OP_GLOBAL_SET], encodeUleb(gTo),
		[OP_LOCAL_GET, 2, OP_GLOBAL_SET], encodeUleb(gN),
		[OP_LOCAL_GET, 3, OP_GLOBAL_SET], encodeUleb(gRet),
		[OP_I32_CONST, 1, OP_GLOBAL_SET], encodeUleb(gOn),
		[OP_CALL], encodeUleb(clockIdx),
		[OP_DROP],
		[OP_LOCAL_GET, 3, OP_END],
	);
	return body;
}

function patch(data) {
	const sections = parseSections(data);
	const importSec = sections.find((s) => s.id === 2);
	const funcSec = sections.find((s) => s.id === 3);
	const globalSec = sections.find((s) => s.id === 6);
	const exportSec = sections.find((s) => s.id === 7);
	const codeSec = sections.find((s) => s.id === 10);
	if (!importSec || !funcSec || !globalSec || !exportSec || !codeSec) {
		throw new Error("missing required sections");
	}

	const nImportFuncs = importFuncCount(importSec.payload);
	const clockIdx = importFuncIndexByName(importSec.payload, CLOCK_IMPORT);
	const rawIdx = findFuncNameIndex(data, sections, FUNC_NAME);
	const localIdx = rawIdx - nImportFuncs;
	if (localIdx < 0) throw new Error("raw_copy_from_user is an import; unexpected");

	const typeIdx = typeIndexOfFunc(funcSec.payload, localIdx);
	const bodies = splitCodeBodies(codeSec.payload);
	if (bodies.length !== (() => { const [n] = uleb(funcSec.payload, 0); return n; })()) {
		throw new Error("func/code count mismatch");
	}

	const origBody = bodies[localIdx].body;
	const origIdx = nImportFuncs + bodies.length; // new function at the end
	const gBase = globalCount(globalSec.payload);
	const gTo = gBase, gN = gBase + 1, gRet = gBase + 2, gOn = gBase + 3;

	bodies[localIdx] = { body: makeWrapper(origIdx, clockIdx, gTo, gN, gRet, gOn) };
	bodies.push({ body: origBody });

	funcSec.payload = appendFuncType(funcSec.payload, typeIdx);
	codeSec.payload = encodeBodies(bodies);
	globalSec.payload = appendGlobals(globalSec.payload, [
		{ type: TYPE_I64, mut: true },
		{ type: TYPE_I64, mut: true },
		{ type: TYPE_I64, mut: true },
		{ type: TYPE_I32, mut: true },
	]);
	exportSec.payload = appendExports(exportSec.payload, [
		{ name: "kw_tel_cfu_to", kind: 3, index: gTo },
		{ name: "kw_tel_cfu_n", kind: 3, index: gN },
		{ name: "kw_tel_cfu_ret", kind: 3, index: gRet },
		{ name: "kw_tel_cfu_on", kind: 3, index: gOn },
	]);

	const out = [data.subarray(0, 8)];
	for (const s of sections) out.push(section(s.id, s.payload));
	return {
		bytes: concat(...out),
		meta: { rawIdx, origIdx, clockIdx, nImportFuncs, typeIdx, gTo, gN, gRet, gOn, origBodySize: origBody.length },
	};
}

const src = process.argv[2] || "src/unkernel.wasm.orig";
const dst = process.argv[3] || "src/unkernel.wasm";
const input = readFileSync(src);
const { bytes, meta } = patch(input);
writeFileSync(dst, bytes);

// Validate: the engine must still accept the module (name/custom sections intact).
const mod = new WebAssembly.Module(bytes);
const ex = WebAssembly.Module.exports(mod);
const want = ["kw_tel_cfu_to", "kw_tel_cfu_n", "kw_tel_cfu_ret", "kw_tel_cfu_on", "kw_tel"];
for (const n of want) {
	if (!ex.some((e) => e.name === n)) throw new Error(`missing export ${n}`);
}
console.log(JSON.stringify({ src, dst, inBytes: input.length, outBytes: bytes.length, ...meta }, null, 2));
