// SPDX-License-Identifier: MIT
// Native functions: a guest git built with tools/nativefn/git.diff sends its hot buffer functions here over
// AF_VSOCK port 5555, and this listener runs the same C (git v2.54.1 diff-delta.c + sha1dc, zlib 1.3.2) as wasm
// (src/nativefn.wasm, built by tools/nativefn/build.sh; not in git), except inflate and crc32, which run on
// workerd's native node:zlib (same bytes by definition). See tools/nativefn/README.md.
//
// Off unless the NATIVE_FN var is "1" and the module was built (fetch-kernel.sh puts an empty placeholder module
// at src/nativefn.wasm so the Worker always bundles). Off = nothing listens: the guest's connect() is refused
// and git computes everything itself.
//
// Wire format (kw-native.h): guest -> host [u32 len][u32 op][len bytes], little endian. Ops with a reply get
// [i32 status][u32 a][u64 b][payload]; status -2 means "not done here", and the guest computes locally.
// A frame longer than MAX_FRAME is a protocol error: the connection is closed (the guest falls back for good).
import { crc32 as zcrc32, deflateSync, inflateSync } from "node:zlib";
import nativeModule from "./nativefn.wasm";
import type { KernelInstance } from "../unkernel/js/core/instance.ts";
import type { VsockConnection } from "../unkernel/js/core/vsock.ts";
import { vclock } from "../unkernel/js/core/wasi.ts";

export const NATIVEFN_PORT = 5555;
/** Largest frame body, bytes. Same as KW_MAX_FRAME in the guest: bigger buffers never leave the guest. */
const MAX_FRAME = 4 << 20;
/**
 * Source bytes one connection may keep for delta indexes (INDEX, INDEX_LAST), bytes. pack-objects' window
 * (10 objects by default) bounds it; the commander.js forced repack peaked at 4,951,302 B. Past the cap an
 * INDEX gets status -2 and the guest indexes that object itself. With MAX_FRAME this bounds one connection's
 * wasm memory to about 18 MiB initial + 16 MiB sources + a few frames (analyzed, not measured).
 */
const SRC_CAP = 16 << 20;
/**
 * Connections served at once per isolate. Each has its own wasm instance: 18,874,368 B initial, and the sum over
 * open instances reached 37,617,664 B with one, 81,330,176-102,432,768 B with three and 129,499,136 B with four open (memPeak,
 * forced repack of commander.js and mpl, measured 2026-12-01), so four alone exceed a 128 MB isolate. pack-objects
 * keeps its connection open while its delta threads run, so 3 serves pack.threads=2. Further connections are
 * closed at once and their threads run git's own code (kw_off in the guest).
 */
const MAX_OPEN = 3;
/** Delta source bytes all open connections of this isolate may keep together, bytes; past it INDEX gets -2. */
const SRC_CAP_ALL = 32 << 20;
/**
 * The guest clock step while a connection is open, ms. Every guest clock read moves the guest clock at least
 * vclock.minStepMs (index.ts sets 0.05) and the kernel yields to the host every 20 ms of guest clock; with many
 * short round trips that turned into ~2,000 extra yields per repack. vclock is per isolate: other kernels in
 * this isolate see the finer step while any connection is open.
 */
const OPEN_STEP_MS = 0.005;

const OP = { INDEX: 1, FREE: 2, INDEX_LAST: 3, DELTA: 4, WINDOW: 5, DEFLATE: 6, INFLATE: 7, SHA1: 8, CRC32: 9, ZSCAN: 10 } as const;
type OpName = keyof typeof OP;
const OP_NAME = new Map<number, OpName>(Object.entries(OP).map(([k, v]) => [v, k as OpName]));
const ERR = -2;

