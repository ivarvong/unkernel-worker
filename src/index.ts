// SPDX-License-Identifier: MIT
// unkernel on Cloudflare Workers. The Linux kernel (unkernel.wasm) is
// instantiated inside a Durable Object; its hvc0 console is bridged to
// WebSockets. workerd cannot compile wasm from bytes at run time, so the
// kernel is a module import (compiled at upload) and the aarch64 JIT is off.
import { DurableObject } from "cloudflare:workers";
import kernelModule from "./unkernel.wasm";
import { createKernelOn, type KernelInstance, type Platform } from "../unkernel/js/core/instance.ts";
import { BaseDisk, CowDisk, ZeroBase, type DiskBase } from "../unkernel/js/core/block.ts";
import { bundledBoot } from "../unkernel/js/core/kernel.ts";
import { decodeKwsparse, gunzipIfNeeded } from "../unkernel/js/core/kwsparse.ts";
import { SqlStore, ioPulse, journalRows, rollbackJournal, storedGen, poolOf, resetPool, poolRows } from "./store.ts";
import { coreDevices } from "../unkernel/js/core/devices.ts";
import { egressPolicy, socketsBackend } from "./net.ts";
import { vclock } from "../unkernel/js/core/wasi.ts";
import { JobRunner, type JobSpec } from "./job.ts";
import { exportGolden, importGolden, goldenManifest, goldenVersion } from "./golden.ts";
import { enableSwap, swapMiB } from "./swap.ts";
import { admit, isolateBudget, isolateInfo, IsolateBusy, release } from "./isolate.ts";
import { profQuery, profResponse, profRun, symsJson } from "./kprof.ts";
import type { TelDecoder } from "../unkernel/js/core/kwtel-report.ts";

const RELEASE = "https://github.com/pithings/unkernel/releases/download/v0.3.0-261129-61519ce";
const MEMORY_MIB = 96;
const SCROLLBACK = 64 * 1024;
/** Most output one vm.exec collects per stream (the guest decides how much it prints; 64 MiB x 2 by default outgrew the isolate). */
const EXEC_MAX = 1 << 20;
/** Most 4 KiB blocks of the data disk in JS memory (dirty or held by the save in flight) before a write waits for a flush (4 MiB). Override with DIRTY_MAX (hillclimb). */
const DIRTY_MAX_DEFAULT = 1024;
function dirtyMax(env: unknown): number {
	const n = Number((env as { DIRTY_MAX?: unknown } | undefined)?.DIRTY_MAX);
	return Number.isFinite(n) && n >= 64 && n <= 16384 ? Math.floor(n) : DIRTY_MAX_DEFAULT;
}
/** CowDisk readahead knobs (unkernel/js/core/block.ts statics). Defaults: RA_MIN 8, RA_MAX 128, AHEAD_MAX 1024. */
function applyCowReadahead(env: unknown): { raMin: number; raMax: number; aheadMax: number } {
	const e = env as { COW_RA_MIN?: unknown; COW_RA_MAX?: unknown; COW_AHEAD_MAX?: unknown };
	const clamp = (v: unknown, lo: number, hi: number, d: number) => {
		const n = Number(v);
		return Number.isFinite(n) && n >= lo && n <= hi ? Math.floor(n) : d;
	};
	const raMin = clamp(e.COW_RA_MIN, 0, 512, 8);
	const raMax = clamp(e.COW_RA_MAX, 0, 2048, 128);
	const aheadMax = clamp(e.COW_AHEAD_MAX, 0, 8192, 1024);
	const C = CowDisk as unknown as { RA_MIN: number; RA_MAX: number; AHEAD_MAX: number };
	C.RA_MIN = raMin;
	C.RA_MAX = Math.max(raMin, raMax);
	C.AHEAD_MAX = aheadMax;
	return { raMin, raMax: C.RA_MAX, aheadMax };
}
/** How long a VM keeps running with no terminal attached (or no HTTP request, /vm/<id>/http/) before it is stopped. */
const IDLE_MS = 5 * 60 * 1000;
/** Inbound HTTP (/vm/<id>/http/): most request body bytes, most response body bytes, and wall time per request. */
const HTTP_BODY_MAX = 32 << 20, HTTP_RESP_MAX = 64 << 20, HTTP_TIMEOUT_MS = 120_000;
/** Hop-by-hop headers (RFC 9110 7.6.1), never passed through; plus ours, never forwarded to the guest. */
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"]);
/** /run/ calls served by this isolate, for the reply. */
let isolateRuns = 0;
/**
 * Kernels of this isolate whose guest memory has been garbage-collected (a FinalizationRegistry on
 * each kernel's WebAssembly.Memory): evidence that Kernel.dispose() really lets the memory go.
 */
export const kernelsFreed = { n: 0, booted: 0 };
const freedReg = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>(() => { kernelsFreed.n++; }) : undefined;
export function trackFree(vm: KernelInstance): void {
	kernelsFreed.booted++;
	freedReg?.register(vm.kernel.memory, kernelsFreed.booted);
}
/**
 * The platform resetting this object under a run ("Durable Object reset because its code was updated": it comes
 * on brand-new objects in their first minute, and on deploys). Its storage is gone for this instance: a save that
 * fails so must not be turned into EIO for the guest; the run is stopped and replayed on a fresh instance.
 */
export const STORAGE_RESET = /code was updated|object to be reset|Network connection lost|Durable Object is overloaded/;
const RUN_REPLAYS = 3;

/** alpine.erofs for jobs, once per isolate. */
let erofs: Promise<{ bytes: Uint8Array; identity: string }> | undefined;

// workerd's clocks stand still while JavaScript runs and move only at some I/O, so the
// guest's monotonic clock (performance.now() in js/core/wasi.ts) hardly moved: a guest that
// ran 170 s printed timestamps of 0.04 s, its timers did not expire, and it could stall.
// Each guest read now moves the guest's clock at least 50 us past the last one (and never behind
// real time): js/core/wasi.ts vclock. (It used to wrap performance.now itself, for everything in
// the isolate; now only the guest's monotonic clock steps, and the host's job driver sees the real one.)
vclock.minStepMs = 0.05;

/** setImmediate calls made and run, for the stall diagnostics in a /run/ timeout. */
const immediates = { made: 0, ran: 0, lastMadeAt: 0, lastRanAt: 0 };
{
	const g = globalThis as unknown as { setImmediate?: (fn: (...a: unknown[]) => void, ...a: unknown[]) => unknown };
	const orig = g.setImmediate;
	if (orig) g.setImmediate = (fn, ...a) => { immediates.made++; immediates.lastMadeAt = Date.now(); return orig((...b: unknown[]) => { immediates.ran++; immediates.lastRanAt = Date.now(); fn(...b); }, ...a); };
}

const platform: Platform = {
	defaultKernel: () => kernelModule as WebAssembly.Module,
	defaultMemoryMiB: () => MEMORY_MIB,
	devices: coreDevices,
};

