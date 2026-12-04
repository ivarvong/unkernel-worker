// SPDX-License-Identifier: MIT
// wasm exec: a guest process (tools/wasmexec/kwrun.c, or `./prog.wasm` through binfmt_misc) names a WASI preview1
// module by its sha256 and size over AF_VSOCK port 5556; the host runs it as V8-compiled code in a Worker Loader
// isolate, and the module's file/process syscalls go back over the same connection to kwrun, which executes them as
// real Linux syscalls in the guest. The WASI imports that need the guest are JSPI (WebAssembly.Suspending) imports,
// so the program stays synchronous. Clocks, random, args and environ are served on the host. The shim
// (src/wasi-shim.ts) makes few round trips: writes, close, times, mode and umask are deferred into one BATCH frame
// before the next request that needs a reply; read-only regular files are read 256 KiB at a time; small read-only
// files arrive whole with their open reply. Every request and reply moves at most 1 MiB of data (the shim's IOCH).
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
import { wasiRun } from "./wasi-shim.ts";

export const WASMEXEC_PORT = 5556;
const PONG = new Uint8Array(4);
/**
 * Memory budget, bytes: the documented isolate limit (128 MB) is shared by every invocation in an isolate, so each
 * isolate this code runs in (the VM's, WasmHost's, every loaded one) uses at most 64 MiB in total; slack above the
 * documented limit is never relied on.
 */
const BUDGET = 64 << 20;
/**
 * Largest module, bytes. WasmHost holds the whole module (the Loader takes an ArrayBuffer, not a stream) from its
 * R2 read until the Loader's callback returns; at most BUDGET bytes of modules are held at once (later loads wait),
 * so two loads of the largest module fit.
 */
const MAX_WASM = 32 << 20;
/** Largest frame, bytes: syscall data moves in chunks of at most 1 MiB (shim IOCH), plus headers and whole small files. */
const MAX_FRAME = 2 << 20;
/** kwrun's exit code when a run is not admitted (before the program starts, so stdin is untouched: a wrapper may fall back). */
export const NOT_ADMITTED = 125;
/** Rewrites of the module the Loader gets (patchMemory); part of the Loader id. */
const PATCH_REV = "m1";
/** Small read-only files kept whole on open, bytes per run; past it the file is read through the guest instead. */
const WHOLE_CAP = 2 << 20;
/** Requests and replies in flight (2 x the shim's 1 MiB I/O chunk) + the deferred-write buffer (256 KiB, rounded up). */
const IO_RESERVE = 3 << 20;
/** Upload chunk, bytes: the most of a module the VM's isolate holds at once. */
const CHUNK = 1 << 20;
const OP_PREAD = 4, OP_HELLO_REF = 20;

interface WorkerCode { compatibilityDate: string; compatibilityFlags: string[]; mainModule: string; modules: Record<string, string | { wasm: ArrayBuffer }>; globalOutbound: null }
interface Loader { get(id: string, cb: () => Promise<WorkerCode>): { getEntrypoint(): { run(a: ProgArgs): Promise<RunResult | Refused> } } }
/** The loaded isolate's budget had less than the run's need left (bytes); `fits`: the need fits an empty isolate. */
interface Refusal { need: number; free: number; budget: number; fixed: number; committed: number; fits: boolean; iso: string }
interface Refused { refused: Refusal }
type Sys = (frame: Uint8Array) => Promise<Uint8Array>;
interface ProgArgs { argv: string[]; environ: string[]; sys: Sys }
/** Epoch ms (Date.now) in the loaded isolate: run() entered, instance made, first syscall sent, run ended. Workers clocks advance only at I/O. */
interface ShimAt { enter: number; inst: number; firstSys: number; end: number }
interface RunResult { code: number; trap: string | null; calls: number; frames: number; memBytes: number; ms: { total: number; sys: number }; shimRev: string; at: ShimAt; iso: string }
/** How WasmHost got the program: `fetched` (the Loader asked for the code, so it read the module from R2) or `cached` (the Loader reused the isolate for this id). */
type ModuleLoad = { kind: "fetched"; bytes: number; fetchMs: number; minPages: number } | { kind: "cached" };
/** ms after WasmHost.run was entered: the Loader's code callback (null when cached), and the loaded isolate's ShimAt points. */
interface Hops { loaderCb: number | null; enter: number; inst: number; firstSys: number; end: number; returned: number }
/** WasmHost's isolate: module bytes it held at most (in this isolate, since it started). */
interface HostMem { held: number; heldMax: number; waitMs: number }
interface HostRun extends RunResult { kind: "ran"; load: ModuleLoad; launchMs: number; hostIsolate: string; refusedFirst: Refusal | null; shim: string; hostVersion: string | null; hops: Hops; host: HostMem }
interface HostRefused { kind: "refused"; refusals: Refusal[]; host: HostMem }
interface Launcher { run(a: { key: string; id: string } & ProgArgs): Promise<HostRun | HostRefused> }
interface Env { LOADER: Loader; GOLDEN: R2Bucket; WASM_EXEC?: string; VERSION?: { id: string } }

