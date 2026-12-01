// SPDX-License-Identifier: MIT
// wasm exec: a guest process (tools/wasmexec/kwrun.c, or `./prog.wasm` through binfmt_misc) sends a WASI preview1
// module over AF_VSOCK port 5556; the host runs it as V8-compiled code in a Worker Loader isolate, loaded at run time
// (the module is the received bytes; the id is their sha256, so a second run reuses the compiled isolate), and the
// module's file/process syscalls go back over the same connection to kwrun, which executes them as real Linux
// syscalls in the guest. The WASI imports that need the guest are JSPI (WebAssembly.Suspending) imports, so the
// program stays synchronous. Clocks, random, args and environ are served on the host; stdout/stderr writes are
// buffered (64 KiB) and sent in one WRITEV; small read-only files arrive whole with their open reply.
//
// Off by default: on only when the env has a LOADER binding (Worker Loader) and WASM_EXEC is "1".
import type { KernelInstance } from "../unkernel/js/core/instance.ts";
import type { VsockConnection } from "../unkernel/js/core/vsock.ts";
import { reserve, type Reservation } from "./isolate.ts";

export const WASMEXEC_PORT = 5556;
/** Largest module, bytes (also the largest frame). */
const MAX_WASM = 64 << 20;
/** Largest other frame, bytes (a syscall reply; small read-only files arrive whole with their open reply). */
const MAX_FRAME = MAX_WASM + (1 << 20);

interface Loader { get(id: string, cb: () => unknown): { getEntrypoint(): { run(a: unknown): Promise<RunResult> } } }
interface RunResult { code: number; trap: string | null; calls: number; frames: number; memBytes: number; ms: { total: number; sys: number } }

/** Per-isolate counters; index.ts may report the per-command difference. */
export const wasmExecStats = { conns: 0, frames: 0, bytesIn: 0, bytesOut: 0, loads: 0, loadMs: 0, refused: 0, lastRefusal: "", runs: [] as unknown[] };

export function serveWasmExec(vm: KernelInstance, env: unknown): boolean {
	const e = env as { LOADER?: Loader; WASM_EXEC?: string } | undefined;
	if (!e?.LOADER || e.WASM_EXEC !== "1" || !vm.vsock) return false;
	const loader = e.LOADER;
	vm.vsock.listen(WASMEXEC_PORT, (conn) => { void handle(conn, loader).catch((x) => console.log(`[wasmexec] ${String(x)}`)); });
	return true;
}

