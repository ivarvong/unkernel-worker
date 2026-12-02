// SPDX-License-Identifier: MIT
// wasm exec: a guest process (tools/wasmexec/kwrun.c, or `./prog.wasm` through binfmt_misc) names a WASI preview1
// module by its sha256 and size over AF_VSOCK port 5556; the host runs it as V8-compiled code in a Worker Loader
// isolate, and the module's file/process syscalls go back over the same connection to kwrun, which executes them as
// real Linux syscalls in the guest. The WASI imports that need the guest are JSPI (WebAssembly.Suspending) imports,
// so the program stays synchronous. Clocks, random, args and environ are served on the host; stdout/stderr writes
// are buffered (64 KiB) and sent in one WRITEV; small read-only files arrive whole with their open reply.
//
// Module bytes never enter the VM's isolate, which holds guest RAM: modules live in R2 at wasm/<sha256> (a missing
// one is pulled from the guest once, 1 MiB at a time, straight into an R2 put that checks the hash), and the Loader
// call is made by WasmHost, a stateless entrypoint of this Worker (ctx.exports), which reads the module from R2 in
// its own isolate. The VM only relays syscall frames.
//
// Off by default: on only when the env has a LOADER binding (Worker Loader), a GOLDEN bucket, and WASM_EXEC is "1".
import { WorkerEntrypoint } from "cloudflare:workers";
import { createHash } from "node:crypto";
import type { KernelInstance } from "../unkernel/js/core/instance.ts";
import type { VsockConnection } from "../unkernel/js/core/vsock.ts";
import { isolateId } from "./isolate.ts";

export const WASMEXEC_PORT = 5556;
/** Largest module, bytes. */
const MAX_WASM = 256 << 20;
/** Largest frame, bytes (a syscall request or reply; reads are at most 4 MiB). */
const MAX_FRAME = 8 << 20;
/** Upload chunk, bytes: the most of a module the VM's isolate holds at once. */
const CHUNK = 1 << 20;
const OP_PREAD = 4, OP_HELLO_REF = 20;

interface WorkerCode { compatibilityDate: string; compatibilityFlags: string[]; mainModule: string; modules: Record<string, string | { wasm: ArrayBuffer }>; globalOutbound: null }
interface Loader { get(id: string, cb: () => Promise<WorkerCode>): { getEntrypoint(): { run(a: ProgArgs): Promise<RunResult | Busy> } } }
/** The loaded isolate still holds a previous run's memory (bytes), not yet collected: running again there would add a second one. */
interface Busy { busy: number }
type Sys = (frame: Uint8Array) => Promise<Uint8Array>;
interface ProgArgs { argv: string[]; environ: string[]; sys: Sys }
/** Epoch ms (Date.now) in the loaded isolate: run() entered, instance made, first syscall sent, run ended. Workers clocks advance only at I/O. */
interface ShimAt { enter: number; inst: number; firstSys: number; end: number }
interface RunResult { code: number; trap: string | null; calls: number; frames: number; memBytes: number; ms: { total: number; sys: number }; shimRev: string; at: ShimAt }
/** How WasmHost got the program: `fetched` (the Loader asked for the code, so it read the module from R2) or `cached` (the Loader reused the isolate for this id). */
type ModuleLoad = { kind: "fetched"; bytes: number; fetchMs: number } | { kind: "cached" };
/** ms after WasmHost.run was entered: the Loader's code callback (null when cached), and the loaded isolate's ShimAt points. */
interface Hops { loaderCb: number | null; enter: number; inst: number; firstSys: number; end: number; returned: number }
interface HostRun extends RunResult { load: ModuleLoad; launchMs: number; hostIsolate: string; busy: number | null; shim: string; hostVersion: string | null; hops: Hops }
interface Launcher { run(a: { key: string; id: string } & ProgArgs): Promise<HostRun> }
interface Env { LOADER: Loader; GOLDEN: R2Bucket; WASM_EXEC?: string; VERSION?: { id: string } }

