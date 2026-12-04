// @ts-nocheck -- ported prototype (experiments-2026-11-29 nodeperf); strict-mode cleanup (noUncheckedIndexedAccess) is follow-up work.
// SPDX-License-Identifier: MIT
// knode host side (nodeperf M1): guest `knode` connects to vsock port 1030; its JS runs in a dynamic worker
// (Worker Loader) built from rt.txt plus the module sources fetched from the guest; every fs call and stdio
// goes back to the guest process over the connection. Design: experiments/nodeperf/DESIGN.md on the experiments-2026-11-29 branch. Off unless KNODE=1 and a LOADER binding.
import { RpcTarget } from "cloudflare:workers";
import RT from "./rt.gen.ts";
import { makeEsm } from "./esm.ts";
import { Overlay, parseDeps, type DepManifest } from "./overlay.ts";
import type { KernelInstance } from "../../unkernel/js/core/instance.ts";

export const KNODE_PORT = 1030;
type Loader = { get(id: string, f: () => unknown): { getEntrypoint(): { run(inp: unknown): Promise<RunResult> } } };
type RunResult = { ck?: CkRun; misses?: { op: string; path: string }[]; code?: number; effects?: Effect[]; ms: number; counts?: { o1: number; o2: number; ops: number }; epoch?: number };
type Effect = { k: "out"; fd: number; data: string } | { k: "write"; path: string; flags: number; data: Uint8Array } | { k: "mkdir"; path: string; mode: number; tolerant?: boolean } | { k: "unlink"; path: string } | { k: "rmdir"; path: string } | { k: "rename"; from: string; path: string };
export type CkRun = { packs: number; bytes: number; hits: number; misses: number; ms: number; files: number };
export type KnodeStat = { deps?: { trees: number; answered: number; marked: number; ranges: number; rangeBytes: number; error: string | null }; ck?: { tree: string; root: string; files: number; marked: number; packs: number; packBytes: number; packHits: number; packMisses: number; ms: number; error?: string }; argv: string[]; attempts: number; runMs: number[]; fetches: number; fetchMs: number; loadIds: number; totalMs: number; code: number; bytesIn: number; rounds?: number; prefetchMs?: number; missLog?: string[]; learned?: number; cacheHits?: number; esm?: boolean; escalated?: string[]; unresolved?: string[]; esmMs?: number; modules?: number; fsBytes?: number; bufPeak?: number };

const ERRNO: Record<number, string> = { 1: "EPERM", 2: "ENOENT", 5: "EIO", 13: "EACCES", 17: "EEXIST", 20: "ENOTDIR", 21: "EISDIR", 22: "EINVAL", 36: "ENAMETOOLONG", 39: "ENOTEMPTY", 40: "ELOOP" };
const enc = new TextEncoder(), dec = new TextDecoder();
/** Learned prefetch: what a command (cwd + argv) fetched last time, fetched up front in one batch next time.
 * Only a hint: every fetched answer is still the guest's current one. Lives as long as the DO isolate. */
const learned = new Map<string, { op: string; path: string }[]>();
/** Content cache: file bytes by path, valid while the guest's stat (dev, ino, size, mtime, ctime) is unchanged. */
const content = new Map<string, { key: string; data: Uint8Array }>();
let contentBytes = 0;
// 4 MiB: the VM DO isolate shares its 128 MB limit with the guest's wasm memory (128 MiB guest + 64 MiB cache reset the
// isolate in production while saving disk blocks, 2026-12-01; a 64 MiB guest plus a 43 MB file view reset it, 2026-12-03).
const CONTENT_MAX = 4 << 20;
/** Bytes of file content one session may hold (its view) in the VM DO isolate: 24 MiB. Prefetch (siblings,
 * escalation) stops at this bound; a read the program asks for is always fetched. */
const VIEW_MAX = 24 << 20;
/** CheckoutCache manifests (src/index.ts CheckoutCache): tree -> { mtime, files: path -> [pack, off, len] }. A guest
 * file under the checkout root whose size and mtime equal the manifest's is the tree's immutable file: the host marks
 * it { ck: [...] } in the view (0 bytes in this isolate) and the Loader isolate reads it from Workers Cache. */
type Manifest = DepManifest;
const manifests = new Map<string, Manifest>();
type Ck = { fetch(req: string): Promise<Response> };
async function manifestOf(ck: Ck, tree: string): Promise<Manifest> {
	const m0 = manifests.get(tree); if (m0) return m0;
	const r = await ck.fetch(`https://ck/checkout/${tree}/manifest`);
	if (!r.ok) throw new Error(`CheckoutCache manifest ${tree}: HTTP ${r.status}`);
	const m = await r.json() as Manifest;
	if (manifests.size >= 4) manifests.delete(manifests.keys().next().value!);
	manifests.set(tree, m); return m;
}
const statKey = (v: unknown) => (Array.isArray(v) ? `${v[10]}:${v[3]}:${v[1]}:${v[2]}:${v[8]}` : "");

