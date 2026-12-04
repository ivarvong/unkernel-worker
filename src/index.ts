// SPDX-License-Identifier: MIT
// unkernel on Cloudflare Workers. The Linux kernel (unkernel.wasm) is
// instantiated inside a Durable Object; its hvc0 console is bridged to
// WebSockets. workerd cannot compile wasm from bytes at run time, so the
// kernel is a module import (compiled at upload) and the aarch64 JIT is off.
import { memClose, memKernel, memOpen } from "./memacct.ts";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import kernelModule from "./unkernel.wasm";
import { createKernelOn, type KernelInstance, type Platform } from "../unkernel/js/core/instance.ts";
import { encodeSnapshotParts, streamedSnapshot, type KernelSnapshot } from "../unkernel/js/core/snapshot.ts";
import { bootstrapRedis, encodeResp, parseResp, DEFAULT_MAXMEMORY } from "./redis-bootstrap.ts";
import { BaseDisk, CowDisk, ZeroBase, type DiskBase } from "../unkernel/js/core/block.ts";
import { bundledBoot } from "../unkernel/js/core/kernel.ts";
import { decodeKwsparse, gunzipIfNeeded } from "../unkernel/js/core/kwsparse.ts";
import { SqlStore, ioPulse, journalRows, rollbackJournal, storedGen, poolOf, resetPool, poolRows, clearJournal, startLazy, compactLog, diskBlocks, fillGolden, gchkList, DiskHasher, goldenStats, goldenCacheBytes, r2GoldenSource, rpcGoldenSource, parseLayout, layoutKib, goldenKibFor, isLog, segBlocks, DEFAULT_LAYOUT, diskConfig, guestPrelude, type DiskConfig, type GoldenSource, type Layout } from "./store.ts";
import { coreDevices } from "../unkernel/js/core/devices.ts";
import { egressPolicy, llmGatewayConfig, socketsBackend, type DepsFetcher, type LlmGatewayEnv } from "./net.ts";
import { llmCostUsd, type LlmLedger } from "./llm-ai.ts";
import { fakeAi } from "./llm-fake.ts";
import { vclock, starve } from "../unkernel/js/core/wasi.ts";
import { listPage, pubTrace, tracePage, type PubTrace } from "./trace-page.ts";
import { beginTrace, endTrace, finishTrace, guestTraceparent, kotelSpans, mark, type WebTrace } from "./otel.ts";
import { GuestHttpPool } from "./guest-http.ts";
import { checkDeclaredBody, matchPublic, publicPath, publicPolicy, publicResponse, sanitizeHeaders, type PublicPath, type PublicRoute } from "./public-http.ts";
import { WEB_PATH, parseWebAdmin, vmId, type BenchSpec, type VmId } from "./web-admin.ts";
import { UK, UK_PREFIX } from "./headers.ts";
import { JobRunner, type JobSpec } from "./job.ts";
import { r2put, exportGolden, goldenManifest, goldenVersion, goldenPrefix, rechunkGolden, goldenDigest, rangeGolden } from "./golden.ts";
import { RANGE_DEFAULTS, RANGE_PREFIX, rangeGoldenSource, rangeStats, serveImageRange, type RangeIndex, type RangeOpts } from "./range.ts";
import { enableSwap, swapMiB } from "./swap.ts";
import { admit, isolateBudget, isolateInfo, IsolateBusy, release } from "./isolate.ts";
import { Trace, guestStamps } from "./trace.ts";
import { installSyncRead, type SyncReadStats } from "./syncread.ts";
import { serveNativeFn, nativeFnStats, NATIVEFN_PEAKS } from "./nativefn.ts";
import { serveWasmExec, wasmExecStats } from "./wasmexec.ts";
import { nativeExec } from "./native-tools.ts";
import { runMemoryMiB } from "./run-mem.ts";
export { WasmHost } from "./wasmexec.ts";
import { knodeOn, serveKnode, checkoutOf, type KnodeStat } from "./knode/host.ts";
import { benchInfo, benchRun } from "./bench-api.ts";
import { STORAGE_RESET } from "./platform-reset.ts";
import { CIRunBase, memoLookup, parseRunRequest, type JobVm, type MemoFetcher, type MemoHit, type RunVm } from "./ci-server/run.ts";
import { CACHE_VERSION } from "./ci-server/cache-version.ts";
import { profQuery, profResponse, profRun, symsJson } from "./kprof.ts";
import { kotelOn, kotelOptions, TraceLog } from "./kotel.ts";
import type { Kotel, KotelTrace } from "../unkernel/js/core/kotel.ts";
import type { TelDecoder } from "../unkernel/js/core/kwtel-report.ts";
import { baseImage, type ImageHooks } from "./base-image.ts";
import { PACK_LOG2, PF_DEFAULTS, cmdKey, imageId, loadProfiles, mergeProfile, pfOpts, profileKey, profileOrder, successors, type PfOpts, type PhaseKey, type Profile } from "./prefetch.ts";
import { HYGIENE_SEED_BYTES, KERNEL_SHA, WARM_FORMAT, checkWarm, hygieneScript, readParts, uploadParts, warmGoldenName, warmHotKey, warmManifest, warmManifestKey, type WarmHot, type WarmManifest } from "./warm.ts";

const MEMORY_MIB = 96;
/** Guest RAM sizes a web kernel (and so a warm image) may have; a vm's own is meta 'web_mib' (set by a clone), else MEMORY_MIB. */
type WebMib = 64 | 96 | 112 | 128;
const WEB_MIBS: readonly WebMib[] = [64, 96, 112, 128];
const webMibOf = (n: unknown): WebMib | null => WEB_MIBS.find((m) => m === Number(n)) ?? null;
const SCROLLBACK = 64 * 1024;
/** Most output one vm.exec collects per stream (the guest decides how much it prints; 64 MiB x 2 by default outgrew the isolate). */
const EXEC_MAX = 1 << 20;
/** PUT /run/<vm>/file: largest body, bytes (a static guest git is ~3.7 MB). */
const UPLOAD_MAX = 32 << 20;
/**
 * Most bytes of data-disk data in JS memory (CowDisk's blocks, dirty or held by the save in flight, plus
 * the chunk or segment buffers that save is writing) before a write waits for a flush. Sized against the
 * isolate: guest RAM (96-128 MiB of wasm memory) + this + readahead (<= 4 MiB) + the store's row cache
 * (4 MiB) + the isolate's golden chunk cache (12 MiB) stay well under the ~240 MiB an isolate reached in
 * the headroom agent's probes (notebook).
 */
// The value is store.ts DISK_DEFAULTS.dirtyBytes; per VM and job: DiskConfig.dirtyBytes.
/** DIRTY_MAX (hillclimb, in 4 KiB blocks, 64-16384) overrides DiskConfig.dirtyBytes; null when unset. */
function dirtyMaxBytes(env: unknown): number | null {
	const n = Number((env as { DIRTY_MAX?: unknown } | undefined)?.DIRTY_MAX);
	return Number.isFinite(n) && n >= 64 && n <= 16384 ? Math.floor(n) * 4096 : null;
}
/** /warm/<name>/clone options: a trace, an artificial part delay (E2E_HOOKS), and two measurement switches (default on): copy the image's hot list at clone time, keep fetched golden chunks in the vm's rows. */
/** One prefetch phase in progress (prefetch.ts): its profile (if any), and what this phase does with it. */
type PfPhase = { key: PhaseKey; image: string; prof: Profile | null; mode: "pack" | "profile" | "online" | "off"; t0: number; lookupMs: number; kib: number; early: boolean };
type PfExec = { restore: Record<string, unknown> | null; phase: PfPhase | null; rs0: typeof rangeStats };
type WarmCloneOpts = { trace: boolean; partDelayMs: number; fill: boolean; readThrough: boolean;
	/** Read the disk golden's range image (range.ts, 64 KiB chunks through ImageRange) instead of its 1 MiB chunk objects; null: chunk objects. */
	range: RangeOpts | null;
	/** Clone only the image's disk (a source vm for a new image), its web kernel to cold-boot at this guest RAM; null: a full clone. */
	diskOnly: WebMib | null };
/** Range image chunk size (KiB): 64 KiB entries (rangeprobe: hit latency flat 16-256 KiB, miss near its floor). */
const RANGE_KIB = 64;

/**
 * GET /img/<root>/<log2>/<index>, /idx/<sha> (range.ts): one range read of a content-addressed image object.
 * Its fetch() responses are cached by Workers Cache (cloudflare.config.ts: cache on for this entrypoint only,
 * crossVersionCache), so a VM reading through ctx.exports.ImageRange gets a shared, per-data-center block cache.
 * Called without ctx.props (props would partition the cache key per caller).
 */
export class ImageRange extends WorkerEntrypoint {
	override fetch(req: Request): Promise<Response> { return serveImageRange(req, (this.env as { GOLDEN?: R2Bucket }).GOLDEN); }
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
/** Alarm period while a web kernel is up: flush the data disk and keep the DO isolate scheduled (miniflare otherwise evicts around ~3 min and the in-memory kernel vanishes with no stop hook). */
const KEEP_MS = 20_000;
/** How often we send a guest /health on the keep-alive pool so uvicorn (default 5 s) and the pool (4 s) do not drop it. Does not reset the 5-minute VM idle clock. */
const REDIS_SNAP_ROW = 1 << 20;
const REDIS_SNAP_ROWS_PER_TX = 8;
const DATA_DISK_NAME = "do-sqlite:kwdata";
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
	memKernel(vm.kernel.memory);
}
export { STORAGE_RESET } from "./platform-reset.ts";
const RUN_REPLAYS = 3;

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
function countRows(sql: SqlStorage, acct: { rows: number; statements: number; reads?: number }): void {
	const exec = sql.exec.bind(sql);
	let last: SqlStorageCursor<Record<string, SqlStorageValue>> | undefined;
	(sql as { exec: typeof sql.exec }).exec = ((query: string, ...bindings: unknown[]) => {
		const c = exec(query, ...bindings);
		// A write statement has run by the time exec() returns; a SELECT writes nothing.
		acct.rows += c.rowsWritten;
		acct.statements++;
		// Rows read are billed too ($0.001 per million). A cursor's rowsRead grows as it is consumed, so
		// the previous statement's count is taken at the next exec (by then it has been read).
		if (last) acct.reads = (acct.reads ?? 0) + last.rowsRead;
		last = c;
		return c;
	}) as typeof sql.exec;
}


type HopMark = { loc: string; n: number; t: number; seq: number };

function hopMark(arr: HopMark[], loc: string, n: number): void {
	arr.push({ loc, n, t: performance.now(), seq: arr.length });
	if (arr.length > 4096) arr.splice(0, arr.length - 4096);
}

function hopTap(stream: ReadableStream<Uint8Array>, arr: HopMark[], loc: string): ReadableStream<Uint8Array> {
	return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
		transform(c, ctl) { hopMark(arr, loc, c.byteLength); ctl.enqueue(c); },
	}));
}

function hopSink(dest: WritableStream<Uint8Array>, arr: HopMark[], loc: string): WritableStream<Uint8Array> {
	const w = dest.getWriter();
	return new WritableStream<Uint8Array>({
		write(c) { hopMark(arr, loc, c.byteLength); return w.write(c); },
		close() { return w.close(); },
		abort(r) { return w.abort(r); },
	});
}

function hopPct(xs: number[], p: number): number | null {
	if (!xs.length) return null;
	const s = [...xs].sort((a, b) => a - b);
	const k = (p / 100) * (s.length - 1);
	const lo = Math.floor(k), hi = Math.min(lo + 1, s.length - 1), f = k - lo;
	return Math.round((s[lo]! * (1 - f) + s[hi]! * f) * 1000) / 1000;
}

/**
 * Allowlisted root scripts a web exec may run before its command ({guestPre}), for memory-pressure experiments.
 * zswap0: zswap off (swap-outs go straight to the swap device). drop: write back and drop the page cache.
 * sw10 / sw100: vm.swappiness. warm: read every swapped page of the pi processes back in (a touch pass over
 * /proc/<pid>/mem of their mapped anonymous ranges; FIX C at exec time).
 */
const GUEST_PRE = {
	zswap0: "z=/sys/module/zswap/parameters/enabled; [ -e $z ] && echo 0 > $z",
	drop: "sync; echo 3 > /proc/sys/vm/drop_caches",
	sw10: "echo 10 > /proc/sys/vm/swappiness",
	sw100: "echo 100 > /proc/sys/vm/swappiness",
	warm: "for p in $(pidof pi); do grep -E '^[0-9a-f]+-[0-9a-f]+ rw' /proc/$p/maps | while read r rest; do s=$((0x${r%-*})); e=$((0x${r#*-})); dd if=/proc/$p/mem bs=4096 skip=$((s/4096)) count=$(((e-s)/4096)) of=/dev/null 2>/dev/null; done; done",
} as const;
type GuestPre = keyof typeof GUEST_PRE;