/** Per-isolate counters; index.ts may report the per-command difference. */
export const wasmExecStats = { conns: 0, frames: 0, bytesIn: 0, bytesOut: 0, loads: 0, uploads: 0, uploadBytes: 0, runs: [] as unknown[] };

/**
 * The Loader id of a module: its sha256 and the shim's. A loaded isolate holds the shim it was made with, so an id
 * that names the shim's content means a deploy that changes the shim can never be served an isolate of the old one.
 */
let shimHash: string | null = null;
export const shimId = (): string => (shimHash ??= createHash("sha256").update(SHIM).digest("hex").slice(0, 16));
const loaderId = (moduleSha: string): string => `wx-${moduleSha}-${shimId()}`;

export function serveWasmExec(vm: KernelInstance, env: unknown, ctx: DurableObjectState): boolean {
	const e = env as Partial<Env> | undefined, host = (ctx as unknown as { exports?: { WasmHost?: Launcher } }).exports?.WasmHost;
	if (!e?.LOADER || !e.GOLDEN || e.WASM_EXEC !== "1" || !host || !vm.vsock) return false;
	const bucket = e.GOLDEN;
	vm.vsock.listen(WASMEXEC_PORT, (conn) => { void handle(conn, bucket, host).catch((x) => console.log(`[wasmexec] ${String(x)}`)); });
	return true;
}