interface Exports {
	memory: WebAssembly.Memory;
	_initialize?: () => void;
	kw_malloc(n: number): number;
	kw_free(p: number): void;
	kw_index(buf: number, n: number): number;
	kw_index_memsize64(i: number): number;
	kw_free_index(i: number): void;
	kw_delta(i: number, t: number, n: number, max: number): number;
	kw_outsz(): number;
	kw_deflate(level: number, p: number, n: number): number;
	kw_zout(): number;
	kw_window(trg: number, n: number, cnt: number, cand: number, maxDepth: number, st: number): number;
	kw_wout(): number;
	kw_sha1(state: number, p: number, n: number): void;
	kw_sha1_init(state: number): void;
	kw_sha1_final(state: number, out: number): number;
	kw_inflate(p: number, n: number, size: number): number;
}
const REQUIRED: (keyof Exports)[] = ["memory", "kw_malloc", "kw_free", "kw_index", "kw_index_memsize64", "kw_free_index", "kw_delta", "kw_outsz", "kw_deflate", "kw_zout", "kw_window", "kw_wout", "kw_sha1", "kw_sha1_init", "kw_sha1_final", "kw_inflate"];

/** The built module is present (not fetch-kernel.sh's empty placeholder). */
export const nativeFnBuilt: boolean = (() => {
	const names = new Set(WebAssembly.Module.exports(nativeModule).map((e) => e.name));
	return REQUIRED.every((n) => names.has(n));
})();

/**
 * Per-isolate counters (index.ts reports the per-command difference). ms: performance.now() around the handler
 * (workerd advances it only at I/O, so indicative). srcPeak: the largest source cache of any connection in this
 * isolate so far, bytes; srcAllPeak: the largest sum of all open connections' sources, bytes; openPeak: most
 * connections served at once; memPeak: the largest sum of open connections' wasm memory, bytes (the three peaks
 * are per isolate, not per command). refused: connections closed at once because MAX_OPEN were open.
 */
export const nativeFnStats = {
	conns: 0, refused: 0, frames: 0, bytesIn: 0, bytesOut: 0, errors: 0, ms: 0, srcPeak: 0, srcAllPeak: 0, openPeak: 0, memPeak: 0,
	...Object.fromEntries(Object.keys(OP).map((k) => [k.toLowerCase(), 0])) as Record<Lowercase<OpName>, number>,
	/** Frame body bytes per op. */
	...Object.fromEntries(Object.keys(OP).map((k) => [`${k.toLowerCase()}Bytes`, 0])) as Record<`${Lowercase<OpName>}Bytes`, number>,
};
export type NativeFnStats = typeof nativeFnStats;
/** Stats that are isolate-wide peaks (not differenced per command). */
export const NATIVEFN_PEAKS: ReadonlySet<string> = new Set(["srcPeak", "srcAllPeak", "openPeak", "memPeak"]);

/**
 * Which leaf ops run on workerd's native code instead of the wasm module. inflate and crc32 are native by
 * default (exact by definition: one zlib stream has one inflation; crc32 is a function). deflate is native only
 * with NATIVE_DEFLATE=1: workerd's zlib is not zlib 1.3.2, so packs stay valid but are not byte-identical.
 */
interface Leaves { readonly deflate: "wasm" | "native" }
let leaves: Leaves = { deflate: "wasm" };

export function nativeFnEnabled(env: unknown): boolean {
	return (env as { NATIVE_FN?: string } | undefined)?.NATIVE_FN === "1" && nativeFnBuilt;
}

/** Listen on port 5555 of this kernel if the feature is on. Returns whether it listens. */
export function serveNativeFn(vm: KernelInstance, env: unknown): boolean {
	if (!nativeFnEnabled(env) || !vm.vsock) return false;
	leaves = { deflate: (env as { NATIVE_DEFLATE?: string }).NATIVE_DEFLATE === "1" ? "native" : "wasm" };
	vm.vsock.listen(NATIVEFN_PORT, (conn) => { void handle(conn).catch((e) => console.log(`[nativefn] ${String(e)}`)); });
	return true;
}