export class VM extends DurableObject {
	/** What guests of this object may reach (net.ts): the EGRESS var, strict when unset. */
	#egress() { return egressPolicy((this.env as { EGRESS?: string }).EGRESS); }
	/**
	 * The LLM gateway (net.ts): null unless LLM_GATEWAY=1 with LLM_UPSTREAM and LLM_API_KEY set, or LLM_UPSTREAM=binding
	 * with the AI binding (llm-ai.ts; under E2E_HOOKS=1, LLM_FAKE_AI=1 swaps in the recorded fake). The binding mode's
	 * token ledger is this object's SQLite, so the VM's budget survives reboots.
	 */
	#llm() {
		const env = this.env as LlmGatewayEnv & { E2E_HOOKS?: string; LLM_FAKE_AI?: string };
		return llmGatewayConfig(env, this.#llmLedger, env.E2E_HOOKS === "1" && env.LLM_FAKE_AI === "1" ? fakeAi() : null);
	}
	#llmLedger: LlmLedger = {
		inflight: 0,
		read: () => {
			const sql = this.ctx.storage.sql;
			sql.exec("CREATE TABLE IF NOT EXISTS llm_usage (id INTEGER PRIMARY KEY CHECK (id = 1), requests INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL)");
			const r = sql.exec<{ requests: number; input: number; output: number }>("SELECT requests, input, output FROM llm_usage WHERE id = 1").toArray()[0];
			return r ?? { requests: 0, input: 0, output: 0 };
		},
		add: (u) => {
			this.#llmLedger.read();
			this.ctx.storage.sql.exec("INSERT INTO llm_usage (id, requests, input, output) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET requests = requests + excluded.requests, input = input + excluded.input, output = output + excluded.output", u.requests, u.input, u.output);
		},
	};
	/** Rows written by this instance (countRows). */
	#acct: { rows: number; statements: number; reads?: number } = { rows: 0, statements: 0, reads: 0 };
	constructor(ctx: DurableObjectState, env: unknown) {
		super(ctx, env as never);
		countRows(ctx.storage.sql, this.#acct);
	}

	/** The persistent data disk (ext4 "kwdata"): its blocks live in this object's SQLite storage. */
	async #dataDisk(log: (m: string) => void, { journal = false, onMismatch = "clear", onSaveError, cfg = this.#cfg() }: { journal?: boolean; onMismatch?: "clear" | "refuse"; onSaveError?: (e: unknown) => void; cfg?: DiskConfig } = {}): Promise<CowDisk> {
		const gz = bundledBoot(kernelModule as WebAssembly.Module).datadisk;
		if (!gz) throw new Error("the kernel bundle has no data disk template");
		const tpl = decodeKwsparse(await gunzipIfNeeded(gz));
		const base = new ZeroBase(tpl.size);
		base.identity = `kwdata:${tpl.size}`;
		// The per-VM switches below are rows of `meta`, which a new object does not have until its store opens:
		// without this a first boot that comes here directly (the terminal) fails with "no such table: meta".
		this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
		const store = new SqlStore(this.ctx.storage, () => tpl.map(), { journal, layout: cfg.layout, golden: this.#goldenSource(), saveBytes: cfg.saveBytes, rowCacheBytes: cfg.rowCacheBytes, goldenCacheBytes: cfg.goldenCacheBytes, prefetchMiB: cfg.prefetchMiB, readThrough: !this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'gchk_off'").toArray().length });
		if (this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'segcache_off'").toArray().length) store.segCacheCap = 0;
		if (this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'nogate'").toArray().length) store.gateGuest = false;
		store.deferSync = !this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'defer_off'").toArray().length;
		const hooks = this.env as { E2E_HOOKS?: string; E2E_SAVE_DELAY_MS?: string };
		if (hooks.E2E_HOOKS === "1" && Number(hooks.E2E_SAVE_DELAY_MS) > 0) store.delayMs = Number(hooks.E2E_SAVE_DELAY_MS);
		const disk = await new CowDisk(base, { store, log, onError: (e) => { log(`[disk] save failed: ${e}`); onSaveError?.(e); } }).open({ onMismatch });
		this.#syncReadStats = this.#syncRead ? installSyncRead(disk, store) : null;
		// CowDisk keeps written blocks in JS memory until a save to SQLite has committed, and a
		// guest that writes a lot without flushing (its clock, and so ext4's commit timer, stands
		// still while it computes; swap-out never flushes) grew that without bound. A write that
		// finds `cap` bytes held (dirty blocks, or chunk/segment buffers of the save in flight) first
		// waits for flushes until less is, so the disk's share of the isolate stays near `cap`
		// (DiskConfig.dirtyBytes, or DIRTY_MAX x 4 KiB; plus the requests already accepted). Flushing only after the write let swap-out reach
		// 10,634 blocks (41.5 MiB) with DIRTY_MAX 4096.
		const cap = dirtyMaxBytes(this.env) ?? cfg.dirtyBytes;
		const ra = applyCowReadahead(this.env);
		const write = disk.write.bind(disk);
		const held = () => disk.mem.size * 4096 + store.inflightBytes;
		const peak = () => {
			const h = held(), all = h + disk.ahead.size * 4096 + store.memBytes - store.inflightBytes + goldenCacheBytes().bytes;
			if (h > this.#diskStats.maxDirtyBytes) this.#diskStats.maxDirtyBytes = h;
			if (all > this.#diskStats.maxHostBytes) this.#diskStats.maxHostBytes = all;
		};
		// Each flush (a save to SQLite that the guest waits for) is a point in the open trace: why (the guest's
		// flush/fsync, or forced: dirty blocks reached `cap`, e.g. swap-out), how many blocks, their range, and its sync time.
		let forced = false;
		disk.write = (off, views) => {
			if (held() < cap) {
				const r = write(off, views);
				if (disk.mem.size > this.#diskStats.maxDirty) this.#diskStats.maxDirty = disk.mem.size;
				peak();
				return r;
			}
			this.#diskStats.forcedFlushes++;
			return (async () => {
				while (held() >= cap) { peak(); forced = true; await flushNow(); }
				await write(off, views);
				peak();
			})();
		};
		const flush = disk.flush.bind(disk);
		const flushNow = () => disk.flush();
		// Deferred durability (SqlStore.deferSync): a flush's completion (flushes.done: its promise, whenFlushed) waits
		// for a sync of everything committed so far, except a forced flush's (the dirty cap; nobody waits on it for durability).
		const forcedSeqs = new Set<number>(), flushDone = disk.flushes.done.bind(disk.flushes);
		disk.flushes.done = (seq: number) => {
			if (forcedSeqs.delete(seq) || !store.deferSync) return flushDone(seq);
			return store.syncNow().then(() => flushDone(seq));
		};
		disk.flush = () => {
			this.#diskStats.flushes++;
			const t = Date.now(), why = forced ? "forced" : "guest", tr = this.#trace;
			forced = false;
			const s0 = { saves: store.stats.saves, syncMs: store.stats.syncMs, bytes: store.stats.bytes };
			let lo = -1, hi = -1;
			if (tr) for (const b of disk.dirty) { if (lo < 0 || b < lo) lo = b; if (b > hi) hi = b; }
			const blocks = disk.dirty.size;
			// A guest flush (not a forced one) is acknowledged only once everything committed so far is durable; so is
			// every flush that vm.sync() (Kernel.requestSync -> whenFlushed) waits for (flushDone below).
			const r0 = flush();
			if (why === "forced" && r0 instanceof Promise) forcedSeqs.add(disk.flushes.flushSeq);
			const r = why === "guest" && store.deferSync ? Promise.resolve(r0).then((v) => store.syncNow().then(() => v)) : r0;
			const done = () => {
				this.#diskStats.lastFlushMs = Date.now() - t; this.#diskStats.flushMsTotal += this.#diskStats.lastFlushMs;
				if (tr && (blocks > 0 || store.stats.saves > s0.saves)) tr.t.point("disk.flush", tr.parent, { why, blocks, lo, hi, ms: this.#diskStats.lastFlushMs, saves: store.stats.saves - s0.saves, syncMs: store.stats.syncMs - s0.syncMs, bytes: store.stats.bytes - s0.bytes });
			};
			if (r && typeof (r as Promise<unknown>).then === "function") return (r as Promise<unknown>).then((v) => { done(); return v; }, (e) => { done(); throw e; });
			done();
			return r;
		};
		this.#diskStore = store;
		this.#diskStats.dirtyBytes = cap;
		this.#diskStats.saveBytes = cfg.saveBytes;
		this.#diskStats.cowRa = ra;
		this.#cowDisk = disk;
		return disk;
	}

	#diskStore: SqlStore | undefined;
	#cowDisk: CowDisk | undefined;

	// Predictive prefetch (prefetch.ts): this exec's switches, the restore phase in progress (if any) and its summary.
	#pf: PfOpts = PF_DEFAULTS;
	#pfRestore: Promise<PfPhase | null> | null = null;

	/** The command the exec that is booting this kernel will run (PfOpts.early: its profile is prefetched during the restore). */
	#pfNext: PhaseKey | null = null;
	/** Profiles whose prefetch already started early (key -> the profile loaded, or null: none exists). */
	#pfEarly = new Map<PhaseKey, Promise<Profile | null>>();
	/** Later commands' profiles to prefetch now too (web exec {pfAlso: [key text]}): at the restore if this exec boots, else at its start. */
	#pfAlso: PhaseKey[] = [];
	#pfStartAlso(): void {
		for (const k of this.#pfAlso) if (!this.#pfEarly.has(k)) this.#pfEarly.set(k, this.#pfStart(k).catch(() => null));
		this.#pfAlso = [];
	}

	/** Load profile `key` of the lazy data disk's image and start prefetching it (pack, then the chunks not in it). */
	async #pfStart(key: PhaseKey): Promise<Profile | null> {
		const store = this.#diskStore, lazy = store?.lazy, bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN, o = this.#pf;
		if (!store || !lazy || !bucket || !o.profile) return null;
		const prof = await bucket.get(profileKey(await imageId(lazy.version), key)).then((r) => r ? r.json<Profile>() : null).catch(() => null);
		if (prof && o.pack && prof.pack) void store.prefetchPack(prof.pack).then(() => store.prefetchChunks(profileOrder(prof)));
		else if (prof) store.prefetchChunks(profileOrder(prof));
		return prof;
	}

	/** Begin a prefetch phase on the lazy data disk: start recording, prefetch its profile (or arm the online predictor). */
	async #pfBegin(key: PhaseKey): Promise<PfPhase | null> {
		const store = this.#diskStore, lazy = store?.lazy, bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN, o = this.#pf;
		if (!store || !lazy || !bucket) return null;
		const t0 = Date.now(), image = await imageId(lazy.version);
		if (o.record) store.startRecording();
		store.pfPar = o.par;
		const early = this.#pfEarly.get(key);
		this.#pfEarly.delete(key);
		const prof = await (early ?? this.#pfStart(key));
		const mode = o.profile && prof ? (o.pack && prof.pack ? "pack" : "profile") : o.online ? "online" : "off";
		store.raOverride = prof && mode !== "online" ? o.ra : -1;
		store.successors = mode === "online" ? successors(await loadProfiles(bucket, image).catch(() => [])) : null;
		return { key, image, prof, mode, t0, lookupMs: Date.now() - t0, kib: lazy.kib, early: early !== undefined };
	}

	/** Synchronous local reads on the data disk (syncread.ts): set by the booting web exec's {syncRead: true}. */
	#syncRead = false;
	#syncReadStats: SyncReadStats | null = null;
	/** vm.page-cluster to set before the next exec's command (web exec {pageCluster}); null: leave it. */
	#pageCluster: number | null = null;
	/** Root scripts to run before the next exec's command (web exec {guestPre: [...]}, GUEST_PRE names only). */
	#guestPre: GuestPre[] = [];
	async #tuneGuest(vm: KernelInstance): Promise<void> {
		const pc = this.#pageCluster, pre = this.#guestPre;
		this.#pageCluster = null;
		this.#guestPre = [];
		const lines = [...(pc === null ? [] : [`echo ${pc} > /proc/sys/vm/page-cluster`]), ...pre.map((n) => GUEST_PRE[n])];
		if (!lines.length) return;
		await vm.exec("/bin/sh", ["-c", `if command -v sudo >/dev/null; then exec sudo sh -c "$0"; else exec sh -c "$0"; fi`, lines.join("\n")]).catch(() => null);
	}

	/** Around one web exec (both exec paths): end the restore phase (if this exec booted), begin the command's. */
	async #pfExecBegin(cmd: string): Promise<PfExec> {
		const restore = this.#pfRestore ? await this.#pfEnd(await this.#pfRestore) : null;
		this.#pfRestore = null;
		this.#pfNext = null;
		const phase = await this.#pfBegin(await cmdKey(cmd)).catch(() => null);
		this.#pfStartAlso();
		return { restore, phase, rs0: { ...rangeStats } };
	}
	/** The exec's prefetch summary: both phases, store counters, ImageRange fetches and bytes, rows written. */
	async #pfExecEnd(x: PfExec, r0: number): Promise<Record<string, unknown>> {
		const cmdPf = await this.#pfEnd(x.phase), st = this.#diskStore;
		if (st) st.raOverride = -1;
		return { restore: x.restore, cmd: cmdPf, counters: st ? { ...st.pf } : null, waste: st ? (({ touched: _t, ...w }) => w)(st.pfWaste()) : null, store: st ? { r2Chunks: st.stats.r2Chunks, gchkRows: st.stats.gchkRows, gchkReads: st.stats.gchkReads, goldenReads: st.stats.goldenReads, raChunks: st.stats.raChunks, syncMs: st.stats.syncMs } : null, range: { fetches: rangeStats.fetches - x.rs0.fetches, bytes: rangeStats.bytes - x.rs0.bytes, ms: rangeStats.ms - x.rs0.ms }, rowsWritten: this.#acct.rows - r0, opts: this.#pf };
	}

	/** End a phase: its touches merged into the profile (R2 put, not awaited by the guest), and what the prediction got right. */
	async #pfEnd(p: PfPhase | null): Promise<Record<string, unknown> | null> {
		const store = this.#diskStore, bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		if (!p || !store || !bucket) return null;
		const run = store.takeRecording(), inProf = new Set(p.prof ? profileOrder(p.prof) : []);
		const count = (h: string) => run.filter((t) => t.how === h).length;
		const sum = { key: p.key, mode: p.mode, early: p.early, lookupMs: p.lookupMs, ms: Date.now() - p.t0, touches: run.length, local: count("local"), wait: count("wait"), fetch: count("fetch"), profRuns: p.prof?.runs ?? 0, profChunks: inProf.size, inProfile: run.filter((t) => inProf.has(t.c)).length, chunks: run.map((t) => t.c) };
		if (this.#pf.record && run.length) {
			const put = bucket.get(profileKey(p.image, p.key)).then((r) => r ? r.json<Profile>() : null).then((old) => bucket.put(profileKey(p.image, p.key), JSON.stringify(mergeProfile(old, p.image, p.key, p.kib, run)), { httpMetadata: { contentType: "application/json" } })).catch((e) => console.log(`[pf] profile put failed: ${String(e).slice(0, 200)}`));
			this.ctx.waitUntil(put);
		}
		return sum;
	}

	/**
	 * Build the pack of profile `key` from this vm's read-through rows: the profile's chunks this vm holds, in profile
	 * order, back to back in 1 MiB blocks (last one zero padded), as `img/sha256/<root>` (multipart, 8 MiB parts, so at
	 * most one part in memory); recorded in the profile. Root: sha256 over the golden prefix and the chunk list.
	 */
	async #pfPack(key: PhaseKey): Promise<Record<string, unknown>> {
		const store = this.#diskStore ?? null, sql = this.ctx.storage.sql, bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		const lazy = store?.lazy ?? poolOf(sql)?.lazy ?? null;
		if (!lazy || !bucket) return { failed: "no lazy disk or bucket" };
		const image = await imageId(lazy.version), prof = await bucket.get(profileKey(image, key)).then((r) => r ? r.json<Profile>() : null);
		if (!prof) return { failed: `no profile ${key}` };
		const held = new Set(gchkList(sql)), chunks = profileOrder(prof).filter((c) => held.has(c));
		const size = lazy.kib * 1024, per = (1 << PACK_LOG2) / size, blocksPerPart = 8, t0 = Date.now();
		const root = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pack1:${lazy.prefix}:${lazy.kib}:${chunks.join(",")}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
		const nb = Math.ceil(chunks.length / per), up = await bucket.createMultipartUpload(`img/sha256/${root}`);
		const parts: R2UploadedPart[] = [];
		for (let b0 = 0, n = 1; b0 < nb; b0 += blocksPerPart, n++) {
			const bs = Math.min(blocksPerPart, nb - b0), buf = new Uint8Array(bs << PACK_LOG2);
			const cs = chunks.slice(b0 * per, (b0 + bs) * per);
			for (let i = 0; i < cs.length; i += 32) {
				const part = cs.slice(i, i + 32);
				for (const r of sql.exec(`SELECT c, d FROM gchk WHERE c IN (${part.map(() => "?").join(",")})`, ...part)) buf.set(new Uint8Array(r.d as ArrayBuffer), (cs.indexOf(r.c as number)) * size);
			}
			parts.push(await up.uploadPart(n, buf));
		}
		await up.complete(parts);
		const np: Profile = { ...prof, pack: { root, log2: PACK_LOG2, chunks, bytes: nb << PACK_LOG2 } };
		await bucket.put(profileKey(image, key), JSON.stringify(np), { httpMetadata: { contentType: "application/json" } });
		return { ok: true, key, root, chunks: chunks.length, of: prof.chunks.length, blocks: nb, ms: Date.now() - t0 };
	}
	#diskStats = { forcedFlushes: 0, maxDirty: 0, maxDirtyBytes: 0, maxHostBytes: 0, dirtyBytes: 4 << 20, saveBytes: 2 << 20, cowRa: { raMin: 8, raMax: 128, aheadMax: 1024 }, flushes: 0, lastFlushMs: 0, flushMsTotal: 0 };

	/** The layout of a disk this object creates: DISK_LAYOUT (c64, c128, c256, c1024, log, log4), else DEFAULT_LAYOUT. */
	#layout(): Layout { return parseLayout((this.env as { DISK_LAYOUT?: string }).DISK_LAYOUT) ?? DEFAULT_LAYOUT; }
	/** The disk config: store.ts defaults, then this Worker's DISK_CONFIG (JSON) and DISK_LAYOUT, then the request's. */
	#cfg(over?: unknown): DiskConfig {
		let base: Partial<DiskConfig> = {};
		try { base = JSON.parse((this.env as { DISK_CONFIG?: string }).DISK_CONFIG ?? "{}"); } catch { /* ignore a bad var */ }
		return diskConfig(over, { swapMiB: swapMiB(undefined, this.env), ...base, layout: (base.layout ?? this.#layout()) as Layout });
	}
	/** The config the last data disk was opened with. */
	/**
	 * Where lazy shards read golden chunks, read only: GOLDEN_RPC (the CI Worker's GoldenReader entrypoint,
	 * which holds the R2 binding; GOLDEN_READ=r2 forces the direct path) or this Worker's GOLDEN bucket.
	 */
	#goldenSource(): GoldenSource | null {
		const env = this.env as { GOLDEN_RPC?: Parameters<typeof rpcGoldenSource>[0]; GOLDEN?: R2Bucket; GOLDEN_READ?: string };
		const base = env.GOLDEN_RPC && env.GOLDEN_READ !== "r2" ? rpcGoldenSource(env.GOLDEN_RPC) : env.GOLDEN ? r2GoldenSource(env.GOLDEN) : null;
		const img = (this.ctx.exports as { ImageRange?: Fetcher } | undefined)?.ImageRange;
		if (!img) return base;
		const sql = this.ctx.storage.sql, hasMeta = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
		const o = hasMeta ? sql.exec("SELECT v FROM meta WHERE k = 'range_opts'").toArray()[0]?.v : null;
		return rangeGoldenSource(img, base, typeof o === "string" ? { ...RANGE_DEFAULTS, ...(JSON.parse(o) as Partial<RangeOpts>) } : RANGE_DEFAULTS);
	}

	/**
	 * Make warm image `name`'s range image (golden.ts rangeGolden; once) and walk it through ImageRange from this
	 * object, `par` in flight, so later clones in this data center hit Workers Cache: every chunk, or only the image's
	 * hot list. At most 9,000 fetches per call (10,000 subrequests per invocation).
	 */
	async rangeWarm(name: string, which: "all" | "hot", par: number): Promise<Record<string, unknown>> {
		const w = memOpen();
		let memRange: ReturnType<typeof memClose> | null = null;
		const r = await this.#rangeWarm(name, which, par).finally(() => { memRange = memClose(w); });
		return { ...r, memRange, isolate: isolateInfo() };
	}
	async #rangeWarm(name: string, which: "all" | "hot", par: number): Promise<Record<string, unknown>> {
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		const img = (this.ctx.exports as { ImageRange?: Fetcher } | undefined)?.ImageRange;
		if (!bucket || !img) return { failed: "no GOLDEN bucket or ImageRange entrypoint" };
		const m = await warmManifest(bucket, name);
		if (!m) return { failed: `no warm image ${name}` };
		const t0 = Date.now(), rg = await rangeGolden(bucket, m.disk.golden, RANGE_KIB), tw = Date.now();
		const ixr = await img.fetch(`https://img/idx/${rg.index}`);
		if (ixr.status !== 200) return { failed: `index ${rg.index}: HTTP ${ixr.status}` };
		const ix = await ixr.json<RangeIndex>();
		const hot = which === "hot" ? await bucket.get(warmHotKey(name)).then((o) => o ? o.json<WarmHot>() : null) : null;
		const hotSet = hot ? new Set(hotChunks(hot, RANGE_KIB)) : null;
		const pos = ix.chunks.map((c, i) => [c, i] as const).filter(([c]) => !hotSet || hotSet.has(c)).map(([, i]) => i).slice(0, 9000);
		const st: Record<string, number> = {};
		let next = 0, bytes = 0;
		const worker = async () => {
			for (let k = next++; k < pos.length; k = next++) {
				const r = await img.fetch(`https://img/img/${ix.image}/16/${pos[k]}`);
				const s = r.headers.get("cf-cache-status") ?? "none";
				st[s] = (st[s] ?? 0) + 1;
				bytes += (await r.arrayBuffer()).byteLength;
			}
		};
		await Promise.all(Array.from({ length: Math.max(1, Math.min(128, par)) }, worker));
		return { ok: true, name, range: rg, makeMs: tw - t0, warmed: pos.length, of: ix.chunks.length, which, par, bytes, cacheStatus: st, warmMs: Date.now() - tw, colo: null };
	}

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
			this.#say(`[worker] fetching alpine.erofs\r\n`);
			const img = await baseImage(this.env, "alpine.erofs", (m) => this.#say(`[worker] ${m}\r\n`));
			this.#say(`[worker] alpine.erofs from ${img.stats.source} (${img.stats.ms} ms, sha256 verified)\r\n`);
			disk = new BaseDisk(new BytesBase(img.bytes, "alpine.erofs"));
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
			net: socketsBackend((m) => console.log(m), this.#egress(), this.#llm()),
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
			// A stable identity (base-image.ts PinnedImage.identity): a restore checks the base disk against the snapshot's.
			const e = await baseImage(this.env, "alpine.erofs", (m) => console.log(m));
			return new BaseDisk(new BytesBase(e.bytes, e.identity));
		},
		dataDisk: (log, opts) => this.#dataDisk(log, { ...opts, cfg: this.#cfg(opts.disk) }),
		diskStats: () => ({ store: this.#diskStore?.stats, sync: this.#diskStore?.syncPct(), read: this.#diskStore?.readPct(), layout: this.#diskStore?.layout, golden: { ...goldenStats, cache: goldenCacheBytes(), range: { ...rangeStats } }, ...this.#diskStats }),
		diskConfig: (over) => this.#cfg(over) as unknown as Record<string, unknown> & { memoryMiB: number },
		egress: () => this.#egress(),
		llm: () => this.#llm(),
		deps: () => depsOf(this.ctx),
		kernels: () => isolateRuns,
		addKernel: () => { isolateRuns++; },
		onKernel: (vm) => { trackFree(vm); serveNativeFn(vm, this.env); serveWasmExec(vm, this.env, this.ctx); const kl = knodeOn(this.env); if (kl) serveKnode(vm, kl, (m) => console.log(m), () => {}, checkoutOf(this.ctx)); },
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
		storeTelemetry: (vm, key) => this.#storeTelemetry(vm, key),
	});

	async jobStart(vm: string, spec: JobSpec): Promise<{ status: number; body: Record<string, unknown> }> {
		if (this.#web && !(await this.#webStop("a job needs the disk"))) return { status: 409, body: { error: "busy", running: "the web kernel is serving a request" } };
		if (!this.#running && !this.#jobs.running()) await this.#settleRun();
		// Job request telemetry arms kprof on each hop (GOLDEN stores kwtel/folded). GET /kprof stays KPROF_LOCAL-only.
		const tel = spec.telemetry && typeof spec.telemetry === "object" ? { telemetry: spec.telemetry } : {};
		return this.#jobs.start(vm, { ...spec, swap: swapMiB(typeof spec.disk?.swapMiB === "number" ? spec.disk.swapMiB : spec.swap, this.env), ...tel });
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
	async diskExport(name: string, replace = false): Promise<Record<string, unknown>> { return this.#golden((b) => exportGolden(this.ctx.storage, b, name, replace, this.#goldenSource())); }
	/** The old import (4 KiB rows) is gone: a shard reads its golden lazily (diskPrepare). */
	async diskImport(name: string): Promise<Record<string, unknown>> { return this.diskPrepare(name); }
	/** Make golden `name`'s chunk layout for `layout` (golden.ts rechunkGolden; once per export and size). */
	async goldenRechunk(name: string, layout: string): Promise<Record<string, unknown>> {
		const l = parseLayout(layout);
		if (!l) return { failed: `layout ${layout}?` };
		return this.#golden(async (b) => { const r = await rechunkGolden(b, name, layoutKib(l)); return { ...r, chunks: r.chunks.length }; });
	}
	/** Golden `name`'s logical digest from its c<i> objects (the reference for the reset proof). */
	async goldenDigest(name: string): Promise<Record<string, unknown>> { return this.#golden((b) => goldenDigest(b, name)); }
	/**
	 * Make this object's data disk golden `name` (a CI shard before a job): if the disk is already
	 * pooled on that golden, roll it back with the pool journal (store.ts resetPool: rows written
	 * ~ the blocks earlier jobs dirtied); else import it from R2 (~64k rows), unless `noImport`, which
	 * answers {needImport: true} instead (the CI limits how many imports run at once).
	 */
	async diskPrepare(name: string, noImport = false, opts: { layout?: string; disk?: Partial<DiskConfig>; range?: boolean } = {}): Promise<Record<string, unknown>> {
		void noImport; // a lazy shard copies nothing: there is no import to hold back
		const r0 = this.#acct.rows, t0 = Date.now();
		const cfg = this.#cfg({ ...opts.disk, ...(opts.layout ? { layout: opts.layout } : {}) });
		const layout = cfg.layout, kib = opts.range ? RANGE_KIB : goldenKibFor(cfg);
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		const m = bucket ? await goldenManifest(bucket, name).catch(() => undefined) : undefined;
		if (!m) return { failed: `no golden ${name}` };
		const want = goldenVersion(m);
		if (this.#running || this.#jobs.running() || this.#vm || this.#web) return { failed: "busy: a run, job, terminal or web kernel is using this vm" };
		this.#running = true;
		this.#runningUntil = Date.now() + 600000;
		try {
			const sql = this.ctx.storage.sql;
			const pool = poolOf(sql);
			const identity = sql.exec("SELECT v FROM meta WHERE k = 'identity'").toArray()[0]?.v as string | undefined;
			const fmt = sql.exec("SELECT v FROM meta WHERE k = 'fmt'").toArray()[0]?.v as string | undefined;
			const segs = sql.exec("SELECT v FROM meta WHERE k = 'seg_blocks'").toArray()[0]?.v as string | undefined;
			const sameLayout = pool?.lazy && pool.lazy.kib === kib && (fmt === "log") === isLog(layout) && (!isLog(layout) || segs === String(segBlocks(layout)));
			const eager = sql.exec("SELECT v FROM meta WHERE k = 'eager'").toArray().length > 0;
			if (pool?.golden === want && identity === m.identity && sameLayout && eager === !cfg.overlay) {
				const dirty = poolRows(sql);
				const r = await resetPool(this.ctx.storage);
				const copy = cfg.overlay ? null : await this.#copyGolden(cfg);
				return { reused: true, lazy: cfg.overlay, layout, golden: want, dirtyRows: dirty, resetRows: r.chunks, resetMs: r.ms, copy, config: cfg, rowsWritten: this.#acct.rows - r0 };
			}
			// The golden's chunk layout for this size: made once per export (the first shard to need it); or its range image.
			const rg = opts.range ? await rangeGolden(bucket!, name, kib) : null;
			const rc = rg ? { made: rg.made, ms: rg.ms, chunks: { length: rg.chunks } } : await rechunkGolden(bucket!, name, kib);
			const st = await startLazy(this.ctx.storage, { version: want, name, prefix: rg ? `${RANGE_PREFIX}${rg.index}/` : goldenPrefix(m), kib, identity: m.identity, gen: m.gen }, layout);
			if (cfg.overlay) sql.exec("DELETE FROM meta WHERE k = 'eager'"); else sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('eager', '1')");
			const copy = cfg.overlay ? null : await this.#copyGolden(cfg);
			return { reused: false, lazy: cfg.overlay, copy, config: cfg, layout, golden: want, rechunked: rc.made, rechunkMs: rc.ms, goldenChunks: rc.chunks.length, droppedLegacyRowsWritten: st.dropped, deletedChunkRows: st.chunks, ms: Date.now() - t0, rowsWritten: this.#acct.rows - r0 };
		} catch (e) { return { failed: String((e as Error).message ?? e) }; } finally { this.#running = false; }
	}
	/**
	 * Overlay off: copy every golden chunk into this object's own rows (the old import, in the new layout):
	 * a baseline for the sweeps. Written as flushes of 4096 blocks, outside any journal.
	 */
	async #copyGolden(cfg: DiskConfig): Promise<Record<string, unknown>> {
		const t0 = Date.now(), r0 = this.#acct.rows;
		const store = new SqlStore(this.ctx.storage, () => new Map(), { journal: false, layout: cfg.layout, golden: this.#goldenSource(), saveBytes: cfg.saveBytes });
		const identity = this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'identity'").one().v as string;
		const keys = await store.keys(identity);
		let blocks = 0;
		for (let i = 0; i < keys.length; i += 4096) {
			const part = keys.slice(i, i + 4096), m = await store.getBlocks(part);
			const puts = part.map((b) => [b, m.get(b)!] as [number, Uint8Array]).filter(([, d]) => d.length);
			blocks += puts.length;
			await store.save(puts, []);
		}
		return { blocks, rows: this.#acct.rows - r0, ms: Date.now() - t0 };
	}

	/**
	 * The logical digest of the data disk (store.ts DiskHasher: every non-zero 4 KiB block in order, through
	 * every layer), so a reset shard, a fresh shard and the golden's own export (goldenDigest) compare.
	 */
	async diskDigest(): Promise<Record<string, unknown>> {
		const sql = this.ctx.storage.sql, t0 = Date.now();
		const meta = Object.fromEntries(sql.exec("SELECT k, v FROM meta").toArray().map((r) => [r.k, r.v]));
		const h = new DiskHasher();
		for await (const part of diskBlocks(this.ctx.storage, this.#goldenSource())) for (const [n, d] of part) await h.add(n, d);
		return { blocks: h.blocks, sha256: await h.hex(), gen: meta.gen ?? null, identity: meta.identity ?? null, golden: meta.golden ?? null, pool: meta.pool ?? null, fmt: meta.fmt ?? null, chunkKiB: meta.chunk_kib ?? null,
			poolRows: poolRows(sql), chunkRows: sql.exec("SELECT count(*) AS c FROM chk").one().c, segRows: sql.exec("SELECT count(*) AS c FROM seg").one().c, gchkRows: sql.exec("SELECT count(*) AS c FROM gchk").one().c, legacyRows: sql.exec("SELECT count(*) AS c FROM blk").one().c, ms: Date.now() - t0 };
	}
	/** Rows written by this instance so far, and the pool journal's size. */
	async acct(): Promise<Record<string, unknown>> {
		const pool = poolOf(this.ctx.storage.sql) ?? null, rows = poolRows(this.ctx.storage.sql);
		return { ...this.#acct, pool, poolRows: rows, golden: { ...goldenStats, cache: goldenCacheBytes(), range: { ...rangeStats } } };
	}
	/**
	 * Read amplification of a 4 KiB read from a big row: for rows of 64 KiB .. 4 MiB, the time of `n` random
	 * substr(d, off, 4096) reads against `n` whole-row reads (and their rows-read counts). In a scratch table,
	 * dropped after (DROP TABLE: no per-row writes). Diagnostics for the log layout's segment size.
	 */
	async storeBench(n = 2000): Promise<Record<string, unknown>> {
		const sql = this.ctx.storage.sql, out: Record<string, unknown>[] = [];
		sql.exec("DROP TABLE IF EXISTS bench");
		sql.exec("CREATE TABLE bench (s INTEGER PRIMARY KEY, d BLOB NOT NULL)");
		const sizes = [64 << 10, 256 << 10, 1 << 20, 2 << 20, 4 << 20], rows = 16;
		let x = 12345;
		const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; return (x >>>= 0); };
		for (const size of sizes) {
			sql.exec("DELETE FROM bench");
			const buf = new Uint8Array(size);
			for (let i = 0; i < size; i += 4) new DataView(buf.buffer).setUint32(i, rnd());
			for (let r = 0; r < rows; r++) sql.exec("INSERT INTO bench (s, d) VALUES (?, ?)", r, buf);
			await this.ctx.storage.sync();
			let t = performance.now(), rr = 0, bytes = 0;
			for (let i = 0; i < n; i++) { const c = sql.exec("SELECT substr(d, ?, 4096) AS x FROM bench WHERE s = ?", (rnd() % (size / 4096)) * 4096 + 1, rnd() % rows); bytes += (c.one().x as ArrayBuffer).byteLength; rr += c.rowsRead; }
			const subMs = performance.now() - t;
			t = performance.now();
			const m = Math.max(20, Math.floor(n / Math.max(1, size >> 18)));
			for (let i = 0; i < m; i++) { const c = sql.exec("SELECT d FROM bench WHERE s = ?", rnd() % rows); bytes += (c.one().d as ArrayBuffer).byteLength; }
			const fullMs = performance.now() - t;
			// The same through JS: read the row, slice 4 KiB (what a whole-chunk read costs a 4 KiB guest read).
			out.push({ rowKiB: size >> 10, substrUsPerRead: +((subMs * 1000) / n).toFixed(1), fullRowUsPerRead: +((fullMs * 1000) / m).toFixed(1), substrRowsRead: rr / n, bytes });
		}
		sql.exec("DROP TABLE bench");
		await this.ctx.storage.sync();
		return { n, results: out, note: "performance.now() moves only at I/O in production workerd; read locally, or compare the ratios" };
	}

	/** CI platform GC (src/platform/gc.ts): this object's storage size and disk identity, without booting anything. */
	async diskInfo(): Promise<Record<string, unknown>> {
		const sql = this.ctx.storage.sql;
		const has = (t: string) => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).toArray().length > 0;
		const meta = has("meta") ? Object.fromEntries(sql.exec("SELECT k, v FROM meta WHERE k IN ('identity', 'gen', 'golden')").toArray().map((r) => [r.k as string, r.v as string])) : {};
		const count = (t: string) => has(t) ? sql.exec(`SELECT count(*) AS c FROM ${t}`).one().c : 0;
		return { databaseSize: sql.databaseSize, blocks: count("blk"), chunkRows: count("chk"), segRows: count("seg"), ...meta, running: this.#running || !!this.#jobs.running() || !!this.#vm || !!this.#web };
	}
	/** CI platform GC: delete everything this object stores. Refused while a run, job or terminal uses it. */
	async diskWipe(): Promise<Record<string, unknown>> {
		if (this.#running || this.#jobs.running() || this.#vm || this.#web) return { failed: "busy: a run, job, terminal or web kernel is using this vm" };
		const before = this.ctx.storage.sql.databaseSize;
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		// The reply waits on the output gate until the delete is durable; abort only after that, or the caller gets an
		// error for a wipe that happened (seen in prod: 1101 on a 337 MB wipe that did complete).
		await this.ctx.storage.sync();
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
	/** Test only (E2E_HOOKS=1, opts.baseImage): base-image.ts ImageHooks for this run. */
	#imageHooks: ImageHooks = {};
	#runningUntil = 0;

	/**
	 * `opts` (CI platform, src/platform): outMax, bytes of each command's output end kept in the reply (default 2000,
	 * at most 960000: the full log); env, variables for the commands only (job secrets: held in memory, never stored);
	 * swap, the swapfile's MiB (swap.ts; default SWAP_MIB or 1024, 0 for none), on before the first command.
	 */
	async selftest(cmds: string[] = ["uname -a"], memoryMiB = MEMORY_MIB, timeoutSec = 600, probeMiB = 0, opts: { outMax?: number; env?: Record<string, string>; swap?: number; failSaveAt?: number; telemetry?: { period?: number; key?: string; otel?: boolean }; budgetMiB?: number; disk?: Partial<DiskConfig>; input?: Uint8Array; baseImage?: ImageHooks } = {}): Promise<Record<string, unknown>> {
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
		// Wasm-native tools run outside the guest's RAM, so with them the floor is 48 MiB, else 64 (run-mem.ts).
		memoryMiB = runMemoryMiB(memoryMiB, nativeExec(this.env).native !== undefined, MEMORY_MIB);
		timeoutSec = Number.isFinite(timeoutSec) ? Math.min(3600, Math.max(1, timeoutSec)) : 600;
		probeMiB = Math.max(0, Math.min(Number(probeMiB) || 0, 256));
		this.#running = true;
		this.#runningUntil = Date.now() + timeoutSec * 1000;
		const outMax = Math.max(2000, Math.min(Number(opts.outMax) || 2000, 960000));
		const env = opts.env && typeof opts.env === "object" ? Object.fromEntries(Object.entries(opts.env).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === "string" && v.length <= 4096).slice(0, 64)) : undefined;
		const r0 = this.#acct.rows;
		// A request's disk config (DiskConfig): its memoryMiB wins over the argument, its swapMiB over `swap`, and its
		// zswap knobs run before the commands (the swapfile itself is swap.ts's, on before the first command).
		const cfg = this.#cfg({ memoryMiB, ...(opts.swap !== undefined ? { swapMiB: swapMiB(opts.swap, this.env) } : {}), ...opts.disk });
		if (opts.disk) { memoryMiB = cfg.memoryMiB; if (cmds.length) cmds = [guestPrelude(cfg) + cmds[0], ...cmds.slice(1)]; }
		const q0 = this.#acct.reads ?? 0;
		const ob = (this.env as { E2E_HOOKS?: string }).E2E_HOOKS === "1" ? opts.baseImage : undefined;
		this.#imageHooks = { ...(typeof ob?.upstream === "string" ? { upstream: ob.upstream } : {}), ...(ob?.dropMemory === true ? { dropMemory: true } : {}) };
		try { const r = await this.#selftest(cmds, memoryMiB, this.#runningUntil, probeMiB, outMax, env, cfg.swapMiB, Number(opts.failSaveAt) || 0, opts.telemetry, (this.env as { E2E_HOOKS?: string }).E2E_HOOKS === "1" ? Number(opts.budgetMiB) || 0 : 0, cfg, opts.input); r.rowsWritten = this.#acct.rows - r0; r.rowsRead = (this.#acct.reads ?? 0) - q0; r.config = cfg; return r; } finally { this.#running = false; this.#imageHooks = {}; }
	}

	/** Job (and local) kprof: the telemetry log so far, gzipped into GOLDEN at kprof/<key>.kwtel.gz. */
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

	async #selftest(cmds: string[], memoryMiB: number, deadline: number, probeMiB: number, outMax = 2000, env?: Record<string, string>, swap = 0, failSaveAt = 0, tel?: { period?: number; key?: string; otel?: boolean }, budgetMiB = 0, cfg: DiskConfig = this.#cfg(), input?: Uint8Array): Promise<Record<string, unknown>> {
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
			const img = await baseImage(this.env, "alpine.erofs", (m) => { if (logs.length < 40) logs.push(m.slice(0, 200)); }, this.#imageHooks);
			out.baseImage = img.stats;
			const disk = new BaseDisk(new BytesBase(img.bytes, "selftest"));
			out.rolledBackBlocks = await this.#settleRun();
			{
				const sql = this.ctx.storage.sql, g = storedGen(sql);
				clearJournal(sql);
				sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('runbase', ?)", g === undefined ? "none" : String(g));
				await this.ctx.storage.sync();
			}
			// A save that fails with the platform's reset stops the kernel at once (no EIO for the guest to act on);
			// the reply says storageReset and the Worker replays the run, which rolls the disk back first (#settleRun).
			let reset: string | undefined;
			const data = await this.#dataDisk((m) => { if (logs.length < 40) logs.push(m.slice(0, 200)); }, { journal: true, cfg, onSaveError: (e) => {
				const msg = String((e as Error)?.message ?? e);
				if (reset || !STORAGE_RESET.test(msg)) return;
				reset = msg;
				out.storageReset = msg;
				out.isolateAtReset = isolateInfo();
				console.log(`[run] storage reset: ${msg}; isolate ${JSON.stringify(out.isolateAtReset)}`);
				vmRef?.dispose({ reason: "storage reset" });
			} });
			if (failSaveAt > 0 && this.#diskStore) this.#diskStore.failAt = failSaveAt;
			// LOCAL kotel only (KOTEL=1 and telemetry.otel): per-request trace summaries for the reply.
			const traceLog = new TraceLog(5, (tgid) => kotelOf()?.comm.get(tgid) ?? "?");
			const kotelOf = (): Kotel | undefined => (vmRef as unknown as { kernel?: { telemetry?: { kotel?: Kotel } | null } } | undefined)?.kernel?.telemetry?.kotel;
			// Isolate memory (isolate.ts): stop idle web kernels here, else shrink this guest (min 64 MiB), else refuse (503).
			const adm = await admit("run", this.ctx.id.toString().slice(0, 8), memoryMiB, { canShrink: true, budget: budgetMiB || isolateBudget(this.env) });
			admitted = adm.token;
			out.isolate = adm.isolate;
			if (adm.evicted.length) out.evicted = adm.evicted;
			if (adm.mib !== memoryMiB) { out.memoryAsked = memoryMiB; out.memoryMiB = memoryMiB = adm.mib; }
			const llm = this.#llm(), net = socketsBackend((m) => { if (logs.length < 40) logs.push(m.slice(0, 200)); }, this.#egress(), llm, undefined, depsOf(this.ctx));
			// The gateway's counters in the reply: this boot's, and (binding mode) the VM's ledger with its cost.
			if (llm) Object.defineProperty(out, "llm", { enumerable: true, get: () => {
				const boot = { ...net.llmStats, costUsd: llmCostUsd({ input: net.llmStats.inputTokens, output: net.llmStats.outputTokens }) };
				if (llm.kind === "fetch") return { mode: llm.kind, boot };
				const v = llm.ledger.read();
				return { mode: llm.kind, boot, vm: { ...v, costUsd: llmCostUsd(v), tokenBudget: llm.tokenBudget } };
			} });
			const vm = await createKernelOn(platform, {
				jit: false, memoryMiB, distro: disk, net,
				disks: [data],
				// Wasm-native processes (native-wasi.ts): off unless NATIVE_EXEC=1, tools are bundled and the kernel has kwnative.c.
				...nativeExec(this.env),
				// LOCAL kprof only: forced telemetry (js/core/telemetry.ts), stored in GOLDEN at kprof/<key>.kwtel.gz.
				// LOCAL kotel only: live traces (kotel.ts) to OTEL_EXPORTER_OTLP_ENDPOINT, with per-request summaries in the reply.
				...(tel ? { telemetry: { period: tel.period ?? 100000, ...(tel.otel && kotelOn(this.env) ? { otel: kotelOptions(this.env, `run-${this.ctx.id.toString().slice(0, 8)}`, { onTrace: traceLog.add }) } : {}) } } : {}),
				onOutput: (b) => { con += dec.decode(b, { stream: true }); if (con.length > 8192) con = con.slice(-4096); },
				log: (m) => { if (logs.length < 40) logs.push(m.startsWith("[host] block") ? `${m.slice(0, 200)} isolate=${JSON.stringify(isolateInfo())}` : m.slice(0, 200)); },
			}) as KernelInstance;
			vmRef = vm;
			trackFree(vm);
			out.nativeFn = serveNativeFn(vm, this.env);
			out.wasmExec = serveWasmExec(vm, this.env, this.ctx);
			// knode (src/knode/host.ts): guest `knode` runs its JS on the host V8 in a Worker Loader isolate. Off unless KNODE=1.
			const kl = knodeOn(this.env);
			if (kl) { const ks: KnodeStat[] = []; out.knode = ks; serveKnode(vm, kl, (m) => { if (logs.length < 40) logs.push(m.slice(0, 400)); }, (s) => { if (ks.length < 50) ks.push(s); }, checkoutOf(this.ctx)); }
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
				// `input` (the upload route) is the first command's stdin.
				const stdin = (out.results as unknown[]).length === 1 ? input : undefined, nf0 = { ...nativeFnStats }, wx0 = { ...wasmExecStats };
				const res = left > 0 ? await within(vm.exec("/bin/sh", ["-c", cmd], { maxBuffer: EXEC_MAX, ...(env ? { env } : {}), ...(stdin ? { input: stdin } : {}) }), left) : undefined;
				if (nativeFnStats.frames !== nf0.frames || nativeFnStats.conns !== nf0.conns) entry.nativeFn = Object.fromEntries(Object.entries(nativeFnStats).map(([k, v]) => [k, NATIVEFN_PEAKS.has(k) ? v : +(v - nf0[k as keyof typeof nf0]).toFixed(1)]));
				if (wasmExecStats.conns !== wx0.conns) entry.wasmExec = { conns: wasmExecStats.conns - wx0.conns, frames: wasmExecStats.frames - wx0.frames, bytesIn: wasmExecStats.bytesIn - wx0.bytesIn, bytesOut: wasmExecStats.bytesOut - wx0.bytesOut, loads: wasmExecStats.loads - wx0.loads, uploads: wasmExecStats.uploads - wx0.uploads, uploadBytes: wasmExecStats.uploadBytes - wx0.uploadBytes, refusals: wasmExecStats.refusals - wx0.refusals, frameBufMax: wasmExecStats.frameBufMax, runs: wasmExecStats.runs.slice(-(wasmExecStats.conns - wx0.conns)) };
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
			if (tel) {
				const ko = kotelOf();
				if (ko) {
					(vm as unknown as { kernel?: { telemetry?: { drain(): void } | null } }).kernel?.telemetry?.drain();
					await within(ko.close(), 30000);
					const k = { stats: ko.stats(), rows: traceLog.rows, texts: traceLog.texts, first: traceLog.first };
					const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
					const name = `kprof/${(tel.key ?? `run-${Date.now()}`).replace(/[^A-Za-z0-9_.-]/g, "_")}.kotel.json`;
					if (bucket) await bucket.put(name, JSON.stringify(k));
					out.kotel = { stats: k.stats, requests: k.rows.length, object: name, first: k.first };
				}
				out.telemetry = await this.#storeTelemetry(vm, tel.key ?? `run-${Date.now()}`);
			}
			// The host-side sync() alone lost a file written just before it (seen locally): flush in the guest first.
			await within(vm.exec("/bin/sync"), 60000);
			if (reset) throw new Error(`storage reset: ${reset}`);
			out.synced = await vm.sync();
			out.disk = { ...data.stats, memBytes: data.memBytes, layout: this.#diskStore?.layout, store: this.#diskStore?.stats, sync: this.#diskStore?.syncPct(), read: this.#diskStore?.readPct(), prefetch: this.#diskStore?.prefetch, golden: { ...goldenStats, cache: goldenCacheBytes(), range: { ...rangeStats } }, ...this.#diskStats };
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
				clearJournal(this.ctx.storage.sql);
				this.ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'runbase'");
			});
			await this.ctx.storage.sync();
			// The log's overwritten blocks: given back between runs (never while a journal is open).
			this.#diskStore?.saveHot();
			out.compact = cfg.compactMiB ? await compactLog(this.ctx.storage, { minDeadBytes: cfg.compactMiB << 20 }) : null;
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
	/** Guest HTTP requests that reached #webFetch (origin hits behind Workers Caching; webStats). */
	httpOrigin = 0;
	/** Guest HTTP requests in flight (not Redis pumps); #idleWaiters run when one ends (public trace batching waits on it). */
	#httpInflight = 0;
	#idleWaiters: Array<() => void> = [];
	#kickIdle(): void {
		if (!this.#idleWaiters.length) return;
		const ws = this.#idleWaiters;
		this.#idleWaiters = [];
		for (const w of ws) w();
	}
	#webLast = 0;
	#webUnpulse: (() => void) | undefined;
	#webStopping = false;
	#webGate: Promise<void> = Promise.resolve();
	#webFromSnap = false;
	#hopMarks: HopMark[] = [];
	#redisSess: { sock: { close: () => Promise<void> }; reader: ReadableStreamDefaultReader<Uint8Array>; writer: WritableStreamDefaultWriter<Uint8Array>; hold: Uint8Array } | null = null;
	#redisSessLock: Promise<void> = Promise.resolve();
	/** Traced web requests (src/otel.ts), for GET /vm/<id>/web/traces. */
	#webTraces: WebTrace[] = [];
	#webOpen = new Map<string, WebTrace>();
	/** Keep-alive connections to the web kernel's port 80 (src/guest-http.ts). */
	#webPool: { vm: KernelInstance; pool: GuestHttpPool } | undefined;

	#pulseOn(): void {
		if (!this.#webUnpulse) this.#webUnpulse = ioPulse(this.ctx.storage);
	}
	#pulseOff(): void {
		this.#webUnpulse?.();
		this.#webUnpulse = undefined;
	}
	/** Keep the isolate scheduled and the guest clock moving while the web kernel is up. */
	#armKeep(): void {
		void this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
	}
	/** When true (default), a 3 s guest /health keeps the HTTP bridge from idling out (4 s pool / 5 s uvicorn). */
	/**
	 * The one way a web kernel goes away (stop, crash, restore, or its own exit): forget it, close the keep-alive
	 * connections that belong to it, stop the I/O pulse, and dispose it (dispose: null when it already exited).
	 */
	#webDown(vm: KernelInstance | undefined, dispose: { code?: number; reason: string } | null): void {
		this.#web = undefined;
		if (this.#webPool && (!vm || this.#webPool.vm === vm)) { this.#webPool.pool.close(); this.#webPool = undefined; }
		this.#pulseOff();
		if (vm && dispose) { try { vm.dispose(dispose); } catch { /* already gone */ } }
	}
	#ensurePool(vm: KernelInstance): GuestHttpPool {
		if (this.#webPool?.vm !== vm) { this.#webPool?.pool.close(); this.#webPool = { vm, pool: new GuestHttpPool((port) => vm.connect(port)) }; }
		return this.#webPool.pool;
	}

	async #withWebGate<T>(fn: () => Promise<T>): Promise<T> {
		let release!: () => void;
		const prev = this.#webGate;
		this.#webGate = new Promise<void>((r) => { release = r; });
		await prev;
		try { return await fn(); } finally { release(); }
	}

	#ensureTermLogin(): void {
		this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS termlogin (k TEXT PRIMARY KEY, typ TEXT NOT NULL, exp INTEGER NOT NULL)");
	}
	/** Single-use 10-minute terminal sign-in code. Never log the value. */
	async termMintCode(): Promise<{ code: string; exp: number }> {
		this.#ensureTermLogin();
		const sql = this.ctx.storage.sql;
		sql.exec("DELETE FROM termlogin WHERE exp < ?", Date.now());
		const code = randomUrlToken(18);
		const exp = Date.now() + TERM_CODE_MS;
		sql.exec("INSERT INTO termlogin (k, typ, exp) VALUES (?, 'code', ?)", code, exp);
		return { code, exp };
	}
	async termRedeem(code: string): Promise<{ ok: boolean; session?: string; error?: string; exp?: number }> {
		this.#ensureTermLogin();
		if (!code || !/^[A-Za-z0-9_-]{16,64}$/.test(code)) return { ok: false, error: "invalid" };
		const sql = this.ctx.storage.sql;
		sql.exec("DELETE FROM termlogin WHERE exp < ?", Date.now());
		let session = "", exp = 0, error = "";
		this.ctx.storage.transactionSync(() => {
			const row = sql.exec("SELECT typ, exp FROM termlogin WHERE k = ?", code).toArray()[0] as { typ?: string; exp?: number } | undefined;
			if (!row || row.typ !== "code") { error = "used"; return; }
			if (Number(row.exp) < Date.now()) { sql.exec("DELETE FROM termlogin WHERE k = ?", code); error = "expired"; return; }
			sql.exec("DELETE FROM termlogin WHERE k = ?", code);
			session = randomUrlToken(18);
			exp = Date.now() + TERM_CODE_MS;
			sql.exec("INSERT INTO termlogin (k, typ, exp) VALUES (?, 'sess', ?)", session, exp);
		});
		if (error || !session) return { ok: false, error: error || "invalid" };
		return { ok: true, session, exp };
	}
	async termSessionOk(sess: string): Promise<boolean> {
		this.#ensureTermLogin();
		if (!sess || !/^[A-Za-z0-9_-]{16,64}$/.test(sess)) return false;
		const row = this.ctx.storage.sql.exec("SELECT typ, exp FROM termlogin WHERE k = ?", sess).toArray()[0] as { typ?: string; exp?: number } | undefined;
		return !!row && row.typ === "sess" && Number(row.exp) >= Date.now();
	}

	async redisDropSnap(): Promise<Record<string, unknown>> {
		const meta = this.#redisSnapMeta();
		if (!meta.rows) return { ok: true, dropped: false, ...meta };
		this.#dropRedisSnap();
		return { ok: true, dropped: true, ...this.#redisSnapMeta() };
	}

	async redisFsync(mode: string): Promise<Record<string, unknown>> {
		if (mode !== "always" && mode !== "everysec" && mode !== "no") return { ok: false, error: "mode: always|everysec|no" };
		const vm = await this.#ensureWeb();
		const cmd = "echo " + mode + " > /data/redis/appendfsync.mode; "
			+ "if [ -s /data/redis/requirepass ]; then redis-cli --no-auth-warning -a \"$(cat /data/redis/requirepass)\" CONFIG SET appendfsync " + mode
			+ "; else redis-cli CONFIG SET appendfsync " + mode + "; fi";
		const r = await vm.exec("/bin/sh", ["-c", cmd], { maxBuffer: 4096 });
		const out = ((r.stdout || "") + (r.stderr || "")).slice(0, 200);
		return { ok: r.exitCode === 0 && out.includes("OK"), mode, out, exitCode: r.exitCode };
	}

	/** Load n small string keys in-guest via redis-cli --pipe. Never log requirepass. */
	async redisLoad(n: number, prefix = "snap:"): Promise<Record<string, unknown>> {
		n = Math.max(1, Math.min(Math.floor(n), 2_000_000));
		if (!/^[A-Za-z0-9:_-]{1,32}$/.test(prefix)) return { ok: false, error: "bad prefix" };
		const vm = await this.#ensureWeb();
		const t0 = Date.now();
		const awk = "set -e; n=$1; pref=$2; "
			+ "cli() { if [ -s /data/redis/requirepass ]; then redis-cli --no-auth-warning -a \"$(cat /data/redis/requirepass)\" \"$@\"; else redis-cli \"$@\"; fi; }; "
			+ "awk -v n=\"$n\" -v p=\"$pref\" 'BEGIN { for (i=0;i<n;i++) { k=p i; printf \"*3\\r\\n$3\\r\\nSET\\r\\n$%d\\r\\n%s\\r\\n$%d\\r\\n%s\\r\\n\", length(k), k, length(k), k } }' "
			+ "| cli --pipe --pipe-timeout 600; cli DBSIZE; echo LOAD_OK";
		const r = await vm.exec("/bin/sh", ["-c", awk, "load", String(n), prefix], { maxBuffer: 1 << 16 });
		const out = ((r.stdout || "") + (r.stderr || "")).slice(-400);
		return { ok: r.exitCode === 0 && out.includes("LOAD_OK"), n, prefix, ms: Date.now() - t0, out, exitCode: r.exitCode };
	}

	/** Dispose the web kernel with no stop.sh, no sync, no RAM snapshot — strongest crash we can do in a DO. */
	async redisCrash(): Promise<Record<string, unknown>> {
		return this.#withWebGate(async () => {
			const p = this.#web;
			if (!p) return { ok: true, crashed: false, reason: "not running" };
			this.#webStopping = true;
			try {
				let vm: KernelInstance | undefined;
				try { vm = await p; } catch { /* boot failed */ }
				this.#webDown(vm, { reason: "crash" });
				return { ok: true, crashed: true };
			} finally { this.#webStopping = false; }
		});
	}

	/**
	 * Pipeline n SETs then dispose without sync (mid-write crash).
	 * acked = +OK replies actually read before the crash.
	 */
	async redisFloodAndCrash(n: number, mode: "always" | "everysec" | "no", prefix = "crash:"): Promise<Record<string, unknown>> {
		n = Math.max(1, Math.min(Math.floor(n), 200_000));
		if (!/^[A-Za-z0-9:_-]{1,32}$/.test(prefix)) return { ok: false, error: "bad prefix" };
		if (mode !== "always" && mode !== "everysec" && mode !== "no") return { ok: false, error: "mode" };
		const t0 = Date.now();
		const fs = await this.redisFsync(mode);
		if (!fs.ok) return { ok: false, error: "fsync " + String(fs.out), mode };
		const vm = await this.#ensureWeb();
		const sock = await vm.connect(6379, { timeout: 30_000 });
		const reader = sock.readable.getReader();
		const writer = sock.writable.getWriter();
		const enc = new TextEncoder();
		const dec = new TextDecoder();
		let buf = new Uint8Array(0);
		let acked = 0;
		const countOk = () => (dec.decode(buf).match(/\+OK\r\n/g) || []).length;
		const consume = (chunk: Uint8Array) => {
			const nbuf = new Uint8Array(buf.length + chunk.length);
			nbuf.set(buf); nbuf.set(chunk, buf.length); buf = nbuf;
			acked = countOk();
		};
		/** Read until a complete predicate, or until no byte arrives for idleMs (no wall-clock undercount of already-sent replies). */
		let inflight: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
		const readUntilIdle = async (idleMs: number, pred?: () => boolean) => {
			for (;;) {
				if (pred?.()) return;
				inflight ??= reader.read();
				const got = await Promise.race([
					inflight.then((v) => ({ v })),
					new Promise<{ timeout: true }>((r) => setTimeout(() => r({ timeout: true }), idleMs)),
				]);
				if ("timeout" in got) return;
				inflight = undefined;
				if (got.v.done) return;
				if (got.v.value) consume(got.v.value);
			}
		};
		const flushes0 = this.#diskStats.flushes;
		try {
			const pass = (this.env as Env).REDIS_REQUIREPASS;
			if (pass) {
				await writer.write(encodeResp(["AUTH", pass]));
				await readUntilIdle(5_000, () => dec.decode(buf).includes("+OK"));
				if (!dec.decode(buf).includes("+OK")) return { ok: false, error: "AUTH failed", mode, ms: Date.now() - t0 };
				buf = new Uint8Array(0);
				acked = 0;
			}
			const tWrite = Date.now();
			const chunk = 1000;
			for (let i = 0; i < n; i += chunk) {
				const parts: string[] = [];
				const end = Math.min(n, i + chunk);
				for (let j = i; j < end; j++) {
					const k = prefix + String(j);
					parts.push(`*3\r\n$3\r\nSET\r\n$${k.length}\r\n${k}\r\n$${k.length}\r\n${k}\r\n`);
				}
				await writer.write(enc.encode(parts.join("")));
				// everysec's cron needs the guest clock to move; a tight pipeline never lets it fire.
				if (mode !== "always") await new Promise((r) => setTimeout(r, 120));
			}
			await readUntilIdle(25);
			const writeMs = Date.now() - tWrite;
			const disk = {
				dirty: this.#cowDisk?.mem.size ?? null,
				saving: !!this.#cowDisk?.saving,
				flushes: this.#diskStats.flushes - flushes0,
				forcedFlushes: this.#diskStats.forcedFlushes,
				maxDirty: this.#diskStats.maxDirty,
				lastFlushMs: this.#diskStats.lastFlushMs,
				flushMsTotal: this.#diskStats.flushMsTotal,
			};
			console.log(`[web] flood-crash pre-dispose mode=${mode} acked=${acked} n=${n} writeMs=${writeMs} disk=${JSON.stringify(disk)}`);
			const crashed = await this.redisCrash();
			return { ok: true, mode, n, prefix, acked, crashed: crashed.crashed, ms: Date.now() - t0, writeMs, disk };
		} finally {
			try { writer.releaseLock(); } catch { /* ignore */ }
			try { reader.releaseLock(); } catch { /* ignore */ }
			try { await sock.close(); } catch { /* ignore */ }
		}
	}


	#ensureRedisSnap(): void {
		const sql = this.ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS redissnap (i INTEGER PRIMARY KEY, d BLOB NOT NULL)");
		// Fresh production DOs have no schema until SqlStore/disk init; status must not assume `meta`.
		sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
	}
	#redisSnapMeta(): { rows: number; gen: string | null; bytes: number } {
		this.#ensureRedisSnap();
		const sql = this.ctx.storage.sql;
		const rows = Number(sql.exec("SELECT count(*) AS n FROM redissnap").one().n);
		const meta = new Map(sql.exec("SELECT k, v FROM meta WHERE k IN ('redissnap_gen', 'redissnap_bytes')").toArray().map((r) => [r.k as string, r.v as string]));
		return { rows, gen: meta.get("redissnap_gen") ?? null, bytes: Number(meta.get("redissnap_bytes") ?? 0) };
	}
	#snapSkip: string | null = null;
	#webBootInfo: Record<string, unknown> = {};
	/** The traced request on this VM (trace.ts), while one runs: the gateway and the boot add spans under `parent`. */
	#trace: { t: Trace; parent: string } | null = null;
	/** The next RAM snapshot drops the guest's file caches (false only for a warm image asked to keep them). */
	#snapDropCaches = true;
	#webData: CowDisk | null = null;
	/** E2E_HOOKS injections for a traced request (trace e2e stage): a sleep in the hygiene script. */
	#traceInject = { hygieneSleepS: 0 };
	/** Counters for a trace point: guest scheduler, block device, data disk store, kprof samples. */
	#counters(vm: KernelInstance): Record<string, number> {
		const s = vm.stats(), d = this.#webData?.store, tel = vm.telemetry()?.stats;
		const ds = d instanceof SqlStore ? d.stats : null;
		return {
			switches: s.switches, idles: s.idles, yields: s.yields, uptimeMs: Math.round(s.uptimeMs),
			blkReads: s.block.reads, blkAsync: s.block.async, blkBytesRead: s.block.bytesRead, blkWrites: s.block.writes, blkFlushes: s.block.flushes,
			...(ds ? { goldenReads: ds.goldenReads, r2Chunks: ds.r2Chunks, r2Bytes: ds.r2Bytes, rowReads: ds.rowReads, cacheHits: ds.cacheHits, zeroReads: ds.zeroReads, saves: ds.saves, syncMs: ds.syncMs, segHits: ds.segHits, segLoads: ds.segLoads, storeReads: ds.reads, readMs: Math.round(ds.readMsTotal), gchkReads: ds.gchkReads, gchkRows: ds.gchkRows, bytes: ds.bytes, rows: ds.rows, deferred: ds.deferred, capSyncs: ds.capSyncs, flushSyncs: ds.flushSyncs, syncReads: ds.syncReads, syncReadMs: Math.round(ds.syncReadMs) } : {}),
			...(this.#syncReadStats ? { srReads: this.#syncReadStats.reads, srBlocks: this.#syncReadStats.blocks, srFallbacks: this.#syncReadStats.fallbacks } : {}),
			...(tel ? { kprofSamples: tel.samples, kprofPeriod: tel.period, userInsns: tel.samples * tel.period } : {}),
			isolateKernels: Number(isolateInfo().kernels), wasmMiB: Number(isolateInfo().wasmMiB),
			// Host wall time (Date.now) the guest spent in idle waits (poll_oneoff), per isolate, and its suspensions by kind.
			idleWallMs: Math.round(vclock.idleNow()), idleWaits: vclock.idleWaits, sYield: starve.kinds.yield, sYieldGated: starve.kinds.yieldGated, sIdleTimer: starve.kinds.idleTimer, sIdleWake: starve.kinds.idleWake, sPollReady: starve.kinds.pollReady,
		};
	}
	#lastStopMode: string | null = null;
	#loadRedisSnap(): KernelSnapshot | undefined {
		this.#snapSkip = null;
		const meta = this.#redisSnapMeta();
		if (!meta.rows) { this.#snapSkip = "none"; return undefined; }
		const want = storedGen(this.ctx.storage.sql);
		if (meta.gen !== null && want !== undefined && meta.gen !== String(want)) {
			this.#snapSkip = `gen-mismatch snap=${meta.gen} disk=${want}`;
			console.log(`[web] redis snapshot gen ${meta.gen} != disk ${want}; ignoring`);
			return undefined;
		}
		return streamedSnapshot(() => (function* (sql: SqlStorage) {
			for (const r of sql.exec("SELECT d FROM redissnap ORDER BY i")) yield new Uint8Array(r.d as ArrayBuffer);
		})(this.ctx.storage.sql));
	}
	#dropRedisSnap(): void {
		this.#ensureRedisSnap();
		const sql = this.ctx.storage.sql;
		sql.exec("DELETE FROM redissnap");
		sql.exec("DELETE FROM meta WHERE k IN ('redissnap_gen', 'redissnap_bytes')");
	}

	/**
	 * RAM snapshot of the live web kernel (job-style, liveMemory) into this object's SQLite.
	 * hold "stop": guest is left stopped (for an idle park or an explicit restore cycle).
	 * hold "continue": guest resumes after the snapshot (online checkpoint).
	 */
	async #redisCheckpoint(vm: KernelInstance, hold: "stop" | "continue"): Promise<Record<string, unknown>> {
		// A guest that writes on its own (Postgres's WAL writer, swap writeback) can have block I/O in flight at the
		// snapshot point; that refusal is transient, so try again a few times (docs/fastapi/README.md).
		for (let attempt = 1; ; attempt++) {
			try { return { ...(await this.#checkpointOnce(vm, hold)), attempts: attempt }; } catch (e) {
				if (attempt >= 8 || !/in flight/.test(String((e as Error)?.message ?? e))) throw e;
				await new Promise((r) => setTimeout(r, 100 * attempt));
			}
		}
	}
	async #checkpointOnce(vm: KernelInstance, hold: "stop" | "continue"): Promise<Record<string, unknown>> {
		const ctx = this.ctx, sql = ctx.storage.sql;
		this.#ensureRedisSnap();
		const out: Record<string, unknown> = { hold };
		const t0 = Date.now();
		await vm.snapshot({
			liveMemory: true,
			dropCaches: this.#snapDropCaches,
			commitTimeoutMs: 180000,
			commit: async (s: KernelSnapshot) => {
				out.parkMs = Date.now() - t0;
				out.memoryBytes = s.memory.byteLength;
				out.freeBytes = s.freeBytes;
				sql.exec("DELETE FROM redissnap");
				let rows = 0, bytes = 0;
				for (const p of encodeSnapshotParts(s, REDIS_SNAP_ROW)) {
					sql.exec("INSERT INTO redissnap (i, d) VALUES (?, ?)", rows++, p);
					bytes += p.length;
					if (rows % REDIS_SNAP_ROWS_PER_TX === 0) await ctx.storage.sync();
				}
				const d = s.disks.find((x) => x.name === DATA_DISK_NAME);
				const gen = d ? String(d.gen) : "";
				sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('redissnap_gen', ?)", gen);
				sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('redissnap_bytes', ?)", String(bytes));
				await ctx.storage.sync();
				Object.assign(out, { snapBytes: bytes, snapRows: rows, snapGen: gen, writeMs: Date.now() - t0 - (out.parkMs as number) });
			},
			hold: () => hold,
		});
		out.snapMs = Date.now() - t0;
		console.log(`[web] redis snapshot ${JSON.stringify(out)}`);
		return out;
	}

	async #ensureWeb(): Promise<KernelInstance> {
		return this.#withWebGate(async () => {
			if (this.#webStopping) throw new Error("web kernel is stopping");
			const boot = (this.#web ??= this.#webBoot());
			this.ctx.waitUntil(boot.then(() => undefined, (e) => { console.log(`[web] boot promise failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`); if (this.#web === boot) this.#web = undefined; }));
			try { return await boot; } catch (e) {
				if (this.#web === boot) this.#web = undefined;
				throw e;
			}
		});
	}

	async #webBoot(): Promise<KernelInstance> {
		const log = (m: string) => console.log(`[web] ${m.slice(0, 300)}`);
		const t0 = performance.now();
		const tr = this.#trace, bootSpan = tr ? tr.t.begin("boot", tr.parent, {}, "worker-io") : null;
		const step = tr && bootSpan ? tr.t.steps(bootSpan) : null;
		// Which clock each boot step's end is on: I/O-bound steps end right after an awaited I/O.
		const IO_STEPS = new Set(["settleRunMs", "imageMs", "dataDiskMs", "admitMs"]);
		const mark = (k: string) => { this.#webBootInfo[k] = Math.round(performance.now() - t0); step?.(`boot.${k.replace(/Ms$/, "")}`, IO_STEPS.has(k) ? "worker-io" : "worker-cpu"); };
		this.#webBootInfo = { path: "cold" };
		log(`boot begin`);
		this.#webLast = Date.now(); // not "idle since 1970" while it boots (isolate.ts eviction)
		this.#webFromSnap = false;
		await this.#settleRun();
		mark("settleRunMs");
		log(`settleRun ${this.#webBootInfo.settleRunMs}ms`);
		const img = await baseImage(this.env, "alpine.erofs", log);
		mark("imageMs");
		const alpine = img.bytes;
		const disk = new BaseDisk(new BytesBase(alpine, "web"));
		if (tr && bootSpan) tr.t.point("boot.image.source", bootSpan, { source: String(img.stats.source), bytes: alpine.byteLength });
		log(`erofs ${this.#webBootInfo.imageMs}ms bytes=${alpine.byteLength} from ${img.stats.source}`);
		// A save failing with the platform's reset: stop this kernel (no EIO for the guest); the next request boots again.
		let vmRef: KernelInstance | undefined;
		const data = await this.#dataDisk(log, { onSaveError: (e) => { if (!STORAGE_RESET.test(String((e as Error)?.message ?? e))) return; log(`storage reset: stopping the web kernel`); this.#webDown(vmRef, { reason: "storage reset" }); } });
		this.#webData = data;
		// Each read that waits on golden chunks (lazy disk, R2) is a point in the open trace, if any.
		if (data.store instanceof SqlStore) data.store.onGoldenRead = (r) => { const t = this.#trace; if (t) t.t.point("disk.golden.read", t.parent, r); };
		if (data.store instanceof SqlStore) data.store.onSave = (r) => { const t = this.#trace; if (t) t.t.point("disk.save", t.parent, r); };
		mark("dataDiskMs");
		// A restore (RAM snapshot present): its golden reads are the "restore" prefetch phase (ended by the exec that asked).
		if (this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'redissnap'").toArray().length && this.ctx.storage.sql.exec("SELECT 1 FROM redissnap LIMIT 1").toArray().length) {
			this.#pfRestore = this.#pfBegin("restore").catch(() => null);
			const next = this.#pfNext;
			if (next && this.#pf.early) this.#pfEarly.set(next, this.#pfStart(next).catch(() => null));
			this.#pfStartAlso();
		}
		log(`dataDisk ${this.#webBootInfo.dataDiskMs}ms`);
		const kp = kprofPeriod(this.env);
		const adm = await admit("web", this.ctx.id.toString().slice(0, 8), this.#webMib(), { canShrink: true, budget: isolateBudget(this.env), idleMs: () => this.#webInflight > 0 ? -1 : Date.now() - this.#webLast, stop: this.#evictVia() });
		mark("admitMs");
		log(`admit ${adm.mib} MiB, isolate ${JSON.stringify(adm.isolate)} t=${this.#webBootInfo.admitMs}ms`);
		// Forced telemetry (kprof.ts) with KPROF_PERIOD; live traces (kotel.ts) with KOTEL=1, or per VM with POST
		// /vm/<id>/web/telemetry (records only, no samples). Either way kotel's traces of requests that carry a
		// traceparent also join the DO's own trace of them (src/otel.ts, docs/fastapi/otel/README.md).
		const ko = kotelOn(this.env) || this.#webTelOn();
		const otel = ko ? { otel: kotelOptions(this.env, `web-${this.ctx.id.toString().slice(0, 8)}`, { onTrace: (t: KotelTrace) => this.#kotelTrace(t, vmRef) }) } : {};
		const telem = kp || ko ? { telemetry: { period: kp ?? (kotelOn(this.env) ? 100000 : 0), keepLog: (this.env as { KOTEL_LOCAL?: string }).KOTEL_LOCAL === "1", maxSamples: kp ? 200000 : 1000, ...otel } } : {};
		const snap = this.#loadRedisSnap();
		if (this.#snapSkip) this.#webBootInfo.snapSkip = this.#snapSkip;
		let vm: KernelInstance;
		if (snap) {
			try {
				vm = vmRef = await createKernelOn(platform, {
					jit: false, restore: snap, distro: disk, net: socketsBackend(log, this.#egress(), this.#llm(), () => this.#trace), disks: [data],
					consoleSize: { cols: 80, rows: 24 },
					onOutput: (b) => this.#output(b),
					log: (m) => log(m.startsWith("[host] block") ? `${m} isolate=${JSON.stringify(isolateInfo())}` : m),
					...telem,
				}) as KernelInstance;
				this.#webFromSnap = true;
				this.#webBootInfo.path = "snapshot";
				mark("restoreMs");
				log(`restored RAM snapshot in ${this.#webBootInfo.restoreMs}ms`);
			} catch (e) {
				this.#webBootInfo.restoreError = String((e as Error)?.message ?? e).slice(0, 200);
				log(`restore failed (${this.#webBootInfo.restoreError}); cold boot + start.sh`);
				this.#dropRedisSnap();
			}
		}
		if (!vmRef) {
			this.#webBootInfo.path = this.#snapSkip === "none" || !this.#snapSkip ? "cold" : "cold-after-skip";
			vm = vmRef = await createKernelOn(platform, {
				jit: false, memoryMiB: adm.mib, distro: disk, net: socketsBackend(log, this.#egress(), this.#llm(), () => this.#trace), disks: [data],
				consoleSize: { cols: 80, rows: 24 },
				onOutput: (b) => this.#output(b),
				log: (m) => log(m.startsWith("[host] block") ? `${m} isolate=${JSON.stringify(isolateInfo())}` : m),
				...telem,
			}) as KernelInstance;
			mark("kernelBootMs");
			trackFree(vm);
			const sw = await within(enableSwap(vm, swapMiB(undefined, this.env)), 60000);
			if (!sw?.ok) log(`swap not enabled: ${sw?.out ?? "timed out"}`);
			mark("swapMs");
			try {
				const env = this.env as Env;
				const boot = await bootstrapRedis(vm, {
					requirepass: env.REDIS_REQUIREPASS ?? "",
					maxmemory: env.REDIS_MAXMEMORY ?? DEFAULT_MAXMEMORY,
					log,
				});
				this.#webBootInfo.bootstrap = boot.detail;
				log(`bootstrap ${boot.detail}`);
			} catch (e) {
				log(`bootstrap error: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
			}
			mark("bootstrapMs");
			const st = await within(vm.exec("/bin/sh", ["-c", "test -f /data/web/start.sh || exit 0; sudo sh /data/web/start.sh"], { maxBuffer: 1 << 16 }), 180000);
			mark("startShMs");
			log(`start.sh: ${st ? `rc ${st.exitCode} ${(st.stdout + st.stderr).trim().slice(-300)}` : "timed out"} t=${this.#webBootInfo.startShMs}ms`);
		} else {
			trackFree(vm!);
			// Per-clone hygiene (warm.ts): a warm clone shares the image's RNG state, machine-id and hostname. Only the
			// first restore of a clone (warmClone sets warm_hygiene; it is cleared once the step exits 0); every other
			// restore is unchanged.
			const sql = this.ctx.storage.sql;
			if (sql.exec("SELECT v FROM meta WHERE k = 'warm_hygiene'").toArray().length) {
				const hooks = this.env as { E2E_HOOKS?: string; WARM_NO_RESEED?: string };
				const reseed = !(hooks.E2E_HOOKS === "1" && hooks.WARM_NO_RESEED === "1");
				const hyOpts = { stamp: !!tr, sleepS: hooks.E2E_HOOKS === "1" && tr ? this.#traceInject.hygieneSleepS : 0 };
				const hy = await within(vm!.exec("/bin/sh", ["-c", hygieneScript(crypto.getRandomValues(new Uint8Array(HYGIENE_SEED_BYTES)), `vm-${this.ctx.id.toString().slice(0, 12)}`, reseed, hyOpts)], { user: "root", maxBuffer: 1 << 16 }), 30000);
				if (tr && bootSpan && hy) {
					// Guest-clock spans for each hygiene command (from /proc/uptime stamps between them).
					const st = guestStamps(hy.stdout + hy.stderr);
					for (let i = 1; i < st.length; i++) tr.t.child(`hygiene.${st[i]!.label}`, bootSpan, st[i - 1]!.ms, st[i]!.ms, { guestMs: Math.round(st[i]!.ms - st[i - 1]!.ms) }, "guest");
				}
				this.#webBootInfo.hygiene = hy ? `rc ${hy.exitCode} ${(hy.stdout + hy.stderr).trim().replace(/\s+/g, " ").slice(-200)}` : "timed out";
				if (hy && hy.exitCode === 0) sql.exec("DELETE FROM meta WHERE k = 'warm_hygiene'");
				mark("hygieneMs");
			}
			// Redis is already in memory on a hold:stop snapshot. start.sh PONGs and
			// applies appendfsync.mode (so a snap taken under always cannot pin SET).
			const st = await within(vm!.exec("/bin/sh", ["-c", "test -f /data/web/start.sh || exit 0; sudo sh /data/web/start.sh"], { maxBuffer: 1 << 16 }), 60_000);
			mark("startShMs");
			log(`start.sh (resume): ${st ? `rc ${st.exitCode} ${(st.stdout + st.stderr).trim().slice(-200)}` : "timed out"} t=${this.#webBootInfo.startShMs}ms`);
		}
		mark("totalMs");
		if (tr && bootSpan) tr.t.end(bootSpan, { path: String(this.#webBootInfo.path) }, "worker-cpu");
		log(`boot done path=${this.#webBootInfo.path} ${JSON.stringify(this.#webBootInfo)}`);
		const me = this.#web;
		vm!.exited.then(() => { release(adm.token); if (this.#web === me) this.#webDown(vm, null); }, () => release(adm.token));
		this.#pulseOn();
		this.#armKeep();
		// One idle keep-alive connection now, so the first request after a boot or restore does not pay the CONNECT.
		void this.#ensurePool(vm!).prewarm();
		return vm!;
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

	/** Stop the web kernel. Always take a RAM snapshot first so the next boot can restore without AOF replay. */
	async #webStop(why: string): Promise<boolean> {
		return this.#withWebGate(async () => {
			const p = this.#web;
			if (!p) return true;
			if (this.#webInflight > 0) return false;
			this.#webStopping = true;
			this.#lastStopMode = null;
			try {
				const vm = await p;
				// Close the host's keep-alive connections first, so the snapshot does not carry guest sockets whose
				// host side is gone (uvicorn would hold them for its keep-alive timeout after a restore).
				this.#webPool?.pool.close();
				this.#webPool = undefined;
				let snapped = false;
				try {
					await this.#redisCheckpoint(vm, "stop");
					snapped = true;
					this.#lastStopMode = "snapshot";
				} catch (e) {
					console.log(`[web] snapshot before stop (${why}) failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
				}
				if (!snapped) {
					this.#lastStopMode = "stop.sh+sync";
					await within(vm.exec("/bin/sh", ["-c", "test -f /data/web/stop.sh && sudo sh /data/web/stop.sh; sync"]), 60000);
					await within(vm.sync(), 60000);
				}
				this.#webDown(vm, { code: 0, reason: why });
			} catch { this.#webDown(undefined, null); }
			finally { this.#webStopping = false; }
			console.log(`[web] stopped: ${why} mode=${this.#lastStopMode}`);
			return true;
		});
	}

	async redisStatus(): Promise<Record<string, unknown>> {
		const snap = this.#redisSnapMeta();
		return {
			web: !!this.#web, fromSnapshot: this.#webFromSnap, inflight: this.#webInflight, httpOrigin: this.httpOrigin,
			idleMs: this.#webLast ? Date.now() - this.#webLast : null,
			stopping: this.#webStopping, snapshot: snap,
			boot: this.#webBootInfo, lastStopMode: this.#lastStopMode,
		};
	}
	/** GET /vm/<id>/web: the web kernel's status plus this object's SQLite writes and data-disk store counters (write amplification). */
	async webStats(): Promise<Record<string, unknown>> {
		let kernel: unknown = null;
		if (this.#web) { try { kernel = (await this.#web).stats(); } catch { /* booting or gone */ } }
		return { ...(await this.redisStatus()), acct: { ...this.#acct }, layout: this.#diskStore?.layout ?? null, store: this.#diskStore ? { ...this.#diskStore.stats } : null, disk: { ...this.#diskStats }, pool: this.#webPool ? { ...this.#webPool.pool.stats } : null, databaseSize: this.ctx.storage.sql.databaseSize, kernel };
	}
	#webTelOn(): boolean {
		this.#ensureRedisSnap();
		return this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'webtel'").toArray().length > 0;
	}
	/**
	 * Guest kernel telemetry for this VM's web kernel on or off (docs/fastapi/otel/README.md). kwtel's ring exists only
	 * if armed at boot: on stops the kernel and drops its RAM snapshot, so the next request boots cold with it; off
	 * stops it (with a snapshot), and the next restore runs without records.
	 */
	async webTelemetry(on: boolean): Promise<Record<string, unknown>> {
		this.#ensureRedisSnap();
		const sql = this.ctx.storage.sql;
		if (on) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('webtel', '1')");
		else sql.exec("DELETE FROM meta WHERE k = 'webtel'");
		const stopped = await this.#webStop(on ? "telemetry on" : "telemetry off");
		if (on && stopped) this.#dropRedisSnap();
		return { ok: stopped, telemetry: on, next: on ? "cold boot with kwtel" : "restore without kwtel" };
	}
	async redisStop(): Promise<Record<string, unknown>> {
		const ok = await this.#webStop("stop");
		return { ok, stopped: ok, mode: this.#lastStopMode ?? "already-stopped", snapshot: this.#redisSnapMeta() };
	}
	async redisSnapshot(hold: "stop" | "continue" = "continue"): Promise<Record<string, unknown>> {
		const vm = await this.#ensureWeb();
		return this.#redisCheckpoint(vm, hold);
	}
	async redisRestore(): Promise<Record<string, unknown>> {
		const snap = this.#redisSnapMeta();
		if (!snap.rows) return { ok: false, error: "no snapshot" };
		const busy = await this.#withWebGate(async () => {
			if (this.#webInflight > 0) return true;
			const p = this.#web;
			if (!p) return false;
			let vm: KernelInstance | undefined;
			try { vm = await p; } catch (e) { console.log(`[web] restore: the old boot failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`); }
			this.#webDown(vm, { reason: "restore" });
			return false;
		});
		if (busy) return { ok: false, error: "busy" };
		const t0 = Date.now();
		try {
			await this.#ensureWeb();
			return { ok: true, restored: this.#webFromSnap, ms: Date.now() - t0, snapshot: this.#redisSnapMeta() };
		} catch (e) {
			const msg = String((e as Error)?.stack ?? e).slice(0, 800);
			console.log(`[web] restore failed: ${msg}`);
			return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 200), ms: Date.now() - t0 };
		}
	}

	/**
	 * Make warm image `name` (warm.ts) from this vm's running web kernel: park it (RAM snapshot, hold "stop", the
	 * kernel is then disposed), export the data disk as golden warm-<name> at the snapshot's generation, upload the
	 * snapshot's parts. E2E_HOOKS=1 only: `tamperKernelSha` writes a manifest with another kernel sha (the refusal test).
	 */
	/** This vm's web kernel guest RAM (meta 'web_mib', set by a clone), else MEMORY_MIB. */
	#webMib(): WebMib {
		const sql = this.ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
		return webMibOf(sql.exec("SELECT v FROM meta WHERE k = 'web_mib'").toArray()[0]?.v) ?? MEMORY_MIB;
	}
	#setWebMib(mib: WebMib): void {
		const sql = this.ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('web_mib', ?)", String(mib));
	}

	async warmCreate(name: string, from: string, opts: { tamperKernelSha?: boolean; dropCaches?: boolean } = {}): Promise<Record<string, unknown>> {
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		if (!bucket) return { failed: "no GOLDEN bucket bound" };
		if (!this.#web) return { failed: "no web kernel is running on this vm (start one with POST /vm/<vm>/web/exec)" };
		const t0 = Date.now(), r0 = this.#acct.rows, memW = memOpen();
		let memWarm: ReturnType<typeof memClose> | null = null;
		const r = await this.#warmCreate(name, from, opts, t0, r0).finally(() => { memWarm = memClose(memW); });
		return { ...r, memWarm };
	}
	async #warmCreate(name: string, from: string, opts: { tamperKernelSha?: boolean; dropCaches?: boolean }, t0: number, r0: number): Promise<Record<string, unknown>> {
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		if (!bucket) return { failed: "no GOLDEN bucket bound" };
		this.#snapDropCaches = opts.dropCaches !== false;
		const stopped = await this.#webStop(`warm image ${name}`).finally(() => { this.#snapDropCaches = true; });
		if (!stopped) return { failed: "busy: the web kernel is serving a request" };
		if (this.#lastStopMode !== "snapshot") return { failed: `the RAM snapshot failed (stop mode ${this.#lastStopMode})` };
		const snapMs = Date.now() - t0;
		const sql = this.ctx.storage.sql, meta = this.#redisSnapMeta(), gen = storedGen(sql);
		if (meta.gen === null || String(gen) !== meta.gen) return { failed: `the disk is at generation ${gen}, the snapshot at ${meta.gen}` };
		// One row per next(): no SQL cursor is held across the uploads' awaits.
		const rows = () => (function* () { for (let i = 0; i < meta.rows; i++) yield new Uint8Array(sql.exec("SELECT d FROM redissnap WHERE i = ?", i).one().d as ArrayBuffer); })();
		const head = streamedSnapshot(rows);
		const data = head.disks.find((d) => d.name === DATA_DISK_NAME);
		if (!data) return { failed: `the snapshot has no ${DATA_DISK_NAME} disk` };
		const te = Date.now();
		const g = await this.diskExport(warmGoldenName(name), true);
		if (typeof g.failed === "string") return { failed: `disk golden: ${g.failed}` };
		const gm = await goldenManifest(bucket, warmGoldenName(name));
		if (!gm || gm.gen !== String(data.gen)) return { failed: `the disk golden is at generation ${gm?.gen}, the snapshot at ${data.gen}` };
		const exportMs = Date.now() - te, tu = Date.now();
		const up = await uploadParts(bucket, rows());
		const m: WarmManifest = {
			format: WARM_FORMAT, name, kernelSha: opts.tamperKernelSha ? "0".repeat(64) : KERNEL_SHA, fingerprint: head.fingerprint, snapshotVersion: head.version,
			memoryBytes: head.memorySource.byteLength, memoryMiB: head.memorySource.byteLength / 1048576,
			disk: { golden: warmGoldenName(name), version: goldenVersion(gm), identity: data.identity, gen: String(data.gen) },
			parts: up.parts, bytes: up.bytes, from, at: new Date().toISOString(), createMs: Date.now() - t0,
		};
		await r2put(bucket, warmManifestKey(name), JSON.stringify(m), { httpMetadata: { contentType: "application/json" } });
		return { ok: true, name, parts: up.parts.length, bytes: up.bytes, uploaded: up.uploaded, reused: up.reused, golden: { name: gm.name, rows: gm.rows, bytes: gm.bytes, packed: gm.packed, chunks: gm.chunks },
			snapMs, exportMs, uploadMs: Date.now() - tu, createMs: m.createMs, rowsWritten: this.#acct.rows - r0, memoryBytes: m.memoryBytes, fingerprint: m.fingerprint };
	}

	/** Start this (new) vm from warm image `name`: its disk golden under this vm's disk, the snapshot into this vm's rows; the next web request restores it. */
	async warmClone(name: string, opt: WarmCloneOpts = { trace: false, partDelayMs: 0, fill: true, readThrough: true, range: null, diskOnly: null }): Promise<Record<string, unknown>> {
		// Traced (trace.ts): every span here ends right after an awaited R2 or storage call, so the Worker clock is valid.
		const t = opt.trace ? new Trace(() => {}) : null, root = t ? t.begin("warm.clone", null, { name }) : "";
		const r = await this.#warmClone(name, t ? { t, parent: root } : null, opt);
		if (!t) return r;
		t.end(root, { ok: r.ok === true });
		return { ...r, trace: t.otlp("unkernel-vm") };
	}

	async #warmClone(name: string, tr: { t: Trace; parent: string } | null, { partDelayMs, fill, readThrough, range, diskOnly }: WarmCloneOpts): Promise<Record<string, unknown>> {
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		if (!bucket) return { failed: "no GOLDEN bucket bound" };
		const sm = tr?.t.begin("warm.manifest", tr.parent) ?? "";
		const m = await warmManifest(bucket, name);
		tr?.t.end(sm, { parts: m?.parts.length ?? 0, bytes: m?.bytes ?? 0 });
		if (!m) return { failed: `no warm image ${name}` };
		if (diskOnly !== null) {
			if (this.#web) return { failed: "busy: a web kernel is running on this vm" };
			const prep = await this.diskPrepare(m.disk.golden);
			this.#setWebMib(diskOnly);
			return typeof prep.failed === "string" ? { failed: `disk golden: ${prep.failed}` } : { ok: true, diskOnly, reused: prep.reused };
		}
		const mib = webMibOf(m.memoryMiB);
		const c = checkWarm(m, { kernelSha: KERNEL_SHA, memoryMiB: mib ?? MEMORY_MIB });
		if (!c.ok) return { failed: c.error, refused: true };
		if (this.#web) return { failed: "busy: a web kernel is running on this vm" };
		const t0 = Date.now(), r0 = this.#acct.rows;
		const sp = tr?.t.begin("warm.diskPrepare", tr.parent) ?? "";
		if (range) this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
		if (range) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('range_opts', ?)", JSON.stringify(range));
		const prep = await this.diskPrepare(m.disk.golden, false, { range: range !== null });
		tr?.t.end(sp, { rows: this.#acct.rows - r0, lazy: JSON.stringify(prep.lazy ?? null).slice(0, 60) });
		if (typeof prep.failed === "string") return { failed: `disk golden: ${prep.failed}` };
		const sql = this.ctx.storage.sql, gen = storedGen(sql);
		if (String(gen) !== m.disk.gen) return { failed: `the prepared disk is at generation ${gen}, the image at ${m.disk.gen}` };
		// Read-through off (a measurement switch: the lazy disk as before, golden chunks only in the isolate's cache).
		if (readThrough) sql.exec("DELETE FROM meta WHERE k = 'gchk_off'"); else sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gchk_off', '1')");
		// The image's hot list (the golden chunks a clone's first prompts read): into this vm's rows now, so the first
		// prompt reads them locally instead of from R2 while the guest waits.
		const sf = tr?.t.begin("warm.fill", tr.parent) ?? "";
		const hot = fill && readThrough ? await bucket.get(warmHotKey(name)).then((o) => o ? o.json<WarmHot>() : null) : null;
		const src = this.#goldenSource();
		const kib = poolOf(sql)?.lazy?.kib ?? 1024;
		const filled = hot && src && hot.version === m.disk.version ? await fillGolden(this.ctx.storage, src, hotChunks(hot, kib)) : null;
		tr?.t.end(sf, { hot: hot?.chunks.length ?? 0, chunks: filled?.chunks ?? 0, bytes: filled?.bytes ?? 0 });
		const prepareMs = Date.now() - t0, tc = Date.now();
		this.#dropRedisSnap();
		let i = 0;
		const parts = tr?.t.begin("warm.parts", tr.parent, { n: m.parts.length }) ?? "";
		let tp = Date.now();
		const onPart = tr ? (k: number, a: { getMs: number; bodyMs: number; bytes: number; key: string }) => { tr.t.child("warm.part.get", parts, tp, Date.now(), { i: k, ...a }, "worker-io"); } : null;
		for await (const p of readParts(bucket, m, onPart, partDelayMs)) {
			const tf = Date.now();
			sql.exec("INSERT INTO redissnap (i, d) VALUES (?, ?)", i++, p);
			if (i % REDIS_SNAP_ROWS_PER_TX === 0) await this.ctx.storage.sync();
			tr?.t.child("warm.part.fill", parts, tf, Date.now(), { i: i - 1, bytes: p.byteLength, synced: i % REDIS_SNAP_ROWS_PER_TX === 0 }, i % REDIS_SNAP_ROWS_PER_TX === 0 ? "worker-io" : "worker-cpu");
			tp = Date.now();
		}
		tr?.t.end(parts);
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('redissnap_gen', ?)", m.disk.gen);
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('redissnap_bytes', ?)", String(m.bytes));
		this.#setWebMib(m.memoryMiB as WebMib);
		// The next restore is this clone's first: it runs the per-clone hygiene (#webBoot).
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('warm_hygiene', ?)", name);
		await this.ctx.storage.sync();
		return { ok: true, name, parts: i, bytes: m.bytes, prepareMs, copyMs: Date.now() - tc, ms: Date.now() - t0, rowsWritten: this.#acct.rows - r0, prepare: { reused: prep.reused, lazy: prep.lazy, golden: prep.golden, rechunkMs: prep.rechunkMs }, fill: filled ?? { hot: hot?.chunks.length ?? null }, readThrough, range, rangeStats: { ...rangeStats }, isolate: isolateInfo() };
	}

	/**
	 * Record warm image `name`'s hot list from this vm (a clone of it that has run the prompts to warm for): the golden
	 * chunks it holds in read-through rows, which are exactly the ones its guest has read. Later clones copy them at
	 * clone time (#warmClone). Replaces any earlier list.
	 */
	async warmHot(name: string, from: string): Promise<Record<string, unknown>> {
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		if (!bucket) return { failed: "no GOLDEN bucket bound" };
		const m = await warmManifest(bucket, name);
		if (!m) return { failed: `no warm image ${name}` };
		const pool = poolOf(this.ctx.storage.sql);
		if (pool?.lazy?.version !== m.disk.version) return { failed: `this vm's disk is not a clone of warm image ${name}` };
		const chunks = gchkList(this.ctx.storage.sql);
		const h: WarmHot = { version: m.disk.version, kib: pool.lazy.kib, chunks, from, at: new Date().toISOString() };
		await bucket.put(warmHotKey(name), JSON.stringify(h), { httpMetadata: { contentType: "application/json" } });
		return { ok: true, name, chunks: chunks.length, mib: chunks.length * pool.lazy.kib / 1024 };
	}

	/**
	 * POST /vm/<vm>/web/exec {cmd, timeoutMs}: run `sh -c cmd` on the web kernel (booted, or restored from its RAM
	 * snapshot) and stream its stdout as it comes: one JSON line first (boot path and times), then the bytes, then
	 * one JSON line with the exit.
	 */
	async #webExec(req: Request): Promise<Response> {
		const doIn = Date.now();
		if (req.method !== "POST") return new Response("POST only\n", { status: 405 });
		let body: { cmd?: unknown; timeoutMs?: unknown; trace?: unknown; inject?: unknown; mib?: unknown; segCache?: unknown; noGate?: unknown; deferSync?: unknown; readThrough?: unknown };
		try { body = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
		// Before this vm's first boot only: its guest RAM (64/96/112/128), and store options for A/B runs: segment cache,
		// deferred durability, read-through (all on by default), noGate (experiment: guest not held on syncs).
		if (!this.#web && (body.mib !== undefined || body.segCache !== undefined || body.noGate !== undefined || body.deferSync !== undefined || body.readThrough !== undefined)) {
			const sql = this.ctx.storage.sql, mib = body.mib === undefined ? null : webMibOf(body.mib);
			if (body.mib !== undefined && mib === null) return new Response("mib: one of 64, 96, 112, 128\n", { status: 400 });
			if (mib !== null) this.#setWebMib(mib);
			if (body.segCache === false) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('segcache_off', '1')");
			if (body.segCache === true) sql.exec("DELETE FROM meta WHERE k = 'segcache_off'");
			if (body.noGate === true) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('nogate', '1')");
			if (body.deferSync === false) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('defer_off', '1')");
			if (body.readThrough === false) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gchk_off', '1')");
		}
		// Crash probe (durability tests): {crash: "abort"} resets this Durable Object at once with ctx.abort(): no stop,
		// no snapshot, no sync; in-memory dirty blocks and the guest's RAM are gone. The reply says what was pending.
		// A test hook: only under E2E_HOOKS=1.
		if ((this.env as { E2E_HOOKS?: string }).E2E_HOOKS === "1" && (body as { crash?: unknown }).crash === "abort") {
			const st = this.#diskStore, pending = { web: !!this.#web, unsyncedBytes: st ? st.unsyncedBytes : -1, dirtyBlocks: this.#webData ? this.#webData.dirty.size : -1 };
			console.log(`[web] crash probe: ctx.abort ${JSON.stringify(pending)}`);
			this.ctx.abort(`crash probe ${JSON.stringify(pending)}`);
			return Response.json({ aborted: true, ...pending });
		}
		// Prefetch (prefetch.ts): pf = "off" or {record, profile, online, pack, par}; pfPack = a command (or "restore"): build its pack.
		const bx = body as { pf?: unknown; pfPack?: unknown };
		if (typeof bx.pfPack === "string") return Response.json(await this.#pfPack(bx.pfPack === "restore" ? "restore" : await cmdKey(bx.pfPack)));
		this.#pf = pfOpts(bx.pf);
		if (typeof body.cmd !== "string" || !body.cmd || body.cmd.length > 20000) return new Response("cmd: a string of 1..20000 bytes\n", { status: 400 });
		const cmd = body.cmd, timeoutMs = Math.min(600000, Math.max(1000, Number(body.timeoutMs) || 120000));
		if (!this.#web) this.#pfNext = await cmdKey(cmd);
		// Swap readahead experiment: {pageCluster: 0..6} sets the guest's vm.page-cluster (as root) before the command.
		const pc = Number((body as { pageCluster?: unknown }).pageCluster);
		this.#pageCluster = Number.isInteger(pc) && pc >= 0 && pc <= 6 ? pc : null;
		if (!this.#web && (body as { syncRead?: unknown }).syncRead === true) this.#syncRead = true;
		const gp = (body as { guestPre?: unknown }).guestPre;
		this.#guestPre = Array.isArray(gp) ? gp.filter((n): n is GuestPre => typeof n === "string" && Object.hasOwn(GUEST_PRE, n)) : [];
		// {pfKey}: the profile phase key comes from this text instead of the command (a probe that changes the command keeps its profile).
		const pfKeyText = typeof (body as { pfKey?: unknown }).pfKey === "string" ? (body as { pfKey: string }).pfKey : cmd;
		const also = (body as { pfAlso?: unknown }).pfAlso;
		this.#pfAlso = Array.isArray(also) ? await Promise.all(also.filter((x): x is string => typeof x === "string").slice(0, 4).map((x) => x === "restore" ? "restore" as const : cmdKey(x))) : [];
		if (body.trace === true || req.headers.get("x-trace") === "1") return this.#webExecTraced(req, cmd, timeoutMs, body.inject, doIn, pfKeyText);
		const t0 = Date.now(), was = !!this.#web, r0 = this.#acct.rows;
		const vm = await this.#ensureWeb();
		const readyMs = Date.now() - t0;
		await this.#tuneGuest(vm);
		const pfx = await this.#pfExecBegin(pfKeyText);
		this.#webInflight++;
		const enc = new TextEncoder();
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
		const w = writable.getWriter();
		const done = (async () => {
			try {
				await w.write(enc.encode(JSON.stringify({ event: "start", at: Date.now(), readyMs, wasRunning: was, boot: was ? null : this.#webBootInfo, isolate: isolateInfo() }) + "\n"));
				const p = await vm.spawn("/bin/sh", ["-c", `exec 2>&1; ${cmd}`], { pty: false });
				void p.stderr.cancel();
				const timer = setTimeout(() => p.kill("KILL"), timeoutMs);
				const r = p.stdout.getReader();
				for (;;) { const c = await r.read(); if (c.done) break; await w.write(c.value); }
				clearTimeout(timer);
				const end = await p.ended;
				const pf = await this.#pfExecEnd(pfx, r0);
				await w.write(enc.encode("\n" + JSON.stringify({ event: "end", at: Date.now(), ms: Date.now() - t0, exit: end, llm: this.#llmLedger.read(), pf }) + "\n"));
			} catch (e) {
				try { await w.write(enc.encode("\n" + JSON.stringify({ event: "error", error: String((e as Error)?.message ?? e).slice(0, 300) }) + "\n")); } catch { /* the caller went away */ }
			} finally {
				this.#webLast = Date.now();
				this.#webInflight--;
				this.#armKeep();
				try { await w.close(); } catch { /* the caller went away */ }
			}
		})();
		this.ctx.waitUntil(done);
		return new Response(readable, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
	}

	/**
	 * The traced web/exec (trace.ts): the response starts before the boot, and each span edge is one NDJSON mark
	 * written as it happens, so the caller's arrival times time the CPU-bound phases. One request at a time per VM
	 * (a second traced request waits on the gate, and the wait is its own span).
	 */
	async #webExecTraced(req: Request, cmd: string, timeoutMs: number, inject: unknown, doIn: number, pfKeyText: string): Promise<Response> {
		const enc = new TextEncoder();
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
		const w = writable.getWriter();
		// Writes are queued, not awaited, so a mark never blocks the code it times; their order is kept.
		const line = (o: unknown) => { w.write(enc.encode(JSON.stringify(o) + "\n")).catch(() => {}); };
		const t = new Trace(line);
		const hooks = this.env as { E2E_HOOKS?: string };
		const inj = typeof inject === "object" && inject !== null ? inject as Record<string, unknown> : {};
		this.#traceInject = { hygieneSleepS: hooks.E2E_HOOKS === "1" ? Math.min(5, Math.max(0, Number(inj.hygieneSleepS) || 0)) : 0 };
		// The Worker stamps its Date.now() when it forwards: Worker -> DO delivery and queueing (two clocks; same machine as a rule).
		const wAt = Number(req.headers.get(UK.workerAt));
		const root = t.begin("vm.webExec", null, { traceId: t.traceId, cmdBytes: cmd.length, workerToDoMs: wAt > 0 ? doIn - wAt : -1, doInToTraceMs: Date.now() - doIn });
		const done = (async () => {
			let vm: KernelInstance | null = null;
			let memE: ReturnType<typeof memOpen> | null = null;
			try {
				const was = !!this.#web, r0 = this.#acct.rows;
				const memR = was ? null : memOpen();
				const wait = t.begin("vm.gate", root, { wasRunning: was });
				this.#trace = { t, parent: wait }; // a boot nests under the wait for the web kernel
				vm = await this.#ensureWeb();
				t.end(wait, { path: String(was ? "running" : this.#webBootInfo.path) }, "worker-cpu");
				this.#webInflight++;
				await this.#tuneGuest(vm);
				const pfx = await this.#pfExecBegin(pfKeyText);
				t.point("counters.start", root, this.#counters(vm), "worker-cpu");
				const memRestore = memR ? memClose(memR) : null;
				line({ event: "start", at: Date.now(), wasRunning: was, boot: was ? null : this.#webBootInfo, isolate: isolateInfo(), memRestore });
				memE = memOpen();
				const ex = t.begin("guest.exec", root, {}, "worker-cpu");
				this.#trace = { t, parent: ex }; // gateway requests the command makes nest under it
				const p = await vm.spawn("/bin/sh", ["-c", `exec 2>&1; ${cmd}`], { pty: false });
				void p.stderr.cancel();
				const timer = setTimeout(() => p.kill("KILL"), timeoutMs);
				const r = p.stdout.getReader();
				let first = true;
				for (;;) {
					const c = await r.read();
					if (c.done) break;
					if (first) { first = false; t.point("guest.firstOutput", ex, { bytes: c.value.length }, "worker-cpu"); }
					await w.write(c.value);
				}
				clearTimeout(timer);
				const end = await p.ended;
				t.end(ex, { exit: JSON.stringify(end).slice(0, 80) }, "worker-cpu");
				t.point("counters.end", root, this.#counters(vm), "worker-cpu");
				const pf = await this.#pfExecEnd(pfx, r0);
				t.end(root, {}, "worker-cpu");
				const memExec = memE ? memClose(memE) : null;
				memE = null;
				line({ event: "end", at: Date.now(), exit: end, llm: this.#llmLedger.read(), pf, memExec });
			} catch (e) {
				t.end(root, { error: String((e as Error)?.message ?? e).slice(0, 200) }, "worker-cpu");
				line({ event: "error", error: String((e as Error)?.message ?? e).slice(0, 300) });
			} finally {
				if (memE) memClose(memE);
				this.#trace = null;
				this.#traceInject = { hygieneSleepS: 0 };
				if (vm) { this.#webLast = Date.now(); this.#webInflight--; this.#armKeep(); }
				line({ event: "trace", otlp: t.otlp("unkernel-vm") });
				try { await w.close(); } catch { /* the caller went away */ }
			}
		})();
		this.ctx.waitUntil(done);
		return new Response(readable, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-trace-id": t.traceId } });
	}

	/** Run a Redis command over vm.connect(6379), AUTH if REDIS_REQUIREPASS is set. */
	async #redisReadOne(sess: { reader: ReadableStreamDefaultReader<Uint8Array>; hold: Uint8Array }, timeoutMs: number): Promise<unknown> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const parsed = parseResp(sess.hold);
			if (parsed) { sess.hold = new Uint8Array(parsed[1]); return parsed[0]; }
			if (Date.now() >= deadline) throw new Error("redis reply timeout");
			const left = deadline - Date.now();
			const got = await Promise.race([
				sess.reader.read(),
				new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), Math.max(1, left))),
			]);
			if (got.done && !got.value) break;
			if (got.value) {
				const n = new Uint8Array(sess.hold.length + got.value.length);
				n.set(sess.hold); n.set(got.value, sess.hold.length); sess.hold = n;
			}
		}
		throw new Error("redis reply timeout");
	}

	async #redisOpenSess(timeoutMs: number): Promise<{ sock: { close: () => Promise<void> }; reader: ReadableStreamDefaultReader<Uint8Array>; writer: WritableStreamDefaultWriter<Uint8Array>; hold: Uint8Array }> {
		const vm = await this.#ensureWeb();
		const sock = await vm.connect(6379, { timeout: timeoutMs });
		const reader = sock.readable.getReader();
		const writer = sock.writable.getWriter();
		const sess = { sock, reader, writer, hold: new Uint8Array(0) };
		const pass = (this.env as Env).REDIS_REQUIREPASS;
		if (pass) {
			await writer.write(encodeResp(["AUTH", pass]));
			const auth = await this.#redisReadOne(sess, timeoutMs);
			if (auth !== "OK") {
				await this.#redisCloseSess(sess);
				throw new Error("AUTH failed");
			}
		}
		return sess;
	}

	async #redisCloseSess(s: { sock: { close: () => Promise<void> }; reader: ReadableStreamDefaultReader<Uint8Array>; writer: WritableStreamDefaultWriter<Uint8Array> } | null): Promise<void> {
		if (!s) return;
		try { await s.writer.close(); } catch { /* ignore */ }
		try { s.reader.releaseLock(); } catch { /* ignore */ }
		try { await s.sock.close(); } catch { /* ignore */ }
	}

	/**
	 * Run a Redis command over vm.connect(6379), AUTH if REDIS_REQUIREPASS is set.
	 * reuse (default true): keep the guest socket and AUTH for the next command.
	 * A failed session is dropped and retried once on a fresh connection.
	 */
	async redisCmd(args: string[], timeoutMs = 30_000, reuse = true): Promise<Record<string, unknown>> {
		if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === "string")) {
			return { ok: false, error: "args: non-empty string[]" };
		}
		const t0 = Date.now();
		let unlock!: () => void;
		const prev = this.#redisSessLock;
		this.#redisSessLock = new Promise<void>((r) => { unlock = r; });
		await prev;
		const run = async (fresh: boolean): Promise<Record<string, unknown>> => {
			const tConn = Date.now();
			if (fresh || !this.#redisSess) {
				await this.#redisCloseSess(this.#redisSess);
				this.#redisSess = null;
				this.#redisSess = await this.#redisOpenSess(timeoutMs);
			}
			const connectMs = Date.now() - tConn;
			const sess = this.#redisSess!;
			const tCmd = Date.now();
			await sess.writer.write(encodeResp(args));
			const reply = await this.#redisReadOne(sess, timeoutMs);
			if (!reuse) {
				await this.#redisCloseSess(sess);
				this.#redisSess = null;
			}
			return { ok: true, reply, ms: Date.now() - t0, connectMs, authMs: 0, cmdMs: Date.now() - tCmd, reused: !fresh, fromSnapshot: this.#webFromSnap, boot: this.#webBootInfo };
		};
		try {
			const vm = await this.#ensureWeb();
			void vm;
			this.#webLast = Date.now();
			this.#pulseOn();
			this.#armKeep();
			try {
				return await run(!reuse || !this.#redisSess);
			} catch (e) {
				await this.#redisCloseSess(this.#redisSess);
				this.#redisSess = null;
				if (!reuse) {
					return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 200), ms: Date.now() - t0, fromSnapshot: this.#webFromSnap, boot: this.#webBootInfo };
				}
				try {
					return await run(true);
				} catch (e2) {
					await this.#redisCloseSess(this.#redisSess);
					this.#redisSess = null;
					return { ok: false, error: String((e2 as Error)?.message ?? e2).slice(0, 200), ms: Date.now() - t0, fromSnapshot: this.#webFromSnap, boot: this.#webBootInfo };
				}
			}
		} finally {
			unlock();
		}
	}

	
	async redisBench(opts: { n?: number; pipeline?: number; reuse?: boolean; cmd?: string } = {}): Promise<Record<string, unknown>> {
		const n = Math.max(1, Math.min(20_000, Math.floor(Number(opts.n) || 1000)));
		const pipeline = Math.max(1, Math.min(64, Math.floor(Number(opts.pipeline) || 1)));
		const reuse = opts.reuse !== false;
		const cmd = opts.cmd === "GET" ? "GET" : opts.cmd === "PING" ? "PING" : "SET";
		const t0 = Date.now();
		const vm = await this.#ensureWeb();
		this.#webLast = Date.now();
		this.#pulseOn();
		this.#armKeep();
		const pass = (this.env as Env).REDIS_REQUIREPASS;
		const times: number[] = [];
		const readOne = async (reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<unknown> => {
			let buf = new Uint8Array(0);
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const parsed = parseResp(buf);
				if (parsed) return parsed[0];
				const got = await reader.read();
				if (got.done) throw new Error("redis closed");
				if (got.value) {
					const nb = new Uint8Array(buf.length + got.value.length);
					nb.set(buf); nb.set(got.value, buf.length); buf = nb;
				}
			}
			throw new Error("redis reply timeout");
		};
		const open = async () => {
			const sock = await vm.connect(6379, { timeout: 30_000 });
			const reader = sock.readable.getReader();
			const writer = sock.writable.getWriter();
			if (pass) {
				await writer.write(encodeResp(["AUTH", pass]));
				const auth = await readOne(reader, 30_000);
				if (auth !== "OK") throw new Error("AUTH failed");
			}
			return { sock, reader, writer };
		};
		const close = async (s: { sock: { close: () => Promise<void> }; reader: ReadableStreamDefaultReader<Uint8Array>; writer: WritableStreamDefaultWriter<Uint8Array> }) => {
			try { await s.writer.close(); } catch { /* ignore */ }
			try { s.reader.releaseLock(); } catch { /* ignore */ }
			try { await s.sock.close(); } catch { /* ignore */ }
		};
		const pct = (xs: number[], p: number) => {
			if (!xs.length) return null;
			const s = [...xs].sort((a, b) => a - b);
			const k = (p / 100) * (s.length - 1);
			const lo = Math.floor(k), hi = Math.min(lo + 1, s.length - 1), f = k - lo;
			const a = s[lo], b = s[hi];
			if (a === undefined || b === undefined) return null;
			return Math.round((a * (1 - f) + b * f) * 1000) / 1000;
		};
		this.#webInflight++;
		try {
			const tReady = Date.now();
			let session = reuse ? await open() : undefined;
			const connectAuthMs = Date.now() - tReady;
			let i = 0;
			const tLoop = Date.now();
			while (i < n) {
				const batch = Math.min(pipeline, n - i);
				const t = performance.now();
				if (!reuse) session = await open();
				const { reader, writer } = session!;
				for (let k = 0; k < batch; k++) {
					const key = `b:${i + k}`;
					await writer.write(cmd === "PING" ? encodeResp(["PING"]) : cmd === "GET" ? encodeResp(["GET", key]) : encodeResp(["SET", key, "1"]));
				}
				for (let k = 0; k < batch; k++) await readOne(reader, 30_000);
				times.push(performance.now() - t);
				if (!reuse) { await close(session!); session = undefined; }
				i += batch;
			}
			const loopMs = Date.now() - tLoop;
			if (session) await close(session);
			return {
				ok: true, n, pipeline, reuse, cmd,
				bootMs: tReady - t0, connectAuthMs, loopMs,
				rps: loopMs > 0 ? Math.round((n * 1000 / loopMs) * 10) / 10 : null,
				p50_ms: pct(times, 50), p99_ms: pct(times, 99),
				min_ms: times.length ? Math.round(Math.min(...times) * 1000) / 1000 : null,
				max_ms: times.length ? Math.round(Math.max(...times) * 1000) / 1000 : null,
				batches: times.length,
			};
		} catch (e) {
			return { ok: false, n, pipeline, reuse, cmd, error: String((e as Error)?.message ?? e).slice(0, 200), ms: Date.now() - t0 };
		} finally {
			this.#webLast = Date.now();
			this.#webInflight--;
			this.#armKeep();
		}
	}

	async #webFetch(req: Request, prefix: string, path: string): Promise<Response> {
		if (this.#running || this.#jobs.running()) return new Response("busy: a run or job is using this vm\n", { status: 409 });
		const cl = req.headers.get("content-length");
		if (cl !== null && !(Number(cl) <= HTTP_BODY_MAX)) return new Response("request body too large\n", { status: 413 });
		const tr = beginTrace(req, path);
		if (tr && req.headers.get(UK.public) === "1") tr.public = true;
		let vm: KernelInstance;
		try { vm = await this.#ensureWeb(); mark(tr, "ensured"); } catch (e) {
			if (tr) { tr.error = `ensureWeb: ${String((e as Error)?.message ?? e).slice(0, 180)}`; endTrace(tr, undefined, this.#webDone); finishTrace(tr); }
			if (e instanceof IsolateBusy) return new Response(`${e.message}\n`, { status: 503, headers: { "retry-after": "10" } });
			return new Response(`guest boot failed: ${(e as Error).message ?? e}\n`, { status: 502 });
		}
		const url = new URL(req.url);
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
			if (cl !== null) body = await req.arrayBuffer();
			else { let n = 0; body = req.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(c, ctl) { n += c.length; if (n > HTTP_BODY_MAX) ctl.error(new Error("request body too large")); else ctl.enqueue(c); } })); }
		}
		this.#webLast = Date.now();
		this.#pulseOn();
		this.#armKeep();
		this.#webInflight++;
		this.httpOrigin++;
		this.#httpInflight++;
		let ended = false;
		const end = (err?: unknown) => {
			if (ended) return;
			ended = true; this.#webLast = Date.now(); this.#webInflight--; this.#armKeep();
			this.#httpInflight--;
			this.#kickIdle();
			if (tr) {
				if (err) tr.error = String((err as Error)?.message ?? err).slice(0, 200);
				this.#webOpen.set(tr.traceId, tr);
				endTrace(tr, vm, this.#webDone);
			}
		};
		try {
			const target = `${path}${url.search}`;
			if (tr && (this.env as { TRACE_GUEST?: string }).TRACE_GUEST !== "0") h.set("traceparent", guestTraceparent(tr));
			let r: Response;
			if (!(body instanceof ReadableStream)) {
				// The keep-alive bridge (src/guest-http.ts): every request with a known body.
				const hs: [string, string][] = [];
				for (const [k, v] of h) if (!k.startsWith(UK_PREFIX)) hs.push([k, v]);
				if (!h.has("accept-encoding")) hs.push(["accept-encoding", "identity"]);
				const pr = await within(this.#ensurePool(vm).request(req.method, target, hs, body ? new Uint8Array(body as ArrayBuffer) : null, (n, a) => mark(tr, n, a)), HTTP_TIMEOUT_MS);
				if (!pr) throw new DOMException("guest http timed out", "TimeoutError");
				r = pr;
			} else {
				// A streamed request body of unknown length: one kwtty CONNECT for this request (vm.fetch).
				for (const k of Array.from(h.keys())) if (k.startsWith(UK_PREFIX)) h.delete(k); // delete while iterating: copy the keys
				mark(tr, "connect");
				r = await vm.fetch(`http://localhost${target}`, { method: req.method, headers: h, body, redirect: "manual", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
				mark(tr, "head", { status: r.status });
			}
			if (tr) { const gs = r.headers.get(UK.spans); if (gs) { try { tr.guest = JSON.parse(gs); } catch { tr.guest = gs; } } tr.status = r.status; }
			const out = new Headers();
			const rconn = (r.headers.get("connection") ?? "").toLowerCase().split(",").map((x) => x.trim());
			for (const [k, v] of r.headers) if (!HOP.has(k) && !rconn.includes(k) && k !== "content-length" && k !== "set-cookie" && k !== UK.spans) out.append(k, v);
			for (const c of r.headers.getSetCookie?.() ?? []) out.append("set-cookie", c);
			const loc = r.headers.get("location");
			if (loc?.startsWith("/") && !loc.startsWith("//")) out.set("location", prefix + loc);
			if (!r.body) { end(); return new Response(null, { status: r.status, headers: out }); }
			// The request ends when its body is through, fails, or the client cancels it (a TransformStream's flush never
			// runs on cancel: such a request stayed "in flight" for good, so admin stop said busy and the DO never idled).
			let n = 0;
			const rd = r.body.getReader();
			const capped = new ReadableStream<Uint8Array>({
				async pull(ctl) {
					try {
						const got = await within(rd.read(), HTTP_TIMEOUT_MS);
						if (!got) throw new DOMException("guest http body timed out", "TimeoutError");
						const { done, value } = got;
						if (done) { end(); ctl.close(); return; }
						n += value.length;
						if (n > HTTP_RESP_MAX) { end(); ctl.error(new Error("response too large")); rd.cancel().catch(() => {}); return; }
						ctl.enqueue(value);
					} catch (e) { end(e); ctl.error(e); rd.cancel().catch(() => {}); }
				},
				cancel(reason) { end(new Error("client cancelled")); return rd.cancel(reason).catch(() => {}); },
			});
			return new Response(capped, { status: r.status, headers: out });
		} catch (e) {
			end(e);
			const timeout = (e as Error).name === "TimeoutError";
			return new Response(`guest http ${timeout ? "timed out" : `failed: ${(e as Error).message ?? e}`}\n`, { status: timeout ? 504 : 502 });
		}
	}

	/**
	 * Inbound TCP (Workers connect() handler, public beta): raw bytes to a
	 * TCP port on the guest's loopback, through kwtty CONNECT (vm.connect()).
	 * The Worker forwards here with stub.redisPump(readable, writable).
	 * Local listen ports 16379/16380 map to guest 6379 on the per-tenant VM.
	 * Production TCP uses guest requirepass.
	 */
	/** Traced web requests so far (and forget them), with the keep-alive pool's counters. */
	webTraces(): { traces: WebTrace[]; pool: GuestHttpPool["stats"] | null } { return { traces: this.#webTraces.splice(0), pool: this.#webPool ? { ...this.#webPool.pool.stats } : null }; }
	/** kotel's trace of a guest request (its onTrace): onto the DO's trace of the same request, if there is one. */
	#kotelTrace(t: KotelTrace, vm: KernelInstance | undefined): void {
		const tr = this.#webOpen.get(t.traceId) ?? this.#webTraces.findLast((x) => x.traceId === t.traceId);
		if (tr && vm) tr.kotel = kotelSpans(t, vm, tr.bridge);
		const pt = this.#pubRecent.get(t.traceId);
		if (pt && vm && !this.#webOpen.has(t.traceId)) { pt.kotel = kotelSpans(t, vm, pt.bridge); this.#pubQueue(pt); }
	}

	/** A finished trace: out of the open ones, into the ring GET /vm/<id>/web/traces reads. */
	#webDone = (t: WebTrace): void => {
		this.#webOpen.delete(t.traceId);
		this.#webTraces.push(t);
		if (this.#webTraces.length > 300) this.#webTraces.splice(0, this.#webTraces.length - 300);
		if (t.public) this.#pubQueue(t);
	};

	// Public traces (src/trace-page.ts): sanitized records in a SQLite ring of PUB_TRACES rows, written when no guest
	// HTTP request is in flight (a write before a response holds it at the output gate) or once PUB_BATCH are waiting.
	static readonly PUB_TRACES = 500;
	static readonly PUB_BATCH = 32;
	#pubPending = new Map<string, PubTrace>();
	#pubRecent = new Map<string, WebTrace>();
	#pubWaiting = false;
	/** Python's clock bracket per guest pid: D in [lo, hi] (guest CLOCK_MONOTONIC ms + D = DO ms). */
	#pyClock = { pid: -1, lo: -Infinity, hi: Infinity };
	#pubQueue(t: WebTrace): void {
		const g = (typeof t.guest === "object" && t.guest ? t.guest : {}) as { pid?: number; spans?: [string, number, number][] };
		const a = g.spans?.find((x) => x[0].startsWith("asgi"));
		const M: Record<string, number> = {};
		for (const m of t.marks) M[m[0]] = m[2];
		if (a && M.written !== undefined && M.read0 !== undefined) {
			const lo = M.written - a[1] / 1e6, hi = M.read0 - a[2] / 1e6;
			const c = this.#pyClock;
			if (c.pid !== g.pid || Math.max(c.lo, lo) > Math.min(c.hi, hi)) { c.pid = g.pid ?? -1; c.lo = lo; c.hi = hi; }
			else { c.lo = Math.max(c.lo, lo); c.hi = Math.min(c.hi, hi); }
		}
		const c = this.#pyClock, okD = Number.isFinite(c.lo) && Number.isFinite(c.hi) && c.pid === (g.pid ?? -2);
		this.#pubPending.set(t.traceId, pubTrace(t, okD ? (c.lo + c.hi) / 2 : undefined, okD ? (c.hi - c.lo) / 2 : undefined));
		this.#pubRecent.set(t.traceId, t);
		if (this.#pubRecent.size > 64) this.#pubRecent.delete(this.#pubRecent.keys().next().value!);
		this.#pubFlushSoon();
	}
	#pubFlushSoon(): void {
		if (this.#httpInflight === 0 || this.#pubPending.size >= VM.PUB_BATCH) { this.#pubFlush(); return; }
		if (this.#pubWaiting) return;
		this.#pubWaiting = true;
		const check = () => { if (this.#httpInflight === 0 || this.#pubPending.size >= VM.PUB_BATCH) { this.#pubWaiting = false; this.#pubFlush(); } else this.#idleWaiters.push(check); };
		this.#idleWaiters.push(check);
	}
	#pubFlush(): void {
		if (!this.#pubPending.size) return;
		const sql = this.ctx.storage.sql, rows = [...this.#pubPending.values()];
		this.#pubPending.clear();
		try {
			this.ctx.storage.transactionSync(() => {
				sql.exec("CREATE TABLE IF NOT EXISTS pub_traces (seq INTEGER PRIMARY KEY AUTOINCREMENT, trace_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, j TEXT NOT NULL)");
				for (const r of rows) sql.exec("INSERT INTO pub_traces (trace_id, at, j) VALUES (?, ?, ?) ON CONFLICT(trace_id) DO UPDATE SET j = excluded.j", r.traceId, Math.round(r.at), JSON.stringify(r));
				sql.exec("DELETE FROM pub_traces WHERE seq <= (SELECT MAX(seq) FROM pub_traces) - ?", VM.PUB_TRACES);
			});
		} catch (e) { console.log(`[traces] store failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`); }
	}
	/** GET /vm/<id>/traces[/<traceId>]: the public trace pages (HTML). */
	async webTracePage(traceId: string | null, base: string, live: boolean, vmName: string): Promise<{ status: number; html: string }> {
		const sql = this.ctx.storage.sql;
		const has = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pub_traces'").toArray().length > 0;
		const parse = (j: unknown) => { try { return JSON.parse(String(j)) as PubTrace; } catch { return null; } };
		if (traceId) {
			const t = this.#pubPending.get(traceId) ?? (has ? parse(sql.exec("SELECT j FROM pub_traces WHERE trace_id = ?", traceId).toArray()[0]?.j) : null);
			if (!t) return { status: 404, html: `<!doctype html><meta charset=utf-8><p>No such trace (the ring keeps the last ${VM.PUB_TRACES}). <a href="${base}">Recent traces</a></p>` };
			return { status: 200, html: tracePage(vmName, t, base) };
		}
		const stored = has ? sql.exec("SELECT j FROM pub_traces ORDER BY seq DESC LIMIT 20").toArray().map((r) => parse(r.j)).filter((x): x is PubTrace => !!x) : [];
		const pend = [...this.#pubPending.values()].reverse();
		const seen = new Set<string>();
		const all = [...pend, ...stored].filter((t) => !seen.has(t.traceId) && !!seen.add(t.traceId)).sort((a, b) => b.at - a.at).slice(0, 20);
		return { status: 200, html: listPage(vmName, all, base, live) };
	}

	/** A trivial call, for the Worker's round trip to this object. */
	async webPing(): Promise<{ t: number }> { return { t: Date.now() }; }
	#doPlace: { colo: string; loc: string; fl?: string } | undefined;
	/**
	 * This object's colo (a fetch of /cdn-cgi/trace from inside the DO) and a timestamp the Worker
	 * can subtract to measure the Worker <-> DO round trip.
	 */
	async webWhere(): Promise<{ t: number; colo: string; loc: string; fl?: string }> {
		if (!this.#doPlace) {
			try {
				const text = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
				const get = (k: string) => text.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() || "?";
				this.#doPlace = { colo: get("colo"), loc: get("loc"), fl: get("fl") };
			} catch (e) {
				this.#doPlace = { colo: "?", loc: "?" };
				console.log(`[web] where failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
			}
		}
		return { t: Date.now(), ...this.#doPlace };
	}
	/** The Worker's own times for a traced request (it reports them once the response body is through). */
	webTraceWorker(traceId: string, w: { start: number; head: number; end: number; pingMs?: number; colo?: string }): void {
		const t = this.#webOpen.get(traceId) ?? this.#webTraces.findLast((x) => x.traceId === traceId);
		if (!t) return;
		t.worker = w;
		finishTrace(t);
	}

	tcpHopReset(): void { this.#hopMarks.length = 0; }
	tcpHopStats(): { marks: HopMark[] } { return { marks: this.#hopMarks.slice() }; }

	/**
	 * Pump Redis bytes between Worker streams and guest :6379.
	 * One RPC session: ReadableStream/WritableStream stay open for the
	 * connection lifetime (Workers RPC streams, type: "bytes"). This
	 * replaces pipeTo(stub.connect()), which cost ~10 ms Worker↔DO RTT
	 * per request-reply (hop-bench: in-DO stages 0 ms, worker_rtt p50 10 ms).
	 */
	/** Empty DO method: Worker-clock RTT of a trivial RPC (no guest, no Redis). */
	async redisTick(): Promise<void> { /* hop floor */ }

	async redisPump(readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>, hop = false): Promise<void> {
		return this.#pumpGuest(6379, readable, writable, hop);
	}

	async #pumpGuest(port: number, readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>, hop = false): Promise<void> {
		if (this.#running || this.#jobs.running()) {
			throw new Error("busy: a run or job is using this vm");
		}
		const tConnect = Date.now();
		console.log(`[tcp] pump begin port=${port} web=${!!this.#web} inflight=${this.#webInflight} lastIdleMs=${this.#webLast ? Date.now() - this.#webLast : -1} fromSnap=${this.#webFromSnap}`);
		const vm = await this.#ensureWeb();
		this.#webLast = Date.now();
		this.#pulseOn();
		this.#armKeep();
		this.#webInflight++;
		let guest: Awaited<ReturnType<KernelInstance["connect"]>> | undefined;
		try {
			guest = await vm.connect(port, { timeout: 30_000 });
			console.log(`[tcp] pump guest :${port} opened in ${Date.now() - tConnect}ms inflight=${this.#webInflight} fromSnap=${this.#webFromSnap}`);
			this.#hopMarks = [];
			if (hop) {
				await Promise.all([
					hopTap(readable, this.#hopMarks, "d_from_w").pipeTo(hopSink(guest.writable, this.#hopMarks, "d_to_g")),
					hopTap(guest.readable, this.#hopMarks, "g_from_g").pipeTo(hopSink(writable, this.#hopMarks, "d_to_w")),
				]);
			} else {
				await Promise.all([
					readable.pipeTo(guest.writable),
					guest.readable.pipeTo(writable),
				]);
			}
			console.log(`[tcp] pump pipes done in ${Date.now() - tConnect}ms`);
		} catch (e) {
			console.log(`[tcp] pump error after ${Date.now() - tConnect}ms: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
			throw e;
		} finally {
			this.#webLast = Date.now();
			this.#webInflight--;
			this.#armKeep();
			await Promise.allSettled([guest?.close() ?? Promise.resolve()]);
		}
	}

	async connect(socket: Socket): Promise<void> {
		const info = await socket.opened.catch(() => ({ localAddress: "", remoteAddress: "" }) as SocketInfo);
		const addr = String((info as { localAddress?: string })?.localAddress ?? "");
		const portMatch = /:(\d+)$/.exec(addr.replace(/\]$/, ""));
		let port = portMatch ? Number(portMatch[1]) : 6379;
		if (port < 1 || port > 65535 || port === 16379 || port === 16380 || port === 8789 || port === 8787 || port === 8788) port = 6379;
		try {
			await this.#pumpGuest(port, socket.readable, socket.writable);
		} finally {
			await Promise.allSettled([socket.close()]);
		}
	}

	async fetch(req: Request): Promise<Response> {

		const url = new URL(req.url);
		const pm = /^\/vm\/[A-Za-z0-9_-]{1,64}\/prof\.(svg|folded|json)$/.exec(url.pathname);
		if (pm) {
			const p = this.#web ?? this.#vm;
			if (!p) return new Response("no kernel is running on this vm\n", { status: 404 });
			const vm = await p;
			const t = (vm as unknown as { kernel?: { telemetry?: { drain(): void; decoder: TelDecoder } | null } }).kernel?.telemetry;
			t?.drain();
			return profResponse(vm, t?.decoder, pm[1] as "svg" | "folded" | "json", profQuery(url));
		}
		// LOCAL only (KOTEL_LOCAL=1): /vm/<id>/guest-exec  POST {cmd} on the running web kernel (does not stop it).
		const ge = /^\/vm\/([A-Za-z0-9_-]{1,64})\/guest-exec$/.exec(url.pathname);
		if (ge && (this.env as { KOTEL_LOCAL?: string }).KOTEL_LOCAL === "1") {
			if (req.method !== "POST") return new Response("POST only\n", { status: 405 });
			let body: { cmd?: string; timeoutMs?: number };
			try { body = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
			const cmd = String(body.cmd ?? "");
			if (!cmd || cmd.length > 20000) return new Response("cmd required\n", { status: 400 });
			const boot = (this.#web ??= this.#webBoot());
			const vm = await boot;
			const timeoutMs = Math.min(180000, Math.max(5000, Number(body.timeoutMs) || 30000));
			const res = await within(vm.exec("/usr/bin/sudo", ["-n", "/bin/sh", "-c", cmd], { maxBuffer: EXEC_MAX }), timeoutMs);
			if (!res) return Response.json({ rc: -1, out: "timed out" }, { status: 504 });
			return Response.json({ rc: res.exitCode, out: (res.stdout + res.stderr).slice(0, EXEC_MAX) });
		}
		// LOCAL only (KOTEL_LOCAL=1): /vm/<id>/kotel?path=/x — one guest HTTP GET bracketed by kwtel; returns the
		// kwtel log (base64). With KOTEL=1 on a kwtel v2 kernel the log carries DATA records: the first
		// KOTEL_DATA_CAP bytes of every socket read and write (scripts/decode-kotel.mjs reassembles the SQL).
		// /vm/<id>/kotel-verify?path=/x — the same GET, with MariaDB general_log + STATUS (+ InnoDB) taken on
		// a separate root admin connection immediately before and after (sql_log_off=1 so admin is not logged).
		const ko = /^\/vm\/([A-Za-z0-9_-]{1,64})\/kotel(-verify)?$/.exec(url.pathname);
		if (ko && (this.env as { KOTEL_LOCAL?: string }).KOTEL_LOCAL === "1") {
			const path = url.searchParams.get("path") ?? "/";
			const boot = (this.#web ??= this.#webBoot());
			const vm = await boot;
			const t = (vm as unknown as { kernel?: { telemetry?: { drain(): void; clear(): void; log(): Uint8Array[]; stats(): unknown } | null } }).kernel?.telemetry;
			if (!t) return new Response("no telemetry (KPROF_PERIOD unset?)\n", { status: 409 });
			const verify = !!ko[2];
			const sh = (c: string, ms = 30000) => within(vm.exec("/bin/sh", ["-c", c], { maxBuffer: EXEC_MAX }), ms);
			let pre: { rc: number; out: string; os?: string } | undefined;
			if (verify) {
				// Admin session uses sql_log_off so it does not appear in general_log and does not change what WP sends.
				const rpre = await sh(`sudo mysql --socket=/run/mysqld/mysqld.sock -u root --batch --raw -e "
SET sql_log_off=1;
SET GLOBAL log_output='TABLE';
SET GLOBAL general_log=ON;
TRUNCATE TABLE mysql.general_log;
SHOW GLOBAL STATUS WHERE Variable_name IN ('Questions','Com_select','Com_set_option','Com_init_db','Com_change_db','Com_query','Connections','Threads_connected','Created_tmp_tables','Created_tmp_disk_tables','Slow_queries','Innodb_buffer_pool_read_requests','Innodb_buffer_pool_reads','Innodb_data_reads','Innodb_data_writes','Innodb_log_writes','Innodb_os_log_fsyncs','Innodb_rows_read','Innodb_rows_inserted','Innodb_rows_updated','Innodb_rows_deleted');
SHOW GLOBAL STATUS LIKE 'Innodb%';
"`);
				pre = rpre ? { rc: rpre.exitCode ?? -1, out: (rpre.stdout + rpre.stderr).slice(0, EXEC_MAX) } : { rc: -1, out: "pre timed out" };
				const rpos = await sh("echo '---PS---'; ps -o pid,ppid,comm,rss,args; echo '---FREE---'; free -m; echo '---PIDFILES---'; cat /run/mysqld/mysqld.pid 2>/dev/null; echo; pidof nginx php-fpm83 php-fpm mysqld mariadbd 2>/dev/null; true");
				pre.os = rpos ? (rpos.stdout + rpos.stderr).slice(0, 8000) : "os timed out";
			}
			t.clear();
			const t0 = Date.now();
			const r = await this.#webFetch(new Request(`http://localhost/vm/${ko[1]}/http${path}`, { headers: { "user-agent": "kotel" } }), `/vm/${ko[1]}/http`, path);
			const body = new Uint8Array(await r.arrayBuffer());
			const wallMs = Date.now() - t0;
			await new Promise((res) => setTimeout(res, 50));
			t.drain();
			// Snapshot the kwtel log NOW, before post-SQL admin work
			// (those run on the same kernel and would otherwise append to this window).
			const b64 = (u: Uint8Array) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
			const logParts = t.log(); const nLog = logParts.reduce((a, x) => a + x.length, 0); const log = new Uint8Array(nLog); let o = 0; for (const x of logParts) { log.set(x, o); o += x.length; }
			const statsSnap = t.stats();
			let post: { rc: number; out: string; os?: string } | undefined;
			if (verify) {
				const rpost = await sh(`sudo mysql --socket=/run/mysqld/mysqld.sock -u root --batch --raw -e "
SET sql_log_off=1;
SHOW GLOBAL STATUS WHERE Variable_name IN ('Questions','Com_select','Com_set_option','Com_init_db','Com_change_db','Com_query','Connections','Threads_connected','Created_tmp_tables','Created_tmp_disk_tables','Slow_queries','Innodb_buffer_pool_read_requests','Innodb_buffer_pool_reads','Innodb_data_reads','Innodb_data_writes','Innodb_log_writes','Innodb_os_log_fsyncs','Innodb_rows_read','Innodb_rows_inserted','Innodb_rows_updated','Innodb_rows_deleted');
SHOW GLOBAL STATUS LIKE 'Innodb%';
SELECT '---GENLOG---';
SELECT CONCAT_WS('||', event_time, user_host, thread_id, command_type, HEX(IFNULL(argument,''))) FROM mysql.general_log ORDER BY event_time, thread_id;
SELECT '---INNODB---';
SHOW ENGINE INNODB STATUS
SELECT '---PSTATUS---';
SHOW GLOBAL VARIABLES WHERE Variable_name IN ('performance_schema','general_log','log_output');
"`, 60000);
				const rps = await sh(`sudo mysql --socket=/run/mysqld/mysqld.sock -u root --batch --raw -e "
SET sql_log_off=1;
SELECT '---PSTMTS---';
SELECT CONCAT_WS('||', THREAD_ID, EVENT_ID, EVENT_NAME, DIGEST_TEXT, SQL_TEXT, ROWS_EXAMINED, ROWS_SENT, CREATED_TMP_TABLES, CREATED_TMP_DISK_TABLES, TIMER_WAIT, CURRENT_SCHEMA, MYSQL_ERRNO) FROM performance_schema.events_statements_history_long ORDER BY TIMER_START;
SELECT '---PSTAGES---';
SELECT CONCAT_WS('||', THREAD_ID, NESTING_EVENT_ID, EVENT_NAME, TIMER_WAIT) FROM performance_schema.events_stages_history_long ORDER BY TIMER_START LIMIT 200;
"`, 20000);
				post = rpost ? { rc: rpost.exitCode ?? -1, out: (rpost.stdout + rpost.stderr).slice(0, EXEC_MAX) + (rps ? "\n" + (rps.stdout + rps.stderr).slice(0, EXEC_MAX) : "\nP_S skipped") } : { rc: -1, out: "post timed out" };
				const rpos2 = await sh("echo '---PS---'; ps -o pid,ppid,comm,rss,args; echo '---FREE---'; free -m; true");
				if (post) post.os = rpos2 ? (rpos2.stdout + rpos2.stderr).slice(0, 8000) : "os timed out";
			}
			return Response.json({ status: r.status, wallMs, bodyBytes: body.length, bodyHead: new TextDecoder().decode(body.subarray(0, 400)), stats: statsSnap,
				log: b64(log),
				...(verify ? { verify: true, pre, post } : {}) });
		}
		if (/^\/vm\/[A-Za-z0-9_-]{1,64}\/web\/exec$/.test(url.pathname)) return this.#webExec(req);
		const web = /^\/vm\/([A-Za-z0-9_-]{1,64})\/http(\/.*)?$/.exec(url.pathname);
		if (web) return this.#webFetch(req, `/vm/${web[1]}/http`, web[2] ?? "/");
		if (req.headers.get("upgrade") !== "websocket") {
			return Response.json({ running: !!this.#vm, web: !!this.#web, fromSnapshot: this.#webFromSnap, sockets: this.#sockets.size, bootedAt: this.#bootedAt || null, snapshot: this.#redisSnapMeta() });
		}
		const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
		server.accept();
		server.binaryType = "arraybuffer";
		const size = { cols: Number(url.searchParams.get("cols")) || 80, rows: Number(url.searchParams.get("rows")) || 24 };
		const distro = url.searchParams.get("distro") === "none" ? "none" : "alpine";
		for (const chunk of this.#scroll) server.send(chunk);
		this.#sockets.add(server);
		const redisId = (this.env as Env).REDIS_VM && /^[A-Za-z0-9_-]{1,64}$/.test((this.env as Env).REDIS_VM!) ? (this.env as Env).REDIS_VM! : "redis96";
		const pathId = /^\/vm\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname)?.[1];
		// Same 96 MiB web kernel as Redis. A second console kernel cannot fit in the 110 MiB isolate budget.
		const attachWeb = req.headers.get("X-Unkernel-Attach") === "web" || pathId === redisId;
		if (attachWeb) {
			if (this.#vm) {
				const leftover = this.#vm;
				this.#vm = undefined;
				this.#gen++;
				void leftover.then((k) => k.dispose({ reason: "attach-web" }), () => {});
			}
			this.#webLast = Date.now();
			this.#armKeep();
		} else {
			void this.ctx.storage.deleteAlarm();
		}
		const vm: Promise<KernelInstance> = attachWeb
			? this.#ensureWeb().then((k) => {
				this.#webLast = Date.now();
				this.#say(`[worker] attached to the redis96 guest (same kernel as Redis; no second 96 MiB console)\r\n`);
				k.resize(size.cols, size.rows);
				return k;
			})
			: (this.#vm ??= this.#boot(distro, size));
		if (!attachWeb) this.#vm = vm;
		vm.catch((e) => {
			this.#say(`\r\n[worker] boot failed: ${String((e as Error)?.stack ?? e).slice(0, 400)}\r\n`);
			if (!attachWeb && this.#vm === vm) this.#vm = undefined;
		});
		server.addEventListener("message", (ev) => {
			this.#webLast = Date.now();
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
			if (this.#sockets.size === 0) {
				if (this.#web) this.#armKeep();
				else if (this.#vm) void this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
			}
		};
		server.addEventListener("close", gone);
		server.addEventListener("error", gone);
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Keepalive while the web kernel is up; clean idle stop (with RAM snapshot) after IDLE_MS. */
	async alarm(): Promise<void> {
		// A job's hop (job.ts), else the web kernel's keepalive / idle stop, else the terminal's idle stop.
		if (await this.#jobs.alarm()) return;
		if (this.#web) {
			if (this.#webInflight > 0 || this.#sockets.size > 0 || Date.now() - this.#webLast < IDLE_MS) {
				this.#pulseOn();
				try {
					const vm = await this.#web;
					await within(vm.sync(), 15_000);
				} catch (e) {
					console.log(`[web] keepalive sync: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
				}
				this.#armKeep();
			} else {
				await this.#webStop("idle");
			}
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

/**
 * A traced /vm/<id>/http request (src/otel.ts): the Worker's span is the parent of the DO's. Its arrival, response
 * head and response end (Date.now()) go to the DO once the body is through (webTraceWorker).
 */
/**
 * POST /vm/<id>/web/bench (BenchSpec, src/web-admin.ts): requests from this Worker to the VM's /http (the same
 * stub.fetch the /http route does, no client network in the numbers), timed on the Worker's clock (it advances at
 * each response): p50/p90/p99 to the end of the body and req/s over the run, plus the guest pool's connection
 * counters (opened vs reused). Admin only (docs/fastapi/README.md "Speed").
 */
async function webBench(stub: DurableObjectStub<VM>, vm: VmId, spec: BenchSpec, workerColo: string): Promise<Record<string, unknown>> {
	const one = async (i: number): Promise<[number, number]> => {
		const path = spec.case === "health" ? "health" : spec.case === "get" ? `items/${1 + (Math.abs(i * 37) % 1000)}` : "items";
		const init: RequestInit = spec.case === "post" ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `wb-${i}`, price: 2.5 }) } : {};
		const t0 = Date.now();
		const r = await stub.fetch(new Request(`https://bench/vm/${vm}/http/${path}`, init));
		await r.arrayBuffer();
		return [r.status, Date.now() - t0];
	};
	const pool = async (): Promise<Partial<GuestHttpPool["stats"]>> => ((await stub.webStats()) as { pool?: GuestHttpPool["stats"] | null }).pool ?? {};
	const c = spec.mode === "load" ? spec.c : 1;
	for (let i = 0; i < c; i++) await one(-1 - i); // warm the keep-alive connections (and boot, if needed)
	const p0 = await pool();
	const res: Array<[number, number]> = [];
	const t0 = Date.now();
	if (spec.mode === "load") {
		let next = 0;
		await Promise.all(Array.from({ length: c }, async () => { while (next < spec.n) { const i = next++; res.push(await one(i)); } }));
	} else {
		for (let i = 0; i < spec.n; i++) { await new Promise((r) => setTimeout(r, spec.idleMs)); res.push(await one(i)); }
	}
	const wall = Date.now() - t0;
	const p1 = await pool();
	const ms = res.map((r) => r[1]).sort((x, y) => x - y);
	const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))];
	const codes: Record<string, number> = {};
	for (const [st] of res) codes[st] = (codes[st] ?? 0) + 1;
	const tPing = Date.now();
	const here = await stub.webWhere().catch(() => ({ colo: "?", loc: "?" } as { colo: string; loc: string }));
	const pingMs = Date.now() - tPing;
	const d = (k: "opened" | "reused" | "retried" | "closedIdle") => (p1[k] ?? 0) - (p0[k] ?? 0);
	return {
		...spec, c, codes, p50Ms: q(0.5), p90Ms: q(0.9), p99Ms: q(0.99), wallMs: wall, rps: +(spec.n / (wall / 1000)).toFixed(1),
		opened: d("opened"), reused: d("reused"), retried: d("retried"), closedIdle: d("closedIdle"),
		workerColo, doColo: here.colo, doLoc: here.loc, pingMs,
	};
}

async function tracedWeb(req: Request, stub: DurableObjectStub<VM>, ctx: ExecutionContext, o: { ping?: boolean; publicBase?: string; report?: boolean } = {}): Promise<Response> {
	// The Worker <-> DO round trip on its own, just before (a trivial RPC; at c=1 the object is idle then): in production
	// the DO's clock stands still while it computes, so only the Worker can time the DO, and this splits that time.
	// Not for public requests (always traced): there it would add a round trip to every request.
	let pingMs: number | undefined;
	if (o.ping !== false) { const q0 = Date.now(); await stub.webPing().catch(() => null); pingMs = Date.now() - q0; }
	const colo = String((req as { cf?: { colo?: string } }).cf?.colo ?? req.headers.get(UK.colo) ?? "?");
	const start = Date.now();
	const m = /^00-([0-9a-f]{32})-[0-9a-f]{16}-([0-9a-f]{2})$/.exec((req.headers.get("traceparent") ?? "").trim().toLowerCase());
	const traceId = m?.[1] ?? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
	const span = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
	const th = new Headers(req.headers);
	th.set("traceparent", `00-${traceId}-${span}-01`);
	th.set(UK.workerAt, String(start));
	if (o.publicBase) th.set(UK.public, "1");
	const r = await stub.fetch(new Request(req, { headers: th }));
	const head = Date.now();
	const out = new Headers(r.headers);
	if (o.publicBase) out.set("x-trace-url", `${o.publicBase}/${traceId}`);
	else out.set(UK.trace, `${traceId},${span},${start},${head}`);
	const report = () => o.report === false ? undefined : ctx.waitUntil(stub.webTraceWorker(traceId, { start, head, end: Date.now(), pingMs, colo }).catch(() => {}));
	if (!r.body) { report(); return new Response(null, { status: r.status, headers: out }); }
	return new Response(r.body.pipeThrough(new TransformStream({ flush: report })), { status: r.status, headers: out });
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

function cookieVal(header: string | null, name: string): string {
	if (!header) return "";
	for (const p of header.split(";")) {
		const i = p.indexOf("=");
		if (i < 0) continue;
		if (p.slice(0, i).trim() === name) return p.slice(i + 1).trim();
	}
	return "";
}

function randomUrlToken(bytes = 18): string {
	const b = new Uint8Array(bytes);
	crypto.getRandomValues(b);
	let s = "";
	for (const x of b) s += String.fromCharCode(x);
	return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

const TERM_CODE_MS = 10 * 60 * 1000;

/** Local TCP listen port → VM id (e.g. "16379:redis96,16380:redis97"). */
export function parseRedisPorts(s: string | undefined): Map<number, string> {
	const m = new Map<number, string>();
	for (const part of (s ?? "16379:redis96,16380:redis97").split(",")) {
		const [p, id] = part.split(":");
		const port = Number(p);
		if (port > 0 && port < 65536 && id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) m.set(port, id);
	}
	return m;
}

function redisVmId(env: Env, listenPort: number | undefined): string {
	if (listenPort) {
		const id = parseRedisPorts(env.REDIS_PORTS).get(listenPort);
		if (id) return id;
	}
	return (env.REDIS_VM && /^[A-Za-z0-9_-]{1,64}$/.test(env.REDIS_VM)) ? env.REDIS_VM : "redis96";
}


type RunJob = { cmds?: string[]; memoryMiB?: number; timeoutSec?: number; probeMiB?: number; swap?: number; failSaveAt?: number; budgetMiB?: number; outMax?: number; telemetry?: { period?: number; key?: string; otel?: boolean }; disk?: Partial<DiskConfig>; baseImage?: ImageHooks; inputB64?: unknown; busy?: unknown };
/** One /run job on VM <id> (POST /run/<vm> and the CI server's shards, src/ci-server/run.ts): replays a storage reset
 * (<= RUN_REPLAYS), retries an early isolate recycle (<= 3), and on isolateBusy either answers at once (busyFail) or
 * waits up to 180 s. */
export async function runVm(ns: DurableObjectNamespace<VM>, id: string, job: RunJob, input: Uint8Array | null, busyFail: boolean, kprofLocal = false): Promise<Record<string, unknown>> {
	let replays = 0;
	const t0call = Date.now();
	for (let attempt = 0; ; attempt++) {
		const t = Date.now();
		const stub = vmOf(ns, id);
		try { const r = (await stub.selftest(job.cmds, job.memoryMiB, typeof job.timeoutSec === "number" && job.timeoutSec > 0 ? Math.min(job.timeoutSec, 3600) : 600, Math.max(0, Math.min(Number(job.probeMiB) || 0, 256)), { ...(job.swap === undefined ? {} : { swap: job.swap }), ...(replays === 0 && job.failSaveAt ? { failSaveAt: job.failSaveAt } : {}), ...(job.budgetMiB ? { budgetMiB: job.budgetMiB } : {}), ...(job.disk && typeof job.disk === "object" ? { disk: job.disk } : {}), ...(typeof job.outMax === "number" ? { outMax: job.outMax } : {}), ...(job.baseImage && typeof job.baseImage === "object" ? { baseImage: job.baseImage } : {}), ...(input === null ? {} : { input }), ...(job.telemetry && typeof job.telemetry === "object" && kprofLocal ? { telemetry: { period: Number(job.telemetry.period) || 100000, key: String(job.telemetry.key ?? "").slice(0, 120) || undefined, otel: job.telemetry.otel === true } } : {}) })) as Record<string, unknown>;
			// The object was reset under the run: replay it (the next attempt rolls the disk back to where this one started).
			if (r.storageReset && replays < RUN_REPLAYS) { replays++; continue; }
			// Another kernel in this object's isolate holds the memory: wait for it a little (it may finish or idle out).
			if (r.isolateBusy && busyFail) return { ...r, recycles: attempt, replays };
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
}

function vmOf(ns: DurableObjectNamespace<VM>, id: string | undefined): DurableObjectStub<VM> {
	if (!id) throw new Error("no vm id");
	return ns.get(ns.idFromName(`run-${id}`));
}

/**
 * An unauthenticated /vm/<vm>/http<path> request (src/public-http.ts): the request to forward (credentials, cookies,
 * tracing and x-uk-* headers dropped) and its route if PUBLIC_HTTP allows it, else the answer (401 not allowed,
 * 411/413 body, 429 rate limited). Everything else (other VMs, paths, methods, /web, /run, /job, Redis) needs RUN_TOKEN.
 */
async function publicHttp(req: Request, env: Env, vm: string, path: PublicPath): Promise<{ req: Request; route: PublicRoute } | Response> {
	const pol = publicPolicy(vm);
	const route = pol && matchPublic(pol, req.method, path);
	if (!pol || !route) return new Response("unauthorized\n", { status: 401 });
	const ip = req.headers.get("cf-connecting-ip") ?? "local";
	const limited = () => new Response("rate limited\n", { status: 429, headers: { "retry-after": "10" } });
	if (env.PUBLIC_RL && !(await env.PUBLIC_RL.limit({ key: `${vm}:${ip}` })).success) return limited();
	const h = sanitizeHeaders(req.headers);
	if (req.method !== "POST") return { req: new Request(req.url, { method: req.method, headers: h }), route };
	if (env.PUBLIC_POST_RL && !(await env.PUBLIC_POST_RL.limit({ key: `${vm}:${ip}` })).success) return limited();
	const declared = checkDeclaredBody(req.headers.get("content-length"), pol.bodyMax);
	if (!declared.ok) return new Response(declared.message, { status: declared.status });
	const body = await req.arrayBuffer();
	if (body.byteLength > pol.bodyMax) return new Response(`request body too large (max ${pol.bodyMax} bytes)\n`, { status: 413 });
	h.set("content-length", String(body.byteLength));
	return { req: new Request(req.url, { method: "POST", headers: h, body }), route };
}

interface Env { PUBLIC_RL?: RateLimit; PUBLIC_POST_RL?: RateLimit; VM?: DurableObjectNamespace; RUN_TOKEN?: string; VM_TOKEN?: string; REDIS_VM?: string; REDIS_PORTS?: string; REDIS_REQUIREPASS?: string; REDIS_MAXMEMORY?: string; GOLDEN?: R2Bucket; ASSETS?: Fetcher }

/** Forced telemetry's sample period (KPROF_PERIOD, user instructions; unset, 0 or invalid: off). */
function kprofPeriod(env: unknown): number | undefined {
	const v = Number((env as { KPROF_PERIOD?: unknown } | undefined)?.KPROF_PERIOD);
	return Number.isFinite(v) && v >= 1000 ? Math.floor(v) : undefined;
}

/**
 * Cached entrypoint for public FastAPI GET/HEAD (docs/fastapi/README.md "Workers Cache").
 * Workers Caching sits in front of this class; the default export has cache off so auth, rate
 * limits, Redis and admin always run. Concurrent identical GETs collapse into one invocation
 * (one DO fetch). Cache-Control: public, max-age=0, must-revalidate: the stored entry is stale
 * at once, so a later request is never served a leftover body (must-revalidate also turns off
 * the default stale-if-error). caches.default does not collapse; this is Workers Caching, not
 * the Cache API, and not fetch(..., { cf: { cacheTtl: 0 } }) (that is subrequest/zone cache).
 */
/** A /run body's inputB64: null when absent, the bytes when valid base64 of 1..UPLOAD_MAX bytes, else "bad". */
function runInput(b64: unknown): Uint8Array | null | "bad" {
	if (b64 === undefined) return null;
	if (typeof b64 !== "string" || !b64.length || b64.length > Math.ceil(UPLOAD_MAX / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return "bad";
	const bin = atob(b64), out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}
/** The CI server's routes (main fetch): /ci/runs, /ci/runs/<id>, /ci/runs/<id>/events, /ci/runs/<id>/jobs/<job>/log.
 * Its run ids end in 8 hex digits; the CI platform's (ci.ts) end in 4 base-36 characters, so the two never collide. */
export const CI_SERVER_PATH = /^\/ci\/runs(?:\/(r-[a-z0-9]{6,20}-[0-9a-f]{8})(?:\/(events|jobs\/([^/]{1,200})\/log))?)?$/;
/** Largest memoised job result (base64 in x-memo-put): 16 KiB. */
const MEMO_MAX = 16 << 10;
/** The CI server's run coordinator (src/ci-server/run.ts) with this Worker's VM driver. */
export class CIRun extends CIRunBase {
	override runVm: RunVm = (vm, cmds, timeoutSec, opts, busyFail) => {
		const ns = (this.ctx as unknown as { exports?: { VM?: DurableObjectNamespace<VM> } }).exports?.VM;
		return ns ? runVm(ns, vm, { cmds, memoryMiB: 64, timeoutSec, outMax: opts.outMax }, opts.input, busyFail) : Promise.resolve({ failed: "ctx.exports.VM missing" });
	};
	override jobVm: JobVm = {
		start: (vm, spec) => this.#vm(vm).jobStart(vm, spec),
		status: (vm, id) => this.#vm(vm).jobStatus(id),
		cancel: (vm, id) => this.#vm(vm).jobCancel(id),
	};
	#vm(vm: string): DurableObjectStub<VM> {
		const ns = (this.ctx as unknown as { exports?: { VM?: DurableObjectNamespace<VM> } }).exports?.VM;
		if (!ns) throw new Error("ctx.exports.VM missing");
		return vmOf(ns, vm);
	}
}

/** Job-result memo (GET /memo/<key>): Workers Caching is enabled on this entrypoint only, so a cached result is served
 * without running it. On a cache miss it runs: a fill (x-memo-put) is stored in R2 (GOLDEN, memo/<CACHE_VERSION>/<key>.json)
 * and echoed as cacheable; a lookup reads R2 and answers it cacheable (x-memo-source: r2), else 404 no-store. R2 is the
 * store and the cache is in front of it, so a lookup from another colo or cache node still finds a pass. */
const MEMO_PATH = /^\/memo\/([0-9a-f]{64})$/;
const MEMO_CC = "public, max-age=86400, immutable";
export class JobMemo extends WorkerEntrypoint<Env> {
	async fetch(req: Request): Promise<Response> {
		const no = (status: number, text: string) => new Response(text, { status, headers: { "cache-control": "no-store" } });
		const m = MEMO_PATH.exec(new URL(req.url).pathname);
		if (!m) return no(404, "GET /memo/<64 hex>\n");
		if (!this.env.GOLDEN) return no(500, "no GOLDEN bucket\n");
		const key = `memo/${CACHE_VERSION}/${m[1]}.json`;
		const colo = String((req as { cf?: { colo?: string } }).cf?.colo ?? "");
		const hdrs = (source: "r2" | "fill") => ({ "content-type": "application/json", "cache-control": MEMO_CC, "x-memo-source": source, "x-memo-colo": colo, "x-memo-filled": String(Date.now()) });
		const put = req.headers.get("x-memo-put");
		if (put === null) {
			const o = await this.env.GOLDEN.get(key);
			return o === null ? no(404, "miss\n") : new Response(o.body, { headers: hdrs("r2") });
		}
		if (put.length > MEMO_MAX || !/^[A-Za-z0-9+/=]*$/.test(put)) return no(400, "x-memo-put: base64, at most 16 KiB\n");
		const body = atob(put);
		await this.env.GOLDEN.put(key, body, { httpMetadata: { contentType: "application/json" } });
		return new Response(body, { headers: hdrs("fill") });
	}
}

/** Batched memo lookups for CIRun (RPC lookup(keys)): each call is its own invocation with its own subrequests, so a
 * run's lookups go out as a few parallel batches instead of one queue. Not cached itself; it calls JobMemo. */
export class MemoLookup extends WorkerEntrypoint<Env> {
	async fetch(): Promise<Response> { return new Response("RPC only: lookup(keys)\n", { status: 404, headers: { "cache-control": "no-store" } }); }
	async lookup(keys: readonly string[]): Promise<MemoHit[]> {
		const api = (this.ctx as unknown as { exports?: { JobMemo?: MemoFetcher } }).exports?.JobMemo;
		if (!api) throw new Error("ctx.exports.JobMemo missing");
		return Promise.all(keys.map((k) => memoLookup(api, k)));
	}
}

/** Largest CheckoutCache object (one pack or the manifest): 8 MiB, so the Loader isolate holds a few at a time. */
const CHECKOUT_MAX = 8 << 20;
/** /checkout/<tree>/<manifest|pN>, or /checkout/<tree>/pN/<offset>/<length>: one file of a pack (a host-side read). */
const CHECKOUT_KEY = /^\/checkout\/([0-9a-f]{40}|[0-9a-f]{64})\/(manifest|p[0-9]{1,5})(?:\/([0-9]{1,9})\/([0-9]{1,8}))?$/;
/** Read-only checkout view (GET /checkout/<tree>/<key>): immutable packs of a git tree's files, stored in R2 (GOLDEN,
 * checkout/<tree>/<key>) and served through Workers Caching, which is enabled on this entrypoint only. A hit never runs
 * this code; a miss reads R2 and answers immutable for 30 days. knode's Loader isolate fetches packs here itself
 * (src/knode/rt.js ckFill), so a checkout file's bytes never pass through the VM DO isolate. Not the Cache API. */
export class CheckoutCache extends WorkerEntrypoint<Env> {
	async fetch(req: Request): Promise<Response> {
		const m = CHECKOUT_KEY.exec(new URL(req.url).pathname);
		if (!m || req.method !== "GET" || (m[3] !== undefined && (m[2] === "manifest" || Number(m[4]) > CHECKOUT_MAX))) return new Response("GET /checkout/<tree>/<manifest|pN>[/<offset>/<length <= 8 MiB>]\n", { status: 404, headers: { "cache-control": "no-store" } });
		const o = await this.env.GOLDEN?.get(`checkout/${m[1]}/${m[2]}`, m[3] === undefined ? {} : { range: { offset: Number(m[3]), length: Number(m[4]) } });
		if (!o) return new Response("no such checkout object\n", { status: 404, headers: { "cache-control": "no-store" } });
		return new Response(o.body, { headers: { "content-type": m[2] === "manifest" ? "application/json" : "application/octet-stream", "content-length": String(m[3] === undefined ? o.size : Math.max(0, Math.min(Number(m[4]), o.size - Number(m[3])))), "cache-control": "public, max-age=2592000, immutable", "x-ck-filled": String(Date.now()) } });
	}
}

/** Host-side dependency trees (GET /deps/<64 hex>): the deterministic node_modules tar of one lockfile on the guest
 * platform (src/ci-server/run.ts depsFor, materialize.ts), stored in R2 (GOLDEN, deps/<key>.tar) and served through
 * Workers Caching, which is enabled on this entrypoint only (never the Cache API). The guest reads it through the
 * gateway (net.ts /ukdeps/<key>). A miss reads R2 and answers immutable for 30 days. */
const DEPS_KEY = /^\/deps\/([0-9a-f]{64})$/;
export class DepCache extends WorkerEntrypoint<Env> {
	async fetch(req: Request): Promise<Response> {
		const m = DEPS_KEY.exec(new URL(req.url).pathname);
		if (!m || req.method !== "GET") return new Response("GET /deps/<64 hex>\n", { status: 404, headers: { "cache-control": "no-store" } });
		const o = await this.env.GOLDEN?.get(`deps/${m[1]}.tar`);
		if (!o) return new Response("no such deps tree\n", { status: 404, headers: { "cache-control": "no-store" } });
		return new Response(o.body, { headers: { "content-type": "application/x-tar", "content-length": String(o.size), "cache-control": "public, max-age=2592000, immutable", "x-deps-filled": String(Date.now()) } });
	}
}
const depsOf = (ctx: unknown): DepsFetcher | null => (ctx as { exports?: { DepCache?: DepsFetcher } } | undefined)?.exports?.DepCache ?? null;

export class PublicFastApi extends WorkerEntrypoint<Env> {
	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		const m = /^\/vm\/([A-Za-z0-9_-]{1,64})\/http(\/.*)?$/.exec(url.pathname);
		if (!m || (req.method !== "GET" && req.method !== "HEAD")) return new Response("not found\n", { status: 404, headers: { "cache-control": "no-store" } });
		const ns = ((this.ctx as unknown as { exports?: { VM?: DurableObjectNamespace } }).exports?.VM ?? this.env.VM) as DurableObjectNamespace<VM> | undefined;
		if (!ns) return new Response("no VM namespace\n", { status: 500, headers: { "cache-control": "no-store" } });
		const stub = vmOf(ns, m[1]);
		const r = await tracedWeb(req, stub, this.ctx, { ping: false, publicBase: `${url.origin}/vm/${m[1]}/traces`, report: (this.env as { TRACE_REPORT?: string }).TRACE_REPORT !== "0" });
		// This entrypoint ran, so this is a miss; a HIT is served in front of us and keeps the stored headers.
		// Collapsed waiters share this response (same body, same x-trace-url).
		const pol = publicPolicy(m[1]!);
		return publicResponse(r, (pol && matchPublic(pol, req.method, publicPath(m[2] ?? "/")))?.cache ?? "none");
	}
}


/** Concatenate RESP arrays so one stream write (one RPC chunk) carries a pipeline. */
function concatBytes(parts: Uint8Array[]): Uint8Array {
	const n = parts.reduce((a, p) => a + p.length, 0);
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}

function redisOp(cmd: "PING" | "GET" | "SET", key: string): Uint8Array {
	if (cmd === "PING") return encodeResp(["PING"]);
	if (cmd === "GET") return encodeResp(["GET", key]);
	return encodeResp(["SET", key, "1"]);
}

/**
 * Worker-clock Redis bench (LD-3). Times a long-lived redisPump (same path as Spectrum)
 * for PING/GET/SET, plus a trivial DO RPC ping. Records Worker colo and DO colo.
 * Stages: Worker→DO stream RTT, DO recv→guest write (bridge), guest write→reply (Redis),
 * guest reply→DO send (bridge). hop=false skips in-DO marks (production pump path).
 * coalesce=true writes a pipeline as one chunk. Never returns the password.
 */
async function redisWbench(env: Env, stub: DurableObjectStub<VM>, req: Request): Promise<Record<string, unknown>> {
	const tEnter = performance.now();
	const workerColo = String((req as { cf?: { colo?: string } }).cf?.colo ?? "?");
	let n = 50, pipeline = 1, hop = true, coalesce = true, reuse = true, mode: "pump" | "rpc" = "pump";
	let cmd: "PING" | "GET" | "SET" = "PING";
	try {
		const b = await req.json() as { n?: unknown; pipeline?: unknown; cmd?: unknown; hop?: unknown; coalesce?: unknown; reuse?: unknown; mode?: unknown };
		if (typeof b.n === "number") n = b.n;
		if (typeof b.pipeline === "number") pipeline = b.pipeline;
		if (b.cmd === "GET" || b.cmd === "SET" || b.cmd === "PING") cmd = b.cmd;
		if (b.hop === false) hop = false;
		if (b.coalesce === false) coalesce = false;
		if (b.reuse === false) reuse = false;
		if (b.mode === "rpc") mode = "rpc";
	} catch { /* defaults */ }
	n = Math.max(1, Math.min(2000, Math.floor(n)));
	pipeline = Math.max(1, Math.min(16, Math.floor(pipeline)));

	const rpcMs: number[] = [];
	for (let i = 0; i < 8; i++) {
		const t = performance.now();
		await stub.redisTick();
		rpcMs.push(performance.now() - t);
	}

	if (mode === "rpc") {
		const args = (i: number) => cmd === "PING" ? ["PING"] : cmd === "GET" ? ["GET", "wbench:k"] : ["SET", `w:${i}`, "1"];
		if (cmd === "GET") await stub.redisCmd(["SET", "wbench:k", "1"], 30_000, reuse);
		for (let i = 0; i < 4; i++) await stub.redisCmd(args(i), 30_000, reuse); // warm
		const rtts: number[] = [];
		const tLoop = performance.now();
		for (let i = 0; i < n; i++) {
			const t = performance.now();
			const r = await stub.redisCmd(args(1000 + i), 30_000, reuse);
			if (!(r as { ok?: boolean }).ok) throw new Error(String((r as { error?: string }).error ?? "redisCmd failed"));
			rtts.push(performance.now() - t);
		}
		const loopMs = performance.now() - tLoop;
		const here = await stub.webWhere().catch(() => ({ colo: "?", loc: "?" } as { colo: string; loc: string }));
		return {
			ok: true, n, pipeline: 1, cmd, mode, reuse, hop: false, coalesce: false,
			loopMs: Math.round(loopMs * 1000) / 1000,
			handlerMs: Math.round((performance.now() - tEnter) * 1000) / 1000,
			rps: loopMs > 0 ? Math.round((n * 1000 / loopMs) * 10) / 10 : null,
			worker_rtt_p50: hopPct(rtts, 50), worker_rtt_p99: hopPct(rtts, 99),
			rpcPing_p50: hopPct(rpcMs, 50), rpcPing_p99: hopPct(rpcMs, 99),
			workerColo, doColo: here.colo, doLoc: here.loc,
		};
	}

	await stub.tcpHopReset();
	const toDo = new IdentityTransformStream();
	const fromDo = new IdentityTransformStream();
	const marks: HopMark[] = [];
	const tOpen = performance.now();
	const pumpP = stub.redisPump(toDo.readable, fromDo.writable, hop);
	const writer = hopSink(toDo.writable, marks, "w_to_do").getWriter();
	const reader = hopTap(fromDo.readable, marks, "w_from_do").getReader();
	const openMs = performance.now() - tOpen;
	let hold = new Uint8Array(0);
	const readOne = async (): Promise<unknown> => {
		const deadline = performance.now() + 15_000;
		for (;;) {
			const parsed = parseResp(hold);
			if (parsed) { hold = new Uint8Array(parsed[1]); return parsed[0]; }
			if (performance.now() >= deadline) throw new Error("wbench reply timeout");
			const got = await reader.read();
			if (got.done) throw new Error("wbench closed");
			if (got.value) {
				const nb = new Uint8Array(hold.length + got.value.length);
				nb.set(hold); nb.set(got.value, hold.length); hold = nb;
			}
		}
	};
	const pass = env.REDIS_REQUIREPASS;
	if (pass) {
		await writer.write(encodeResp(["AUTH", pass]));
		const auth = await readOne();
		if (auth !== "OK") throw new Error("wbench AUTH failed");
		marks.length = 0;
	}
	if (cmd === "GET") {
		await writer.write(encodeResp(["SET", "wbench:k", "1"]));
		await readOne();
		marks.length = 0;
		await stub.tcpHopReset();
	}
	const rtts: number[] = [];
	const tLoop = performance.now();
	let i = 0;
	while (i < n) {
		const batch = Math.min(pipeline, n - i);
		const ops: Uint8Array[] = [];
		for (let k = 0; k < batch; k++) ops.push(redisOp(cmd, cmd === "GET" ? "wbench:k" : `w:${i + k}`));
		const t = performance.now();
		if (coalesce) await writer.write(batch === 1 ? ops[0]! : concatBytes(ops));
		else for (const op of ops) await writer.write(op);
		for (let k = 0; k < batch; k++) await readOne();
		rtts.push(performance.now() - t);
		i += batch;
	}
	const loopMs = performance.now() - tLoop;
	try { await writer.close(); } catch { /* ignore */ }
	try { await reader.cancel(); } catch { /* ignore */ }
	try { await Promise.race([pumpP, new Promise((r) => setTimeout(r, 2000))]); } catch { /* pump ends with the streams */ }
	const doStats = hop ? await stub.tcpHopStats() : { marks: [] as HopMark[] };
	const doMarks = doStats.marks ?? [];
	const dFrom: number[] = [], dToG: number[] = [], gFrom: number[] = [], dToW: number[] = [];
	for (const m of doMarks) {
		if (m.loc === "d_from_w") dFrom.push(m.t);
		else if (m.loc === "d_to_g") dToG.push(m.t);
		else if (m.loc === "g_from_g") gFrom.push(m.t);
		else if (m.loc === "d_to_w") dToW.push(m.t);
	}
	const pair = (a: number[], b: number[]) => {
		const n = Math.min(a.length, b.length);
		const xs: number[] = [];
		for (let i = 0; i < n; i++) xs.push(b[i]! - a[i]!);
		return xs;
	};
	const wTo: number[] = [], wFrom: number[] = [];
	for (const m of marks) {
		if (m.loc === "w_to_do") wTo.push(m.t);
		else if (m.loc === "w_from_do") wFrom.push(m.t);
	}
	const here = await stub.webWhere().catch(() => ({ colo: "?", loc: "?" } as { colo: string; loc: string }));
	const handlerMs = performance.now() - tEnter;
	return {
		ok: true, n, pipeline, cmd, hop, coalesce, sameUrl: true,
		openMs: Math.round(openMs * 1000) / 1000,
		loopMs: Math.round(loopMs * 1000) / 1000,
		handlerMs: Math.round(handlerMs * 1000) / 1000,
		rps: loopMs > 0 ? Math.round((n * 1000 / loopMs) * 10) / 10 : null,
		worker_rtt_p50: hopPct(rtts, 50), worker_rtt_p99: hopPct(rtts, 99),
		worker_write_to_read_p50: hopPct(pair(wTo, wFrom), 50),
		rpcPing_p50: hopPct(rpcMs, 50), rpcPing_p99: hopPct(rpcMs, 99),
		do_recv_to_guest_write_p50: hop ? hopPct(pair(dFrom, dToG), 50) : null,
		guest_write_to_reply_p50: hop ? hopPct(pair(dToG, gFrom), 50) : null,
		guest_reply_to_do_send_p50: hop ? hopPct(pair(gFrom, dToW), 50) : null,
		do_recv_to_send_p50: hop ? hopPct(pair(dFrom, dToW), 50) : null,
		bridge_p50: hop ? hopPct(pair(dFrom, dToG).map((x, i) => x + (pair(gFrom, dToW)[i] ?? 0)), 50) : null,
		counts: { wTo: wTo.length, wFrom: wFrom.length, dFrom: dFrom.length, dToG: dToG.length, gFrom: gFrom.length, dToW: dToW.length },
		workerColo, doColo: here.colo, doLoc: here.loc,
	};
}

const main = {
	async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(req.url);
		const ns = ((ctx as unknown as { exports?: { VM?: DurableObjectNamespace } }).exports?.VM ?? env.VM) as DurableObjectNamespace<VM> | undefined;
		if (!ns) return new Response("no VM namespace\n", { status: 500 });
		// One-time 10-minute terminal sign-in code. Minted with RUN_TOKEN; visiting /?code= sets HttpOnly cookie ukt.
		if (url.pathname === "/terminal/code") {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (req.method !== "POST" && req.method !== "GET") return new Response("POST or GET\n", { status: 405 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const minted = await ns.get(ns.idFromName("term-auth")).termMintCode();
			const link = new URL("/", url);
			link.search = "";
			link.searchParams.set("vm", env.REDIS_VM || "redis96");
			link.searchParams.set("code", minted.code);
			return Response.json({ ok: true, expires: minted.exp, url: link.toString() });
		}
		if ((url.pathname === "/" || url.pathname === "/index.html") && url.searchParams.get("code")) {
			const raw = url.searchParams.get("code") ?? "";
			const redeemed = await ns.get(ns.idFromName("term-auth")).termRedeem(raw);
			const loc = new URL("/", url);
			loc.search = "";
			url.searchParams.forEach((v, k) => { if (k !== "code") loc.searchParams.set(k, v); });
			if (!redeemed.ok) {
				loc.searchParams.set("login", redeemed.error || "invalid");
				return new Response(null, { status: 303, headers: { location: loc.pathname + loc.search, "referrer-policy": "no-referrer", "cache-control": "no-store" } });
			}
			const maxAge = Math.max(1, Math.floor(((redeemed.exp ?? (Date.now() + TERM_CODE_MS)) - Date.now()) / 1000));
			return new Response(null, { status: 303, headers: {
				location: loc.pathname + loc.search,
				"referrer-policy": "no-referrer",
				"cache-control": "no-store",
				"set-cookie": `ukt=${redeemed.session}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`,
			} });
		}
		if ((url.pathname === "/" || url.pathname === "/index.html") && req.method === "GET" && req.headers.get("upgrade") !== "websocket") {
			const assets = (env as Env).ASSETS;
			if (assets) return assets.fetch(req);
		}
		// PUT /run/<vm>/file?path=/abs/path (body = the file's bytes, at most UPLOAD_MAX): write one executable file into
		// that VM's disk (a /run/ whose first command reads the body on stdin). For guest binaries built on the host
		// (tools/nativefn/golden.sh). Behind RUN_TOKEN; no server-side fetching; path segments [A-Za-z0-9_.-] only.
		const up = /^\/run\/([A-Za-z0-9_-]{1,64})\/file$/.exec(url.pathname);
		if (up) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (req.method !== "PUT") return new Response("PUT only\n", { status: 405 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const path = url.searchParams.get("path") ?? "", segs = path.split("/").slice(1);
			if (!path.startsWith("/") || path.length > 200 || !segs.length || !segs.every((g) => /^[A-Za-z0-9_.-]{1,64}$/.test(g) && g !== "." && g !== "..")) return new Response("path: /seg/seg... of [A-Za-z0-9_.-]\n", { status: 400 });
			if (Number(req.headers.get("content-length") ?? NaN) > UPLOAD_MAX) return new Response(`body over ${UPLOAD_MAX} B\n`, { status: 413 });
			const bytes = new Uint8Array(await req.arrayBuffer());
			if (!bytes.length || bytes.length > UPLOAD_MAX) return new Response(`body: 1..${UPLOAD_MAX} B\n`, { status: 413 });
			const dir = path.slice(0, path.lastIndexOf("/")) || "/";
			const cmd = `mkdir -p '${dir}' && cat > '${path}.part' && chmod 755 '${path}.part' && mv '${path}.part' '${path}' && sha256sum '${path}'`;
			const stub = vmOf(ns, up[1]);
			// ?memoryMiB= boots the upload's guest at the size the VM's runs use (a CI shard of 64 MiB guests), default MEMORY_MIB.
			const upMiB = Number(url.searchParams.get("memoryMiB") ?? MEMORY_MIB);
			if (!Number.isInteger(upMiB) || upMiB < 32 || upMiB > 256) return new Response("memoryMiB: 32..256\n", { status: 400 });
			const r = await stub.selftest([cmd], upMiB, 300, 0, { input: bytes }) as Record<string, unknown>;
			const res0 = (r.results as { code?: number; out?: string }[] | undefined)?.[0];
			return Response.json({ path, bytes: bytes.length, code: res0?.code ?? null, out: res0?.out ?? null, ...(r.failed ? { failed: r.failed } : {}) }, { status: res0?.code === 0 ? 200 : 500 });
		}
		// GET /memo/<key>: a content-addressed job result (tools/ci-knode), stored by Workers Caching in front of the JobMemo
		// entrypoint, never the Cache API. Behind RUN_TOKEN. A lookup is a GET with no x-memo-put: a HIT is served by the
		// cache (JobMemo does not run); a miss reaches JobMemo, which answers 404 no-store. A fill is the same GET with
		// x-memo-put (base64 of the result, at most MEMO_MAX): JobMemo echoes it with max-age 30 days, and the cache stores it.
		// /bench/info, POST /bench/run (src/bench-api.ts, tools/prod-bench.mjs) and /checkout/<tree>/<key>: behind RUN_TOKEN.
		if (url.pathname === "/bench/info" || url.pathname === "/bench/run" || url.pathname.startsWith("/checkout/")) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			if (url.pathname === "/bench/info") return Response.json(benchInfo(env as unknown as Record<string, unknown>, ctx, MEMORY_MIB));
			if (url.pathname === "/bench/run") return req.method === "POST" ? benchRun(req, (r) => main.fetch(r, env, ctx), ctx) : new Response("POST only\n", { status: 405 });
			const ck = CHECKOUT_KEY.exec(url.pathname);
			if (!ck) return new Response("/checkout/<tree 40|64 hex>/<manifest|pN>\n", { status: 404 });
			// PUT stores a pack in R2 once (immutable: an existing key is never overwritten); GET goes through Workers Caching.
			if (req.method === "PUT") {
				if (ck[3] !== undefined) return new Response("PUT a whole pack, not a range\n", { status: 400 });
				if (!env.GOLDEN) return new Response("no GOLDEN bucket\n", { status: 500 });
				const b = new Uint8Array(await req.arrayBuffer());
				if (!b.length || b.length > CHECKOUT_MAX) return new Response(`body: 1..${CHECKOUT_MAX} B\n`, { status: 413 });
				const key = `checkout/${ck[1]}/${ck[2]}`;
				const had = await env.GOLDEN.head(key);
				if (!had) await env.GOLDEN.put(key, b);
				return Response.json({ key, bytes: b.length, stored: !had });
			}
			if (req.method !== "GET") return new Response("GET or PUT\n", { status: 405 });
			const api = checkoutOf(ctx);
			if (!api) return new Response("no CheckoutCache entrypoint\n", { status: 500 });
			const r = await api.fetch(`${url.origin}${url.pathname}`);
			const h = new Headers(r.headers);
			h.set("x-ck", (h.get("cf-cache-status") ?? "").toUpperCase() === "HIT" ? "HIT" : "MISS");
			return new Response(r.body, { status: r.status, headers: h });
		}
		// GET /deps/<key>: the DepCache tree (x-deps HIT/MISS says whether Workers Caching served it). Behind RUN_TOKEN.
		const dk = DEPS_KEY.exec(url.pathname);
		if (dk) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET only\n", { status: 405 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const api = depsOf(ctx);
			if (!api) return new Response("no DepCache entrypoint\n", { status: 500 });
			const r = await api.fetch(`${url.origin}${url.pathname}`);
			const h = new Headers(r.headers);
			h.set("x-deps", (h.get("cf-cache-status") ?? "").toUpperCase() === "HIT" ? "HIT" : "MISS");
			return new Response(req.method === "HEAD" ? null : r.body, { status: r.status, headers: h });
		}
		const memo = /^\/memo\/([0-9a-f]{64})$/.exec(url.pathname);
		if (memo) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (req.method !== "GET") return new Response("GET only\n", { status: 405 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const put = req.headers.get("x-memo-put");
			const api = (ctx as unknown as { exports: { JobMemo: { fetch(r: Request): Promise<Response> } } }).exports.JobMemo;
			const r = await api.fetch(new Request(`${url.origin}/memo/${memo[1]}`, { headers: put === null ? {} : { "x-memo-put": put } }));
			const h = new Headers(r.headers);
			h.set("x-memo", (h.get("cf-cache-status") ?? "").toUpperCase() === "HIT" ? "HIT" : "MISS");
			return new Response(r.body, { status: r.status, headers: h });
		}
		// POST /run/<vm> {"cmds": [...], "memoryMiB": 72, "swap": 1024}: scripted runs on a persistent disk. Off unless the RUN_TOKEN secret is set.
		const run = /^\/run\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
		if (run) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (req.method !== "POST") return new Response("POST only\n", { status: 405 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			let job: RunJob;
			try { job = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
			if (job.cmds !== undefined && !(Array.isArray(job.cmds) && job.cmds.every((c) => typeof c === "string"))) return new Response("cmds: string[]\n", { status: 400 });
			// inputB64: the first command's stdin (at most UPLOAD_MAX bytes), so a run can carry a file (a CI shard's knode)
			// in its own boot instead of a separate PUT /file boot, which another kernel in the same isolate can refuse.
			const input = runInput(job.inputB64);
			if (input === "bad") return new Response(`inputB64: base64 of 1..${UPLOAD_MAX} B\n`, { status: 400 });
			// busy: "fail" answers isolateBusy at once (the caller re-routes to another VM); "wait" (default) retries for 180 s.
			if (job.busy !== undefined && job.busy !== "fail" && job.busy !== "wait") return new Response("busy: fail|wait\n", { status: 400 });
			const busyFail = job.busy === "fail";
			const call = (): Promise<Record<string, unknown>> => runVm(ns, run[1]!, job, input, busyFail, (env as { KPROF_LOCAL?: string }).KPROF_LOCAL === "1");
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
			const stub = vmOf(ns, dm![1]) as unknown as { diskInfo(): Promise<object>; diskImport(n: string): Promise<object>; diskWipe(): Promise<object> };
			const r = !dm![2] ? await stub.diskInfo() : dm![2] === "wipe" ? await stub.diskWipe() : await stub.diskImport(dm![3]!);
			return Response.json(r);
		}
		// /job/<vm>[/<id>]: long jobs with save-and-resume across invocations (job.ts). Behind RUN_TOKEN.
		const jm = /^\/job\/([A-Za-z0-9_-]{1,64})(?:\/(j-[a-z0-9]+-[a-f0-9]{6}))?$/.exec(url.pathname);
		if (jm) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const stub = vmOf(ns, jm[1]);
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
		// CI server (src/ci-server/run.ts): POST /ci/runs {repo, sha, workflow?, jobs?, salt?, config?, maxVMs?} -> {runId};
		// GET /ci/runs/<id> (status), /ci/runs/<id>/events (SSE), /ci/runs/<id>/jobs/<job or task>/log. Behind RUN_TOKEN.
		const cr = CI_SERVER_PATH.exec(url.pathname);
		if (cr) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const runs = (ctx as unknown as { exports?: { CIRun?: DurableObjectNamespace<CIRun> } }).exports?.CIRun;
			if (!runs) return new Response("CIRun is not exported\n", { status: 501 });
			if (!cr[1]) {
				if (req.method !== "POST") return new Response("POST only\n", { status: 405 });
				let body: unknown;
				try { body = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
				const rr = parseRunRequest(body);
				if (typeof rr === "string") return new Response(rr + "\n", { status: 400 });
				const rnd = new Uint8Array(4); crypto.getRandomValues(rnd);
				const runId = `r-${Date.now().toString(36)}-${[...rnd].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
				const colo = (req as { cf?: { colo?: string } }).cf?.colo ?? null;
				return Response.json(await runs.get(runs.idFromName(runId)).start(runId, rr, colo), { status: 201 });
			}
			if (req.method !== "GET") return new Response("GET only\n", { status: 405 });
			const stub = runs.get(runs.idFromName(cr[1]));
			if (cr[2] === "events") return stub.fetch(req);
			if (cr[3] !== undefined) { const l = await stub.log(decodeURIComponent(cr[3])); return l === null ? new Response("no such run or job\n", { status: 404 }) : new Response(l, { headers: { "content-type": "text/plain; charset=utf-8" } }); }
			const st = await stub.status();
			return st === null ? new Response("no such run\n", { status: 404 }) : Response.json(st);
		}
		// /ci/...: CI runs over many VMs, served by the unkernel-ci Worker (src/ci.ts, ci-worker/). Behind RUN_TOKEN there.
		if (url.pathname.startsWith("/ci/")) {
			const ci = (env as { CI_WORKER?: Fetcher }).CI_WORKER;
			return ci ? ci.fetch(req) : new Response("not found\n", { status: 404 });
		}
		// /vm/<id>/web/exec: a command on the web kernel, its output streamed (VM.#webExec). Behind RUN_TOKEN.
		// /warm/<name> POST {vm}: make warm image <name> from vm's web kernel; /warm/<name>/clone POST {vm}: start vm from it (warm.ts).
		const wx = /^\/vm\/([A-Za-z0-9_-]{1,64})\/web\/exec$/.exec(url.pathname);
		const wm = /^\/warm\/([A-Za-z0-9_.-]{1,64})(\/clone|\/hot|\/range)?$/.exec(url.pathname);
		if (wx || wm) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			if (wx) { const h = new Headers(req.headers); h.set(UK.workerAt, String(Date.now())); return ns.get(ns.idFromName(`run-${wx[1]}`)).fetch(new Request(req, { headers: h })); }
			if (!wm) return new Response("not found\n", { status: 404 });
			if (req.method !== "POST") return new Response("POST only\n", { status: 405 });
			let b: { vm?: unknown; diskOnly?: unknown; dropCaches?: unknown; tamperKernelSha?: unknown; trace?: unknown; partDelayMs?: unknown; fill?: unknown; readThrough?: unknown; range?: unknown; which?: unknown; par?: unknown };
			try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
			if (typeof b.vm !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(b.vm)) return new Response("vm: [A-Za-z0-9_-]{1,64}\n", { status: 400 });
			const stub = ns.get(ns.idFromName(`run-${b.vm}`));
			const name = wm[1] ?? "", tamper = (env as { E2E_HOOKS?: string }).E2E_HOOKS === "1" && b.tamperKernelSha === true;
			const cloneOpts: WarmCloneOpts = { trace: b.trace === true, partDelayMs: (env as { E2E_HOOKS?: string }).E2E_HOOKS === "1" ? Math.min(5000, Math.max(0, Number(b.partDelayMs) || 0)) : 0, fill: b.fill !== false, readThrough: b.readThrough !== false, range: rangeOpts(b.range), diskOnly: b.diskOnly === undefined ? null : webMibOf(b.diskOnly) };
			const r: Record<string, unknown> = JSON.parse(JSON.stringify(wm[2] === "/clone" ? await stub.warmClone(name, cloneOpts) : wm[2] === "/hot" ? await stub.warmHot(name, b.vm) : wm[2] === "/range" ? await stub.rangeWarm(name, b.which === "hot" ? "hot" : "all", Number(b.par) || 64) : await stub.warmCreate(name, b.vm, { tamperKernelSha: tamper, dropCaches: b.dropCaches !== false })));
			return Response.json(r, { status: typeof r.failed === "string" ? (r.refused === true ? 409 : 500) : 200 });
		}
		// /vm/<id>/web[/<op>]: any web kernel's control plane (src/web-admin.ts, docs/fastapi/README.md).
		const wb = WEB_PATH.exec(url.pathname);
		const wbVm = wb && vmId(wb[1]!);
		if (wbVm) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const body: unknown = req.method === "GET" || req.method === "HEAD" ? undefined : await req.json().catch(() => undefined);
			const p = parseWebAdmin(wbVm, req.method, wb[2], body);
			if (!p.ok) return new Response(p.message, { status: p.status });
			const stub = vmOf(ns, wbVm);
			const a = p.value;
			switch (a.op) {
				case "stats": return Response.json(await stub.webStats());
				case "traces": return Response.json(await stub.webTraces());
				case "telemetry": return Response.json(await stub.webTelemetry(a.on));
				case "bench": return Response.json(await webBench(stub, wbVm, a.spec, String((req as { cf?: { colo?: string } }).cf?.colo ?? "?")));
				case "snapshot": return Response.json(await stub.redisSnapshot(a.hold));
				case "restore": return Response.json(await stub.redisRestore());
				case "stop": return Response.json(await stub.redisStop());
				case "destroy": return Response.json(await stub.diskWipe());
			}
		}
		// /vm/<id>/redis[/snapshot|/restore]: Redis-as-a-service control plane (status, RAM snapshot, restore).
		const rds = /^\/vm\/([A-Za-z0-9_-]{1,64})\/redis(?:\/(snapshot|restore|cmd|stop|load|crash|fsync|drop-snap|flood-crash|bench|hop-bench|wbench))?$/.exec(url.pathname);
		if (rds) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const stub = vmOf(ns, rds[1]);
			if (!rds[2] && req.method === "GET") return Response.json(await stub.redisStatus());
			if (rds[2] === "snapshot" && req.method === "POST") {
				let hold: "stop" | "continue" = "continue";
				try { const b = await req.json() as { hold?: string }; if (b.hold === "stop" || b.hold === "continue") hold = b.hold; } catch { /* empty body is continue */ }
				return Response.json(await stub.redisSnapshot(hold));
			}
			if (rds[2] === "restore" && req.method === "POST") return Response.json(await stub.redisRestore());
			if (rds[2] === "cmd" && req.method === "POST") {
				let b: { args?: unknown };
				try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
				if (!Array.isArray(b.args) || !b.args.length || !b.args.every((a) => typeof a === "string")) return new Response("args: non-empty string[]\n", { status: 400 });
				const reuse = (b as { reuse?: unknown }).reuse !== false;
				return Response.json(await stub.redisCmd(b.args as string[], 30_000, reuse));
			}
			if (rds[2] === "stop" && req.method === "POST") {
				let drop = false;
				try { const b = await req.json() as { dropSnapshot?: boolean }; drop = !!b.dropSnapshot; } catch { /* empty */ }
				if (drop) await stub.redisDropSnap();
				const stopped = await stub.redisStop() as Record<string, unknown>;
				return Response.json({ ...stopped, droppedSnapshot: drop });
			}
			if (rds[2] === "load" && req.method === "POST") {
				let b: { n?: unknown; prefix?: unknown };
				try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
				if (typeof b.n !== "number") return new Response("n: number\n", { status: 400 });
				return Response.json(await stub.redisLoad(b.n, typeof b.prefix === "string" ? b.prefix : "snap:"));
			}
			if (rds[2] === "crash" && req.method === "POST") return Response.json(await stub.redisCrash());
			if (rds[2] === "drop-snap" && req.method === "POST") return Response.json(await stub.redisDropSnap());
			if (rds[2] === "fsync" && req.method === "POST") {
				let b: { mode?: unknown };
				try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
				if (b.mode !== "always" && b.mode !== "everysec" && b.mode !== "no") return new Response("mode: always|everysec|no\n", { status: 400 });
				return Response.json(await stub.redisFsync(b.mode));
			}
			if ((rds[2] === "hop-bench" || rds[2] === "wbench") && req.method === "POST") {
				return Response.json(await redisWbench(env, stub, req));
			}
			if (rds[2] === "bench" && req.method === "POST") {
				let b: { n?: unknown; pipeline?: unknown; reuse?: unknown; cmd?: unknown } = {};
				try { b = await req.json(); } catch { /* defaults */ }
				return Response.json(await stub.redisBench({
					n: typeof b.n === "number" ? b.n : undefined,
					pipeline: typeof b.pipeline === "number" ? b.pipeline : undefined,
					reuse: typeof b.reuse === "boolean" ? b.reuse : undefined,
					cmd: typeof b.cmd === "string" ? b.cmd : undefined,
				}));
			}
			if (rds[2] === "flood-crash" && req.method === "POST") {
				let b: { n?: unknown; mode?: unknown; prefix?: unknown };
				try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
				if (typeof b.n !== "number") return new Response("n: number\n", { status: 400 });
				if (b.mode !== "always" && b.mode !== "everysec" && b.mode !== "no") return new Response("mode: always|everysec|no\n", { status: 400 });
				return Response.json(await stub.redisFloodAndCrash(b.n, b.mode, typeof b.prefix === "string" ? b.prefix : "crash:"));
			}
			return new Response("method not allowed\n", { status: 405 });
		}
		// /vm/<id>/http/<path>: inbound HTTP to the guest's port 80 on the run-<id> object (the disk of /run/<id>).
		// Authorization: Bearer <RUN_TOKEN>, or the read/write view key HMAC(RUN_TOKEN, "http:<id>") given once as ?v=,
		// which is answered with a redirect that sets it as an HttpOnly cookie (ukv) for this prefix and drops it from
		// the URL. Never ?t=. Neither the bearer nor the cookie reaches the guest (VM.#webFetch).
		// /vm/<id>/traces[/<traceId>]: public trace pages of a PUBLIC_HTTP VM (src/trace-page.ts); GET/HEAD, rate limited.
		const tm = /^\/vm\/([A-Za-z0-9_-]{1,64})\/traces(?:\/([0-9a-f]{32}))?\/?$/.exec(url.pathname);
		if (tm && publicPolicy(tm[1]!) && (req.method === "GET" || req.method === "HEAD")) {
			const ip = req.headers.get("cf-connecting-ip") ?? "local";
			if (env.PUBLIC_RL && !(await env.PUBLIC_RL.limit({ key: `${tm[1]}:${ip}` })).success) return new Response("rate limited\n", { status: 429, headers: { "retry-after": "10" } });
			const p = await vmOf(ns, tm[1]).webTracePage(tm[2] ?? null, `/vm/${tm[1]}/traces`, url.searchParams.get("live") === "1", tm[1]!);
			return new Response(req.method === "HEAD" ? null : p.html, { status: p.status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:" } });
		}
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
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`) && !(cookie && sameToken(cookie, key))) {
				// No credentials: only the public allowlist (PUBLIC_HTTP), else 401 as before.
				const path = publicPath(url.pathname.slice(`/vm/${hm[1]}/http`.length) || "/");
				const allowed = await publicHttp(req, env, hm[1]!, path);
				if (allowed instanceof Response) return allowed;
				const pub = allowed.req;
				// Public GET/HEAD of the cacheable paths go through PublicFastApi so Workers Caching can
				// collapse concurrent identical URLs. POSTs, the index, /redoc and anything we do not
				// collapse still go straight to the DO (traced).
				if ((req.method === "GET" || req.method === "HEAD") && allowed.route.cache !== "none") {
					const api = (ctx as unknown as { exports: { PublicFastApi: { fetch(r: Request, init?: RequestInit): Promise<Response> } } }).exports.PublicFastApi;
					const hPub = new Headers(pub.headers);
					const colo = String((req as { cf?: { colo?: string } }).cf?.colo ?? "");
					if (colo) hPub.set(UK.colo, colo);
					const r = await api.fetch(new Request(pub, { headers: hPub }));
					const h = new Headers(r.headers);
					const st = (h.get("cf-cache-status") ?? "").toUpperCase();
					if (st === "HIT") h.set("x-cache", "HIT");
					else if (st) h.set("x-cache", "MISS"); // MISS / EXPIRED / REVALIDATED: a fresh body
					else if (!h.has("x-cache")) h.set("x-cache", "MISS");
					return new Response(r.body, { status: r.status, headers: h });
				}
				const rate = Number((env as { PUBLIC_TRACE_SAMPLE?: string }).PUBLIC_TRACE_SAMPLE ?? "1");
				if (!(Math.random() < rate)) return vmOf(ns, hm[1]).fetch(pub);
				return tracedWeb(pub, vmOf(ns, hm[1]), ctx, { ping: false, publicBase: `${url.origin}/vm/${hm[1]}/traces`, report: (env as { TRACE_REPORT?: string }).TRACE_REPORT !== "0" });
			}
			if (!req.headers.has("traceparent")) return vmOf(ns, hm[1]).fetch(req);
			return tracedWeb(req, vmOf(ns, hm[1]), ctx);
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
			const r = await vmOf(ns, pr[1]).fetch(req);
			if (r.status !== 404) return r;
			return ns.get(ns.idFromName(pr[1]!)).fetch(req);
		}
		const kt = /^\/vm\/([A-Za-z0-9_-]{1,64})\/(kotel(?:-verify)?|guest-exec)$/.exec(url.pathname);
		if (kt && (env as { KOTEL_LOCAL?: string }).KOTEL_LOCAL === "1" && env.RUN_TOKEN && sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return vmOf(ns, kt[1]).fetch(req);
		const m = /^\/vm\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
		// "run-<vm>" is the object of /run/<vm>, /job/<vm> and the CI shards: not a generic terminal's.
		if (!m || m[1]!.startsWith("run-")) return new Response("not found\n", { status: 404 });
		// Terminal: ?t=<VM_TOKEN>, or HttpOnly session cookie ukt from a one-time /?code= link.
		const tTok = url.searchParams.get("t") ?? "";
		const byToken = !!env.VM_TOKEN && sameToken(tTok, env.VM_TOKEN);
		const sess = cookieVal(req.headers.get("cookie"), "ukt");
		const byCookie = !byToken && !!sess && await ns.get(ns.idFromName("term-auth")).termSessionOk(sess);
		if (!byToken && !byCookie) return new Response("unauthorized\n", { status: 401 });
		// /?vm=redis96 must attach to the Redis DO (run-redis96), not a fresh object.
		const redisId = env.REDIS_VM && /^[A-Za-z0-9_-]{1,64}$/.test(env.REDIS_VM) ? env.REDIS_VM : "redis96";
		const attachWeb = m[1] === redisId;
		const obj = attachWeb ? `run-${redisId}` : m[1]!;
		const fwd = new Headers(req.headers);
		if (attachWeb) fwd.set("X-Unkernel-Attach", "web");
		return ns.get(ns.idFromName(obj)).fetch(new Request(req, { headers: fwd }));
	},
	/**
	 * Inbound TCP (public beta). Local: triggers.connect on 127.0.0.1:16379.
	 * Spectrum delivers here in production. Bytes go to the DO via redisPump
	 * (one RPC with streamed Readable/Writable), then vm.connect(6379).
	 * Do not pass the inbound Socket over RPC — that reset connections in ~33 ms.
	 */
	async connect(socket: Socket, env: Env, ctx: ExecutionContext): Promise<void> {
		const ns = ((ctx as unknown as { exports?: { VM?: DurableObjectNamespace } }).exports?.VM ?? env.VM) as DurableObjectNamespace<VM> | undefined;
		if (!ns) throw new Error("no VM namespace");
		const info = await socket.opened.catch(() => ({ localAddress: "", remoteAddress: "" }) as SocketInfo);
		const addr = String((info as { localAddress?: string })?.localAddress ?? "");
		const listen = Number(/:(\d+)$/.exec(addr.replace(/\]$/, ""))?.[1] ?? 0) || undefined;
		const vmId = redisVmId(env, listen);
		const stub = vmOf(ns, vmId);
		const t0 = Date.now();
		try {
			console.log(`[tcp] worker redisPump begin vm=${vmId}`);
			await stub.redisPump(socket.readable, socket.writable);
			console.log(`[tcp] worker redisPump done vm=${vmId} ${Date.now() - t0}ms`);
		} finally {
			await Promise.allSettled([socket.close()]);
		}
	},
};
export default main;

/** A clone's range option (POST /warm/<name>/clone {range}): true for the defaults, {par, readahead} to tune, else null. Chunks are always verified. */
function rangeOpts(v: unknown): RangeOpts | null {
	if (v === true) return RANGE_DEFAULTS;
	if (typeof v !== "object" || v === null) return null;
	const o = v as { par?: unknown; readahead?: unknown };
	const n = (x: unknown, d: number, max: number) => (typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max ? x : d);
	return { par: Math.max(1, n(o.par, RANGE_DEFAULTS.par, 64)), readahead: n(o.readahead, RANGE_DEFAULTS.readahead, 64), verify: true };
}

/** A hot list's chunks at chunk size `kib` (a list recorded at a larger size covers each of its sub-chunks). */
function hotChunks(h: WarmHot, kib: number): number[] {
	const from = h.kib ?? 1024;
	if (from === kib) return h.chunks;
	if (from < kib) return [...new Set(h.chunks.map((c) => Math.floor((c * from) / kib)))];
	const k = from / kib;
	return h.chunks.flatMap((c) => Array.from({ length: k }, (_, i) => c * k + i));
}