/** Frames from a vsock byte stream: [u32 len][len bytes]. */
class Frames {
	#r: ReadableStreamDefaultReader<Uint8Array>;
	#buf = new Uint8Array(1 << 16);
	#have = 0;
	#off = 0;
	constructor(r: ReadableStream<Uint8Array>) { this.#r = r.getReader(); }
	async next(): Promise<Uint8Array | null> {
		for (;;) {
			const avail = this.#have - this.#off;
			if (avail >= 4) {
				const len = new DataView(this.#buf.buffer, this.#off, 4).getUint32(0, true);
				if (len > MAX_FRAME) throw new Error(`frame of ${len} B`);
				if (avail >= 4 + len) { const f = this.#buf.slice(this.#off + 4, this.#off + 4 + len); this.#off += 4 + len; return f; }
				if (4 + len > this.#buf.length) { const nb = new Uint8Array(4 + len + (1 << 16)); nb.set(this.#buf.subarray(this.#off, this.#have)); this.#have = avail; this.#off = 0; this.#buf = nb; }
			}
			const { value, done } = await this.#r.read();
			if (done) return null;
			if (this.#off) { this.#buf.copyWithin(0, this.#off, this.#have); this.#have -= this.#off; this.#off = 0; }
			if (this.#have + value.length > this.#buf.length) { const nb = new Uint8Array(Math.max(this.#buf.length * 2, this.#have + value.length)); nb.set(this.#buf.subarray(0, this.#have)); this.#buf = nb; }
			this.#buf.set(value, this.#have);
			this.#have += value.length;
		}
	}
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

interface Hello { argv: string[]; environ: string[]; fd: number; size: number; sha: string }
function parseHello(f: Uint8Array): Hello {
	const v = new DataView(f.buffer, f.byteOffset, f.byteLength);
	if (f.length < 56 || v.getUint32(0, true) !== OP_HELLO_REF) throw new Error("expected HELLO by reference (op 20): rebuild kwrun from tools/wasmexec/kwrun.c");
	const argc = v.getUint32(4, true), envc = v.getUint32(8, true), fd = v.getUint32(12, true), size = Number(v.getBigUint64(16, true));
	if (size > MAX_WASM) throw new Error(`module of ${size} B > ${MAX_WASM}`);
	const all = new TextDecoder().decode(f.subarray(56)).split("\0");
	return { argv: all.slice(0, argc), environ: all.slice(argc, argc + envc), fd, size, sha: hex(f.subarray(24, 56)) };
}

/** Pull a module the bucket lacks from kwrun (OP_PREAD on its fd, CHUNK at a time) into a put that R2 checks against the sha256. */
async function upload(bucket: R2Bucket, key: string, h: Hello, call: Sys): Promise<number> {
	const t = performance.now(), { readable, writable } = new FixedLengthStream(h.size);
	const put = bucket.put(key, readable, { sha256: h.sha });
	put.catch(() => {}); // awaited below; a failed put also errors the writes
	const w = writable.getWriter();
	for (let off = 0; off < h.size; off += CHUNK) {
		const n = Math.min(CHUNK, h.size - off), q = new Uint8Array(24), qv = new DataView(q.buffer);
		qv.setUint32(0, 20, true); qv.setUint32(4, OP_PREAD, true); qv.setUint32(8, h.fd, true); qv.setUint32(12, n, true); qv.setBigUint64(16, BigInt(off), true);
		const r = await call(q), got = new DataView(r.buffer, r.byteOffset, 4).getInt32(0, true);
		if (got !== n) { await w.abort(new Error("short read")); throw new Error(`module read at ${off}: ${got} of ${n} B`); }
		await w.write(r.subarray(4));
	}
	await w.close();
	await put;
	wasmExecStats.uploads++; wasmExecStats.uploadBytes += h.size;
	return Math.round(performance.now() - t);
}

async function handle(conn: VsockConnection, bucket: R2Bucket, host: Launcher): Promise<void> {
	wasmExecStats.conns++;
	const frames = new Frames(conn.readable), writer = conn.writable.getWriter();
	let vsMs = 0, runIn = 0, runOut = 0;
	// One request at a time: the shim awaits each reply before it sends the next request.
	const sys: Sys = async (frame) => {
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
	try {
		const f = await frames.next();
		if (!f) return;
		wasmExecStats.bytesIn += f.length;
		const h = parseHello(f), key = `wasm/${h.sha}`, t0 = performance.now(), helloAt = Date.now();
		const have = await bucket.head(key), headMs = Math.round(performance.now() - t0);
		const uploadMs = have !== null && have.size === h.size ? null : await upload(bucket, key, h, sys);
		const upIn = runIn; runIn = 0; runOut = 0; vsMs = 0;
		const res = await host.run({ key, id: loaderId(h.sha), argv: h.argv, environ: h.environ, sys }).catch((x: unknown) => {
			wasmExecStats.runs.push({ argv0: h.argv[0], bytes: h.size, sha: h.sha.slice(0, 16), uploadMs, error: String(x).slice(0, 300), vmIsolate: isolateId(), vsockMs: Math.round(vsMs), hostMs: Math.round(performance.now() - t0) });
			throw x;
		});
		if (res.load.kind === "fetched") wasmExecStats.loads++;
		wasmExecStats.runs.push({ argv0: h.argv[0], bytes: h.size, sha: h.sha.slice(0, 16), uploadMs, uploadBytesIn: upIn, headMs, helloAt, ...res, vmIsolate: isolateId(), vsockMs: Math.round(vsMs), hostMs: Math.round(performance.now() - t0), runBytesIn: runIn, runBytesOut: runOut });
		if (wasmExecStats.runs.length > 20) wasmExecStats.runs.shift();
		const ex = new Uint8Array(12), ev = new DataView(ex.buffer);
		ev.setUint32(0, 8, true); ev.setUint32(4, 1, true); ev.setUint32(8, res.code, true);
		await writer.write(ex);
	} finally {
		try { await writer.close(); } catch { /* the guest exited first */ }
	}
}

/**
 * The Loader's caller, in an isolate without a guest: reads wasm/<sha256> from R2 only when the Loader asks for the
 * code (the first run of an id in a process), holds it while the Loader compiles it, and relays the program's
 * syscalls to the VM's `sys`.
 */
export class WasmHost extends WorkerEntrypoint<Env> {
	async run(a: { key: string; id: string } & ProgArgs): Promise<HostRun> {
		const t0 = performance.now(), e0 = Date.now(), bucket = this.env.GOLDEN;
		let load: ModuleLoad = { kind: "cached" }, cbAt: number | null = null;
		const attempt = (id: string): Promise<RunResult | Busy> => this.env.LOADER.get(id, async () => {
			cbAt = Date.now();
			const t = performance.now(), o = await bucket.get(a.key);
			if (o === null) throw new Error(`no module ${a.key}`);
			const wasm = await o.arrayBuffer();
			load = { kind: "fetched", bytes: wasm.byteLength, fetchMs: Math.round(performance.now() - t) };
			return { compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules: { "main.js": SHIM, "prog.wasm": { wasm } }, globalOutbound: null };
		}).getEntrypoint().run({ argv: a.argv, environ: a.environ, sys: a.sys }).catch((x: unknown) => {
			// An error of the loaded program's isolate (e.g. its memory limit) is told apart from one of this isolate.
			throw new Error(`loaded isolate (${load.kind}, host ${isolateId()}, ${Math.round(performance.now() - t0)} ms): ${String(x)}`);
		});
		// A busy cached isolate: run in a new one (a fresh id), which reads and compiles the module again.
		const first = await attempt(a.id), busy = "busy" in first ? first.busy : null;
		const res = "busy" in first ? await attempt(`${a.id}-${crypto.randomUUID()}`) : first;
		if ("busy" in res) throw new Error(`new loaded isolate busy (${res.busy} B)`);
		const rel = (x: number): number => x - e0;
		const hops: Hops = { loaderCb: cbAt === null ? null : rel(cbAt), enter: rel(res.at.enter), inst: rel(res.at.inst), firstSys: res.at.firstSys ? rel(res.at.firstSys) : -1, end: rel(res.at.end), returned: rel(Date.now()) };
		return { ...res, load, busy, launchMs: Math.round(performance.now() - t0), hostIsolate: isolateId(), shim: shimId(), hostVersion: this.env.VERSION?.id ?? null, hops };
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
// Reported by every run, so a run shows which shim code executed (the Loader id also names the shim's sha256).
const SHIM_REV = "r5a";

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
		if (!st.firstSysAt) st.firstSysAt = Date.now();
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
	// Write mirror for files this program creates (env KWWM=<cap MiB>, off by default): a file opened O_CREAT|O_EXCL
	// for writing is new and private to this run, so every byte of it passed through fd_write/fd_pwrite here; preads
	// of it (index-pack re-reads the pack it is writing, one pread per object) are served from that copy. Writes still
	// go to the guest first. The mirror is dropped on close, truncate, read() through the fd, or when it would pass the cap,
	// and when any other open (by any path, O_TRUNC included) lands on the same file (dev:ino from the open's stat;
	// unknown stat drops every mirror): writes through that second fd would not pass through this fd.
	const WMCAP = (Number((st.environ.find((e) => e.startsWith("KWWM=")) ?? "").slice(5)) || 0) * 1048576;
	const wm = new Map(); // fd -> { buf, len, pos, key: "dev:ino" }
	const inode = (sb) => { const v = new DataView(sb.buffer, sb.byteOffset, 16); return v.getBigUint64(0, true) + ":" + v.getBigUint64(8, true); };
	function wmReopen(fd, key) { for (const [f, m] of wm) if (f !== fd && (key === "0:0" || m.key === key)) wm.delete(f); }
	function wmPut(fd, at, b) {
		const m = wm.get(fd); if (!m) return;
		const end = at + b.length;
		if (end > WMCAP) { wm.delete(fd); return; }
		if (end > m.buf.length) { const nb = new Uint8Array(Math.min(WMCAP, Math.max(end, m.buf.length * 2))); nb.set(m.buf.subarray(0, m.len)); m.buf = nb; }
		if (at > m.len) m.buf.fill(0, m.len, at);
		m.buf.set(b, at); m.len = Math.max(m.len, end);
	}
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
			const m = wm.get(fd); if (m) { const at = m.pos; m.pos += b.length; wmPut(fd, at, b); }
			dv().setUint32(nw, b.length, true); return 0;
		}),
		fd_pwrite: S(async (fd, ip, n, off, nw) => { const b = gather(ip, n); const r = await call(OP.PWRITE, [fd, 0, off], b); if (r.ret < 0) return werr(r.ret); wmPut(fd, Number(off), b.subarray(0, r.ret)); dv().setUint32(nw, r.ret, true); return 0; }),
		fd_read: S(async (fd, ip, n, nr) => {
			const w = whole.get(fd), want = iovLen(ip, n);
			if (w) { const k = scatter(ip, n, w.data.subarray(w.pos)); w.pos += k; dv().setUint32(nr, k, true); return 0; }
			wm.delete(fd);
			if (RA && raFiles.has(fd) && want >= 65536) return readAhead(fd, ip, n, Math.min(want, 4 << 20), nr);
			const r = await call(OP.READ, [fd, Math.max(Math.min(want, 4 << 20), 0)]);
			if (r.ret < 0) return werr(r.ret);
			dv().setUint32(nr, scatter(ip, n, r.data), true); return 0;
		}),
		fd_pread: S(async (fd, ip, n, off, nr) => {
			const w = whole.get(fd);
			if (w) { dv().setUint32(nr, scatter(ip, n, w.data.subarray(Number(off))), true); return 0; }
			if (rcFiles.has(fd)) return cachedPread(fd, ip, n, Number(off), nr);
			const m = wm.get(fd);
			if (m) { st.wmHits++; dv().setUint32(nr, scatter(ip, n, m.buf.subarray(Math.min(Number(off), m.len), m.len)), true); return 0; }
			const r = await call(OP.PREAD, [fd, Math.min(iovLen(ip, n), 4 << 20), off]);
			if (r.ret < 0) return werr(r.ret);
			dv().setUint32(nr, scatter(ip, n, r.data), true); return 0;
		}),
		fd_seek: S(async (fd, off, wh, p) => {
			const w = whole.get(fd);
			if (w) { const base = wh === 0 ? 0 : wh === 1 ? w.pos : w.data.length; const np = base + Number(off); if (np < 0) return 28; w.pos = np; dv().setBigUint64(p, BigInt(np), true); return 0; }
			const r = await call(OP.SEEK, [fd, wh, off]); // wasi whence 0 SET 1 CUR 2 END == linux
			if (r.ret < 0) return werr(r.ret);
			const np = new DataView(r.data.buffer, r.data.byteOffset, 8).getBigUint64(0, true);
			const m = wm.get(fd); if (m) m.pos = Number(np);
			dv().setBigUint64(p, np, true); return 0;
		}),
		fd_tell: S(async (fd, p) => { const w = whole.get(fd); if (w) { dv().setBigUint64(p, BigInt(w.pos), true); return 0; } const r = await call(OP.SEEK, [fd, 1, 0n]); if (r.ret < 0) return werr(r.ret); dv().setBigUint64(p, new DataView(r.data.buffer, r.data.byteOffset, 8).getBigUint64(0, true), true); return 0; }),
		fd_close: S(async (fd) => { rcDrop(fd); wm.delete(fd); whole.delete(fd); dirs.delete(fd); raFiles.delete(fd); const r = await call(OP.CLOSE, [fd]); return r.ret < 0 ? werr(r.ret) : 0; }),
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
		fd_filestat_set_size: S(async (fd, n) => { wm.delete(fd); const r = await call(OP.FTRUNCATE, [fd, 0, n]); return r.ret < 0 ? werr(r.ret) : 0; }),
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
			const key = r.data.length >= 64 ? inode(r.data) : "0:0";
			if (wm.size) wmReopen(r.ret, key);
			if (WMCAP && (rw & 2) && (of & 5) === 5 && !(ff & 1) && key !== "0:0") wm.set(r.ret, { buf: new Uint8Array(65536), len: 0, pos: 0, key });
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
		// Clock subscriptions (Go's runtime polls a clock at every GC and usleep): the earliest fires at once and advances
		// the monotonic offset by its relative timeout. fd subscriptions report ready; the proxied fds are blocking.
		poll_oneoff(inp, outp, n, neventsp) {
			const d = dv();
			const subs = Array.from({ length: n }, (_, i) => ({ at: inp + i * 48, tag: d.getUint8(inp + i * 48 + 8) }));
			const fds = subs.filter((s) => s.tag !== 0);
			const clocks = subs.filter((s) => s.tag === 0).map((s) => ({ ...s, ns: (d.getUint16(s.at + 40, true) & 1) === 1 ? 0n : d.getBigUint64(s.at + 24, true) }));
			const earliest = clocks.reduce((a, s) => (a === null || s.ns < a.ns ? s : a), null);
			const fire = fds.length > 0 ? fds : earliest === null ? [] : [earliest];
			if (fds.length === 0 && earliest !== null) st.mono += Number(earliest.ns) / 1e6;
			fire.forEach((s, i) => {
				const o = outp + i * 32;
				u8().fill(0, o, o + 32);
				d.setBigUint64(o, d.getBigUint64(s.at, true), true);
				d.setUint8(o + 10, s.tag);
			});
			d.setUint32(neventsp, fire.length, true);
			return 0;
		},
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

// The previous run's memory, until it is collected: a loaded isolate is reused for the next run of the same module
// (same Loader id), and a second large memory next to an uncollected one can pass the isolate's memory limit.
// A run still in progress makes the isolate busy too: concurrent runs of one module (e.g. split-check.sh shards) each
// get their own isolate.
let prevMem = null, running = 0;
const REUSE_MAX = 32 << 20;
export default class extends WorkerEntrypoint {
	async run(a) {
		const old = prevMem && prevMem.deref();
		if (running > 0) return { busy: old ? old.buffer.byteLength : 1 };
		if (old && old.buffer.byteLength > REUSE_MAX) return { busy: old.buffer.byteLength };
		running++;
		try { return await this.go(a); } finally { running--; }
	}
	async go({ argv, environ, sys }) {
		const enter = Date.now();
		const st = { argv, environ, sys, calls: 0, sysMs: 0, raWaits: 0, rcHits: 0, rcMiss: 0, wmHits: 0, mono: 0, firstSysAt: 0 };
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
		const instAt = Date.now();
		prevMem = new WeakRef(inst.exports.memory);
		let code = 0, trap = null;
		try { await WebAssembly.promising(inst.exports._start)(); }
		catch (e) { if (e instanceof Exit) code = e.code; else { trap = String(e && e.stack || e); code = 134; } }
		try { await w.drain(); await w.flushOut(); } catch {}
		if (trap) { try { const b = enc.encode("wasm trap: " + trap + "\n"), h = new Uint8Array(8 + b.length), v = new DataView(h.buffer); v.setUint32(0, 2, true); v.setUint32(4, b.length, true); h.set(b, 8);
			const f = new Uint8Array(8 + h.length), fv = new DataView(f.buffer); fv.setUint32(0, 4 + h.length, true); fv.setUint32(4, 2, true); f.set(h, 8); await sys(f); } catch {} }
		const total = performance.now() - t0;
		return { code, trap, trace, calls: st.calls, frames: st.calls, raWaits: st.raWaits, rcHits: st.rcHits, rcMiss: st.rcMiss, wmHits: st.wmHits, memBytes: inst.exports.memory.buffer.byteLength, shimRev: SHIM_REV, at: { enter, inst: instAt, firstSys: st.firstSysAt, end: Date.now() }, ms: { total: Math.round(total), sys: Math.round(st.sysMs), compute: Math.round(total - st.sysMs) } };
	}
}
`;