let open = 0, savedStep = 0;
function opened(): void { if (open++ === 0) { savedStep = vclock.minStepMs; vclock.minStepMs = Math.min(savedStep, OPEN_STEP_MS); } }
function closed(): void { if (--open === 0) vclock.minStepMs = savedStep; }

class HostError extends Error {}

/** Open sessions of this isolate and the sum of their sources (SRC_CAP_ALL). */
const sessions = new Set<Session>();
let srcAll = 0;
function notePeaks(): void {
	if (srcAll > nativeFnStats.srcAllPeak) nativeFnStats.srcAllPeak = srcAll;
	if (sessions.size > nativeFnStats.openPeak) nativeFnStats.openPeak = sessions.size;
	let m = 0;
	for (const x of sessions) m += x.x.memory.buffer.byteLength;
	if (m > nativeFnStats.memPeak) nativeFnStats.memPeak = m;
}
/** Whether n more source bytes fit this session's and the isolate's caps. */
function fits(s: Session, n: number): boolean { return s.src + n <= SRC_CAP && srcAll + n <= SRC_CAP_ALL; }

/** One connection: its own wasm instance, its delta indexes by guest handle. */
class Session {
	readonly x: Exports;
	readonly idx = new Map<number, { index: number; src: number; n: number }>();
	src = 0;
	tgt = 0;
	tgtLen = 0;
	constructor() {
		this.x = new WebAssembly.Instance(nativeModule, {}).exports as unknown as Exports;
		this.x._initialize?.();
	}
	mem(): Uint8Array { return new Uint8Array(this.x.memory.buffer); }
	dv(): DataView { return new DataView(this.x.memory.buffer); }
	/** Copy bytes into wasm memory; throws HostError when the module's malloc fails (memory cap). */
	put(b: Uint8Array): number {
		const p = this.x.kw_malloc(b.length || 1);
		if (!p) throw new HostError("wasm malloc failed");
		this.mem().set(b, p);
		return p;
	}
	take(p: number, n: number): Uint8Array { return this.mem().slice(p, p + n); }
	keep(h: number, index: number, src: number, n: number): void {
		this.drop(h);
		this.idx.set(h, { index, src, n });
		this.src += n;
		srcAll += n;
		if (this.src > nativeFnStats.srcPeak) nativeFnStats.srcPeak = this.src;
		notePeaks();
	}
	drop(h: number): void {
		const e = this.idx.get(h);
		if (!e) return;
		if (e.index) this.x.kw_free_index(e.index);
		this.x.kw_free(e.src);
		this.idx.delete(h);
		this.src -= e.n;
		srcAll -= e.n;
	}
	setTarget(b: Uint8Array): void {
		if (this.tgt) this.x.kw_free(this.tgt);
		this.tgt = 0;
		this.tgt = this.put(b);
		this.tgtLen = b.length;
	}
	close(): void {
		for (const h of Array.from(this.idx.keys())) this.drop(h); // drop() mutates idx
		if (this.tgt) this.x.kw_free(this.tgt);
	}
}

/** [i32 status][u32 a][u64 b][payload]; tailLen reserves that many bytes after the header when payload is null. */
function reply(status: number, a: number, b: number | bigint, payload: Uint8Array | null = null, tailLen = 0): Uint8Array {
	const out = new Uint8Array(16 + (payload ? payload.length : tailLen)), v = new DataView(out.buffer);
	v.setInt32(0, status, true);
	v.setUint32(4, a >>> 0, true);
	v.setBigUint64(8, BigInt(b), true);
	if (payload) out.set(payload, 16);
	return out;
}

/**
 * zlib output from workerd's native code, or null when the stream is bad or its size is not the promised one.
 * The output cap is MAX_FRAME + 1 bytes, not size + 1: workerd 2026-11-23's inflateSync throws "Memory limit
 * exceeded" on valid streams with maxOutputLength = size + 1 (169 of 2,920 ivarvong/mpl entries, all >= 41,032 B;
 * Node 24 accepts them all). The caller has already bounded size to MAX_FRAME.
 */