/** A whole image held in memory (Alpine's erofs is 4 MiB). */
class BytesBase implements DiskBase {
	size: number;
	identity: string;
	#bytes: Uint8Array;
	constructor(bytes: Uint8Array, identity: string) {
		this.#bytes = bytes;
		this.size = bytes.length;
		this.identity = identity;
	}
	read(off: number, len: number): Uint8Array {
		const out = new Uint8Array(len);
		out.set(this.#bytes.subarray(off, Math.min(off + len, this.size)));
		return out;
	}
}

/**
 * Count the SQLite rows this object writes (the billed unit: $1.00 per million rows written),
 * from each statement's cursor.rowsWritten. `acct.rows` is this instance's total; each RPC reports
 * its own share, and the CI sums them per job, reset and seed.
 */
function countRows(sql: SqlStorage, acct: { rows: number; statements: number }): void {
	const exec = sql.exec.bind(sql);
	(sql as { exec: typeof sql.exec }).exec = ((query: string, ...bindings: unknown[]) => {
		const c = exec(query, ...bindings);
		// A write statement has run by the time exec() returns; a SELECT writes nothing.
		acct.rows += c.rowsWritten;
		acct.statements++;
		return c;
	}) as typeof sql.exec;
}

export class VM extends DurableObject {
	/** What guests of this object may reach (net.ts): the EGRESS var, strict when unset. */
	#egress() { return egressPolicy((this.env as { EGRESS?: string }).EGRESS); }
	/** Rows written by this instance (countRows). */
	#acct = { rows: 0, statements: 0 };
	constructor(ctx: DurableObjectState, env: unknown) {
		super(ctx, env as never);
		countRows(ctx.storage.sql, this.#acct);
	}

	/** The persistent data disk (ext4 "kwdata"): its blocks live in this object's SQLite storage. */
	async #dataDisk(log: (m: string) => void, { journal = false, onMismatch = "clear", onSaveError }: { journal?: boolean; onMismatch?: "clear" | "refuse"; onSaveError?: (e: unknown) => void } = {}): Promise<CowDisk> {
		const gz = bundledBoot(kernelModule as WebAssembly.Module).datadisk;
		if (!gz) throw new Error("the kernel bundle has no data disk template");
		const tpl = decodeKwsparse(await gunzipIfNeeded(gz));
		const base = new ZeroBase(tpl.size);
		base.identity = `kwdata:${tpl.size}`;
		const store = new SqlStore(this.ctx.storage, () => tpl.map(), { journal });
		const hooks = this.env as { E2E_HOOKS?: string; E2E_SAVE_DELAY_MS?: string };
		if (hooks.E2E_HOOKS === "1" && Number(hooks.E2E_SAVE_DELAY_MS) > 0) store.delayMs = Number(hooks.E2E_SAVE_DELAY_MS);
		const saveChunk = Number((this.env as { SAVE_CHUNK?: unknown }).SAVE_CHUNK);
		if (Number.isFinite(saveChunk) && saveChunk >= 64 && saveChunk <= 16384) store.chunkSize = Math.floor(saveChunk);
		const disk = await new CowDisk(base, { store, log, onError: (e) => { log(`[disk] save failed: ${e}`); onSaveError?.(e); } }).open({ onMismatch });
		// CowDisk keeps written blocks in JS memory until a save to SQLite has committed, and a
		// guest that writes a lot without flushing (its clock, and so ext4's commit timer, stands
		// still while it computes; swap-out never flushes) grew that without bound. A write that
		// finds DIRTY_MAX blocks in memory (dirty, or held by the save in flight) first waits for
		// flushes until fewer are, so the disk's share of the isolate stays near DIRTY_MAX x 4 KiB
		// (plus the requests already accepted). Flushing only after the write let swap-out reach
		// 10,634 blocks (41.5 MiB) with DIRTY_MAX 4096.
		const cap = dirtyMax(this.env);
		const ra = applyCowReadahead(this.env);
		const write = disk.write.bind(disk);
		disk.write = (off, views) => {
			if (disk.mem.size < cap) {
				const r = write(off, views);
				if (disk.mem.size > this.#diskStats.maxDirty) this.#diskStats.maxDirty = disk.mem.size;
				return r;
			}
			this.#diskStats.forcedFlushes++;
			return (async () => {
				while (disk.mem.size >= cap) await disk.flush();
				await write(off, views);
			})();
		};
		this.#diskStore = store;
		this.#diskStats.dirtyMax = cap;
		this.#diskStats.saveChunk = store.chunkSize;
		this.#diskStats.cowRa = ra;
		return disk;
	}

	#diskStore: SqlStore | undefined;
	#diskStats = { forcedFlushes: 0, maxDirty: 0, dirtyMax: DIRTY_MAX_DEFAULT, saveChunk: 1024, cowRa: { raMin: 8, raMax: 128, aheadMax: 1024 } };

	#vm: Promise<KernelInstance> | undefined;
	#sockets = new Set<WebSocket>();
	#scroll: Uint8Array[] = [];
	#scrollBytes = 0;
	#bootedAt = 0;
	/** Bumped on every boot, so a late exit of an old kernel does not clear a newer one. */
	#gen = 0;

	#say(text: string): void {
		this.#output(new TextEncoder().encode(text));
	}