/** Frames from a vsock byte stream: [u32 len][len bytes]. */
class Frames {
	#r: ReadableStreamDefaultReader<Uint8Array>;
	#buf = new Uint8Array(1 << 16);
	#have = 0;
	#off = 0;
	constructor(r: ReadableStream<Uint8Array>) { this.#r = r.getReader(); }
	/** Until `n` bytes are buffered (n small); false at end of stream. */
	async #need(n: number): Promise<boolean> {
		while (this.#have - this.#off < n) {
			const { value, done } = await this.#r.read();
			if (done) return false;
			this.#push(value);
		}
		return true;
	}
	#push(value: Uint8Array): void {
		if (this.#off) { this.#buf.copyWithin(0, this.#off, this.#have); this.#have -= this.#off; this.#off = 0; }
		if (this.#have + value.length > this.#buf.length) { const nb = new Uint8Array(this.#have + value.length + (1 << 16)); nb.set(this.#buf.subarray(0, this.#have)); this.#buf = nb; }
		this.#buf.set(value, this.#have);
		this.#have += value.length;
	}
	#take(n: number): Uint8Array { const f = this.#buf.slice(this.#off, this.#off + n); this.#off += n; return f; }
	/** Fill `dst` exactly: the buffered bytes first, then straight from the stream (no intermediate copy of a big frame). */
	async #into(dst: Uint8Array): Promise<boolean> {
		let o = Math.min(dst.length, this.#have - this.#off);
		dst.set(this.#buf.subarray(this.#off, this.#off + o)); this.#off += o;
		while (o < dst.length) {
			const { value, done } = await this.#r.read();
			if (done) return false;
			const k = Math.min(value.length, dst.length - o);
			dst.set(value.subarray(0, k), o); o += k;
			if (k < value.length) this.#push(value.subarray(k));
		}
		return true;
	}
	async next(): Promise<Uint8Array | null> {
		if (!(await this.#need(4))) return null;
		const len = new DataView(this.#buf.buffer, this.#off, 4).getUint32(0, true);
		if (len > MAX_FRAME) throw new Error(`frame of ${len} B (over ${MAX_FRAME})`);
		this.#off += 4;
		if (len <= 1 << 16) return (await this.#need(len)) ? this.#take(len) : null;
		// Exact size, read in place (the buffer used to double, and the frame was then copied out of it).
		const f = new Uint8Array(len);
		return (await this.#into(f)) ? f : null;
	}
	/**
	 * The HELLO frame: [u32 len][u32 0][u32 argc][u32 envc][u32 wlen][strings][module]. The module is read into one
	 * buffer of its exact size, reserved from the isolate's transient budget first (isolate.ts reserve): a module
	 * that cannot fit is refused, never allocated.
	 */
	async hello(): Promise<{ argc: number; envc: number; strs: Uint8Array; wasm: Uint8Array; res: Reservation & { kind: "granted" } } | { refused: string } | null> {
		if (!(await this.#need(20))) return null;
		const v = new DataView(this.#buf.buffer, this.#off, 20);
		const len = v.getUint32(0, true), op = v.getUint32(4, true), argc = v.getUint32(8, true), envc = v.getUint32(12, true), wlen = v.getUint32(16, true);
		if (op !== 0) throw new Error("expected HELLO");
		if (wlen > MAX_WASM || len < 16 + wlen || len - 16 - wlen > 1 << 20) throw new Error(`HELLO of ${len} B, module ${wlen} B`);
		this.#off += 20;
		if (!(await this.#need(len - 16 - wlen))) return null;
		const strs = this.#take(len - 16 - wlen);
		const res = await reserve("wasm module", wlen);
		if (res.kind === "refused") return { refused: res.reason };
		const wasm = new Uint8Array(wlen);
		if (!(await this.#into(wasm))) { res.release(); return null; }
		return { argc, envc, strs, wasm, res };
	}
}

async function sha256hex(b: Uint8Array): Promise<string> {
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
	return Array.from(h.subarray(0, 16), (x) => x.toString(16).padStart(2, "0")).join("");
}

async function handle(conn: VsockConnection, loader: Loader): Promise<void> {
	wasmExecStats.conns++;
	const frames = new Frames(conn.readable), writer = conn.writable.getWriter();
	let held: Reservation | undefined;
	try {
		const hello = await frames.hello();
		if (!hello) return;
		if ("refused" in hello) {
			// The guest's kwrun sees the connection close before EXIT and fails; the reason is in the log and the stats.
			wasmExecStats.refused++;
			wasmExecStats.lastRefusal = hello.refused;
			console.log(`[wasmexec] refused: ${hello.refused}`);
			// Reset, not close: the guest is still sending the module (it would block on credit forever); RST fails its write.
			conn.reset();
			return;
		}
		held = hello.res;
		const { argc, envc, strs, wasm } = hello, wlen = wasm.length;
		wasmExecStats.bytesIn += 20 + strs.length + wlen;
		const all = new TextDecoder().decode(strs).split("\0");
		const argv = all.slice(0, argc), environ = all.slice(argc, argc + envc);
		const t0 = performance.now();
		const id = "wx-" + await sha256hex(wasm) + "-" + SHIM.length.toString(36);
		const entry = loader.get(id, () => {
			wasmExecStats.loads++;
			return { compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules: { "main.js": SHIM, "prog.wasm": { wasm: wasm.buffer } }, globalOutbound: null };
		}).getEntrypoint();
		// One request at a time: the shim awaits each reply before it sends the next request.
		const sys = async (frame: Uint8Array): Promise<Uint8Array> => {
			wasmExecStats.frames++;
			wasmExecStats.bytesOut += frame.length;
			const t = performance.now();
			await writer.write(frame);
			const r = await frames.next();
			vsMs += performance.now() - t;
			if (!r) throw new Error("guest closed");
			wasmExecStats.bytesIn += r.length;
			runIn += r.length; runOut += frame.length;
			return r;
		};
		let vsMs = 0, runIn = 0, runOut = 0;
		const res = await entry.run({ argv, environ, sys });
		wasmExecStats.loadMs += performance.now() - t0 - res.ms.total;
		wasmExecStats.runs.push({ argv0: argv[0], bytes: wlen, ...res, vsockMs: Math.round(vsMs), hostMs: Math.round(performance.now() - t0), runBytesIn: runIn, runBytesOut: runOut });
		if (wasmExecStats.runs.length > 20) wasmExecStats.runs.shift();
		const ex = new Uint8Array(12), ev = new DataView(ex.buffer);
		ev.setUint32(0, 8, true); ev.setUint32(4, 1, true); ev.setUint32(8, res.code, true);
		await writer.write(ex);
	} finally {
		if (held?.kind === "granted") held.release();
		try { await writer.close(); } catch { /* the guest exited first */ }
	}
}

// The loaded isolate's main module: a WASI preview1 shim over the sys() relay. Plain JS (a Loader module source).
const SHIM = String.raw`import { WorkerEntrypoint } from "cloudflare:workers";
import mod from "./prog.wasm";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
const OP = { EXIT: 1, WRITEV: 2, READ: 3, PREAD: 4, PWRITE: 5, OPENAT: 6, CLOSE: 7, SEEK: 8, FSTAT: 9, FSTATAT: 10, GETDENTS: 11, MKDIRAT: 12, UNLINKAT: 13, RENAMEAT: 14, GETFL: 15, READLINKAT: 16, FTRUNCATE: 17, FSYNC: 18, BATCH: 19 };
// Linux errno -> WASI errno
const EMAP = { 1: 63, 2: 44, 5: 29, 9: 8, 11: 6, 12: 48, 13: 2, 16: 10, 17: 20, 18: 75, 20: 54, 21: 31, 22: 28, 24: 33, 25: 59, 27: 22, 28: 51, 29: 70, 30: 69, 31: 34, 32: 64, 36: 37, 38: 52, 39: 55, 40: 32, 95: 58, 110: 73 };
const werr = (r) => EMAP[-r] ?? 29;
const ftype = (mode) => { switch (mode & 0o170000) { case 0o060000: return 1; case 0o020000: return 2; case 0o040000: return 3; case 0o100000: return 4; case 0o140000: return 6; case 0o120000: return 7; case 0o010000: return 0; default: return 0; } };
class Exit { constructor(c) { this.code = c; } }
const enc = new TextEncoder(), dec = new TextDecoder();

function wasi(st) {
	const { sys } = st;
	let mem;
	const u8 = () => new Uint8Array(mem.buffer), dv = () => new DataView(mem.buffer);
	const str = (p, n) => dec.decode(u8().subarray(p, p + n));
	// request: header [u32 len][u32 op] + fixed u32/u64 fields + optional tail bytes
	const req = (op, fields, tail) => {
		const tl = tail ? tail.length : 0, fl = fields.reduce((a, f) => a + (typeof f === "bigint" ? 8 : 4), 0);
		const b = new Uint8Array(8 + fl + tl), v = new DataView(b.buffer);
		v.setUint32(0, 4 + fl + tl, true); v.setUint32(4, op, true);
		let o = 8; for (const f of fields) { if (typeof f === "bigint") { v.setBigUint64(o, f, true); o += 8; } else { v.setUint32(o, f >>> 0, true); o += 4; } }
		if (tail) b.set(tail, o);
		return b;
	};
	const cstr = (s) => { const e = enc.encode(s), b = new Uint8Array(e.length + 1); b.set(e); return b; };
	async function call(op, fields, tail) {
		await flushOut();
		return callRaw(op, fields, tail);
	}
	// Sequential read-ahead (env KWRA=1): after a full READ of a regular read-only file, the next READ of the same
	// size is sent at once, so the guest reads while the program computes. ra = { fd, p: pending reply | null,
	// left: bytes received but not yet given to the program }. Any other request first settles ra: it waits for the
	// pending reply and seeks the fd back over every byte the program has not consumed, so file positions are exact.
	const RA = st.environ.includes("KWRA=1");
	const raFiles = new Set();
	let ra = null;
	async function settleRa() {
		const a = ra; ra = null;
		let back = a.left ? a.left.length : 0;
		if (a.p) { const r = await a.p; if (r.ret > 0) back += r.data.length; }
		if (back) await callRaw(OP.SEEK, [a.fd, 1, BigInt(-back)]);
	}
	async function callRaw(op, fields, tail, bg) {
		if (ra && !bg) await settleRa();
		const t = performance.now();
		const r = await sys(req(op, fields, tail));
		st.calls++; if (!bg) st.sysMs += performance.now() - t;
		const v = new DataView(r.buffer, r.byteOffset, r.byteLength);
		return { ret: v.getInt32(0, true), data: r.subarray(4) };
	}
	// stdout/stderr buffer: ordered (fd, bytes) chunks
	let out = [], outN = 0;
	async function flushOut() {
		if (!outN) return 0;
		const b = new Uint8Array(outN + 8 * out.length), v = new DataView(b.buffer); let o = 0;
		for (const [fd, d] of out) { v.setUint32(o, fd, true); v.setUint32(o + 4, d.length, true); b.set(d, o + 8); o += 8 + d.length; }
		out = []; outN = 0;
		const r = await callRaw(OP.WRITEV, [], b);
		return r.ret;
	}
	// small read-only files the guest sent whole on open: fd -> { data, pos }
	const whole = new Map();
	const dirs = new Map(); // fd -> entries [{ino,type,name}]
	const stat64 = (d, p, s) => { // s = 64-byte stat payload -> WASI filestat at p
		const sv = new DataView(s.buffer, s.byteOffset, 64);
		d.setBigUint64(p, sv.getBigUint64(0, true), true); d.setBigUint64(p + 8, sv.getBigUint64(8, true), true);
		d.setUint8(p + 16, ftype(Number(sv.getBigUint64(16, true)))); for (let i = 17; i < 24; i++) d.setUint8(p + i, 0);
		d.setBigUint64(p + 24, sv.getBigUint64(24, true), true); d.setBigUint64(p + 32, sv.getBigUint64(32, true), true);
		d.setBigUint64(p + 40, sv.getBigUint64(40, true), true); d.setBigUint64(p + 48, sv.getBigUint64(48, true), true); d.setBigUint64(p + 56, sv.getBigUint64(56, true), true);
	};
	const iovs = (p, n) => { const d = dv(), a = []; for (let i = 0; i < n; i++) a.push([d.getUint32(p + 8 * i, true), d.getUint32(p + 8 * i + 4, true)]); return a; };
	const gather = (p, n) => { const a = iovs(p, n), t = a.reduce((s, x) => s + x[1], 0), b = new Uint8Array(t), m = u8(); let o = 0; for (const [q, l] of a) { b.set(m.subarray(q, q + l), o); o += l; } return b; };
	const scatter = (p, n, data) => { const a = iovs(p, n), m = u8(); let o = 0; for (const [q, l] of a) { const k = Math.min(l, data.length - o); if (k <= 0) break; m.set(data.subarray(o, o + k), q); o += k; } return o; };
	const iovLen = (p, n) => iovs(p, n).reduce((s, x) => s + x[1], 0);
	// fd 4 is kwrun's cwd, named by its absolute path (PWD) so wasi-libc's longest-prefix match sends absolute paths
	// under it to fd 4 and everything else to "/"; "." as a name made old wasi-libc resolve absolute paths against it.
	const pwd = (st.environ.find((e) => e.startsWith("PWD=")) ?? "PWD=.").slice(4);
	const preopen = { 3: "/", 4: st.environ.includes("KWDOT=1") ? "." : pwd };
	async function readAhead(fd, ip, n, want, nr) {
		if (ra && ra.fd !== fd) await settleRa();
		if (!ra) { await flushOut(); ra = { fd, p: null, left: null }; ra.p = callRaw(OP.READ, [fd, want], null, true); }
		let data = ra.left;
		if (!data) {
			const t = performance.now(); const r = await ra.p; st.sysMs += performance.now() - t; st.raWaits++;
			if (r.ret <= 0) { ra = null; if (r.ret < 0) return werr(r.ret); dv().setUint32(nr, 0, true); return 0; }
			data = r.data;
		}
		const k = scatter(ip, n, data);
		ra.left = k < data.length ? data.subarray(k) : null;
		ra.p = ra.left ? null : (data.length >= want ? callRaw(OP.READ, [fd, want], null, true) : null);
		if (!ra.p && !ra.left) ra = null;
		dv().setUint32(nr, k, true); return 0;
	}
	// Block cache for preads of regular files opened read-only (env KWRC=<block KiB>x<blocks>, e.g. 256x32; off by
	// default): a miss fetches one aligned block, LRU over all fds, dropped on close. Unsafe if another process writes
	// the file while it is open here (the cache would serve stale bytes); git packs and idx files are immutable.
	const rcEnv = (st.environ.find((e) => e.startsWith("KWRC=")) ?? "").slice(5).split("x").map(Number);
	const RCB = rcEnv[0] > 0 ? rcEnv[0] << 10 : 0, RCN = rcEnv[1] > 0 ? rcEnv[1] : 16;
	const rcFiles = new Set(), rc = new Map(); // key "fd:block" -> Uint8Array (short at EOF), Map order = LRU
	async function rcBlock(fd, b) {
		const k = fd + ":" + b, hit = rc.get(k);
		if (hit) { rc.delete(k); rc.set(k, hit); st.rcHits++; return hit; }
		const r = await call(OP.PREAD, [fd, RCB, BigInt(b) * BigInt(RCB)]);
		if (r.ret < 0) return r.ret;
		const d = r.data.slice(); st.rcMiss++;
		rc.set(k, d); if (rc.size > RCN) rc.delete(rc.keys().next().value);
		return d;
	}
	async function cachedPread(fd, ip, n, off, nr) {
		let want = iovLen(ip, n); const parts = []; let got = 0;
		while (want > 0) {
			const b = Math.floor(off / RCB), d = await rcBlock(fd, b);
			if (typeof d === "number") return werr(d);
			const s0 = off - b * RCB; if (s0 >= d.length) break;
			const k = Math.min(want, d.length - s0); parts.push(d.subarray(s0, s0 + k)); got += k; off += k; want -= k;
			if (d.length < RCB) break;
		}
		const all = parts.length === 1 ? parts[0] : (() => { const a = new Uint8Array(got); let o = 0; for (const x of parts) { a.set(x, o); o += x.length; } return a; })();
		dv().setUint32(nr, scatter(ip, n, all), true); return 0;
	}
	const rcDrop = (fd) => { if (!rcFiles.delete(fd)) return; for (const k of [...rc.keys()]) if (k.startsWith(fd + ":")) rc.delete(k); };
	const S = (f) => { f.isAsync = true; return f; }; // wrapped in WebAssembly.Suspending by run()
	const imp = {
		args_sizes_get(c, s) { const d = dv(); d.setUint32(c, st.argv.length, true); d.setUint32(s, st.argv.reduce((a, x) => a + enc.encode(x).length + 1, 0), true); return 0; },
		args_get(pv, pb) { const d = dv(), m = u8(); for (const a of st.argv) { d.setUint32(pv, pb, true); pv += 4; const e = enc.encode(a); m.set(e, pb); m[pb + e.length] = 0; pb += e.length + 1; } return 0; },
		environ_sizes_get(c, s) { const d = dv(); d.setUint32(c, st.environ.length, true); d.setUint32(s, st.environ.reduce((a, x) => a + enc.encode(x).length + 1, 0), true); return 0; },
		environ_get(pv, pb) { const d = dv(), m = u8(); for (const a of st.environ) { d.setUint32(pv, pb, true); pv += 4; const e = enc.encode(a); m.set(e, pb); m[pb + e.length] = 0; pb += e.length + 1; } return 0; },
		clock_res_get(id, p) { dv().setBigUint64(p, 1000n, true); return 0; },
		clock_time_get(id, prec, p) { const ns = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round((performance.now() + st.mono) * 1e6)); dv().setBigUint64(p, ns, true); return 0; },
		random_get(p, n) { for (let o = 0; o < n; o += 65536) crypto.getRandomValues(u8().subarray(p + o, p + Math.min(n, o + 65536))); return 0; },
		sched_yield() { return 0; },
		proc_exit(c) { throw new Exit(c); },
		fd_prestat_get(fd, p) { const n = preopen[fd]; if (n === undefined) return 8; const d = dv(); d.setUint32(p, 0, true); d.setUint32(p + 4, enc.encode(n).length, true); return 0; },
		fd_prestat_dir_name(fd, p, n) { const s = preopen[fd]; if (s === undefined) return 8; u8().set(enc.encode(s).subarray(0, n), p); return 0; },
		fd_write: S(async (fd, ip, n, nw) => {
			const b = gather(ip, n);
			if (fd === 1 || fd === 2) { out.push([fd, b]); outN += b.length; if (outN >= 65536) { const r = await flushOut(); if (r < 0) return werr(r); } dv().setUint32(nw, b.length, true); return 0; }
			await flushOut();
			const hb = new Uint8Array(8 + b.length), hv = new DataView(hb.buffer); hv.setUint32(0, fd, true); hv.setUint32(4, b.length, true); hb.set(b, 8);
			const r = await callRaw(OP.WRITEV, [], hb); if (r.ret < 0) return werr(r.ret);
			dv().setUint32(nw, b.length, true); return 0;
		}),
		fd_pwrite: S(async (fd, ip, n, off, nw) => { const b = gather(ip, n); const r = await call(OP.PWRITE, [fd, 0, off], b); if (r.ret < 0) return werr(r.ret); dv().setUint32(nw, r.ret, true); return 0; }),
		fd_read: S(async (fd, ip, n, nr) => {
			const w = whole.get(fd), want = iovLen(ip, n);
			if (w) { const k = scatter(ip, n, w.data.subarray(w.pos)); w.pos += k; dv().setUint32(nr, k, true); return 0; }
			if (RA && raFiles.has(fd) && want >= 65536) return readAhead(fd, ip, n, Math.min(want, 4 << 20), nr);
			const r = await call(OP.READ, [fd, Math.max(Math.min(want, 4 << 20), 0)]);
			if (r.ret < 0) return werr(r.ret);
			dv().setUint32(nr, scatter(ip, n, r.data), true); return 0;
		}),
		fd_pread: S(async (fd, ip, n, off, nr) => {
			const w = whole.get(fd);
			if (w) { dv().setUint32(nr, scatter(ip, n, w.data.subarray(Number(off))), true); return 0; }
			if (rcFiles.has(fd)) return cachedPread(fd, ip, n, Number(off), nr);
			const r = await call(OP.PREAD, [fd, Math.min(iovLen(ip, n), 4 << 20), off]);
			if (r.ret < 0) return werr(r.ret);
			dv().setUint32(nr, scatter(ip, n, r.data), true); return 0;
		}),
		fd_seek: S(async (fd, off, wh, p) => {
			const w = whole.get(fd);
			if (w) { const base = wh === 0 ? 0 : wh === 1 ? w.pos : w.data.length; const np = base + Number(off); if (np < 0) return 28; w.pos = np; dv().setBigUint64(p, BigInt(np), true); return 0; }
			const r = await call(OP.SEEK, [fd, wh, off]); // wasi whence 0 SET 1 CUR 2 END == linux
			if (r.ret < 0) return werr(r.ret);
			dv().setBigUint64(p, new DataView(r.data.buffer, r.data.byteOffset, 8).getBigUint64(0, true), true); return 0;
		}),
		fd_tell: S(async (fd, p) => { const w = whole.get(fd); if (w) { dv().setBigUint64(p, BigInt(w.pos), true); return 0; } const r = await call(OP.SEEK, [fd, 1, 0n]); if (r.ret < 0) return werr(r.ret); dv().setBigUint64(p, new DataView(r.data.buffer, r.data.byteOffset, 8).getBigUint64(0, true), true); return 0; }),
		fd_close: S(async (fd) => { rcDrop(fd); whole.delete(fd); dirs.delete(fd); raFiles.delete(fd); const r = await call(OP.CLOSE, [fd]); return r.ret < 0 ? werr(r.ret) : 0; }),
		fd_filestat_get: S(async (fd, p) => { const w = whole.get(fd); if (w) { stat64(dv(), p, w.stat); return 0; } const r = await call(OP.FSTAT, [fd]); if (r.ret < 0) return werr(r.ret); stat64(dv(), p, r.data); return 0; }),
		fd_fdstat_get: S(async (fd, p) => {
			const d0 = dv();
			if (preopen[fd] !== undefined) { d0.setUint8(p, 3); d0.setUint16(p + 2, 0, true); d0.setBigUint64(p + 8, 0xffffffffffffffffn, true); d0.setBigUint64(p + 16, 0xffffffffffffffffn, true); return 0; }
			const w = whole.get(fd); let mode, fl = 0;
			if (w) mode = Number(new DataView(w.stat.buffer, w.stat.byteOffset, 64).getBigUint64(16, true));
			else { const r = await call(OP.GETFL, [fd]); if (r.ret < 0) return werr(r.ret); fl = r.ret; mode = Number(new DataView(r.data.buffer, r.data.byteOffset, 64).getBigUint64(16, true)); }
			const d = dv(); d.setUint8(p, ftype(mode)); d.setUint8(p + 1, 0);
			d.setUint16(p + 2, (fl & 0o2000 ? 1 : 0) | (fl & 0o4000 ? 4 : 0), true);
			d.setBigUint64(p + 8, 0xffffffffffffffffn, true); d.setBigUint64(p + 16, 0xffffffffffffffffn, true); return 0;
		}),
		fd_fdstat_set_flags() { return 0; },
		fd_filestat_set_size: S(async (fd, n) => { const r = await call(OP.FTRUNCATE, [fd, 0, n]); return r.ret < 0 ? werr(r.ret) : 0; }),
		fd_sync: S(async (fd) => { const r = await call(OP.FSYNC, [fd]); return r.ret < 0 ? werr(r.ret) : 0; }),
		fd_datasync: S(async (fd) => { const r = await call(OP.FSYNC, [fd]); return r.ret < 0 ? werr(r.ret) : 0; }),
		fd_advise() { return 0; },
		fd_readdir: S(async (fd, bp, bl, cookie, used) => {
			let ents = dirs.get(fd);
			if (!ents || cookie === 0n) {
				const r = await call(OP.GETDENTS, [fd]); if (r.ret < 0) return werr(r.ret);
				ents = []; const b = r.data, v = new DataView(b.buffer, b.byteOffset, b.byteLength);
				for (let o = 0; o < b.length;) { const nl = v.getUint16(o + 10, true); ents.push({ ino: v.getBigUint64(o, true), type: b[o + 8], name: b.slice(o + 12, o + 12 + nl) }); o += 12 + nl; }
				dirs.set(fd, ents);
			}
			const DT = { 1: 6, 2: 2, 4: 3, 6: 1, 8: 4, 10: 7, 12: 6 };
			const tmp = []; let n = 0;
			for (let i = Number(cookie); i < ents.length && n < bl; i++) {
				const e = ents[i], h = new Uint8Array(24 + e.name.length), hv = new DataView(h.buffer);
				hv.setBigUint64(0, BigInt(i + 1), true); hv.setBigUint64(8, e.ino, true); hv.setUint32(16, e.name.length, true); h[20] = DT[e.type] ?? 0; h.set(e.name, 24);
				tmp.push(h); n += h.length;
			}
			const m = u8(); let o = 0; for (const h of tmp) { const k = Math.min(h.length, bl - o); m.set(h.subarray(0, k), bp + o); o += k; if (o >= bl) break; }
			dv().setUint32(used, o, true); return 0;
		}),
		path_open: S(async (dirfd, lk, pp, pl, of, rb, ri, ff, fdp) => {
			const rw = ((rb & 0x2n) || (rb & 0x4000n) ? 1 : 0) | (rb & 0x40n ? 2 : 0); // FD_READ | FD_READDIR -> read; FD_WRITE -> write
			const r = await call(OP.OPENAT, [dirfd, of, ff, rw || 1, lk], cstr(str(pp, pl)));
			if (r.ret < 0) return werr(r.ret);
			if (r.data.length > 64 || (r.data.length === 64 && (rw || 1) === 1 && (Number(new DataView(r.data.buffer, r.data.byteOffset, 64).getBigUint64(16, true)) & 0o170000) === 0o100000 && Number(new DataView(r.data.buffer, r.data.byteOffset, 64).getBigUint64(32, true)) === 0))
				whole.set(r.ret, { stat: r.data.slice(0, 64), data: r.data.slice(64), pos: 0 });
			else if (RCB && (rw || 1) === 1 && r.data.length === 64 && (Number(new DataView(r.data.buffer, r.data.byteOffset, 64).getBigUint64(16, true)) & 0o170000) === 0o100000) rcFiles.add(r.ret);
			if (RA && (rw || 1) === 1 && r.data.length === 64 && (Number(new DataView(r.data.buffer, r.data.byteOffset, 64).getBigUint64(16, true)) & 0o170000) === 0o100000) raFiles.add(r.ret);
			dv().setUint32(fdp, r.ret, true); return 0;
		}),
		path_filestat_get: S(async (dirfd, lk, pp, pl, p) => { const r = await call(OP.FSTATAT, [dirfd, lk], cstr(str(pp, pl))); if (r.ret < 0) return werr(r.ret); stat64(dv(), p, r.data); return 0; }),
		path_create_directory: S(async (dirfd, pp, pl) => { const r = await call(OP.MKDIRAT, [dirfd], cstr(str(pp, pl))); return r.ret < 0 ? werr(r.ret) : 0; }),
		path_unlink_file: S(async (dirfd, pp, pl) => { const r = await call(OP.UNLINKAT, [dirfd, 0], cstr(str(pp, pl))); return r.ret < 0 ? werr(r.ret) : 0; }),
		path_remove_directory: S(async (dirfd, pp, pl) => { const r = await call(OP.UNLINKAT, [dirfd, 1], cstr(str(pp, pl))); return r.ret < 0 ? werr(r.ret) : 0; }),
		path_rename: S(async (fd1, p1, l1, fd2, p2, l2) => { const a = enc.encode(str(p1, l1)), b = enc.encode(str(p2, l2)), t = new Uint8Array(a.length + b.length + 2); t.set(a); t.set(b, a.length + 1); const r = await call(OP.RENAMEAT, [fd1, fd2], t); return r.ret < 0 ? werr(r.ret) : 0; }),
		path_readlink: S(async (dirfd, pp, pl, bp, bl, used) => { const r = await call(OP.READLINKAT, [dirfd], cstr(str(pp, pl))); if (r.ret < 0) return werr(r.ret); const k = Math.min(bl, r.data.length); u8().set(r.data.subarray(0, k), bp); dv().setUint32(used, k, true); return 0; }),
		path_filestat_set_times() { return 0; },
		fd_filestat_set_times() { return 0; },
		poll_oneoff() { return 52; },
	};
	// "kwhost" imports: native host code for hot pure functions (node:crypto SHA-256, node:zlib deflate/inflate);
	// synchronous, they touch only wasm memory.
	const hashes = new Map(); let hid = 0;
	const host = {
		sha_new() { hashes.set(++hid, createHash("sha256")); return hid; },
		sha_update(h, p, n) { hashes.get(h).update(u8().subarray(p, p + n)); },
		sha_final(h, o) { u8().set(hashes.get(h).digest(), o); hashes.delete(h); },
		deflate(p, n, d, cap, level) { const z = zlib.deflateSync(u8().subarray(p, p + n), { level }); if (z.length > cap) return -1; u8().set(z, d); return z.length; },
		inflate(p, n, d, cap) { try { const z = zlib.inflateSync(u8().subarray(p, p + n)); if (z.length > cap) return -1; u8().set(z, d); return z.length; } catch { return -1; } },
	};
	const drain = async () => { if (ra && ra.p) { const p = ra.p; ra = null; await p; } };
	return { imp, host, str, drain, setMem: (m) => { mem = m; }, flushOut, exit: async (code) => { await flushOut(); } };
}

export default class extends WorkerEntrypoint {
	async run({ argv, environ, sys }) {
		const st = { argv, environ, sys, calls: 0, sysMs: 0, raWaits: 0, rcHits: 0, rcMiss: 0, mono: 0 };
		const w = wasi(st);
		const imports = {};
		const trace = environ.includes("KWTRACE=1") ? [] : null;
		for (const im of WebAssembly.Module.imports(mod)) {
			if (im.kind !== "function") continue;
			imports[im.module] ??= {};
			const g = (im.module === "wasi_snapshot_preview1" && w.imp[im.name]) || (im.module === "kwhost" && w.host[im.name]) || (() => 52), name = im.name;
			let f = g;
			if (trace) f = g.isAsync ? Object.assign(async (...a) => { const r = await g(...a); if (trace.length >= 400) trace.shift(); trace.push(name + "(" + a.join(",") + (name.startsWith("path_") ? " " + JSON.stringify(w.str(...(name === "path_create_directory" || name === "path_unlink_file" || name === "path_remove_directory" || name === "path_readlink" || name === "path_rename" ? [a[1], a[2]] : [a[2], a[3]]))) : "") + ")=" + r); return r; }, { isAsync: true })
				: (...a) => { const r = g(...a); if (trace.length >= 400) trace.shift(); trace.push(name + "(" + a.join(",") + ")=" + r); return r; };
			if (f.isAsync) f = new WebAssembly.Suspending(f);
			imports[im.module][im.name] = f;
		}
		const t0 = performance.now();
		const inst = new WebAssembly.Instance(mod, imports);
		w.setMem(inst.exports.memory);
		let code = 0, trap = null;
		try { await WebAssembly.promising(inst.exports._start)(); }
		catch (e) { if (e instanceof Exit) code = e.code; else { trap = String(e && e.stack || e); code = 134; } }
		try { await w.drain(); await w.flushOut(); } catch {}
		if (trap) { try { const b = enc.encode("wasm trap: " + trap + "\n"), h = new Uint8Array(8 + b.length), v = new DataView(h.buffer); v.setUint32(0, 2, true); v.setUint32(4, b.length, true); h.set(b, 8);
			const f = new Uint8Array(8 + h.length), fv = new DataView(f.buffer); fv.setUint32(0, 4 + h.length, true); fv.setUint32(4, 2, true); f.set(h, 8); await sys(f); } catch {} }
		const total = performance.now() - t0;
		return { code, trap, trace, calls: st.calls, frames: st.calls, raWaits: st.raWaits, rcHits: st.rcHits, rcMiss: st.rcMiss, memBytes: inst.exports.memory.buffer.byteLength, ms: { total: Math.round(total), sys: Math.round(st.sysMs), compute: Math.round(total - st.sysMs) } };
	}
}
`;