function nativeInflate(z: Uint8Array, size: number): Uint8Array | null {
	try {
		const o = inflateSync(z, { maxOutputLength: MAX_FRAME + 1 });
		return o.length === size ? o : null;
	} catch { return null; }
}

/** Run one frame. Returns the reply, or null for ops without one (FREE). */
function run(s: Session, op: number, body: Uint8Array): Uint8Array | null {
	const bd = new DataView(body.buffer, body.byteOffset, body.byteLength), x = s.x;
	switch (op) {
	case OP.INDEX: case OP.INDEX_LAST: {
		const h = bd.getUint32(0, true);
		let src: number, n: number;
		if (op === OP.INDEX) {
			n = body.length - 4;
			if (!fits(s, n)) { s.drop(h); return reply(ERR, 0, 0); }
			src = s.put(body.subarray(4));
		} else {
			// The host keeps the last WINDOW target's bytes as this source (no re-send).
			if (!s.tgt || !fits(s, s.tgtLen)) { s.drop(h); return reply(ERR, 0, 0); }
			src = s.tgt; n = s.tgtLen; s.tgt = 0; s.tgtLen = 0;
		}
		const index = x.kw_index(src, n);
		if (!index) { x.kw_free(src); s.drop(h); return reply(ERR, 0, 0); }
		s.keep(h, index, src, n);
		return reply(0, 0, x.kw_index_memsize64(index) >>> 0);
	}
	case OP.FREE: s.drop(bd.getUint32(0, true)); return null;
	case OP.DELTA: {
		const e = s.idx.get(bd.getUint32(0, true)), max = Number(bd.getBigUint64(8, true));
		if (!e) return reply(ERR, 0, 0);
		s.setTarget(body.subarray(16));
		const d = x.kw_delta(e.index, s.tgt, s.tgtLen, Math.min(max, 0xffffffff));
		if (!d) return reply(0, 0, 0);
		const dn = x.kw_outsz(), out = reply(0, 0, dn, new Uint8Array(x.memory.buffer, d, dn));
		x.kw_free(d);
		return out;
	}
	case OP.WINDOW: {
		// [u32 max_depth][u32 n][u32 has_delta][u32 trg_depth][u64 delta_size][u32 zon][i32 level][u64 cache_size]
		// [u64 cache_max][u64 small_max] (56 B), n x [u32 handle][u32 depth][u64 size], then the target.
		const H = 56, maxDepth = bd.getUint32(0, true), cnt = bd.getUint32(4, true), at = H + 16 * cnt;
		if (cnt > 64 || at > body.length) throw new Error(`WINDOW: bad candidate count ${cnt}`);
		const zon = bd.getUint32(24, true), level = bd.getInt32(28, true);
		const cacheSize = bd.getBigUint64(32, true), cacheMax = bd.getBigUint64(40, true), smallMax = bd.getBigUint64(48, true);
		const ents = Array.from({ length: cnt }, (_, i) => s.idx.get(bd.getUint32(H + 16 * i, true)));
		if (ents.some((e) => !e)) return reply(ERR, 0, 0);
		s.setTarget(body.subarray(at));
		const cand = x.kw_malloc(16 * cnt + 16);
		if (!cand) throw new HostError("wasm malloc failed");
		const st = cand + 16 * cnt;
		let mv = s.dv();
		ents.forEach((e, i) => {
			mv.setUint32(cand + 16 * i, e!.index, true);
			mv.setUint32(cand + 16 * i + 4, bd.getUint32(H + 4 + 16 * i, true), true);
			mv.setBigUint64(cand + 16 * i + 8, bd.getBigUint64(H + 8 + 16 * i, true), true);
		});
		mv.setUint32(st, bd.getUint32(8, true), true);
		mv.setUint32(st + 4, bd.getUint32(12, true), true);
		mv.setBigUint64(st + 8, bd.getBigUint64(16, true), true);
		const best = x.kw_window(s.tgt, s.tgtLen, cnt, cand, maxDepth, st);
		mv = s.dv();
		let dn = best >= 0 ? x.kw_outsz() : 0, d = best >= 0 ? x.kw_wout() : 0;
		const srcSize = best >= 0 ? mv.getBigUint64(cand + 16 * best + 8, true) : 0n;
		const dsize = BigInt(dn), trgSize = BigInt(s.tgtLen);
		// delta_cacheable() (builtin/pack-objects.c), then find_deltas' do_compress of a cached delta.
		const cacheable = best >= 0 && !(cacheMax && cacheSize + dsize > cacheMax) &&
			(dsize < smallMax || (srcSize >> 20n) + (trgSize >> 21n) > (dsize >> 10n));
		let z = 0;
		let zd: Uint8Array | null = null;
		if (cacheable && zon && d && leaves.deflate === "native") { zd = deflateSync(new Uint8Array(x.memory.buffer, d, dn), { level }); z = 1; }
		else if (cacheable && zon && d) {
			const zp = x.kw_deflate(level, d, dn);
			if (zp) { x.kw_free(d); d = zp; dn = x.kw_zout(); z = 1; mv = s.dv(); }
		}
		const depth = mv.getUint32(st + 4, true), dsz = mv.getBigUint64(st + 8, true);
		x.kw_free(cand);
		if (best < 0) return reply(-1, 0, 0);
		const payload = zd ?? new Uint8Array(x.memory.buffer, d, dn);
		const out = reply(best, depth, dsz, null, 16 + payload.length), ov = new DataView(out.buffer, 16, 16);
		ov.setBigUint64(0, BigInt(payload.length), true);
		ov.setUint32(8, cacheable ? 1 : 0, true);
		ov.setUint32(12, z, true);
		out.set(payload, 32);
		x.kw_free(d);
		return out;
	}
	case OP.DEFLATE: {
		if (leaves.deflate === "native") {
			const zd = deflateSync(body.subarray(8), { level: bd.getInt32(0, true) });
			return reply(0, 0, zd.length, zd);
		}
		const level = bd.getInt32(0, true), p = s.put(body.subarray(8));
		const z = x.kw_deflate(level, p, body.length - 8);
		x.kw_free(p);
		if (!z) return reply(ERR, 0, 0);
		const zn = x.kw_zout(), out = reply(0, 0, zn, new Uint8Array(x.memory.buffer, z, zn));
		x.kw_free(z);
		return out;
	}
	case OP.INFLATE: {
		const size = Number(bd.getBigUint64(0, true));
		if (size > MAX_FRAME) return reply(ERR, 0, 0);
		const o = nativeInflate(body.subarray(8), size);
		return o ? reply(0, 0, size, o) : reply(ERR, 0, 0);
	}
	case OP.SHA1: {
		const p = s.put(body); // [112-byte state][data]: updated in place
		x.kw_sha1(p, p + 112, body.length - 112);
		const out = reply(0, 0, 0, new Uint8Array(x.memory.buffer, p, 112));
		x.kw_free(p);
		return out;
	}
	case OP.CRC32: {
		return reply(0, zcrc32(body.subarray(8), bd.getUint32(0, true)) >>> 0, 0);
	}
	case OP.ZSCAN: return zscan(s, bd, body);
	default: throw new Error(`unknown op ${op}`);
	}
}