	#output(bytes: Uint8Array): void {
		const copy = bytes.length > SCROLLBACK ? bytes.slice(-SCROLLBACK) : bytes.slice();
		this.#scroll.push(copy);
		this.#scrollBytes += copy.length;
		while (this.#scrollBytes > SCROLLBACK && this.#scroll.length > 1) this.#scrollBytes -= this.#scroll.shift()!.length;
		for (const ws of this.#sockets) {
			try { ws.send(copy); } catch { this.#sockets.delete(ws); }
		}
	}

	async #boot(distro: string, size: { cols: number; rows: number }): Promise<KernelInstance> {
		const gen = ++this.#gen;
		this.#bootedAt = Date.now();
		let disk: BaseDisk | undefined;
		if (distro !== "none") {
			const url = `${RELEASE}/${distro}.erofs`;
			this.#say(`[worker] fetching ${url}\r\n`);
			const r = await fetch(url);
			if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
			disk = new BaseDisk(new BytesBase(new Uint8Array(await r.arrayBuffer()), `${url}#${r.headers.get("etag") ?? ""}`));
		}
		// Isolate memory (isolate.ts): idle web kernels here may be stopped, or this guest gets less RAM (swap covers it).
		const adm = await admit("term", this.ctx.id.toString().slice(0, 8), MEMORY_MIB, { canShrink: true, budget: isolateBudget(this.env) });
		this.#say(`[worker] booting Linux in a Durable Object (${adm.mib} MiB, interpreter only; isolate ${JSON.stringify(adm.isolate)})\r\n`);
		// The persistent data disk (as /run/ has, on this object's own storage), so the guest can swap (swap.ts).
		const data = await this.#dataDisk((m) => console.log(m));
		// Forced telemetry (kprof.ts), off unless the KPROF_PERIOD var is set: a sample every that many user instructions.
		const kp = kprofPeriod(this.env);
		const vm = await createKernelOn(platform, {
			jit: false,
			memoryMiB: adm.mib,
			...(kp ? { telemetry: { period: kp, keepLog: false, maxSamples: 200000 } } : {}),
			distro: disk,
			disks: [data],
			net: socketsBackend((m) => console.log(m), this.#egress()),
			consoleSize: size,
			onOutput: (b) => this.#output(b),
			log: (m) => console.log(m),
		}) as KernelInstance;
		vm.exited.then(() => release(adm.token), () => release(adm.token));
		vm.exited.then((r) => {
			if (gen !== this.#gen) return;
			this.#say(`\r\n[worker] kernel exited: ${JSON.stringify(r)}\r\n`);
			this.#vm = undefined;
			for (const ws of this.#sockets) ws.close(1000, "kernel exited");
			this.#sockets.clear();
		});
		// Swap on before the terminal's first input is delivered (input waits on this promise).
		const sw = await within(enableSwap(vm, swapMiB(undefined, this.env)), 60000);
		if (!sw?.ok) this.#say(`[worker] swap not enabled: ${sw?.out ?? "timed out"}\r\n`);
		return vm;
	}

	/**
	 * Boot a kernel on this object's persistent data disk, run `cmds` in it with
	 * vm.exec, then sync and stop it (POST /run/<vm>). One call at a time per object.
	 */
	/** Jobs (POST /job/<vm>): job.ts. They share this object's data disk with /run/. */
	#jobs = new JobRunner({
		ctx: this.ctx,
		platform,
		distro: async () => {
			erofs ??= (async () => {
				const r = await fetch(`${RELEASE}/alpine.erofs`);
				if (!r.ok) throw new Error(`alpine.erofs -> ${r.status}`);
				// A stable identity: a restore checks the base disk against the snapshot's.
				return { bytes: new Uint8Array(await r.arrayBuffer()), identity: `alpine.erofs#${r.headers.get("etag") ?? ""}` };
			})();
			const e = await erofs.catch((err) => { erofs = undefined; throw err; });
			return new BaseDisk(new BytesBase(e.bytes, e.identity));
		},
		dataDisk: (log, opts) => this.#dataDisk(log, opts),
		egress: () => this.#egress(),
		kernels: () => isolateRuns,
		addKernel: () => { isolateRuns++; },
		onKernel: (vm) => trackFree(vm),
		admit: (vm, mib) => admit("job", vm, mib, { force: true, budget: isolateBudget(this.env) }),
		release: (t) => release(t),
		kernelsFreed: () => kernelsFreed.n,
		version: () => (this.env as { VERSION?: { id?: string } }).VERSION?.id,
		runBusy: () => this.#running,
		rowsWritten: () => this.#acct.rows,
		notify: async (to, status) => {
			// The CI objects: a binding to the CI Worker's namespace, or (local dev, one Worker) this Worker's own export.
			const ns = ((this.env as { CI_DO?: DurableObjectNamespace }).CI_DO ?? (this.ctx as unknown as { exports?: { CI?: DurableObjectNamespace } }).exports?.CI);
			if (!ns) return;
			await (ns.get(ns.idFromName(to.run)) as unknown as { jobDone(idx: number, status: Record<string, unknown>): Promise<void> }).jobDone(to.idx, status);
		},
	});

	async jobStart(vm: string, spec: JobSpec): Promise<{ status: number; body: Record<string, unknown> }> {
		if (this.#web && !(await this.#webStop("a job needs the disk"))) return { status: 409, body: { error: "busy", running: "the web kernel is serving a request" } };
		if (!this.#running && !this.#jobs.running()) await this.#settleRun();
		return this.#jobs.start(vm, { ...spec, swap: swapMiB(spec.swap, this.env) });
	}
	/** Drain (ci.ts, before a deploy): the running job checkpoints and waits, or goes on (job.ts drain). */
	async jobDrain(on: boolean): Promise<{ status: number; body: Record<string, unknown> }> { return this.#jobs.drain(on); }

	/**
	 * /run/ is replay-safe: its disk writes are journaled (store.ts undo journal) from the generation
	 * it started at (meta 'runbase'), and the journal is cleared only once the run's writes are all
	 * durable. A run that died part way (a deploy, a reset) left a journal: put the disk back to where
	 * it started, so a retry runs on the same disk the first attempt saw.
	 */
	async #settleRun(): Promise<number> {
		const sql = this.ctx.storage.sql;
		if (journalRows(sql) === 0) { sql.exec("DELETE FROM meta WHERE k = 'runbase'"); return 0; }
		const base = sql.exec("SELECT v FROM meta WHERE k = 'runbase'").toArray()[0]?.v as string | undefined;
		if (base === undefined) return 0; // a job's journal (job.ts owns it)
		const n = await rollbackJournal(this.ctx.storage, base === "none" ? undefined : Number(base));
		sql.exec("DELETE FROM meta WHERE k = 'runbase'");
		await this.ctx.storage.sync();
		console.log(`[run] rolled back ${n} blocks of a run that did not finish`);
		return n;
	}
	async jobStatus(id?: string): Promise<{ status: number; body: Record<string, unknown> }> { return this.#jobs.status(id); }
	async jobCancel(id: string): Promise<{ status: number; body: Record<string, unknown> }> { return this.#jobs.cancel(id); }

	/** CI golden disks (golden.ts, ci.ts): copy this object's data disk to R2, or replace it with one from R2. */
	async diskExport(name: string, replace = false): Promise<Record<string, unknown>> { return this.#golden((b) => exportGolden(this.ctx.storage, b, name, replace)); }
	async diskImport(name: string): Promise<Record<string, unknown>> { return this.#golden((b) => importGolden(this.ctx.storage, b, name)); }
	/**
	 * Make this object's data disk golden `name` (a CI shard before a job): if the disk is already
	 * pooled on that golden, roll it back with the pool journal (store.ts resetPool: rows written
	 * ~ the blocks earlier jobs dirtied); else import it from R2 (~64k rows), unless `noImport`, which
	 * answers {needImport: true} instead (the CI limits how many imports run at once).
	 */
	async diskPrepare(name: string, noImport = false): Promise<Record<string, unknown>> {
		const r0 = this.#acct.rows;
		const pool = poolOf(this.ctx.storage.sql);
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		const m = bucket ? await goldenManifest(bucket, name).catch(() => undefined) : undefined;
		if (!m) return { failed: `no golden ${name}` };
		const want = goldenVersion(m);
		const identity = this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'identity'").toArray()[0]?.v as string | undefined;
		if (pool?.golden === want && identity === m.identity) {
			if (this.#running || this.#jobs.running() || this.#vm || this.#web) return { failed: "busy: a run, job, terminal or web kernel is using this vm" };
			this.#running = true;
			this.#runningUntil = Date.now() + 600000;
			try {
				const dirty = poolRows(this.ctx.storage.sql);
				const r = await resetPool(this.ctx.storage);
				return { reused: true, golden: want, dirtyBlocks: dirty, resetBlocks: r.blocks, resetMs: r.ms, rowsWritten: this.#acct.rows - r0 };
			} catch (e) { return { failed: String((e as Error).message ?? e) }; } finally { this.#running = false; }
		}
		if (noImport) return { needImport: true, pooledOn: pool?.golden ?? null };
		const r = await this.diskImport(name);
		return { ...r, reused: false, rowsWritten: this.#acct.rows - r0 };
	}
	/** SHA-256 over the data disk's rows (block number and content, in block order): proves a reset gives back the golden disk. */
	async diskDigest(): Promise<Record<string, unknown>> {
		const sql = this.ctx.storage.sql, t0 = Date.now();
		const meta = Object.fromEntries(sql.exec("SELECT k, v FROM meta").toArray().map((r) => [r.k, r.v]));
		// Chunked hash: SHA-256 of the concatenated SHA-256s of 1024-row groups (Workers' crypto has no streaming digest).
		const parts: Uint8Array[] = [];
		let last = -1, rows = 0;
		for (;;) {
			const rs = sql.exec("SELECT n, d FROM blk WHERE n > ? ORDER BY n LIMIT 1024", last).toArray();
			if (!rs.length) break;
			let size = 0;
			for (const r of rs) size += 8 + (r.d as ArrayBuffer).byteLength;
			const buf = new Uint8Array(size), dv = new DataView(buf.buffer);
			let o = 0;
			for (const r of rs) { const d = new Uint8Array(r.d as ArrayBuffer); dv.setUint32(o, r.n as number, true); dv.setUint32(o + 4, d.length, true); buf.set(d, o + 8); o += 8 + d.length; }
			parts.push(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)));
			rows += rs.length; last = rs[rs.length - 1]!.n as number;
		}
		const all = new Uint8Array(parts.length * 32);
		parts.forEach((p, i) => all.set(p, i * 32));
		const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map((b) => b.toString(16).padStart(2, "0")).join("");
		return { rows, sha256: hex, gen: meta.gen ?? null, identity: meta.identity ?? null, golden: meta.golden ?? null, pool: meta.pool ?? null, poolRows: poolRows(sql), ms: Date.now() - t0 };
	}
	/** Rows written by this instance so far, and the pool journal's size. */
	async acct(): Promise<Record<string, unknown>> {
		const pool = poolOf(this.ctx.storage.sql) ?? null, rows = poolRows(this.ctx.storage.sql);
		return { ...this.#acct, pool, poolRows: rows };
	}
	/** CI platform GC (src/platform/gc.ts): this object's storage size and disk identity, without booting anything. */
	async diskInfo(): Promise<Record<string, unknown>> {
		const sql = this.ctx.storage.sql;
		const has = (t: string) => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).toArray().length > 0;
		const meta = has("meta") ? Object.fromEntries(sql.exec("SELECT k, v FROM meta WHERE k IN ('identity', 'gen', 'golden')").toArray().map((r) => [r.k as string, r.v as string])) : {};
		return { databaseSize: sql.databaseSize, blocks: has("blk") ? sql.exec("SELECT count(*) AS c FROM blk").one().c : 0, ...meta, running: this.#running || !!this.#jobs.running() || !!this.#vm || !!this.#web };
	}
	/** CI platform GC: delete everything this object stores. Refused while a run, job or terminal uses it. */
	async diskWipe(): Promise<Record<string, unknown>> {
		if (this.#running || this.#jobs.running() || this.#vm || this.#web) return { failed: "busy: a run, job, terminal or web kernel is using this vm" };
		const before = this.ctx.storage.sql.databaseSize;
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		// In-memory disk caches describe the old disk: drop this instance once the reply is out.
		setTimeout(() => this.ctx.abort("wiped"), 50);
		return { wiped: true, freedBytes: before };
	}
	async #golden(f: (b: R2Bucket) => Promise<object>): Promise<Record<string, unknown>> {
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		if (!bucket) return { failed: "no GOLDEN bucket bound" };
		if (this.#running || this.#jobs.running() || this.#vm || this.#web) return { failed: "busy: a run, job, terminal or web kernel is using this vm" };
		this.#running = true;
		this.#runningUntil = Date.now() + 600000;
		try { return { ...(await f(bucket)) }; } catch (e) { return { failed: String((e as Error).message ?? e) }; } finally { this.#running = false; }
	}

	/** A /run/ is in progress in this instance (a caller that went away does not stop it). */
	#running = false;
	#runningUntil = 0;

	/**
	 * `opts` (CI platform, src/platform): outMax, bytes of each command's output end kept in the reply (default 2000,
	 * at most 960000: the full log); env, variables for the commands only (job secrets: held in memory, never stored);
	 * swap, the swapfile's MiB (swap.ts; default SWAP_MIB or 1024, 0 for none), on before the first command.
	 */
	async selftest(cmds: string[] = ["uname -a"], memoryMiB = MEMORY_MIB, timeoutSec = 600, probeMiB = 0, opts: { outMax?: number; env?: Record<string, string>; swap?: number; failSaveAt?: number; telemetry?: { period?: number; key?: string }; budgetMiB?: number } = {}): Promise<Record<string, unknown>> {
		// A job owns this object's disk until it ends, also between its hops (no kernel up then).
		const job = this.#jobs.running();
		if (job) return { failed: `busy: job ${job.id} is running on this vm (GET /job/<vm>/${job.id})` };
		if (this.#web && !(await this.#webStop("a /run/ needs the disk"))) return { failed: "busy: the web kernel is serving a request" };
		if (this.#running) {
			// A run past its deadline that never returned (from a version without one) is wedged: reset; the Worker retries.
			if (Date.now() > this.#runningUntil + 120000) this.ctx.abort("recycle stale run");
			return { failed: "busy: another run is still in progress on this vm" };
		}
		// Also reached over RPC (ci.ts), where the HTTP route's clamps do not apply.
		memoryMiB = Number.isFinite(memoryMiB) ? Math.min(128, Math.max(64, memoryMiB)) : MEMORY_MIB;
		timeoutSec = Number.isFinite(timeoutSec) ? Math.min(3600, Math.max(1, timeoutSec)) : 600;
		probeMiB = Math.max(0, Math.min(Number(probeMiB) || 0, 256));
		this.#running = true;
		this.#runningUntil = Date.now() + timeoutSec * 1000;
		const outMax = Math.max(2000, Math.min(Number(opts.outMax) || 2000, 960000));
		const env = opts.env && typeof opts.env === "object" ? Object.fromEntries(Object.entries(opts.env).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === "string" && v.length <= 4096).slice(0, 64)) : undefined;
		const r0 = this.#acct.rows;
		try { const r = await this.#selftest(cmds, memoryMiB, this.#runningUntil, probeMiB, outMax, env, swapMiB(opts.swap, this.env), Number(opts.failSaveAt) || 0, opts.telemetry, (this.env as { E2E_HOOKS?: string }).E2E_HOOKS === "1" ? Number(opts.budgetMiB) || 0 : 0); r.rowsWritten = this.#acct.rows - r0; return r; } finally { this.#running = false; }
	}

	/** LOCAL kprof only: the telemetry log so far, gzipped into GOLDEN at kprof/<key>.kwtel.gz. */
	async #storeTelemetry(vm: KernelInstance, key: string): Promise<Record<string, unknown>> {
		const t = (vm as unknown as { telemetry?: () => { log: Uint8Array[]; stats: Record<string, unknown> } | undefined }).telemetry?.();
		if (!t) return { error: "no telemetry (kernel without kwtel?)" };
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		if (!bucket) return { ...t.stats, error: "no GOLDEN bucket" };
		const base = `kprof/${key.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
		const name = `${base}.kwtel.gz`;
		// A stream of the chunks (a Blob is capped at 128 MiB).
		let ci = 0;
		const raw = new ReadableStream<Uint8Array>({ pull(c) { if (ci < t.log.length) c.enqueue(t.log[ci++]!); else c.close(); } });
		const gz = await new Response(raw.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
		await bucket.put(name, gz);
		const out: Record<string, unknown> = { ...t.stats, object: name, gzBytes: gz.byteLength };
		const d = (vm as unknown as { kernel?: { telemetry?: { decoder: TelDecoder } | null } }).kernel?.telemetry?.decoder;
		if (d) {
			try {
				const p = await profRun(vm, d, key);
				await bucket.put(`${base}.svg`, p.svg);
				await bucket.put(`${base}.folded`, p.folded);
				await bucket.put(`${base}.syms.json`, symsJson(d));
				out.flame = { ...p.meta, svg: `${base}.svg`, folded: `${base}.folded` };
			} catch (e) { out.flameError = String((e as Error).stack ?? e).slice(0, 400); }
		}
		return out;
	}

	async #selftest(cmds: string[], memoryMiB: number, deadline: number, probeMiB: number, outMax = 2000, env?: Record<string, string>, swap = 0, failSaveAt = 0, tel?: { period?: number; key?: string }, budgetMiB = 0): Promise<Record<string, unknown>> {
		// Many runs per isolate: each kernel is disposed at the end (Kernel.dispose), which unwinds
		// its stacks and lets go of its memory. (A stopped kernel used to stay parked with its guest
		// RAM for the life of the isolate, so a used isolate was recycled by exhausting its memory on
		// purpose, which reset every other object in it: "Durable Object reset because its code was
		// updated" on neighbours.)
		const t0 = Date.now();
		const out: Record<string, unknown> = { at: new Date(t0).toISOString(), memoryMiB, isolateRun: ++isolateRuns, kernelsFreed: kernelsFreed.n, results: [] as unknown[] };
		const logs: string[] = [];
		out.logs = logs;
		// The guest console (kernel messages: OOM kills, hung tasks), last 4 KiB, for the reply.
		let con = "";
		const dec = new TextDecoder();
		let vmRef: KernelInstance | undefined;
		let unpulse: (() => void) | undefined;
		let admitted: symbol | undefined;
		try {
			const r = await fetch(`${RELEASE}/alpine.erofs`);
			const disk = new BaseDisk(new BytesBase(new Uint8Array(await r.arrayBuffer()), "selftest"));
			out.rolledBackBlocks = await this.#settleRun();
			{
				const sql = this.ctx.storage.sql, g = storedGen(sql);
				sql.exec("DELETE FROM blk_undo");
				sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('runbase', ?)", g === undefined ? "none" : String(g));
				await this.ctx.storage.sync();
			}
			// A save that fails with the platform's reset stops the kernel at once (no EIO for the guest to act on);
			// the reply says storageReset and the Worker replays the run, which rolls the disk back first (#settleRun).
			let reset: string | undefined;
			const data = await this.#dataDisk((m) => { if (logs.length < 40) logs.push(m.slice(0, 200)); }, { journal: true, onSaveError: (e) => {
				const msg = String((e as Error)?.message ?? e);
				if (reset || !STORAGE_RESET.test(msg)) return;
				reset = msg;
				out.storageReset = msg;
				out.isolateAtReset = isolateInfo();
				console.log(`[run] storage reset: ${msg}; isolate ${JSON.stringify(out.isolateAtReset)}`);
				vmRef?.dispose({ reason: "storage reset" });
			} });
			if (failSaveAt > 0 && this.#diskStore) this.#diskStore.failAt = failSaveAt;
			// Isolate memory (isolate.ts): stop idle web kernels here, else shrink this guest (min 64 MiB), else refuse (503).
			const adm = await admit("run", this.ctx.id.toString().slice(0, 8), memoryMiB, { canShrink: true, budget: budgetMiB || isolateBudget(this.env) });
			admitted = adm.token;
			out.isolate = adm.isolate;
			if (adm.evicted.length) out.evicted = adm.evicted;
			if (adm.mib !== memoryMiB) { out.memoryAsked = memoryMiB; out.memoryMiB = memoryMiB = adm.mib; }
			const vm = await createKernelOn(platform, {
				jit: false, memoryMiB, distro: disk, net: socketsBackend((m) => { if (logs.length < 40) logs.push(m.slice(0, 200)); }, this.#egress()),
				disks: [data],
				// LOCAL kprof only: forced telemetry (js/core/telemetry.ts), stored in GOLDEN at kprof/<key>.kwtel.gz.
				...(tel ? { telemetry: { period: tel.period ?? 100000 } } : {}),
				onOutput: (b) => { con += dec.decode(b, { stream: true }); if (con.length > 8192) con = con.slice(-4096); },
				log: (m) => { if (logs.length < 40) logs.push(m.startsWith("[host] block") ? `${m.slice(0, 200)} isolate=${JSON.stringify(isolateInfo())}` : m.slice(0, 200)); },
			}) as KernelInstance;
			vmRef = vm;
			trackFree(vm);
			// Keep workerd's clock (and the run's timeouts, and storage confirmations) moving under a CPU-bound guest.
			unpulse = ioPulse(this.ctx.storage, { onPulse: (p) => { out.ioPulses = p; } });
			out.bootMs = Date.now() - t0;
			// Swap is on before the first command (swap.ts); a failure to turn it on is reported, not fatal.
			out.swap = await within(enableSwap(vm, swap), 60000) ?? { mib: swap, ok: false, out: "timed out" };
			for (const cmd of cmds) {
				const t = Date.now(), i0 = icount(vm);
				const entry: Record<string, unknown> = { cmd, state: "running" };
				(out.results as unknown[]).push(entry);
				// A guest that waits on nothing (a socket that never answers) uses no CPU, so no limit
				// ends it: give up on the command after timeoutSec of wall time.
				const left = deadline - Date.now();
				const res = left > 0 ? await within(vm.exec("/bin/sh", ["-c", cmd], { maxBuffer: EXEC_MAX, ...(env ? { env } : {}) }), left) : undefined;
				if (!res) {
					const ps = await within(vm.exec("/bin/sh", ["-c", "ps -o pid,stat,time,args | tail -15"], { maxBuffer: EXEC_MAX }), 20000);
					let k: unknown;
					try { const st = vm.stats() as unknown as Record<string, unknown>; const kk = (vm as unknown as { kernel?: { block?: { inflight: number; done: unknown[] }; idleWake?: unknown; result?: unknown; resumers?: Map<unknown, unknown>; input?: unknown[] } }).kernel;
						k = { switches: st.switches, idles: st.idles, yields: st.yields, uptimeMs: st.uptimeMs, blockInflight: kk?.block?.inflight, blockDone: kk?.block?.done.length, idleWaiting: !!kk?.idleWake, block: st.block, immediates: { ...immediates, now: Date.now() }, result: kk?.result ? String(JSON.stringify(kk.result)).slice(0, 300) : null, resumers: kk?.resumers?.size, hostIrqs: (() => { try { const kx = (vm as unknown as { kernel: { irqAddr?: number; dv(): DataView } }).kernel; return kx.irqAddr === undefined ? null : kx.dv().getUint32(kx.irqAddr, true); } catch (e) { return String(e); } })() }; } catch (e) { k = String(e); }
					Object.assign(entry, { state: "timeout", ms: Date.now() - t, out: ps ? (ps.stdout + ps.stderr).trim().slice(-1500) : "(ps did not answer)",
						host: { kernel: k, disk: { ...data.stats, saving: !!data.saving, dirty: data.dirty.size, mem: data.mem.size, loading: data.loading.size, busy: data.busy.size, flushSeq: data.flushes.flushSeq, flushedSeq: data.flushes.flushedSeq, store: this.#diskStore?.stats, ...this.#diskStats } } });
					break;
				}
				const i1 = icount(vm), insns = i0 !== null && i1 !== null ? i1 - i0 : null;
				Object.assign(entry, { state: "done", ms: Date.now() - t, code: res.exitCode, out: (res.stdout + res.stderr).trim().slice(-outMax), insns, mips: insns !== null ? +(insns / Math.max(1, Date.now() - t) / 1000).toFixed(1) : null });
			}
			if (reset) throw new Error(`storage reset: ${reset}`);
			if (tel) out.telemetry = await this.#storeTelemetry(vm, tel.key ?? `run-${Date.now()}`);
			// The host-side sync() alone lost a file written just before it (seen locally): flush in the guest first.
			await within(vm.exec("/bin/sync"), 60000);
			if (reset) throw new Error(`storage reset: ${reset}`);
			out.synced = await vm.sync();
			out.disk = { ...data.stats, memBytes: data.memBytes, store: this.#diskStore?.stats, ...this.#diskStats };
			// The commands ran but their disk writes are not all durable (a save failed, or the sync
			// timed out): the run is NOT done. Its reply used to say done with synced:false, and a
			// caller that did not look lost the writes silently (the golden scripts had to check).
			if (out.synced !== true || data.stats.saveErrors > 0) {
				out.notSynced = true;
				// The journal stays: the next run (or job) on this disk rolls these writes back first.
				throw new Error(`disk not synced: synced=${out.synced}, saveErrors=${data.stats.saveErrors}; the run's writes to /data may be lost`);
			}
			// Every write is durable: this run's result stands, drop its journal.
			this.ctx.storage.transactionSync(() => {
				this.ctx.storage.sql.exec("DELETE FROM blk_undo");
				this.ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'runbase'");
			});
			await this.ctx.storage.sync();
			// Headroom probe (job.probeMiB): with the guest still resident, allocate and touch that much more.
			if (probeMiB > 0) {
				const held: Uint8Array[] = [];
				for (let i = 0; i < probeMiB; i += 4) held.push(new Uint8Array(4 << 20).fill(1));
				out.probeOkMiB = held.length * 4;
			}
			out.done = true;
		} catch (e) {
			out.error = String((e as Error).stack ?? e).slice(0, 600);
			if (e instanceof IsolateBusy) { out.isolateBusy = true; out.isolate = isolateInfo(); }
		} finally {
			unpulse?.();
			vmRef?.dispose({ reason: "run finished" });
			release(admitted);
		}
		out.console = con.slice(-4096);
		out.elapsedMs = Date.now() - t0;
		return out;
	}

	// ---- Inbound HTTP: /vm/<id>/http/<path> (the Worker checked the token) to the guest's port 80, on this
	// (run-<id>) object's data disk. One long-lived kernel, booted on the first request, swap on (swap.ts), then
	// `/data/web/start.sh` if the disk has one (it starts the guest's servers); stopped after IDLE_MS without a
	// request (`/data/web/stop.sh` first), or when a /run/ or job needs the disk.
	#web: Promise<KernelInstance> | undefined;
	#webInflight = 0;
	#webLast = 0;
	#webUnpulse: (() => void) | undefined;

	async #webBoot(): Promise<KernelInstance> {
		const log = (m: string) => console.log(`[web] ${m.slice(0, 300)}`);
		this.#webLast = Date.now(); // not "idle since 1970" while it boots (isolate.ts eviction)
		await this.#settleRun();
		const r = await fetch(`${RELEASE}/alpine.erofs`);
		if (!r.ok) throw new Error(`alpine.erofs -> ${r.status}`);
		const disk = new BaseDisk(new BytesBase(new Uint8Array(await r.arrayBuffer()), "web"));
		// A save failing with the platform's reset: stop this kernel (no EIO for the guest); the next request boots again.
		let vmRef: KernelInstance | undefined;
		const data = await this.#dataDisk(log, { onSaveError: (e) => { if (!STORAGE_RESET.test(String((e as Error)?.message ?? e))) return; log(`storage reset: stopping the web kernel`); this.#web = undefined; vmRef?.dispose({ reason: "storage reset" }); } });
		const kp = kprofPeriod(this.env);
		// Isolate memory (isolate.ts). This kernel can itself be stopped for another one once idle (#webStop).
		const adm = await admit("web", this.ctx.id.toString().slice(0, 8), MEMORY_MIB, { canShrink: true, budget: isolateBudget(this.env), idleMs: () => this.#webInflight > 0 ? -1 : Date.now() - this.#webLast, stop: this.#evictVia() });
		log(`boot ${adm.mib} MiB, isolate ${JSON.stringify(adm.isolate)}`);
		const vm = vmRef = await createKernelOn(platform, {
			jit: false, memoryMiB: adm.mib, distro: disk, net: socketsBackend(log, this.#egress()), disks: [data], log: (m) => log(m.startsWith("[host] block") ? `${m} isolate=${JSON.stringify(isolateInfo())}` : m),
			// Forced telemetry (kprof.ts), off unless the KPROF_PERIOD var is set.
			...(kp ? { telemetry: { period: kp, keepLog: false, maxSamples: 200000 } } : {}),
		}) as KernelInstance;
		trackFree(vm);
		const sw = await within(enableSwap(vm, swapMiB(undefined, this.env)), 60000);
		if (!sw?.ok) log(`swap not enabled: ${sw?.out ?? "timed out"}`);
		const st = await within(vm.exec("/bin/sh", ["-c", "test -f /data/web/start.sh || exit 0; sudo sh /data/web/start.sh"], { maxBuffer: 1 << 16 }), 120000);
		log(`start.sh: ${st ? `rc ${st.exitCode} ${(st.stdout + st.stderr).trim().slice(-300)}` : "timed out"}`);
		const me = this.#web;
		vm.exited.then(() => { release(adm.token); if (this.#web === me) this.#web = undefined; }, () => release(adm.token));
		return vm;
	}

	/**
	 * How another object in this isolate stops this one's idle web kernel: over RPC, so the stop (stop.sh, sync,
	 * its storage) runs in this object's own context (direct calls from another object's would be refused I/O).
	 */
	#evictVia(): () => Promise<boolean> {
		const ns = ((this.env as { VM?: DurableObjectNamespace }).VM ?? (this.ctx as unknown as { exports?: { VM?: DurableObjectNamespace } }).exports?.VM) as DurableObjectNamespace<VM> | undefined;
		const id = this.ctx.id;
		return async () => { try { return ns ? await ns.get(id).webEvict() : false; } catch { return false; } };
	}
	/** RPC: stop the web kernel for another kernel in this isolate (isolate.ts), unless it is serving a request. */
	async webEvict(): Promise<boolean> { return this.#webStop("stopped for another kernel in this isolate (memory)"); }

	/** Stop the web kernel (stop.sh, sync, dispose). False, and nothing stopped, while it serves a request. */
	async #webStop(why: string): Promise<boolean> {
		const p = this.#web;
		if (!p) return true;
		if (this.#webInflight > 0) return false;
		this.#web = undefined;
		try {
			const vm = await p;
			await within(vm.exec("/bin/sh", ["-c", "test -f /data/web/stop.sh && sudo sh /data/web/stop.sh; sync"]), 60000);
			await within(vm.sync(), 60000);
			vm.dispose({ code: 0, reason: why });
		} catch { /* boot had failed */ }
		console.log(`[web] stopped: ${why}`);
		return true;
	}

	async #webFetch(req: Request, prefix: string, path: string): Promise<Response> {
		if (this.#running || this.#jobs.running()) return new Response("busy: a run or job is using this vm\n", { status: 409 });
		const cl = req.headers.get("content-length");
		if (cl !== null && !(Number(cl) <= HTTP_BODY_MAX)) return new Response("request body too large\n", { status: 413 });
		const boot = (this.#web ??= this.#webBoot());
		let vm: KernelInstance;
		try { vm = await boot; } catch (e) {
			if (this.#web === boot) this.#web = undefined;
			if (e instanceof IsolateBusy) return new Response(`${e.message}\n`, { status: 503, headers: { "retry-after": "10" } });
			return new Response(`guest boot failed: ${(e as Error).message ?? e}\n`, { status: 502 });
		}
		const url = new URL(req.url);
		// Request headers: not hop-by-hop, not our token or view-key cookie; X-Forwarded-* added.
		const h = new Headers();
		const conn = (req.headers.get("connection") ?? "").toLowerCase().split(",").map((x) => x.trim());
		for (const [k, v] of req.headers) {
			if (HOP.has(k) || conn.includes(k) || k === "authorization" || k === "host" || k === "content-length" || k.startsWith("cf-") || k.startsWith("x-forwarded-")) continue;
			if (k === "cookie") { const c = v.split(/;\s*/).filter((x) => x && !x.startsWith("ukv=")).join("; "); if (c) h.set("cookie", c); continue; }
			h.set(k, v);
		}
		h.set("host", url.host);
		h.set("x-forwarded-for", req.headers.get("cf-connecting-ip") ?? "127.0.0.1");
		h.set("x-forwarded-proto", url.protocol.replace(":", ""));
		h.set("x-forwarded-host", url.host);
		h.set("x-forwarded-prefix", prefix);
		let body: BodyInit | null = null;
		if (req.body && req.method !== "GET" && req.method !== "HEAD") {
			// A known length is sent as is (some guest servers take no chunked bodies); else streamed, chunked, capped.
			if (cl !== null) body = await req.arrayBuffer();
			else { let n = 0; body = req.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(c, ctl) { n += c.length; if (n > HTTP_BODY_MAX) ctl.error(new Error("request body too large")); else ctl.enqueue(c); } })); }
		}
		this.#webLast = Date.now();
		void this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
		if (this.#webInflight++ === 0) this.#webUnpulse = ioPulse(this.ctx.storage);
		let ended = false;
		const end = () => { if (ended) return; ended = true; this.#webLast = Date.now(); if (--this.#webInflight === 0) { this.#webUnpulse?.(); this.#webUnpulse = undefined; } };
		try {
			const r = await vm.fetch(`http://localhost${path}${url.search}`, { method: req.method, headers: h, body, redirect: "manual", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
			const out = new Headers();
			const rconn = (r.headers.get("connection") ?? "").toLowerCase().split(",").map((x) => x.trim());
			for (const [k, v] of r.headers) if (!HOP.has(k) && !rconn.includes(k) && k !== "content-length" && k !== "set-cookie") out.append(k, v);
			for (const c of r.headers.getSetCookie?.() ?? []) out.append("set-cookie", c);
			const loc = r.headers.get("location");
			if (loc?.startsWith("/") && !loc.startsWith("//")) out.set("location", prefix + loc);
			if (!r.body) { end(); return new Response(null, { status: r.status, headers: out }); }
			let n = 0;
			const capped = r.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
				transform(c, ctl) { n += c.length; if (n > HTTP_RESP_MAX) { ctl.error(new Error("response too large")); end(); } else ctl.enqueue(c); },
				flush() { end(); },
			}));
			return new Response(capped, { status: r.status, headers: out });
		} catch (e) {
			end();
			const timeout = (e as Error).name === "TimeoutError";
			return new Response(`guest http ${timeout ? "timed out" : `failed: ${(e as Error).message ?? e}`}\n`, { status: timeout ? 504 : 502 });
		}
	}

	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		// /vm/<id>/prof.svg|prof.folded|prof.json[?sec=N&comm=a,b&pid=N]: the guest's flame graph (kprof.ts), of this
		// (run-<id>) object's web kernel, else its terminal's (the Worker checked the token).
		const pm = /^\/vm\/[A-Za-z0-9_-]{1,64}\/prof\.(svg|folded|json)$/.exec(url.pathname);
		if (pm) {
			const p = this.#web ?? this.#vm;
			if (!p) return new Response("no kernel is running on this vm\n", { status: 404 });
			const vm = await p;
			const t = (vm as unknown as { kernel?: { telemetry?: { drain(): void; decoder: TelDecoder } | null } }).kernel?.telemetry;
			t?.drain();
			return profResponse(vm, t?.decoder, pm[1] as "svg" | "folded" | "json", profQuery(url));
		}
		const web = /^\/vm\/([A-Za-z0-9_-]{1,64})\/http(\/.*)?$/.exec(url.pathname);
		if (web) return this.#webFetch(req, `/vm/${web[1]}/http`, web[2] ?? "/");
		if (req.headers.get("upgrade") !== "websocket") {
			return Response.json({ running: !!this.#vm, sockets: this.#sockets.size, bootedAt: this.#bootedAt || null });
		}
		const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
		server.accept();
		server.binaryType = "arraybuffer";
		const size = { cols: Number(url.searchParams.get("cols")) || 80, rows: Number(url.searchParams.get("rows")) || 24 };
		const distro = url.searchParams.get("distro") === "none" ? "none" : "alpine";
		for (const chunk of this.#scroll) server.send(chunk);
		this.#sockets.add(server);
		void this.ctx.storage.deleteAlarm();
		this.#vm ??= this.#boot(distro, size);
		const vm = this.#vm;
		vm.catch((e) => {
			this.#say(`\r\n[worker] boot failed: ${(e as Error).stack ?? e}\r\n`);
			if (this.#vm === vm) this.#vm = undefined;
		});
		server.addEventListener("message", (ev) => {
			void vm.then((k) => {
				if (typeof ev.data === "string") {
					let m: { resize?: { cols: number; rows: number }; ping?: number };
					try { m = JSON.parse(ev.data); } catch { return; }
					if (m?.resize) k.resize(m.resize.cols, m.resize.rows);
					else if (m?.ping) server.send(JSON.stringify({ pong: m.ping }));
				} else {
					k.write(new Uint8Array(ev.data as ArrayBuffer));
				}
			}, () => {});
		});
		const gone = () => {
			if (!this.#sockets.delete(server)) return;
			// Last terminal gone: stop the kernel after IDLE_MS unless someone reconnects (see alarm()).
			if (this.#sockets.size === 0 && this.#vm) void this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
		};
		server.addEventListener("close", gone);
		server.addEventListener("error", gone);
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Idle stop: with no terminal attached since the grace period began, stop the kernel; the next socket boots a fresh one. */
	async alarm(): Promise<void> {
		// A job's hop (job.ts), else the terminal's idle stop.
		if (await this.#jobs.alarm()) return;
		if (this.#web) {
			if (this.#webInflight > 0 || Date.now() - this.#webLast < IDLE_MS) await this.ctx.storage.setAlarm(Math.max(Date.now(), this.#webLast) + IDLE_MS);
			else await this.#webStop("idle");
			return;
		}
		if (this.#sockets.size > 0 || !this.#vm) return;
		const vm = this.#vm;
		this.#vm = undefined;
		this.#gen++;
		this.#scroll = [];
		this.#scrollBytes = 0;
		this.#bootedAt = 0;
		try { const k = await vm; await within(k.sync(), 30000); await k.dispose({ code: 0, reason: "idle" }); } catch { /* boot had failed; nothing to stop */ }
		console.log("[worker] idle: kernel stopped");
	}
}

/** Guest user instructions retired so far (struct kw_cpu icount), or null if the kernel does not expose it. */
function icount(vm: KernelInstance): number | null {
	try {
		const k = (vm as unknown as { kernel: { exports: Record<string, unknown>; memory: WebAssembly.Memory } }).kernel;
		const g = k.exports.wasm_kw_cpu as WebAssembly.Global | undefined;
		if (!g) return null;
		const dv = new DataView(k.memory.buffer);
		return Number(dv.getBigUint64(dv.getUint32(Number(g.value), true) + 32, true));
	} catch { return null; }
}

/** p, or undefined if it has not settled within ms. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try { return await Promise.race([p, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); })]); }
	finally { clearTimeout(timer); }
}

/** A view key: HMAC-SHA256(token, what), 16 bytes hex (kprof: "prof:<id>"). */
async function viewKey(token: string, what: string): Promise<string> {
	const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(what)))].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The view key of /vm/<id>/http/: HMAC-SHA256(RUN_TOKEN, "http:<id>"), 16 bytes hex (as the CI platform's view keys). */
async function httpKey(token: string, id: string): Promise<string> {
	const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`http:${id}`)))].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compare two strings without an early exit on the first difference. */
function sameToken(a: string, b: string): boolean {
	const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
	let d = x.length ^ y.length;
	for (let i = 0; i < x.length; i++) d |= x[i]! ^ (y[i % (y.length || 1)] ?? 0);
	return d === 0;
}

interface Env { VM?: DurableObjectNamespace; RUN_TOKEN?: string; VM_TOKEN?: string }

/** Forced telemetry's sample period (KPROF_PERIOD, user instructions; unset, 0 or invalid: off). */
function kprofPeriod(env: unknown): number | undefined {
	const v = Number((env as { KPROF_PERIOD?: unknown } | undefined)?.KPROF_PERIOD);
	return Number.isFinite(v) && v >= 1000 ? Math.floor(v) : undefined;
}

export default {
	async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(req.url);
		const ns = ((ctx as unknown as { exports?: { VM?: DurableObjectNamespace } }).exports?.VM ?? env.VM) as DurableObjectNamespace<VM> | undefined;
		if (!ns) return new Response("no VM namespace\n", { status: 500 });
		// POST /run/<vm> {"cmds": [...], "memoryMiB": 72, "swap": 1024}: scripted runs on a persistent disk. Off unless the RUN_TOKEN secret is set.
		const run = /^\/run\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
		if (run) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (req.method !== "POST") return new Response("POST only\n", { status: 405 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			let job: { cmds?: string[]; memoryMiB?: number; timeoutSec?: number; probeMiB?: number; swap?: number; failSaveAt?: number; budgetMiB?: number; outMax?: number; telemetry?: { period?: number; key?: string } };
			try { job = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
			if (job.cmds !== undefined && !(Array.isArray(job.cmds) && job.cmds.every((c) => typeof c === "string"))) return new Response("cmds: string[]\n", { status: 400 });
			const call = async (): Promise<Record<string, unknown>> => {
				let replays = 0;
				const t0call = Date.now();
				for (let attempt = 0; ; attempt++) {
					const t = Date.now();
					const stub = ns.get(ns.idFromName(`run-${run[1]}`));
					try { const r = (await stub.selftest(job.cmds, job.memoryMiB, typeof job.timeoutSec === "number" && job.timeoutSec > 0 ? Math.min(job.timeoutSec, 3600) : 600, Math.max(0, Math.min(Number(job.probeMiB) || 0, 256)), { ...(job.swap === undefined ? {} : { swap: job.swap }), ...(replays === 0 && job.failSaveAt ? { failSaveAt: job.failSaveAt } : {}), ...(job.budgetMiB ? { budgetMiB: job.budgetMiB } : {}), ...(typeof job.outMax === "number" ? { outMax: job.outMax } : {}), ...(job.telemetry && typeof job.telemetry === "object" && (env as { KPROF_LOCAL?: string }).KPROF_LOCAL === "1" ? { telemetry: { period: Number(job.telemetry.period) || 100000, key: String(job.telemetry.key ?? "").slice(0, 120) || undefined } } : {}) })) as Record<string, unknown>;
						// The object was reset under the run: replay it (the next attempt rolls the disk back to where this one started).
						if (r.storageReset && replays < RUN_REPLAYS) { replays++; continue; }
						// Another kernel in this object's isolate holds the memory: wait for it a little (it may finish or idle out).
						if (r.isolateBusy && Date.now() - t0call < 180_000) { await new Promise((res) => setTimeout(res, 3000)); continue; }
						return { ...r, recycles: attempt, replays }; }
					catch (e) {
						const msg = String((e as Error).message ?? e);
						// A memory reset within a few seconds is selftest() recycling a used isolate, before any command ran.
						if (((msg.includes("memory limit") && Date.now() - t < 5000) || msg.includes("recycle stale run")) && attempt < 3) continue;
						if (STORAGE_RESET.test(msg) && replays < RUN_REPLAYS) { replays++; continue; }
						return { failed: msg, recycles: attempt, replays };
					}
				}
			};
			// Long runs: send the headers now and a newline every 20 s, so the connection is never idle; the JSON follows.
			const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
			const w = writable.getWriter(), enc = new TextEncoder();
			const tick = setInterval(() => { void w.write(enc.encode("\n")).catch(() => {}); }, 20000);
			ctx.waitUntil(call().then(async (r) => {
				clearInterval(tick);
				try { await w.write(enc.encode(JSON.stringify(r) + "\n")); await w.close(); } catch { /* client gone */ }
			}));
			return new Response(readable, { headers: { "content-type": "application/json" } });
		}
		// LOCAL kprof/wp harness only (the KPROF_LOCAL var is "1": dev-local config, never deployed): /disk/<vm> info, /disk/<vm>/import/<name>, /disk/<vm>/wipe; GET /kprof/<name> (a stored telemetry log).
		const dm = /^\/disk\/([A-Za-z0-9_-]{1,64})(?:\/(import|wipe)(?:\/([A-Za-z0-9_.-]{1,64}))?)?$/.exec(url.pathname);
		const km = /^\/kprof\/([A-Za-z0-9_.-]{1,160})$/.exec(url.pathname);
		if ((dm || km) && (env as { KPROF_LOCAL?: string }).KPROF_LOCAL === "1") {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			if (km) {
				const o = await (env as unknown as { GOLDEN: R2Bucket }).GOLDEN.get(`kprof/${km[1]}`);
				const ct = km[1]!.endsWith(".svg") ? "image/svg+xml" : km[1]!.endsWith(".gz") ? "application/gzip" : "text/plain; charset=utf-8";
				return o ? new Response(o.body, { headers: { "content-type": ct } }) : new Response("no such log\n", { status: 404 });
			}
			const stub = ns.get(ns.idFromName(`run-${dm![1]}`)) as unknown as { diskInfo(): Promise<object>; diskImport(n: string): Promise<object>; diskWipe(): Promise<object> };
			const r = !dm![2] ? await stub.diskInfo() : dm![2] === "wipe" ? await stub.diskWipe() : await stub.diskImport(dm![3]!);
			return Response.json(r);
		}
		// /job/<vm>[/<id>]: long jobs with save-and-resume across invocations (job.ts). Behind RUN_TOKEN.
		const jm = /^\/job\/([A-Za-z0-9_-]{1,64})(?:\/(j-[a-z0-9]+-[a-f0-9]{6}))?$/.exec(url.pathname);
		if (jm) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const stub = ns.get(ns.idFromName(`run-${jm[1]}`));
			let r: { status: number; body: Record<string, unknown> };
			if (req.method === "POST" && !jm[2]) {
				let spec: JobSpec;
				try { spec = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
				if (!Array.isArray(spec?.cmds) || !spec.cmds.length || !spec.cmds.every((c) => typeof c === "string")) return new Response("cmds: non-empty string[]\n", { status: 400 });
				r = await stub.jobStart(jm[1]!, spec);
			} else if (req.method === "PATCH" && !jm[2]) {
				// {"drain": true|false}: checkpoint the running job and hold it (before a deploy), or let it go on.
				let b: { drain?: unknown };
				try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
				if (typeof b.drain !== "boolean") return new Response("drain: boolean\n", { status: 400 });
				r = await stub.jobDrain(b.drain);
			} else if (req.method === "GET") r = await stub.jobStatus(jm[2]);
			else if (req.method === "DELETE" && jm[2]) r = await stub.jobCancel(jm[2]);
			else return new Response("method not allowed\n", { status: 405 });
			return Response.json(r.body, { status: r.status });
		}
		// /ci/...: CI runs over many VMs, served by the unkernel-ci Worker (src/ci.ts, ci-worker/). Behind RUN_TOKEN there.
		if (url.pathname.startsWith("/ci/")) {
			const ci = (env as { CI_WORKER?: Fetcher }).CI_WORKER;
			return ci ? ci.fetch(req) : new Response("not found\n", { status: 404 });
		}
		// /vm/<id>/http/<path>: inbound HTTP to the guest's port 80 on the run-<id> object (the disk of /run/<id>).
		// Authorization: Bearer <RUN_TOKEN>, or the read/write view key HMAC(RUN_TOKEN, "http:<id>") given once as ?v=,
		// which is answered with a redirect that sets it as an HttpOnly cookie (ukv) for this prefix and drops it from
		// the URL. Never ?t=. Neither the bearer nor the cookie reaches the guest (VM.#webFetch).
		const hm = /^\/vm\/([A-Za-z0-9_-]{1,64})\/http(?:\/.*)?$/.exec(url.pathname);
		if (hm) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			const key = await httpKey(env.RUN_TOKEN, hm[1]!);
			const v = url.searchParams.get("v");
			if (v !== null) {
				if (!sameToken(v, key)) return new Response("unauthorized\n", { status: 401 });
				url.searchParams.delete("v");
				return new Response(null, { status: 303, headers: { location: url.pathname + url.search, "referrer-policy": "no-referrer", "set-cookie": `ukv=${key}; HttpOnly; Secure; SameSite=Strict; Path=/vm/${hm[1]}/http` } });
			}
			const cookie = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith("ukv="))?.slice(4) ?? "";
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`) && !(cookie && sameToken(cookie, key))) return new Response("unauthorized\n", { status: 401 });
			return ns.get(ns.idFromName(`run-${hm[1]}`)).fetch(req);
		}
		// /vm/<id>/prof.svg|prof.folded|prof.json: the guest's flame graph (kprof.ts) on the run-<id> object (its web
		// kernel; else <id>'s terminal). Authorization: Bearer <RUN_TOKEN>, or the read-only view key HMAC(RUN_TOKEN,
		// "prof:<id>") given once as ?v=, answered with a redirect that sets it as an HttpOnly cookie (ukp) for this
		// prefix and drops it from the URL. Never ?t=.
		const pr = /^\/vm\/([A-Za-z0-9_-]{1,64})\/prof\.(?:svg|folded|json)$/.exec(url.pathname);
		if (pr) {
			if (!env.RUN_TOKEN || pr[1]!.startsWith("run-")) return new Response("not found\n", { status: 404 });
			const key = await viewKey(env.RUN_TOKEN, `prof:${pr[1]}`);
			const v = url.searchParams.get("v");
			if (v !== null) {
				if (!sameToken(v, key)) return new Response("unauthorized\n", { status: 401 });
				url.searchParams.delete("v");
				return new Response(null, { status: 303, headers: { location: url.pathname + url.search, "referrer-policy": "no-referrer", "set-cookie": `ukp=${key}; HttpOnly; Secure; SameSite=Strict; Path=/vm/${pr[1]}/` } });
			}
			const cookie = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith("ukp="))?.slice(4) ?? "";
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`) && !(cookie && sameToken(cookie, key))) return new Response("unauthorized\n", { status: 401 });
			const r = await ns.get(ns.idFromName(`run-${pr[1]}`)).fetch(req);
			if (r.status !== 404) return r;
			return ns.get(ns.idFromName(pr[1]!)).fetch(req);
		}
		const m = /^\/vm\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
		// "run-<vm>" is the object of /run/<vm>, /job/<vm> and the CI shards: not a terminal's.
		if (!m || m[1]!.startsWith("run-")) return new Response("not found\n", { status: 404 });
		// The terminal is a shell on the VM: only with ?t=<VM_TOKEN>, and never when the secret is unset.
		if (!env.VM_TOKEN || !sameToken(url.searchParams.get("t") ?? "", env.VM_TOKEN)) return new Response("unauthorized\n", { status: 401 });
		return ns.get(ns.idFromName(m[1]!)).fetch(req);
	},
};