class Chan {
	#seq = 0;
	#pending = new Map<number, (r: { st: number; data: Uint8Array }) => void>();
	#handlers = new Map<number, (type: number, data: Uint8Array) => void>();
	closed = false;
	/** After the hello: read frames forever; kind 0 = reply to a request id, 1 = event on a handle. */
	startLoop() {
		void (async () => {
			try {
				for (;;) {
					const f = await this.frame();
					const dv = new DataView(f.buffer, f.byteOffset, f.byteLength);
					const kind = f[0], id = dv.getUint32(1, true);
					if (kind === 0) { const p = this.#pending.get(id); this.#pending.delete(id); p?.({ st: dv.getInt32(5, true), data: f.subarray(9) }); }
					else this.#handlers.get(id)?.(f[5], f.subarray(6));
				}
			} catch { this.closed = true; for (const p of this.#pending.values()) p({ st: -32, data: new Uint8Array(0) }); this.#pending.clear(); for (const h of this.#handlers.values()) h(255, new Uint8Array(0)); }
		})();
	}
	on(h: number, fn: (type: number, data: Uint8Array) => void) { this.#handlers.set(h, fn); }
	off(h: number) { this.#handlers.delete(h); }
	#r: ReadableStreamDefaultReader<Uint8Array>;
	#w: WritableStreamDefaultWriter<Uint8Array | string>;
	#buf = new Uint8Array(0);
	bytesIn = 0;
	/** Peak bytes the frame reader held at once (one frame plus its read-ahead). */
	bufPeak = 0;
	constructor(c: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array | string> }) { this.#r = c.readable.getReader(); this.#w = c.writable.getWriter(); }
	async #need(n: number) {
		// Chunks are collected and joined once (a frame of n bytes costs O(n), not O(n^2/chunk) of copies).
		if (this.#buf.length >= n) return;
		const parts = [this.#buf];
		let have = this.#buf.length;
		while (have < n) {
			const { value, done } = await this.#r.read();
			if (done) throw new Error("knode: guest closed the connection");
			parts.push(value); have += value.length; this.bytesIn += value.length;
		}
		const b = new Uint8Array(have); let o = 0; for (const x of parts) { b.set(x, o); o += x.length; }
		this.#buf = b; if (have > this.bufPeak) this.bufPeak = have;
	}
	async frame(): Promise<Uint8Array> {
		await this.#need(4);
		const n = new DataView(this.#buf.buffer, this.#buf.byteOffset).getUint32(0, true);
		await this.#need(4 + n);
		const f = this.#buf.slice(4, 4 + n); this.#buf = this.#buf.length === 4 + n ? new Uint8Array(0) : this.#buf.slice(4 + n);
		return f;
	}
	async send(parts: (Uint8Array | string | number[])[]) {
		const bs = parts.map((p) => (typeof p === "string" ? enc.encode(p) : p instanceof Uint8Array ? p : new Uint8Array(p)));
		const n = bs.reduce((s, b) => s + b.length, 0);
		const f = new Uint8Array(4 + n); new DataView(f.buffer).setUint32(0, n, true);
		let o = 4; for (const b of bs) { f.set(b, o); o += b.length; }
		await this.#w.write(f);
	}
	/** Many requests at once, pipelined (the guest answers in order; replies match by request id). */
	reqMany(list: [number, ...(Uint8Array | string | number[])[]][]): Promise<{ st: number; data: Uint8Array }[]> {
		return Promise.all(list.map(([op, ...parts]) => this.req(op, ...parts)));
	}
	req(op: number, ...parts: (Uint8Array | string | number[])[]): Promise<{ st: number; data: Uint8Array }> {
		if (this.closed) return Promise.resolve({ st: -32, data: new Uint8Array(0) });
		const id = ++this.#seq;
		const p = new Promise<{ st: number; data: Uint8Array }>((r) => this.#pending.set(id, r));
		void this.send([u32(id), [op], ...parts]).catch(() => {});
		return p;
	}
	/** The no-reply form [[op, ...], ...parts] with request id 0. */
	legacy(parts: (Uint8Array | string | number[])[]) { return this.send([u32(0), ...parts]); }
	/** A request with no reply (OUT, EXIT): request id 0. */
	tell(op: number, ...parts: (Uint8Array | string | number[])[]) { return this.send([u32(0), [op], ...parts]); }
}
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const z = (s: string) => s + "\0";
const errName = (st: number) => ERRNO[-st] ?? "EIO";

/** The file view in pieces under the 32 MiB RPC limit: the isolate pulls them before the run starts. */
class ViewSrc extends RpcTarget {
	#chunks: Record<string, unknown>[];
	constructor(chunks: Record<string, unknown>[]) { super(); this.#chunks = chunks; }
	chunk(i: number) { return this.#chunks[i]; }
}
function splitView(fsv: Record<string, Record<string, unknown>>) {
	const small: Record<string, Record<string, unknown>> = { ...fsv, read: {} };
	const chunks: Record<string, unknown>[] = [];
	let cur: Record<string, unknown> = {}, size = 0;
	for (const [p, v] of Object.entries(fsv.read)) {
		const n = v instanceof Uint8Array ? v.length : 16;
		if (size + n > (4 << 20) && size) { chunks.push(cur); cur = {}; size = 0; }
		cur[p] = v; size += n + p.length;
	}
	if (size) chunks.push(cur);
	return { small, chunks };
}

/** Applies effects in the guest, in order (shared by streaming and the final result). */
async function applyEffects(ch: Chan, effects: Effect[]) {
	for (const e of effects) {
		if (e.k === "out") await ch.tell(8, [e.fd], e.data);
		else if (e.k === "write") { const r = await ch.req(5, u32(e.flags), z(e.path), e.data); if (r.st < 0) { await ch.tell(8, [2], `knode: write ${e.path}: ${errName(r.st)}\n`); } }
		else if (e.k === "mkdir") { const r = await ch.req(6, u32(e.mode), z(e.path)); if (r.st < 0 && !(e.tolerant && r.st === -17)) await ch.tell(8, [2], `knode: mkdir ${e.path}: ${errName(r.st)}\n`); }
		else if (e.k === "unlink") await ch.req(7, z(e.path));
		else if (e.k === "rmdir") await ch.req(21, z(e.path));
		else if (e.k === "rename") await ch.req(22, z(e.from), z(e.path));
	}
}
type Spec = { file: string; args: string[]; cwd: string; env: Record<string, string>; stdin?: string; stdout?: string; stderr?: string; input?: Uint8Array };
const spawnParts = (sp: Spec) => { const fl = (sp.stdin === "pipe" ? 1 : 0) | (sp.stdout === "inherit" ? 2 : 0) | (sp.stderr === "inherit" ? 4 : 0) | (sp.stdin === "inherit" ? 8 : 0); const env = Object.entries(sp.env).map(([k, v]) => `${k}=${v}`); return [u32(fl), z(sp.cwd), z(String(sp.args.length + 1)), z(sp.file), ...sp.args.map(z), z(String(env.length)), ...env.map(z)]; };
/** What the isolate calls back into while a run is live. */
class Bridge extends RpcTarget {
	#ch: Chan; #st: { committed: Commit; procs: Map<number, ProcRec>; servers: Map<number, unknown> };
	constructor(ch: Chan, st: { committed: Commit; procs: Map<number, ProcRec>; servers: Map<number, unknown> }) { super(); this.#ch = ch; this.#st = st; }
	/** Streamed effects: applied now; the counts become the commit point a restart skips. */
	async emit(effects: Effect[], counts: Commit) { await applyEffects(this.#ch, effects); this.#st.committed = counts; return true; }
	/** An async child process: events go to the isolate's sink (an RPC stub). Index i: the program's i-th spawn,
	 * so a restarted run re-attaches to the process instead of starting it again. */
	async spawn(i: number, sp: Spec, sink0: { event(type: string, a?: unknown): void; dup?(): unknown }) {
		// A stub received as a parameter is disposed when this call returns: keep a duplicate.
		const sink = (sink0.dup ? sink0.dup() : sink0) as { event(type: string, a?: unknown): void };
		const old = this.#st.procs.get(i);
		if (old) { old.sink = sink; for (const [t, a] of old.log) sink.event(t, a); return { pid: old.pid, h: old.h }; }
		const r = await this.#ch.req(11, ...spawnParts(sp));
		if (r.st < 0) return { error: errName(r.st) };
		const dv = new DataView(r.data.buffer, r.data.byteOffset);
		const rec: ProcRec = { h: dv.getUint32(0, true), pid: dv.getUint32(4, true), sink, log: [] };
		this.#st.procs.set(i, rec);
		this.#ch.on(rec.h, (type, data) => {
			const ev: [string, unknown] = type === 1 ? ["stdout", data.slice()] : type === 2 ? ["stderr", data.slice()] : type === 3 ? ["exit", new DataView(data.buffer, data.byteOffset).getInt32(0, true)] : ["exit", 255];
			rec.log.push(ev);
			if (ev[0] === "exit") { this.#ch.off(rec.h); const sk = rec.sink as { [Symbol.dispose]?: () => void }; queueMicrotask(() => { try { sk[Symbol.dispose]?.(); } catch {} }); }
			try { void Promise.resolve(rec.sink.event(ev[0], ev[1])).catch(() => {}).finally(() => this.wake()); } catch {}
		});
		return { pid: rec.pid, h: rec.h };
	}
	/** A guest TCP listener; accepted connections and their bytes go to the isolate's sink. */
	async listen(port: number, host: string, sink0: { event(t: string, a?: unknown): void; dup?(): unknown }) {
		const sink = (sink0.dup ? sink0.dup() : sink0) as { event(t: string, a?: unknown): void };
		const r = await this.#ch.req(15, u32(port), z(host || "0.0.0.0"));
		if (r.st < 0) return { error: errName(r.st) };
		const dv = new DataView(r.data.buffer, r.data.byteOffset);
		const h = dv.getUint32(0, true), bound = dv.getUint32(4, true);
		this.#ch.on(h, (type, data) => {
			if (type !== 4) return;
			const d2 = new DataView(data.buffer, data.byteOffset);
			const c = d2.getUint32(0, true), pport = d2.getUint32(4, true), ip = dec.decode(data.subarray(8, data.indexOf(0, 8)));
			this.#conn(c, sink);
			this.#deliver(sink, "accept", { h: c, port: pport, ip });
		});
		return { h, port: bound };
	}
	/** An outbound guest TCP connection. */
	async connect(port: number, host: string, sink0: { event(t: string, a?: unknown): void; dup?(): unknown }) {
		const sink = (sink0.dup ? sink0.dup() : sink0) as { event(t: string, a?: unknown): void };
		const r = await this.#ch.req(19, u32(port), z(host || "127.0.0.1"));
		if (r.st < 0) return { error: errName(r.st) };
		const h = new DataView(r.data.buffer, r.data.byteOffset).getUint32(0, true);
		this.#conn(h, sink);
		return { h };
	}
	#conn(h: number, sink: { event(t: string, a?: unknown): void }) {
		this.#ch.on(h, (type, data) => {
			if (type === 1) this.#deliver(sink, "data", { h, d: data.slice() });
			else { this.#ch.off(h); this.#deliver(sink, "end", { h }); }
		});
	}
	// Events to one sink keep their order: each waits for the previous delivery.
	#q = new Map<unknown, Promise<unknown>>();
	#deliver(sink: { event(t: string, a?: unknown): void }, t: string, a: unknown) {
		const prev = this.#q.get(sink) ?? Promise.resolve();
		const next = prev.then(() => sink.event(t, a)).catch(() => {}).finally(() => this.wake());
		this.#q.set(sink, next);
	}
	async send(h: number, data: Uint8Array) { return (await this.#ch.req(16, u32(h), data)).st; }
	async shut(h: number) { return (await this.#ch.req(17, u32(h))).st; }
	async close(h: number) { this.#ch.off(h); return (await this.#ch.req(18, u32(h))).st; }
	#wakers: (() => void)[] = [];
	wake() { const w = this.#wakers.splice(0); for (const f of w) f(); }
	/** A long poll the isolate keeps open while it waits on events (else workerd cancels it as hung). */
	idle(ms = 2000) { return new Promise<boolean>((r) => { const t = setTimeout(() => r(false), ms); this.#wakers.push(() => { clearTimeout(t); r(true); }); }); }
	async stdin(h: number, data: Uint8Array) { return (await this.#ch.req(12, u32(h), data)).st; }
	async stdinEnd(h: number) { return (await this.#ch.req(13, u32(h))).st; }
	async kill(h: number, sig: number) { return (await this.#ch.req(14, u32(h), u32(sig))).st; }
}
type ProcRec = { h: number; pid: number; sink: { event(type: string, a?: unknown): void }; log: [string, unknown][] };
type Commit = { o1: number; o2: number; ops: number };
/** spawnSync: run it to the end and collect its output. */
async function spawnSync(ch: Chan, sp: Spec): Promise<{ status: number | null; stdout: Uint8Array; stderr: Uint8Array; error?: string }> {
	const r = await ch.req(11, ...spawnParts({ ...sp, stdin: sp.input ? "pipe" : sp.stdin === "inherit" ? "inherit" : "ignore" }));
	if (r.st < 0) return { status: null, stdout: new Uint8Array(0), stderr: new Uint8Array(0), error: errName(r.st) };
	const h = new DataView(r.data.buffer, r.data.byteOffset).getUint32(0, true);
	const out: Uint8Array[] = [], err: Uint8Array[] = [];
	const done = new Promise<number>((res) => ch.on(h, (type, data) => { if (type === 1) out.push(data.slice()); else if (type === 2) err.push(data.slice()); else { ch.off(h); res(type === 3 ? new DataView(data.buffer, data.byteOffset).getInt32(0, true) : 255); } }));
	if (sp.input) { await ch.req(12, u32(h), sp.input); await ch.req(13, u32(h)); }
	const status = await done;
	const cat = (l: Uint8Array[]) => { const n = l.reduce((a, b) => a + b.length, 0), o = new Uint8Array(n); let k = 0; for (const b of l) { o.set(b, k); k += b.length; } return o; };
	return { status, stdout: cat(out), stderr: cat(err) };
}

/** One guest `knode` process. */
async function session(conn: Parameters<Parameters<NonNullable<KernelInstance["vsock"]>["listen"]>[1] & {}>[0], loader: Loader, log: (m: string) => void, done: (s: KnodeStat) => void, ckb: Ck | null) {
	const T0 = Date.now();
	const ch = new Chan(conn);
	const hello = dec.decode(await ch.frame()).split("\0");
	if (hello[0] !== "KNODE2") throw new Error("knode: bad hello (an old knode binary?)");
	ch.startLoop();
	let i = 1;
	const cwd = hello[i++]; const argc = Number(hello[i++]); const gargv = hello.slice(i, i + argc); i += argc;
	const envc = Number(hello[i++]); const env = Object.fromEntries(hello.slice(i, i + envc).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
	// node's command line: options, then the script (or -e/-p) and its arguments.
	const execArgv: string[] = []; let evalSrc: string | undefined, print = false, script: string | undefined, k = 1;
	for (; k < gargv.length; k++) {
		const a = gargv[k];
		if (a === "-e" || a === "--eval" || a === "-p" || a === "--print") { evalSrc = gargv[++k]; print = a === "-p" || a === "--print"; execArgv.push(a, evalSrc); k++; break; }
		if (a === "--") { k++; script = gargv[k++]; break; }
		if (a.startsWith("-")) { execArgv.push(a); continue; }
		script = a; k++; break;
	}
	const rest = gargv.slice(k);
	const knodePath = gargv[0].startsWith("/") ? gargv[0] : env.KNODE_PATH ?? "/usr/local/bin/knode";
	let fsv: Record<string, Record<string, unknown>> = { read: {}, stat: {}, lstat: {}, readdir: {}, realpath: {} };
	const mods = new Map<string, string>();
	const fetchedLog: { op: string; path: string }[] = [];
	const live = { committed: { o1: 0, o2: 0, ops: 0 } as Commit, procs: new Map<number, ProcRec>(), servers: new Map<number, unknown>() };
	const spawned: Record<string, unknown> = {}; // sync spawn i -> result
	const layers: Record<string, Record<string, unknown>>[] = []; // fs view after sync spawn k (epoch k + 1)
	const stat: KnodeStat = { argv: gargv, attempts: 0, runMs: [], fetches: 0, fetchMs: 0, loadIds: 0, totalMs: 0, code: 0, bytesIn: 0 };
	// KNODE_CHECKOUT=<tree id: 40 or 64 hex>@<root>: the checkout at <root> is the tree's (tools/prod-bench.mjs uploads its packs).
	let man: Manifest | null = null, ckRoot = "";
	const ckm = /^([0-9a-f]{40}|[0-9a-f]{64})@(\/[^\0]*)$/.exec(env.KNODE_CHECKOUT ?? "");
	if (ckm && ckb) { try { man = await manifestOf(ckb, ckm[1]); ckRoot = ckm[2].replace(/\/+$/, ""); stat.ck = { tree: ckm[1], root: ckRoot, files: Object.keys(man.files).length, marked: 0, packs: 0, packBytes: 0, packHits: 0, packMisses: 0, ms: 0 }; } catch (e) { stat.ck = { tree: ckm[1], root: ckm[2], files: 0, marked: 0, packs: 0, packBytes: 0, packHits: 0, packMisses: 0, ms: 0, error: String(e).slice(0, 200) }; } }
	// KNODE_DEPS=<id>@<dir>,...: <dir>/node_modules is a host-materialized tree (overlay.ts), answered here, never
	// from the guest's disk (which does not have it). A bad spec or a missing manifest fails the command.
	const ovs: Overlay[] = [];
	let ovError: string | null = null;
	const dspec = parseDeps(env.KNODE_DEPS);
	if (typeof dspec === "string") ovError = dspec;
	else if (dspec.length && !ckb) ovError = "KNODE_DEPS without a CheckoutCache binding";
	else for (const d of dspec) { try { ovs.push(new Overlay(d, await manifestOf(ckb!, d.id))); } catch (e) { ovError = `KNODE_DEPS ${d.id.slice(0, 12)}: ${String((e as Error)?.message ?? e).slice(0, 300)}`; break; } }
	stat.deps = { trees: ovs.length, answered: 0, marked: 0, ranges: 0, rangeBytes: 0, error: ovError };
	const OV_PAR = 32;
	const ovOf = (p: string): Overlay | null => { let best: Overlay | null = null; for (const o of ovs) if (o.covers(p) && (!best || o.root.length > best.root.length)) best = o; return best; };
	/** Answer the overlay's part of a batch: metadata from the manifest, reads as markers (ckOk) or range reads. */
	async function ovBatch(todo: { op: string; path: string }[], ckOk: boolean): Promise<{ op: string; path: string }[]> {
		const rest: { op: string; path: string }[] = [], ranges: { m: { op: string; path: string }; o: Overlay; e: [string, number, number] }[] = [];
		for (const m of todo) {
			const o = ovOf(m.path);
			if (!o) { rest.push(m); continue; }
			stat.deps!.answered++;
			if (m.op === "stat" || m.op === "lstat") fsv[m.op][m.path] = o[m.op](m.path);
			else if (m.op === "readdir") fsv.readdir[m.path] = o.readdir(m.path);
			else if (m.op === "realpath") fsv.realpath[m.path] = o.realpath(m.path);
			else if (m.op === "read" || m.op === "module") {
				fsv.stat[m.path] ??= o.stat(m.path);
				const e = o.file(m.path);
				if (typeof e === "string") fsv.read[m.path] = e;
				else if (ckOk && m.op === "read") { fsv.read[m.path] = { ck: e, t: o.id }; stat.deps!.marked++; }
				else ranges.push({ m, o, e });
			}
			else rest.push(m);
		}
		// At most OV_PAR range reads at once (each is one CheckoutCache subrequest, usually a Workers Cache hit).
		for (let i = 0; i < ranges.length; i += OV_PAR) await Promise.all(ranges.slice(i, i + OV_PAR).map(async ({ m, o, e }) => {
			if (e[2] === 0) { fsv.read[m.path] = new Uint8Array(0); if (m.op === "module") mods.set(m.path, ""); return; }
			const r = await ckb!.fetch(`https://ck/checkout/${o.id}/${e[0]}/${e[1]}/${e[2]}`);
			if (!r.ok) { fsv.read[m.path] = "EIO"; await r.body?.cancel(); return; }
			const d = new Uint8Array(await r.arrayBuffer());
			if (d.length !== e[2]) { fsv.read[m.path] = "EIO"; return; }
			fsv.read[m.path] = d; stat.deps!.ranges++; stat.deps!.rangeBytes += d.length;
			if (m.op === "module") mods.set(m.path, dec.decode(d));
		}));
		return rest;
	}
	/** The manifest entry for a path whose guest stat says it is the checkout's file, else null. */
	const ckOf = (p: string, sv: unknown) => {
		if (!man || !p.startsWith(ckRoot + "/") || !Array.isArray(sv)) return null;
		const e = man.files[p.slice(ckRoot.length + 1)];
		return e && sv[1] === e[2] && sv[2] === man.mtime && ((sv[0] as number) & 0o170000) === 0o100000 ? e : null;
	};
	const resolve = (p: string) => norm(p.startsWith("/") ? p : cwd + "/" + p);
	const OPN: Record<string, number> = { read: 1, module: 1, stat: 2, lstat: 3, readdir: 4, realpath: 10 };
	const parseDir = (d: Uint8Array) => { const out: [string, string][] = []; let o = 0; while (o < d.length) { const t2 = String.fromCharCode(d[o]); const e = d.indexOf(0, o + 1); out.push([t2, dec.decode(d.subarray(o + 1, e))]); o = e + 1; } return out; };
	const table = (op: string) => (op === "module" ? "read" : op);
	const known = (op: string, p: string) => (op === "module" ? mods.has(p) || typeof fsv.read[p] === "string" : fsv[table(op)][p] !== undefined);
	/** Fetch these from the guest in one pipelined batch (skips what is known). */
	async function batch(list: { op: string; path: string }[], ckOk = false) {
		const seen = new Set<string>();
		const todo = list.filter((m) => { const key = m.op + "\0" + m.path; if (seen.has(key) || known(m.op, m.path)) return false; seen.add(key); return true; });
		fetchedLog.push(...todo);
		if (!todo.length) return;
		const t = Date.now();
		if (ovs.length) { const rest = await ovBatch(todo, ckOk); todo.length = 0; todo.push(...rest); if (!todo.length) { stat.fetchMs += Date.now() - t; return; } }
		// Reads: stat first (pipelined), then serve unchanged files from the content cache.
		const needStat = todo.filter((m) => (m.op === "read" || m.op === "module") && fsv.stat[m.path] === undefined);
		if (needStat.length) { const rs0 = await ch.reqMany(needStat.map((m) => [2, z(m.path)])); needStat.forEach((m, n) => { fsv.stat[m.path] = rs0[n].st < 0 ? errName(rs0[n].st) : dec.decode(rs0[n].data).split(" ").map(Number); }); stat.fetches += needStat.length; }
		for (let n = todo.length - 1; n >= 0; n--) {
			const m = todo[n];
			if (m.op !== "read" && m.op !== "module") continue;
			const sv = fsv.stat[m.path];
			if (typeof sv === "string") { fsv.read[m.path] = sv; todo.splice(n, 1); continue; }
			const ce = ckOk && m.op === "read" ? ckOf(m.path, sv) : null;
			if (ce) { fsv.read[m.path] = { ck: ce }; todo.splice(n, 1); stat.ck!.marked++; continue; }
			const c = content.get(m.path);
			if (c && c.key === statKey(sv)) { fsv.read[m.path] = c.data; if (m.op === "module") mods.set(m.path, dec.decode(c.data)); todo.splice(n, 1); stat.cacheHits = (stat.cacheHits ?? 0) + 1; }
		}
		if (!todo.length) { stat.fetchMs += Date.now() - t; return; }
		stat.fetches += todo.length; stat.rounds = (stat.rounds ?? 0) + 1;
		const rs = await ch.reqMany(todo.map((m) => [OPN[m.op], z(m.path)]));
		todo.forEach((m, n) => {
			const r = rs[n];
			if (r.st < 0) { fsv[table(m.op)][m.path] = errName(r.st); return; }
			if (m.op === "read" || m.op === "module") {
				const d = r.data.slice(); fsv.read[m.path] = d;
				if (m.op === "module") mods.set(m.path, dec.decode(d));
				const k = statKey(fsv.stat[m.path]);
				if (k && d.length < (1 << 20)) { const old = content.get(m.path); if (old) contentBytes -= old.data.length; content.set(m.path, { key: k, data: d }); contentBytes += d.length; while (contentBytes > CONTENT_MAX) { const [p0, v0] = content.entries().next().value!; content.delete(p0); contentBytes -= v0.data.length; } }
			}
			else if (m.op === "stat" || m.op === "lstat") fsv[m.op][m.path] = dec.decode(r.data).split(" ").map(Number);
			else if (m.op === "readdir") fsv.readdir[m.path] = parseDir(r.data);
			else if (m.op === "realpath") fsv.realpath[m.path] = dec.decode(r.data);
		});
		stat.fetchMs += Date.now() - t;
	}
	const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
	const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
	/** Answer what the parent directory's listing already decides (a name that is not there, a parent that is missing). */
	function decide(op: string, p: string): boolean {
		if (p === "/" || op === "readdir" || op === "realpath") return false;
		const l = fsv.readdir[dirOf(p)];
		if (l === undefined) return false;
		const err = typeof l === "string" ? (l === "ENOTDIR" ? "ENOTDIR" : "ENOENT") : l.some(([, n]) => n === baseOf(p)) ? null : "ENOENT";
		if (!err) return false;
		fsv[table(op)][p] = err;
		if (op === "stat") fsv.lstat[p] ??= err;
		fetchedLog.push({ op, path: p });
		return true;
	}
	const SIB_MAX = 512 << 10, SIB_BUDGET = 4 << 20;
	const viewBytes = () => { let n = 0; for (const v of Object.values(fsv.read)) if (v instanceof Uint8Array) n += v.length; return n; };
	/** A directory's entries in name order, starting at `from` (programs walk sorted lists: test data, slices). */
	const fromName = (l: [string, string][], from: string) => { const s2 = [...l].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)); const i0 = s2.findIndex(([, n]) => n >= from); return i0 < 0 ? s2 : [...s2.slice(i0), ...s2.slice(0, i0)]; };
	/** One round of misses: list the parent directories, decide what the listings decide, then fetch the rest plus
	 * likely next reads (every entry's stat; for a read, the siblings with the same extension, within a budget). */
	async function resolveMisses(misses: { op: string; path: string }[], ckOk = false) {
		await batch([...new Set(misses.filter((m) => m.op !== "readdir" && m.path !== "/").map((m) => dirOf(m.path)))].map((d) => ({ op: "readdir", path: d })));
		const next: { op: string; path: string }[] = [];
		const dirs = new Set<string>();
		for (const m of misses) {
			if (known(m.op, m.path) || decide(m.op, m.path)) continue;
			next.push(m);
			if (m.op !== "readdir") dirs.add(dirOf(m.path));
		}
		for (const d of dirs) {
			const l = fsv.readdir[d];
			if (!Array.isArray(l) || l.length > 400) continue;
			for (const [, n] of l) next.push({ op: "stat", path: (d === "/" ? "" : d) + "/" + n });
		}
		await batch(next, ckOk);
		if (env.KNODE_NOPREFETCH) return;
		// Sibling reads: a file read in a directory suggests its siblings of the same kind (lib.*.d.ts, a package's .js).
		const sib: { op: string; path: string }[] = [];
		let budget = Math.min(SIB_BUDGET, VIEW_MAX - viewBytes());
		for (const m of misses) {
			if (m.op !== "read" && m.op !== "module") continue;
			const d = dirOf(m.path), l = fsv.readdir[d], ext = m.path.slice(m.path.lastIndexOf("."));
			if (!Array.isArray(l) || ext.includes("/")) continue;
			for (const [t2, n] of fromName(l, baseOf(m.path))) {
				const q = (d === "/" ? "" : d) + "/" + n;
				const st2 = fsv.stat[q];
				if (t2 !== "f" || !n.endsWith(ext) || !Array.isArray(st2) || (st2[1] as number) > SIB_MAX || fsv.read[q] !== undefined) continue;
				if (!(ckOk && ckOf(q, st2)) && (budget -= st2[1] as number) < 0) break;
				sib.push({ op: m.op === "module" && ext.match(/^\.c?js$/) ? "module" : "read", path: q });
			}
		}
		await batch(sib, ckOk);
		// Escalation: a directory that keeps missing reads (a loop over its files) is fetched whole.
		const esc: { op: string; path: string }[] = [];
		for (const m of misses) {
			if (m.op !== "read" && m.op !== "module") continue;
			const d = dirOf(m.path);
			const n = (dirMisses.get(d) ?? 0) + 1; dirMisses.set(d, n);
			if (n !== 2) continue;
			const l = fsv.readdir[d]; if (!Array.isArray(l)) continue;
			// Candidates in name order from the missed file, stat'ed first: a listing of more than 400 entries is never
			// stat'ed above, and a file of unknown size must not bypass the budget (it did: 43 MB of reference images, 2026-12-03).
			const cand = fromName(l, baseOf(m.path)).filter(([t2, nm]) => t2 === "f" && fsv.read[(d === "/" ? "" : d) + "/" + nm] === undefined).slice(0, man && ckOk ? CK_ESC_FILES : ESC_FILES).map(([, nm]) => (d === "/" ? "" : d) + "/" + nm);
			await batch(cand.filter((q) => fsv.stat[q] === undefined).map((q) => ({ op: "stat", path: q })));
			let b2 = Math.min(ESC_BUDGET, VIEW_MAX - viewBytes());
			// A checkout file costs nothing here (a marker; the Loader isolate holds its bytes, CK_ESC_BUDGET per round).
			let b3 = CK_ESC_BUDGET;
			for (const q of cand) { const st2 = fsv.stat[q]; if (!Array.isArray(st2)) continue; if (ckOk && ckOf(q, st2)) { if ((b3 -= st2[1] as number) < 0) break; } else if ((b2 -= st2[1] as number) < 0) break; esc.push({ op: "read", path: q }); }
			stat.escalated = [...(stat.escalated ?? []), d];
		}
		await batch(esc, ckOk);
	}
	/** Host-side code (ESM sources, package.json) needs the bytes here: a CheckoutCache marker is dropped and fetched. */
	async function unmark(p: string) { const v = fsv.read[p]; if (v && typeof v === "object" && !(v instanceof Uint8Array) && "ck" in v) delete fsv.read[p]; }
	const dirMisses = new Map<string, number>();
	const ESC_BUDGET = 16 << 20, ESC_FILES = 256, CK_ESC_FILES = 2000, CK_ESC_BUDGET = 40 << 20;
	// Require-graph prefetch: string-literal require() calls in a fetched module, resolved here as node would.
	const BUILTIN = new Set("fs fs/promises path path/posix util buffer events os assert url string_decoder crypto stream timers process module child_process net http https worker_threads tty perf_hooks inspector zlib readline vm v8 querystring dns".split(" "));
	async function statK(p: string) { if (fsv.stat[p] === undefined) { await resolveMisses([{ op: "stat", path: p }]); } const v = fsv.stat[p]; return Array.isArray(v) ? ((v[0] as number) & 0o170000) : 0; }
	const isF = async (p: string) => (await statK(p)) === 0o100000, isD = async (p: string) => (await statK(p)) === 0o040000;
	async function hostResolve(req: string, dir: string): Promise<string | null> {
		const name = req.replace(/^node:/, "");
		if (BUILTIN.has(name)) return null;
		const tryFile = async (p: string) => { for (const x of [p, p + ".js", p + ".json", p + ".cjs"]) if (await isF(x)) return x; return null; };
		const tryDir = async (p: string) => {
			if (!(await isD(p))) return null;
			if (await isF(p + "/package.json")) { await unmark(p + "/package.json"); await batch([{ op: "read", path: p + "/package.json" }]); try { const j = JSON.parse(dec.decode(fsv.read[p + "/package.json"] as Uint8Array)); let m = j.exports; if (m && typeof m === "object" && !Array.isArray(m)) m = m["."] ?? m; if (m && typeof m === "object") m = m.require ?? m.node ?? m.default ?? null; if (m && typeof m === "object") m = m.default ?? null; const main = m ?? j.main; if (typeof main === "string") { const q = norm(p + "/" + main); const r = (await tryFile(q)) ?? (await tryFile(q + "/index")); if (r) return r; } } catch {} }
			return tryFile(p + "/index");
		};
		if (/^(\.\.?(\/|$)|\/)/.test(req)) { const p = norm(req.startsWith("/") ? req : dir + "/" + req); return (await tryFile(p)) ?? (await tryDir(p)); }
		for (let d = dir; ; d = dirOf(d)) { if (!d.endsWith("/node_modules")) { const p = norm(d + "/node_modules/" + req); const r = (await tryFile(p)) ?? (await tryDir(p)); if (r) return r; } if (d === "/") break; }
		return null;
	}
	const scanned = new Set<string>();
	async function prefetchGraph(limit = 2000) {
		for (let round = 0; round < 50; round++) {
			const fresh = [...mods.keys()].filter((p) => !scanned.has(p));
			if (!fresh.length || scanned.size > limit) return;
			const want: { op: string; path: string }[] = [];
			for (const p of fresh) {
				scanned.add(p);
				const src = mods.get(p)!;
				for (const m of src.matchAll(/\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g)) {
					const r = await hostResolve(m[2], dirOf(p)).catch(() => null);
					if (r && !mods.has(r) && /\.c?js$/.test(r)) want.push({ op: "module", path: r });
					else if (r && r.endsWith(".json")) want.push({ op: "read", path: r });
				}
			}
			await batch(want);
		}
	}
	const norm = (p: string) => { const out: string[] = []; for (const x of p.split("/")) { if (!x || x === ".") continue; if (x === "..") out.pop(); else out.push(x); } return "/" + out.join("/"); };
	async function fetch1(op: string, p: string) { await batch([{ op, path: p }]); }
	let entryPath: string;
	if (ovError !== null) { await ch.legacy([[8, 2], `knode: ${ovError}\n`]); await ch.legacy([[9, 1]]); stat.code = 1; done(stat); return; }
	if (evalSrc !== undefined) { entryPath = resolve("[eval]"); mods.set(entryPath, evalSrc); }
	else if (script) {
		entryPath = resolve(script);
		await fetch1("stat", entryPath);
		const s = fsv.stat[entryPath];
		if (typeof s === "string" && !/\.(c?js|mjs|ts)$/.test(entryPath)) { await fetch1("stat", entryPath + ".js"); if (Array.isArray(fsv.stat[entryPath + ".js"])) entryPath += ".js"; }
		await fetch1("module", entryPath);
		if (!mods.has(entryPath)) {
			await ch.legacy([[8, 2], `node:internal/modules/cjs/loader\n  throw err;\n  ^\n\nError: Cannot find module '${entryPath}'\n    code: 'MODULE_NOT_FOUND'\n\nNode.js v24.22.3 (knode: host V8)\n`]);
			await ch.legacy([[9, 1]]); stat.code = 1; done(stat); return;
		}
	} else { await ch.legacy([[8, 2], "knode M1: a REPL or stdin script is not supported; pass a file, -e or -p\n"]); await ch.legacy([[9, 9]]); return; }
	const lkey = cwd + "\0" + gargv.slice(1).join("\0");
	{ const tf = Date.now(); const hint = learned.get(lkey); if (hint) { await batch(hint.filter((m) => m.op === "readdir")); await batch(hint.filter((m) => m.op !== "readdir" && !decide(m.op, m.path)), true); stat.learned = hint.length; } await prefetchGraph(); stat.prefetchMs = Date.now() - tf; }
	// ESM (an .mjs/.mts entry, or .js/.ts under "type": "module"): the graph is built and linked on the host.
	const esm = makeEsm({ fsv, batch, statKind: statK, statKey: (p) => statKey(fsv.stat[p]), readText: async (p) => { await unmark(p); if (fsv.read[p] === undefined) await resolveMisses([{ op: "read", path: p }]); const v = fsv.read[p]; return v instanceof Uint8Array ? dec.decode(v) : null; } });
	const isEsm = evalSrc === undefined && (await esm.format(entryPath)) === "esm";
	const esmKey = () => [...esm.code].map(([n, c]) => `${n}:${c.length}`).join("|");
	if (isEsm) {
		const tf = Date.now(); await esm.load(entryPath);
		await batch([...esm.cjsNeeded].map((p) => ({ op: "module", path: p }))); await prefetchGraph();
		stat.esmMs = Date.now() - tf; stat.esm = true; stat.unresolved = esm.unresolved;
	}
	const argv = ["/usr/bin/node", ...(evalSrc !== undefined ? [] : [entryPath]), ...rest];
	let res: RunResult | undefined;
	let lastKey = "";
	let worker: ReturnType<Loader["get"]> | undefined;
	for (let attempt = 0; attempt < 400; attempt++) {
		stat.attempts++;
		// The loaded worker: rt.js plus one CommonJS module per fetched source; reused while the set is the same.
		// Only CommonJS sources become factories (a prefetched sibling may be ESM, which would not parse as one).
		const paths: string[] = [];
		for (const p of [...mods.keys()].sort()) if ((p === entryPath && !isEsm) || (p !== entryPath && (await esm.format(p)) === "cjs")) paths.push(p);
		const key = paths.map((p) => `${p}:${mods.get(p)!.length}`).join("|");
		if (key + esmKey() !== lastKey || !worker) {
			const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(key + "\n" + paths.map((p) => mods.get(p)).join("\0") + "\n" + [...esm.code].map(([n, c]) => n + "\0" + c).join("\0"))))].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
			const modules: Record<string, unknown> = { "rt.js": RT };
			let main = `import { makeEntry } from "./rt.js";\n`;
			paths.forEach((p, n) => {
				let src = esm.stripCjs(p, mods.get(p)!);
				if (src.startsWith("#!")) src = "//" + src;
				const isPrint = print && p === entryPath && evalSrc !== undefined;
				const body = isPrint ? `return (${src}\n);` : src;
				// workerd's {cjs} module type runs hot loops ~25x slower than an ESM module (measured, wd/ A/B), so a
				// strict-mode source goes in {js}; a sloppy one keeps {cjs} for its semantics.
				const strict = /^(\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use strict\2/.test(src);
				if (strict) modules[`u${n}.js`] = { js: `export default function (exports, require, module, __filename, __dirname, process, console, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, global, __knode_cimp) {${body}\n};` };
				else modules[`u${n}.cjs`] = { cjs: `module.exports = function (exports, require, module, __filename, __dirname, process, console, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, global, __knode_cimp) {${body}\n};` };
				main += `import m${n} from "./u${n}.${strict ? "js" : "cjs"}";\n`;
			});
			const en = [...esm.code.keys()];
			en.forEach((n, k) => { modules[`e${k}.js`] = { js: `export default async function (exports, __r, __knode_imp, __knode_meta, module, process, console, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, global, require) {${esm.code.get(n)}\n};` }; main += `import e${k} from "./e${k}.js";\n`; });
			main += `export default makeEntry({ ${paths.map((p, n) => `${JSON.stringify(p)}: m${n}`).join(", ")} }, { ${en.map((n, k) => `${JSON.stringify(n)}: e${k}`).join(", ")} }, ${isEsm ? JSON.stringify(esm.nameOf(entryPath)) : "null"});\n`;
			modules["main.js"] = main;
			worker = loader.get(`knode-${digest}`, () => ({ compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules, globalOutbound: null, ...(ckb ? { env: { CK: ckBinding(ckb) } } : {}) }));
			lastKey = key + esmKey(); stat.loadIds++;
		}
		const t = Date.now();
		console.log(`[knode] attempt ${attempt} start: ${paths.length} cjs, ${esm.code.size} esm (${[...esm.code.values()].reduce((a, c) => a + c.length, 0)} chars), view ${Object.values(fsv.read).reduce((a: number, v) => a + (v instanceof Uint8Array ? v.length : 0), 0)} B in ${Object.keys(fsv.read).length} files`);
		const sv = splitView(fsv);
		try { res = await worker.getEntrypoint().run({ argv, execArgv, env, cwd, entry: { path: entryPath, print }, fs: sv.small, nChunks: sv.chunks.length, view: new ViewSrc(sv.chunks), dyn: esm.dyn, ck: man ? { tree: man.tree } : null, bridge: new Bridge(ch, live), committed: live.committed, spawned, layers, execPath: knodePath }); }
		catch (e) { res = { code: 1, ms: 0, effects: [{ k: "out", fd: 2, data: `knode: the host isolate failed: ${String((e as Error)?.stack ?? e)}\n` }] }; lastKey = ""; }
		stat.runMs.push(Date.now() - t);
		if (res.ck && stat.ck) { stat.ck.packs += res.ck.packs; stat.ck.packBytes += res.ck.bytes; stat.ck.packHits += res.ck.hits; stat.ck.packMisses += res.ck.misses; stat.ck.ms += res.ck.ms; }
		if (attempt < 3 || attempt % 10 === 0) console.log(`[knode] attempt ${attempt} ${Date.now() - t} ms misses ${res.misses?.length ?? 0} ${res.misses?.slice(0, 2).map((m) => m.op + " " + m.path).join(", ") ?? ""} view ${Object.values(fsv.read).reduce((a: number, v) => a + (v instanceof Uint8Array ? v.length : 0), 0)} B`);
		if (!res.misses) break;
		stat.missLog = [...(stat.missLog ?? []), ...res.misses.slice(0, 3).map((m) => `${m.op} ${m.path}`)].slice(-30);
		const tf = Date.now();
		// A sync spawn: the run's effects so far are applied (they happen before the process), the process runs to
		// its end, and the next attempt gets its result and skips the effects already applied.
		const sm = res.misses.find((m) => m.op === "spawn");
		if (sm) {
			const { i, spec } = JSON.parse(sm.path) as { i: number; spec: Spec & { input?: number[] } };
			await applyEffects(ch, res.effects ?? []);
			if (res.counts) live.committed = res.counts;
			spawned[i] = await spawnSync(ch, { ...spec, input: spec.input ? new Uint8Array(spec.input) : undefined });
			while (layers.length <= i) layers.push({ read: {}, stat: {}, lstat: {}, readdir: {}, realpath: {} });
			continue;
		}
		// Misses after the k-th sync spawn are against that epoch's layer (the guest's files may have changed).
		const late = res.misses.filter((m) => ((m as { e?: number }).e ?? 0) > 0);
		for (const e of new Set(late.map((m) => (m as { e?: number }).e!))) { const save = fsv; fsv = layers[e - 1] as typeof fsv; try { await resolveMisses(late.filter((m) => (m as { e?: number }).e === e), true); } finally { fsv = save; } }
		res.misses = res.misses.filter((m) => !((m as { e?: number }).e ?? 0));
		for (const m of res.misses.filter((m) => m.op === "esm")) { const [spec, ref] = m.path.split("\0"); await esm.link(spec, ref).then((n) => { esm.dyn[ref + "\0" + spec] = n; }); }
		await batch([...esm.cjsNeeded].map((p) => ({ op: "module", path: p })));
		await resolveMisses(res.misses.filter((m) => m.op !== "esm"), true);
		if (fetchedLog.length < 20000) learned.set(lkey, fetchedLog); // also for sessions that never end (servers)
		await prefetchGraph();
		stat.prefetchMs = (stat.prefetchMs ?? 0) + Date.now() - tf;
	}
	if (!res || res.misses) { await ch.legacy([[8, 2], "knode: gave up after 400 attempts\n"]); await ch.legacy([[9, 70]]); return; }
	await applyEffects(ch, res.effects ?? []);
	const lm = (res as { learnMiss?: { op: string; path: string } }).learnMiss; if (lm) fetchedLog.push(lm);
	if (fetchedLog.length < 20000) learned.set(lkey, fetchedLog);
	stat.code = res.code ?? 0;
	stat.modules = mods.size; stat.fsBytes = Object.values(fsv.read).reduce((a: number, v) => a + (v instanceof Uint8Array ? v.length : 0), 0);
	stat.totalMs = Date.now() - T0; stat.bytesIn = ch.bytesIn; stat.bufPeak = ch.bufPeak;
	await ch.legacy([[9, stat.code & 255]]);
	log(`[knode] ${JSON.stringify(stat).slice(0, 400)}`);
	done(stat);
}

/** Serve guest knode processes on this kernel. */
/** The Worker Loader binding when knode is enabled (KNODE="1" and a LOADER binding), else null. */
export function knodeOn(env: unknown): Loader | null {
	const e = env as { LOADER?: Loader; KNODE?: string } | undefined;
	return e?.LOADER && e.KNODE === "1" ? e.LOADER : null;
}

/** A loopback stub (ctx.exports.X) cannot be cloned into a Loader env (DataCloneError: LoopbackServiceStub, prod
 * 2026-12-03); calling it with props gives the serializable service stub. */
function ckBinding(ckb: Ck): Ck { return typeof ckb === "function" ? (ckb as unknown as (o: { props: Record<string, never> }) => Ck)({ props: {} }) : ckb; }

/** The CheckoutCache entrypoint (ctx.exports.CheckoutCache) when deployed, else null. */
export function checkoutOf(ctx: unknown): Ck | null {
	const c = (ctx as { exports?: { CheckoutCache?: Ck } } | undefined)?.exports?.CheckoutCache;
	return c ?? null;
}

export function serveKnode(vm: KernelInstance, loader: Loader, log: (m: string) => void, done: (s: KnodeStat) => void = () => {}, ckb: Ck | null = null) {
	if (!vm.vsock) return;
	vm.vsock.listen(KNODE_PORT, (conn) => { session(conn, loader, log, done, ckb).catch((e) => { log(`[knode] error ${String(e?.stack ?? e).slice(0, 300)}`); try { conn.reset(); } catch {} }); });
}