const TYPE_NAME: Readonly<Record<number, string>> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" };
const enc = new TextEncoder();

/**
 * index-pack's first pass for one entry (kw_zscan in the guest): [u64 size][u32 type][u32 crc][zdata]. zlib 1.3.2
 * (wasm, which reports the bytes consumed) inflates until the stream ends; status -1 = the stream does not end
 * inside zdata or is bad (the guest inflates itself and reports it). Reply [0][consumed][crc32(crc, consumed
 * bytes)][20 B SHA-1 of "<type> <size>\0" + data, zero for deltas][data for types 1-4]. A SHA-1 collision is ERR.
 */
function zscan(s: Session, bd: DataView, body: Uint8Array): Uint8Array {
	const size = Number(bd.getBigUint64(0, true)), type = bd.getUint32(8, true), crcIn = bd.getUint32(12, true);
	if (size > MAX_FRAME) return reply(ERR, 0, 0);
	const x = s.x, z = body.subarray(16), p = s.put(z);
	const o = x.kw_inflate(p, z.length, size);
	x.kw_free(p);
	if (!o) return reply(-1, 0, 0);
	const used = x.kw_zout(), crc = zcrc32(z.subarray(0, used), crcIn) >>> 0, name = TYPE_NAME[type];
	if (!name) { x.kw_free(o); return reply(0, used, crc, null, 20); }
	const hdr = enc.encode(`${name} ${size}\0`), st = x.kw_malloc(112 + 20 + hdr.length);
	if (!st) { x.kw_free(o); throw new HostError("wasm malloc failed"); }
	s.mem().set(hdr, st + 132);
	x.kw_sha1_init(st);
	x.kw_sha1(st, st + 132, hdr.length);
	x.kw_sha1(st, o, size);
	const coll = x.kw_sha1_final(st, st + 112);
	const out = coll ? reply(ERR, 0, 0) : reply(0, used, crc, null, 20 + size);
	if (!coll) { out.set(s.mem().subarray(st + 112, st + 132), 16); out.set(s.mem().subarray(o, o + size), 36); }
	x.kw_free(st);
	x.kw_free(o);
	return out;
}