/** Per-isolate counters; index.ts may report the per-command difference. */
export const wasmExecStats = { conns: 0, frames: 0, bytesIn: 0, bytesOut: 0, loads: 0, uploads: 0, uploadBytes: 0, frameBufMax: 0, refusals: 0, runs: [] as unknown[] };

/**
 * The Loader id of a module: its sha256 and the shim's. A loaded isolate holds the shim it was made with, so an id
 * that names the shim's content means a deploy that changes the shim can never be served an isolate of the old one.
 */
let shimHash: string | null = null;
export const shimId = (): string => (shimHash ??= createHash("sha256").update(SHIM).update(PATCH_REV).digest("hex").slice(0, 16));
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
				if (4 + len > this.#buf.length) { const nb = new Uint8Array(4 + len + (1 << 16)); nb.set(this.#buf.subarray(this.#off, this.#have)); this.#have = avail; this.#off = 0; this.#buf = nb; wasmExecStats.frameBufMax = Math.max(wasmExecStats.frameBufMax, nb.length); }
			}
			const { value, done } = await this.#r.read();
			if (done) return null;
			if (this.#off) { this.#buf.copyWithin(0, this.#off, this.#have); this.#have -= this.#off; this.#off = 0; }
			if (this.#have + value.length > this.#buf.length) { const nb = new Uint8Array(Math.max(this.#buf.length * 2, this.#have + value.length)); nb.set(this.#buf.subarray(0, this.#have)); this.#buf = nb; wasmExecStats.frameBufMax = Math.max(wasmExecStats.frameBufMax, nb.length); }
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

/** A run not admitted: tell the program's stderr why and exit NOT_ADMITTED, before the program has run. */
async function refuse(writer: WritableStreamDefaultWriter<Uint8Array>, sys: Sys, why: string, row: Record<string, unknown>): Promise<void> {
	wasmExecStats.refusals++;
	wasmExecStats.runs.push({ ...row, refused: why, vmIsolate: isolateId() });
	if (wasmExecStats.runs.length > 20) wasmExecStats.runs.shift();
	const m = new TextEncoder().encode(`kwrun: not admitted: ${why}\n`), q = new Uint8Array(16 + m.length), qv = new DataView(q.buffer);
	qv.setUint32(0, 12 + m.length, true); qv.setUint32(4, 2, true); qv.setUint32(8, 2, true); qv.setUint32(12, m.length, true); q.set(m, 16);
	await sys(q);
	const ex = new Uint8Array(12), ev = new DataView(ex.buffer);
	ev.setUint32(0, 8, true); ev.setUint32(4, 1, true); ev.setUint32(8, NOT_ADMITTED, true);
	await writer.write(ex);
}

async function handle(conn: VsockConnection, bucket: R2Bucket, host: Launcher): Promise<void> {
	wasmExecStats.conns++;
	const frames = new Frames(conn.readable), writer = conn.writable.getWriter();
	let vsMs = 0, runIn = 0, runOut = 0;
	// One request at a time: the shim awaits each reply before it sends the next request.
	const sys: Sys = async (frame) => {
		if (frame.length === 8 && frame[4] === 0xfe && frame[5] === 0xff) return PONG; // kwhost.ping(2): to this isolate and back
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
		if (h.size > MAX_WASM) return await refuse(writer, sys, `module of ${h.size} B > ${MAX_WASM} B (MAX_WASM: WasmHost holds the whole module while the Loader compiles it)`, { argv0: h.argv[0], bytes: h.size });
		const have = await bucket.head(key), headMs = Math.round(performance.now() - t0);
		const uploadMs = have !== null && have.size === h.size ? null : await upload(bucket, key, h, sys);
		const upIn = runIn; runIn = 0; runOut = 0; vsMs = 0;
		const res = await host.run({ key, id: loaderId(h.sha), argv: h.argv, environ: h.environ, sys }).catch((x: unknown) => {
			wasmExecStats.runs.push({ argv0: h.argv[0], bytes: h.size, sha: h.sha.slice(0, 16), uploadMs, error: String(x).slice(0, 300), vmIsolate: isolateId(), vsockMs: Math.round(vsMs), hostMs: Math.round(performance.now() - t0) });
			throw x;
		});
		if (res.kind === "refused") return await refuse(writer, sys, `memory budget ${BUDGET} B: ${res.refusals.map((r) => `isolate ${r.iso} needs ${r.need} B, has ${r.free} B free (module ${r.fixed} B, committed ${r.committed} B)`).join("; ")}`, { argv0: h.argv[0], bytes: h.size, refusals: res.refusals, host: res.host });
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

/** One section of a module: id, where it starts (its id byte), where its body starts, where it ends. */
interface Section { id: number; start: number; body: number; end: number }
type Patched = { kind: "ok"; prefix: Uint8Array; cut: number; minPages: number } | { kind: "more" } | { kind: "unsupported"; why: string };
const uleb = (b: Uint8Array, o: number): [number, number] => {
	let v = 0, k = 0, x = 0x80;
	for (; x & 0x80; k += 7) { x = b[o++] ?? 0; v += (x & 0x7f) * 2 ** k; }
	return [v, o];
};
const encUleb = (n: number): number[] => {
	const a: number[] = [];
	for (let m = n, go = true; go; ) { const x = m & 0x7f; m = Math.floor(m / 128); go = m > 0; a.push(go ? x | 0x80 : x); }
	return a;
};
const asciiName = (s: string): number[] => [...encUleb(s.length), ...Array.from(s, (c) => c.charCodeAt(0))];
/** Sections up to (and including) the memory section, from a module's first bytes; `null` when they run past `b`. */
function sections(b: Uint8Array): Section[] | null {
	const out: Section[] = [];
	for (let o = 8; o < b.length; ) {
		const id = b[o] ?? 0, [len, body] = uleb(b, o + 1), end = body + len;
		if (end > b.length) return null;
		out.push({ id, start: o, body, end });
		if (id === 5 || (id > 5 && id !== 0)) return out;
		o = end;
	}
	return null;
}
/** Every import's kind byte (0 func, 1 table, 2 memory, 3 global, 4 tag) in an import section body. */
function importKinds(b: Uint8Array, s: Section): number[] {
	const [n, o0] = uleb(b, s.body), kinds: number[] = [];
	let o = o0;
	const skipLimits = (p: number): number => { const f = b[p] ?? 0, [, q] = uleb(b, p + 1); return f & 1 ? uleb(b, q)[1] : q; };
	for (let i = 0; i < n; i++) {
		const [ml, a] = uleb(b, o), [fl, c] = uleb(b, a + ml), kind = b[c + fl] ?? 0, d = c + fl + 1;
		kinds.push(kind);
		o = kind === 0 ? uleb(b, d)[1] : kind === 1 ? skipLimits(d + 1) : kind === 2 ? skipLimits(d) : kind === 3 ? d + 2 : uleb(b, d + 1)[1];
	}
	return kinds;
}
/**
 * The module with its own memory turned into the import env.memory (same index 0, so exports and data segments are
 * unchanged): the loaded isolate makes that memory per run with a maximum, so memory.grow past the run's cap returns
 * -1 (malloc fails, the program exits) instead of growing the isolate past its budget. Only the sections up to the
 * memory section change: the caller appends the original bytes from `cut` on.
 */
export function patchMemory(b: Uint8Array): Patched {
	const secs = sections(b);
	if (secs === null) return { kind: "more" };
	const mem = secs.find((x) => x.id === 5), imp = secs.find((x) => x.id === 2), type = secs.find((x) => x.id === 1);
	if (mem === undefined) return { kind: "unsupported", why: "module defines no memory" };
	if (imp !== undefined && importKinds(b, imp).includes(2)) return { kind: "unsupported", why: "module imports a memory" };
	const [count, lp] = uleb(b, mem.body), flags = b[lp] ?? 0, [minPages] = uleb(b, lp + 1);
	if (count !== 1 || flags > 1) return { kind: "unsupported", why: `memory section: ${count} memories, limits flags ${flags} (shared or 64-bit)` };
	const entry = [...asciiName("env"), ...asciiName("memory"), 2, 0, ...encUleb(minPages)];
	const [n, e0] = imp === undefined ? [0, 0] : uleb(b, imp.body);
	const body = [...encUleb(n + 1), ...(imp === undefined ? [] : Array.from(b.subarray(e0, imp.end))), ...entry];
	const section = Uint8Array.from([2, ...encUleb(body.length), ...body]);
	const at = imp?.start ?? type?.end ?? 8, after = imp?.end ?? at;
	const prefix = new Uint8Array(at + section.length + (mem.start - after));
	prefix.set(b.subarray(0, at)); prefix.set(section, at); prefix.set(b.subarray(after, mem.start), at + section.length);
	return { kind: "ok", prefix, cut: mem.end, minPages };
}

/** Module bytes WasmHost holds in this isolate (budget: BUDGET); loads past it wait. */
const hostMem: HostMem = { held: 0, heldMax: 0, waitMs: 0 };
const HOST_WAIT_MS = 60_000;
async function hostTake(n: number): Promise<void> {
	const t = performance.now();
	while (hostMem.held + n > BUDGET) {
		if (performance.now() - t > HOST_WAIT_MS) throw new Error(`WasmHost: ${n} B of module could not be held within ${BUDGET} B for ${HOST_WAIT_MS} ms (${hostMem.held} B held)`);
		await scheduler.wait(25);
	}
	hostMem.waitMs += Math.round(performance.now() - t);
	hostMem.held += n; hostMem.heldMax = Math.max(hostMem.heldMax, hostMem.held);
}

/** The module for the Loader: patched prefix, then the rest streamed from R2 straight into one buffer of the final size. */
async function readPatched(bucket: R2Bucket, key: string): Promise<{ wasm: ArrayBuffer; minPages: number; size: number }> {
	const head = await bucket.head(key);
	if (head === null) throw new Error(`no module ${key}`);
	const probe = async (len: number): Promise<Patched> => {
		const o = await bucket.get(key, { range: { offset: 0, length: Math.min(len, head.size) } });
		if (o === null) throw new Error(`no module ${key}`);
		return patchMemory(new Uint8Array(await o.arrayBuffer()));
	};
	const p0 = await probe(64 << 10), p = p0.kind === "more" ? await probe(1 << 20) : p0;
	if (p.kind !== "ok") throw new Error(`module ${key}: ${p.kind === "more" ? "memory section not in the first 1 MiB" : p.why}`);
	const out = new Uint8Array(p.prefix.length + head.size - p.cut);
	out.set(p.prefix);
	const rest = await bucket.get(key, { range: { offset: p.cut } });
	if (rest === null) throw new Error(`no module ${key}`);
	const r = rest.body.getReader();
	let at = p.prefix.length;
	for (let c = await r.read(); !c.done; c = await r.read()) {
		if (at + c.value.length > out.length) throw new Error(`module ${key} longer than its head size`);
		out.set(c.value, at); at += c.value.length;
	}
	if (at !== out.length) throw new Error(`module ${key}: ${at} of ${out.length} B`);
	return { wasm: out.buffer, minPages: p.minPages, size: head.size };
}

/**
 * The Loader's caller, in an isolate without a guest: reads wasm/<sha256> from R2 only when the Loader asks for the
 * code (the first run of an id in a process), holds it while the Loader takes it, and relays the program's
 * syscalls to the VM's `sys`. A run its loaded isolate refuses (budget) goes to a new isolate (a fresh id) when
 * it would fit an empty one; otherwise it is refused.
 */
export class WasmHost extends WorkerEntrypoint<Env> {
	async run(a: { key: string; id: string } & ProgArgs): Promise<HostRun | HostRefused> {
		const t0 = performance.now(), e0 = Date.now(), bucket = this.env.GOLDEN;
		let load: ModuleLoad = { kind: "cached" }, cbAt: number | null = null;
		const attempt = (id: string): Promise<RunResult | Refused> => this.env.LOADER.get(id, async () => {
			cbAt = Date.now();
			const t = performance.now(), head = await bucket.head(a.key);
			if (head === null) throw new Error(`no module ${a.key}`);
			if (head.size > MAX_WASM) throw new Error(`module of ${head.size} B > ${MAX_WASM} B`);
			await hostTake(head.size);
			try {
				const m = await readPatched(bucket, a.key);
				load = { kind: "fetched", bytes: m.size, fetchMs: Math.round(performance.now() - t), minPages: m.minPages };
				const meta = `export default ${JSON.stringify({ moduleBytes: m.size, minPages: m.minPages })};`;
				return { compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules: { "main.js": SHIM, "meta.js": meta, "prog.wasm": { wasm: m.wasm } }, globalOutbound: null };
			} finally { hostMem.held -= head.size; }
		}).getEntrypoint().run({ argv: a.argv, environ: a.environ, sys: a.sys }).catch((x: unknown) => {
			// An error of the loaded program's isolate (e.g. its memory limit) is told apart from one of this isolate.
			throw new Error(`loaded isolate (${load.kind}, host ${isolateId()}, ${Math.round(performance.now() - t0)} ms): ${String(x)}`);
		});
		const first = await attempt(a.id), refusedFirst = "refused" in first ? first.refused : null;
		const res = refusedFirst !== null && refusedFirst.fits ? await attempt(`${a.id}-${crypto.randomUUID()}`) : first;
		if ("refused" in res) return { kind: "refused", refusals: refusedFirst !== null && refusedFirst !== res.refused ? [refusedFirst, res.refused] : [res.refused], host: { ...hostMem } };
		const rel = (x: number): number => x - e0;
		const hops: Hops = { loaderCb: cbAt === null ? null : rel(cbAt), enter: rel(res.at.enter), inst: rel(res.at.inst), firstSys: res.at.firstSys ? rel(res.at.firstSys) : -1, end: rel(res.at.end), returned: rel(Date.now()) };
		return { ...res, kind: "ran", load, refusedFirst, launchMs: Math.round(performance.now() - t0), hostIsolate: isolateId(), shim: shimId(), hostVersion: this.env.VERSION?.id ?? null, hops, host: { ...hostMem } };
	}
}

// The loaded isolate's main module: the shim's source (src/wasi-shim.ts) and an entrypoint around it that admits a
// run against the isolate's memory budget. A bundler that keeps function names wraps functions in __name(): defined
// here, since the text leaves the bundle.
//
// Admission: a run needs its wasm memory cap (env KWMEM=<MiB>, default 32) + write mirror window (KWWM, <= 16 MiB) +
// read cache (KWRC) + WHOLE_CAP + IO_RESERVE; it runs here only if that is free of BUDGET after the module (FIXED),
// the needs of the runs in progress, and memories of ended runs not yet collected (WeakRef). Otherwise it is refused
// (fits: whether it would fit an empty isolate) and WasmHost tries a new one. Each run's memory is imported (WasmHost
// patched the module) with maximum = its cap: memory.grow past it returns -1, so the program sees malloc fail and
// exits; the isolate is never pushed past its budget. A memory is never reused: wasi-libc's malloc grows from the
// memory's current end, so a reused memory leaks its old size into each run.
const SHIM = `import { WorkerEntrypoint } from "cloudflare:workers";
import mod from "./prog.wasm";
import meta from "./meta.js";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
const __name = (f) => f;
const wasiRun = ${(wasiRun as (...a: unknown[]) => unknown).toString()};
const SHIM_REV = "i67b64";
const MiB = 1048576, BUDGET = ${BUDGET}, FIXED = meta.moduleBytes, PAGE = 65536;
const WHOLE_CAP = ${WHOLE_CAP}, IO_RESERVE = ${IO_RESERVE};
// id: set at the first run (random values are not allowed in global scope)
const iso = { id: "", reserved: 0, dropped: [], runs: 0, refused: 0 };
const droppedBytes = () => { iso.dropped = iso.dropped.filter((w) => w.deref()); return iso.dropped.reduce((a, w) => { const m = w.deref(); return a + (m ? m.buffer.byteLength : 0); }, 0); };
const mibEnv = (environ, k, d) => { const e = environ.find((x) => x.startsWith(k + "=")); const n = e ? Number(e.slice(k.length + 1)) : d; return Number.isFinite(n) && n >= 0 ? n : d; };
const needOf = (environ) => {
	const capPages = Math.max(Math.ceil(mibEnv(environ, "KWMEM", 32) * MiB / PAGE), meta.minPages);
	const rc = (environ.find((e) => e.startsWith("KWRC=")) ?? "").slice(5).split("x").map(Number);
	const rcBytes = rc[0] > 0 ? (rc[0] << 10) * (rc[1] > 0 ? rc[1] : 16) : 0;
	const wmBytes = Math.min(mibEnv(environ, "KWWM", 0), 16) * MiB;
	return { capPages, need: capPages * PAGE + wmBytes + rcBytes + WHOLE_CAP + IO_RESERVE };
};
const stderr = async (sys, text) => {
	const b = new TextEncoder().encode(text), f = new Uint8Array(16 + b.length), v = new DataView(f.buffer);
	v.setUint32(0, 12 + b.length, true); v.setUint32(4, 2, true); v.setUint32(8, 2, true); v.setUint32(12, b.length, true); f.set(b, 16);
	try { await sys(f); } catch {}
};
export default class extends WorkerEntrypoint {
	async run(a) {
		if (!iso.id) iso.id = crypto.randomUUID().slice(0, 8);
		const enter = Date.now(), { capPages, need } = needOf(a.environ);
		const committed = iso.reserved + droppedBytes(), free = BUDGET - FIXED - committed;
		if (need > free) { iso.refused++; return { refused: { need, free, budget: BUDGET, fixed: FIXED, committed, fits: need <= BUDGET - FIXED, iso: iso.id } }; }
		const memory = new WebAssembly.Memory({ initial: meta.minPages, maximum: capPages });
		iso.reserved += need; iso.runs++;
		const adm = { need, free, committed, capBytes: capPages * PAGE };
		try {
			const r = await wasiRun(mod, { argv: a.argv, environ: a.environ, sys: a.sys, memory, wholeCap: WHOLE_CAP }, zlib, createHash);
			// A failed run whose memory reached its cap: say so (memory.grow returned -1 there).
			const atCap = r.code !== 0 && adm.capBytes - memory.buffer.byteLength < 2 * MiB;
			if (atCap) await stderr(a.sys, "kwrun: wasm memory reached its cap of " + adm.capBytes + " B (KWMEM=" + (adm.capBytes / MiB) + " MiB, isolate budget " + BUDGET + " B): memory.grow failed, exit " + r.code + "\\n");
			return { ...r, atCap, adm, iso: iso.id, isoRuns: iso.runs, isoRefused: iso.refused, budget: BUDGET, fixed: FIXED, shimRev: SHIM_REV, at: { enter, inst: r.at.inst, firstSys: r.at.firstSys, end: Date.now() } };
		} finally {
			iso.reserved -= need;
			iso.dropped.push(new WeakRef(memory));
		}
	}
}
`;