async function handle(conn: VsockConnection): Promise<void> {
	nativeFnStats.conns++;
	if (sessions.size >= MAX_OPEN) {
		nativeFnStats.refused++;
		void conn.readable.cancel().catch(() => {});
		try { await conn.writable.getWriter().close(); } catch { /* the guest closed first */ }
		return;
	}
	opened();
	const s = new Session();
	sessions.add(s);
	notePeaks();
	const reader = conn.readable.getReader(), writer = conn.writable.getWriter();
	let buf = new Uint8Array(1 << 16), have = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (have + value.length > buf.length) {
				const nb = new Uint8Array(Math.max(buf.length * 2, have + value.length));
				nb.set(buf.subarray(0, have));
				buf = nb;
			}
			buf.set(value, have);
			have += value.length;
			let off = 0;
			while (have - off >= 8) {
				const hv = new DataView(buf.buffer, buf.byteOffset + off, 8);
				const len = hv.getUint32(0, true), op = hv.getUint32(4, true);
				if (len > MAX_FRAME + 4096) throw new Error(`frame of ${len} B > ${MAX_FRAME} B`);
				if (have - off < 8 + len) break;
				const body = buf.subarray(off + 8, off + 8 + len), t0 = performance.now();
				const name = OP_NAME.get(op);
				let out: Uint8Array | null;
				try { out = run(s, op, body); }
				catch (e) {
					if (!(e instanceof HostError) || op === OP.FREE) throw e;
					nativeFnStats.errors++;
					out = reply(ERR, 0, 0);
				}
				if (out) { nativeFnStats.bytesOut += out.length; void writer.write(out); }
				nativeFnStats.frames++;
				nativeFnStats.bytesIn += 8 + len;
				nativeFnStats.ms += performance.now() - t0;
				if (name) { const k = name.toLowerCase() as Lowercase<OpName>; nativeFnStats[k]++; nativeFnStats[`${k}Bytes`] += len; }
				off += 8 + len;
			}
			if (off) { buf.copyWithin(0, off, have); have -= off; }
		}
	} finally {
		s.close();
		sessions.delete(s);
		closed();
		try { await writer.close(); } catch { /* the guest closed first */ }
	}
}
