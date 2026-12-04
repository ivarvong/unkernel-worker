// SPDX-License-Identifier: MIT
// The data disk's blocks in the Durable Object's SQLite storage, so the
// guest's /data (and its root overlay's upper layer) is not in the isolate's
// memory and outlives the kernel. Seeded from the bundle's data disk template.
//
// Chunked rows (format "chunk", meta `fmt`): Durable Object SQLite bills $1.00 per
// million rows written whatever their size, and one 4 KiB guest block per row made a CI
// run write millions of them (a 70k-row golden import per shard, swap pages one row
// each). The disk is now stored in chunks of `chunk_kib` KiB (meta; CHUNK_KIB by
// default, 64, 128 or 256): table `chk`, one row per chunk, `d` the chunk's bytes with
// trailing all-zero blocks cut off (an empty blob: all zeros). CowDisk (js/core/block.ts)
// still caches and writes 4 KiB blocks; save() groups a flush's blocks by chunk and
// writes each chunk once, read-modify-write: the chunk's current content comes from this
// object's row, or the layers below it.
//
// Layers, top down, for a chunk c:
//   1. its `chk` row, if there is one (everything written since the disk became chunked);
//   2. legacy `blk` rows (4 KiB per row: a disk written by an older version; read only,
//      never written again, so an existing VM keeps its data without a conversion);
//   3. the lazy golden overlay (meta `lazy`): a CI shard does not import its golden disk.
//      Its untouched chunks are read on demand from the golden's chunk objects in R2
//      (golden.ts, `<export prefix>k<kib>/<c>`), through a small cache; only chunks the
//      guest writes get a row here, so resetting a shard is deleting its rows;
//      Read-through (table `gchk`): a golden chunk fetched once is kept in this object's own rows
//      (chunk c of the golden layout, exactly the golden's bytes), so it is never fetched twice, and
//      a warm clone can be given the chunks its first prompt reads before that prompt (fillGolden).
//      These rows are the golden, not writes: a pool reset keeps them (the disk is the golden either
//      way), a new golden or a cleared disk drops them (startLazy, open, clear). At most one row per
//      chunk of the golden's index.
//   4. zeros.
//
// Log-structured format (format "log"): instead of rewriting chunks in place, a flush's
// blocks are appended, whatever their locality, as packed segment rows of up to SEG_BLOCKS
// (1 MiB): table `seg`, `m` the segment's block list (u32 LE each; the high bit marks a block
// that became zeros and has no data), `d` the data of the others, in order. The newest segment
// with a block wins; the index (block -> segment, slot) is rebuilt from the `m` columns at
// open. Rows written ~ bytes flushed / 1 MiB (or one per flush, for small flushes), and there is
// no read-modify-write. Undo is a high-water mark (meta `undo_seg`): rolling back deletes the
// segments after it. Space held by overwritten blocks comes back by compactLog() (between
// runs and jobs, never while a journal is open), and on a shard by its reset.
//
// Undo journal (jobs, job.ts; /run/, index.ts): with `journal` on, the first change to a
// chunk since the journal was last cleared also stores the chunk's previous row in
// `chk_undo` (NULL: it had none, so the layers below show through again after a rollback),
// in the same transaction. A job clears the journal when a checkpoint is committed, so
// rollbackJournal() puts the disk back exactly as it was at the last checkpoint after a hop
// that died before its next one. Legacy `blk_undo` rows (from a hop of an older version)
// are still rolled back.
//
// Pool journal: a lazy shard needs none (the golden copy is in R2): resetPool() deletes
// its chunk rows and journal and puts the golden's generation back. A legacy pooled disk
// (meta `pool` + `blk_pool`, an older version's import) is still reset the old way, plus
// its chunk rows, which are all writes made since the golden was imported.
import type { OverlayStore, StoreIndex } from "../unkernel/js/core/block.ts";
import { memSource } from "./memacct.ts";
import { starve, yieldGate } from "../unkernel/js/core/wasi.ts";

/** Every storage sync of a disk save (performance.now() before and after, the store's counters after): src/otel.ts. */
export const syncHook: { fn: null | ((t0: number, t1: number, stats: { rows: number; bytes: number; saves: number }) => void) } = { fn: null };
import { ZSWAP_DEFAULT_PCT } from "./swap.ts";
import { ONLINE_DEPTH, type Pack, type Touch } from "./prefetch.ts";

export const BLOCK = 4096;
/** Default chunk size in KiB for a disk created (or re-prepared) by this version. */
export const CHUNK_KIB = 64;
export const CHUNK_KIBS = [64, 128, 256, 1024, 2048, 4096] as const;
/**
 * A disk layout: in-place chunks of N KiB ("c64" ... "c1024"), or the log with 1 MiB ("log") or 4 MiB
 * ("log4") segments; a log's golden reads use the 1 MiB chunk layout.
 */
export type Layout = "c64" | "c128" | "c256" | "c1024" | "c2048" | "c4096" | "log" | "log2" | "log4";
export const LAYOUTS: readonly Layout[] = ["c64", "c128", "c256", "c1024", "c2048", "c4096", "log", "log2", "log4"];
export const DEFAULT_LAYOUT: Layout = "log";
/** Blocks per log segment: 256 (1 MiB) or 1024 (4 MiB, "log4"; meta seg_blocks). */
export const SEG_BLOCKS = 256;
/** In-isolate cache of whole log segments (bytes; counts against the isolate next to guest RAM): 8 MiB = 8 full segments. */
export const SEG_CACHE_BYTES = 8 << 20;
/** Deferred durability (SqlStore.deferSync): most bytes committed but not yet synced before a save waits for a sync. */
export const UNSYNCED_MAX = 16 << 20;
export function segBlocks(l: Layout): number { return l === "log4" ? 1024 : l === "log2" ? 512 : 256; }
export function isLog(l: Layout): boolean { return l === "log" || l === "log2" || l === "log4"; }
/** Log index: segment * SLOTS + data slot (a segment has at most 1024 slots). */
const SLOTS = 2048;
const ZBIT = 0x80000000;
export function layoutKib(l: Layout): number { return isLog(l) ? 1024 : Number(l.slice(1)); }
/** The golden chunk layout a disk of this config reads: its chunk size in place; for the log, goldenKiB (default 1 MiB). */
export function goldenKibFor(c: { layout: Layout; goldenKiB?: number }): number {
	return isLog(c.layout) && c.goldenKiB && (CHUNK_KIBS as readonly number[]).includes(c.goldenKiB) ? c.goldenKiB : layoutKib(c.layout);
}
export function parseLayout(v: unknown): Layout | undefined { return LAYOUTS.includes(v as Layout) ? v as Layout : undefined; }
/** Most chunk bytes in one storage transaction (each followed by storage.sync()); also caps a save's buffers. */
const SAVE_BYTES = 2 << 20;
/**
 * Most legacy rows (4 KiB blocks) in one storage transaction: rollback of an older version's blk_undo, reset of
 * an older version's blk_pool. These are the only 4 KiB-row writes left; a chunk or log save is bounded by
 * DiskConfig.saveBytes instead, so main's per-store SAVE_CHUNK / chunkSize knob has no save path to tune here.
 */
const SAVE_CHUNK_DEFAULT = 1024;
/** This object's chunk rows recently read or written, kept decoded (a 4 KiB read must not read a 256 KiB row 64 times). */
const ROW_CACHE_BYTES = 4 << 20;
/** Golden chunks read from R2, per isolate (shared by the objects in it; a later job of the same shard finds them). */
const GOLDEN_CACHE_BYTES = 12 << 20;
/** Golden chunk fetches in flight at once. */
const GOLDEN_FETCH_PAR = 16;
/** Golden chunks fetched (and held in memory) at once by fillGolden. */
const FILL_PAR = 16;

/**
 * Keep workerd's clock and timers moving under a CPU-bound guest. workerd's clock (Date.now,
 * performance.now, and so every setTimeout) advances only while the isolate waits on real I/O; a
 * guest that computes and yields only to timers (setTimeout 0/1) froze it for minutes: the host's
 * 1 s timer never fired, a hop's CPU estimate (Date.now-based) read 24 s at the 300 s CPU limit
 * (exceededCpu, alarm wall 304-326 s), and storage confirmations starved ("storage operation
 * exceeded timeout"). Guest clock reads keep happening, so every `reads` of them (about 2 s of guest
 * CPU at 5000) with no host timer turn since the last pulse, write one small row and hold the
 * guest at its next yield until it is durable (wasi.ts yieldGate): a real storage round trip, after
 * which the clock is right again and due timers run. Returns the uninstall function.
 */
/**
 * The pulses of every kernel in this isolate. starve.onReads is one module global for the whole isolate, and Durable
 * Objects of one class share isolates: a guest of object B reads the clock, and a hook that touched object A's
 * storage from there threw "Cannot perform I/O on behalf of a different Durable Object" into B's kernel (seen in
 * e2e: "the kernel ended: ... Cannot perform I/O on behalf of a different Durable Object"). It used to be a chain
 * (each pulse called the one before it, and a stop put back a hook that could belong to a finished run). Now each
 * pulse is one entry in a set, run in its own try: one that is not this context's object fails there, harmlessly.
 */
const pulses = new Set<(reads: number, real: number) => void>();
/** Pulses that threw (another object's storage, from a different object's guest), for the replies' isolate info. */
export const pulseStats = { crossObject: 0 };
function runPulses(reads: number, real: number): void {
	for (const f of pulses) { try { f(reads, real); } catch { pulseStats.crossObject++; } }
}
export function ioPulse(storage: DurableObjectStorage, { reads = 5000, onPulse }: { reads?: number; onPulse?: (n: number) => void } = {}): () => void {
	let lastTurns = -1, n = 0, turnsOn = true;
	const turn = () => { if (!turnsOn) return; starve.turns++; setTimeout(turn, 100); };
	setTimeout(turn, 100);
	const f = (_reads: number, _real: number) => {
		if (starve.turns !== lastTurns) { lastTurns = starve.turns; return; }
		storage.sql.exec("CREATE TABLE IF NOT EXISTS pulse (k INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
		storage.sql.exec("INSERT OR REPLACE INTO pulse (k, n) VALUES (0, ?)", _reads);
		yieldGate.hold(storage.sync());
		n++;
		onPulse?.(n);
	};
	pulses.add(f);
	starve.readsEvery = reads;
	starve.onReads = runPulses;
	return () => { turnsOn = false; pulses.delete(f); if (!pulses.size) { starve.onReads = null; starve.readsEvery = 50000; } };
}

export function ensureDiskTables(sql: SqlStorage): void {
	sql.exec("CREATE TABLE IF NOT EXISTS blk (n INTEGER PRIMARY KEY, d BLOB NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS blk_undo (n INTEGER PRIMARY KEY, d BLOB)");
	sql.exec("CREATE TABLE IF NOT EXISTS blk_pool (n INTEGER PRIMARY KEY, d BLOB)");
	sql.exec("CREATE TABLE IF NOT EXISTS chk (c INTEGER PRIMARY KEY, d BLOB NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS chk_undo (c INTEGER PRIMARY KEY, d BLOB)");
	sql.exec("CREATE TABLE IF NOT EXISTS seg (s INTEGER PRIMARY KEY, m BLOB NOT NULL, d BLOB NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS gchk (c INTEGER PRIMARY KEY, d BLOB NOT NULL)");
}

function metaGet(sql: SqlStorage, k: string): string | undefined {
	return sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v as string | undefined;
}

// ---------------------------------------------------------------------------
// The lazy golden overlay.

/** A golden disk as a lazy shard sees it (meta `lazy`, JSON). */
export interface LazyGolden {
	/** goldenVersion() of the golden (`<name>@<export prefix>`): what diskPrepare compares. */
	version: string;
	name: string;
	/** The export's prefix in the bucket (`golden/<name>/<export>/`). */
	prefix: string;
	kib: number;
	identity: string;
	gen: string | null;
}

/** `<prefix>k<kib>/index.json`: the chunk layout of one golden export (golden.ts rechunkGolden). */
export interface ChunkIndex {
	kib: number;
	/** Chunks with any non-zero block, ascending (absent: all zeros). */
	chunks: number[];
	/** Non-zero 4 KiB blocks, and the logical digest of the disk (diskSha256). */
	blocks: number;
	sha256: string;
	bytes: number;
	at: string;
}

/**
 * Where a lazy shard reads golden chunks: read only. GOLDEN_RPC (a service binding to the CI
 * Worker's GoldenReader entrypoint, which holds the R2 binding) or, without it, this Worker's own
 * GOLDEN bucket (local dev).
 */
export interface GoldenSource {
	readonly kind: string;
	/** Chunks after a read to fetch into the isolate's cache without waiting (0: none). */
	readonly readahead: number;
	index(prefix: string, kib: number): Promise<ChunkIndex | null>;
	/** Chunk contents (trailing zeros may be cut off); every requested chunk must be in the index. */
	chunks(prefix: string, kib: number, cs: number[]): Promise<Array<Uint8Array>>;
	/** Block i of pack `root` (prefetch.ts Pack) as the chunks `cs` it holds, each checked against the index (range sources only). */
	pack?(prefix: string, root: string, log2: number, i: number, cs: number[]): Promise<Array<Uint8Array>>;
}

export function chunkKey(prefix: string, kib: number, c: number): string { return `${prefix}k${kib}/${c}`; }

/** Read golden chunks straight from a bucket (the GoldenReader's implementation too). */
export function r2GoldenSource(bucket: R2Bucket): GoldenSource {
	return {
		kind: "r2",
		readahead: 0,
		async index(prefix, kib) {
			const o = await bucket.get(`${prefix}k${kib}/index.json`);
			return o ? await o.json<ChunkIndex>() : null;
		},
		async chunks(prefix, kib, cs) {
			const out: Uint8Array[] = Array.from({ length: cs.length });
			let next = 0;
			const worker = async () => {
				for (;;) {
					const i = next++;
					if (i >= cs.length) return;
					const o = await bucket.get(chunkKey(prefix, kib, cs[i]!));
					if (!o) throw new Error(`golden chunk ${chunkKey(prefix, kib, cs[i]!)} is missing`);
					out[i] = new Uint8Array(await o.arrayBuffer());
				}
			};
			await Promise.all(Array.from({ length: Math.min(GOLDEN_FETCH_PAR, cs.length) }, worker));
			return out;
		},
	};
}

/** The GoldenReader RPC (ci-worker): same calls, over a service binding. */
export function rpcGoldenSource(svc: { goldenIndex(prefix: string, kib: number): Promise<ChunkIndex | null>; goldenChunks(prefix: string, kib: number, cs: number[]): Promise<ArrayBuffer[]> }): GoldenSource {
	return {
		kind: "rpc",
		readahead: 0,
		index: (prefix, kib) => svc.goldenIndex(prefix, kib),
		async chunks(prefix, kib, cs) {
			// One RPC per 32 chunks (at most 8 MiB per reply at 256 KiB), in parallel.
			const parts: Promise<ArrayBuffer[]>[] = [];
			for (let i = 0; i < cs.length; i += 32) parts.push(svc.goldenChunks(prefix, kib, cs.slice(i, i + 32)));
			return (await Promise.all(parts)).flat().map((b) => new Uint8Array(b));
		},
	};
}

/** Bytes-bounded LRU of chunk buffers. */
class ChunkLru {
	#m = new Map<string, Uint8Array>();
	bytes = 0;
	peak = 0;
	cap: number;
	constructor(cap: number) { this.cap = cap; }
	has(k: string): boolean { return this.#m.has(k); }
	get(k: string): Uint8Array | undefined {
		const v = this.#m.get(k);
		if (v === undefined) return undefined;
		this.#m.delete(k);
		this.#m.set(k, v);
		return v;
	}
	set(k: string, v: Uint8Array): void {
		this.delete(k);
		if (v.length > this.cap) return;
		this.#m.set(k, v);
		this.bytes += v.length;
		for (const [kk, vv] of this.#m) {
			if (this.bytes <= this.cap) break;
			this.#m.delete(kk);
			this.bytes -= vv.length;
		}
		if (this.bytes > this.peak) this.peak = this.bytes;
	}
	delete(k: string): void {
		const v = this.#m.get(k);
		if (v === undefined) return;
		this.#m.delete(k);
		this.bytes -= v.length;
	}
	clear(): void { this.#m.clear(); this.bytes = 0; }
}

/** Golden chunks of this isolate, keyed `<prefix>k<kib>/<c>`, and the fetches in flight. */
const goldenCache = new ChunkLru(GOLDEN_CACHE_BYTES);
memSource("golden", () => goldenCache.bytes);
/** SqlStores alive in this isolate: their row cache, segment cache and bytes in flight (memBytes) are counted (memacct.ts). */
const liveStores = new Set<WeakRef<SqlStore>>();
memSource("stores", () => { let n = 0; for (const r of liveStores) { const s = r.deref(); if (s) n += s.memBytes; else liveStores.delete(r); } return n; });
const goldenLoading = new Map<string, Promise<Uint8Array>>();
const goldenIndexes = new Map<string, Promise<ChunkIndex | null>>();
/** Per isolate: golden fetch counters (the /run/ reply and job hops report them). */
export const goldenStats = { fetches: 0, chunks: 0, bytes: 0, ms: 0, maxMs: 0, hits: 0, rpcs: 0 };
/** Bytes in this isolate's golden chunk cache now, and at most. */
export function goldenCacheBytes(): { bytes: number; peak: number; cap: number } { return { bytes: goldenCache.bytes, peak: goldenCache.peak, cap: goldenCache.cap }; }

async function goldenIndex(src: GoldenSource, prefix: string, kib: number): Promise<ChunkIndex> {
	const k = `${prefix}k${kib}`;
	let p = goldenIndexes.get(k);
	if (!p) {
		p = src.index(prefix, kib);
		goldenIndexes.set(k, p);
		p.then((v) => { if (!v) goldenIndexes.delete(k); }, () => goldenIndexes.delete(k));
	}
	const ix = await p;
	if (!ix) throw new Error(`golden ${prefix} has no ${kib} KiB chunk layout (golden.ts rechunkGolden)`);
	return ix;
}

/** One read that needed golden chunks, for a trace: first chunk, chunks needed, chunks fetched by this read, bytes fetched, ms waited. */
export type GoldenRead = { first: number; chunks: number; fetched: number; kib: number; bytes: number; ms: number; why: string; held: number };
/** Golden chunks `cs` (all in the index), from the isolate's cache or the source, deduplicating fetches in flight. */
function goldenChunks(src: GoldenSource, g: LazyGolden, cs: number[], mine?: { r2Chunks: number; r2Bytes: number }): Promise<Map<number, Uint8Array>> {
	const out = new Map<number, Uint8Array>(), waits: Promise<void>[] = [], want: number[] = [];
	for (const c of cs) {
		const k = chunkKey(g.prefix, g.kib, c);
		const v = goldenCache.get(k);
		if (v) { goldenStats.hits++; out.set(c, v); continue; }
		const p = goldenLoading.get(k);
		if (p) waits.push(p.then((b) => { out.set(c, b); }));
		else want.push(c);
	}
	if (want.length) {
		const t = Date.now();
		goldenStats.fetches++;
		goldenStats.chunks += want.length;
		const all = src.chunks(g.prefix, g.kib, want).then((bufs) => {
			const ms = Date.now() - t;
			goldenStats.ms += ms;
			if (ms > goldenStats.maxMs) goldenStats.maxMs = ms;
			for (const b of bufs) { goldenStats.bytes += b.length; if (mine) mine.r2Bytes += b.length; }
			if (mine) mine.r2Chunks += bufs.length;
			return bufs;
		});
		want.forEach((c, i) => {
			const k = chunkKey(g.prefix, g.kib, c);
			const one = all.then((bufs) => { const b = bufs[i]!; goldenCache.set(k, b); return b; });
			one.catch(() => {});
			goldenLoading.set(k, one);
			const clear = () => { if (goldenLoading.get(k) === one) goldenLoading.delete(k); };
			one.then(clear, clear);
			waits.push(one.then((b) => { out.set(c, b); }));
		});
	}
	return waits.length ? Promise.all(waits).then(() => out) : Promise.resolve(out);
}

/** Read-through rows (gchk) of golden chunks `cs`: those this object holds. */
function gchkRows(sql: SqlStorage, cs: number[]): Map<number, Uint8Array> {
	const out = new Map<number, Uint8Array>();
	for (let i = 0; i < cs.length; i += 32) {
		const part = cs.slice(i, i + 32);
		for (const r of sql.exec(`SELECT c, d FROM gchk WHERE c IN (${part.map(() => "?").join(",")})`, ...part)) out.set(r.c as number, new Uint8Array(r.d as ArrayBuffer));
	}
	return out;
}

/** Golden chunks this object holds in read-through rows (gchk), ascending. */
export function gchkList(sql: SqlStorage): number[] {
	ensureDiskTables(sql);
	return sql.exec("SELECT c FROM gchk ORDER BY c").toArray().map((r) => r.c as number);
}

/**
 * Copy golden chunks `cs` (those in the golden's index and not held yet) into this lazy disk's read-through rows,
 * FILL_PAR fetches at a time (at most FILL_PAR x chunk size in memory), each batch one transaction then sync.
 * A warm clone does this with its image's hot list, off the prompt path (index.ts #warmClone).
 */
export async function fillGolden(storage: DurableObjectStorage, src: GoldenSource, cs: number[]): Promise<{ chunks: number; bytes: number; held: number; ms: number }> {
	const sql = storage.sql, t0 = Date.now();
	ensureDiskTables(sql);
	const lazy = metaGet(sql, "lazy");
	if (!lazy) throw new Error("this disk does not read a golden disk");
	const g = JSON.parse(lazy) as LazyGolden;
	const ix = new Set((await goldenIndex(src, g.prefix, g.kib)).chunks);
	const have = new Set(gchkList(sql));
	const want = [...new Set(cs)].filter((c) => ix.has(c) && !have.has(c));
	let bytes = 0;
	for (let i = 0; i < want.length; i += FILL_PAR) {
		const part = want.slice(i, i + FILL_PAR);
		const bufs = await src.chunks(g.prefix, g.kib, part);
		storage.transactionSync(() => { bufs.forEach((d, k) => { sql.exec("INSERT OR IGNORE INTO gchk (c, d) VALUES (?, ?)", part[k], d); bytes += d.length; }); });
		await storage.sync();
	}
	return { chunks: want.length, bytes, held: have.size, ms: Date.now() - t0 };
}

// ---------------------------------------------------------------------------
// Pool, generation and journal helpers (index.ts, job.ts, golden.ts).

/** The golden disk this store is pooled on (meta `pool`), if any. */
export function poolOf(sql: SqlStorage): { golden: string; gen: string | null; resetting: boolean; lazy: LazyGolden | null } | undefined {
	ensureDiskTables(sql);
	const meta = new Map(sql.exec("SELECT k, v FROM meta WHERE k IN ('pool', 'pool_gen', 'pool_resetting', 'lazy')").toArray().map((r) => [r.k as string, r.v as string]));
	const golden = meta.get("pool");
	return golden ? { golden, gen: meta.get("pool_gen") ?? null, resetting: meta.has("pool_resetting"), lazy: meta.has("lazy") ? JSON.parse(meta.get("lazy")!) as LazyGolden : null } : undefined;
}

/** Start the (legacy) pool journal on a disk that is exactly golden `name` (generation `gen`) now. */
export function startPool(storage: DurableObjectStorage, name: string, gen: string | null): void {
	const sql = storage.sql;
	ensureDiskTables(sql);
	storage.transactionSync(() => {
		sql.exec("DELETE FROM blk_pool");
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('pool', ?)", name);
		if (gen === null) sql.exec("DELETE FROM meta WHERE k = 'pool_gen'");
		else sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('pool_gen', ?)", gen);
		sql.exec("DELETE FROM meta WHERE k = 'pool_resetting'");
	});
}

/** Stop the pool journal (the disk is about to be replaced). */
export function stopPool(storage: DurableObjectStorage): void {
	const sql = storage.sql;
	ensureDiskTables(sql);
	storage.transactionSync(() => sql.exec("DELETE FROM meta WHERE k IN ('pool', 'pool_gen', 'pool_resetting')"));
}

/** Rows that differ from the golden disk: legacy pool journal rows, or a lazy shard's chunk rows. */
export function poolRows(sql: SqlStorage): number {
	ensureDiskTables(sql);
	const lazy = metaGet(sql, "lazy") !== undefined;
	return Number(sql.exec(lazy ? "SELECT (SELECT count(*) FROM chk) + (SELECT count(*) FROM seg) AS n" : "SELECT count(*) AS n FROM blk_pool").one().n);
}

/** Does the legacy 4 KiB table hold anything? */
function hasLegacy(sql: SqlStorage): boolean {
	return sql.exec("SELECT n FROM blk LIMIT 1").toArray().length > 0;
}

/**
 * Empty the legacy tables. DROP TABLE, not DELETE: it removes the pages without visiting each row
 * (and cursor.rowsWritten reports 0 for it, against one row written per row deleted: a 70k-row
 * golden import cost 70k more rows to get rid of). Only for a disk being replaced.
 */
export function dropLegacy(sql: SqlStorage): number {
	let w = 0;
	for (const t of ["blk", "blk_undo", "blk_pool"]) w += sql.exec(`DROP TABLE IF EXISTS ${t}`).rowsWritten;
	ensureDiskTables(sql);
	return w;
}

/** Delete every row of a chunk table in batches (each its own transaction, then sync). */
async function deleteAllRows(storage: DurableObjectStorage, t: "chk" | "chk_undo" | "seg" | "gchk", after?: number): Promise<number> {
	const sql = storage.sql, k = t === "seg" ? "s" : "c", w = after === undefined ? "" : ` WHERE ${k} > ${Math.floor(after)}`;
	let n = 0;
	for (;;) {
		const c = sql.exec(`DELETE FROM ${t} WHERE ${k} IN (SELECT ${k} FROM ${t}${w} LIMIT 2048)`);
		if (!c.rowsWritten) break;
		n += c.rowsWritten;
		await storage.sync();
	}
	return n;
}

/**
 * Put the disk back to the golden disk it is pooled on, the generation back to the golden's, and
 * drop the job journal (it describes writes that are being undone). A lazy shard: delete its chunk
 * rows (rows written = chunks the jobs dirtied). A legacy pool: every block in blk_pool gets its
 * golden row back (or loses its row), and the chunk rows go. `pool_resetting` is set first and
 * cleared last, so a reset cut short is finished by the next call and a half-reset disk is never
 * mistaken for a clean one.
 */
export async function resetPool(storage: DurableObjectStorage): Promise<{ blocks: number; chunks: number; ms: number }> {
	const sql = storage.sql, t0 = Date.now();
	const pool = poolOf(sql);
	if (!pool) throw new Error("this disk is not pooled");
	sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('pool_resetting', '1')");
	let n = 0;
	if (!pool.lazy) {
		for (;;) {
			const rows = sql.exec("SELECT n, d FROM blk_pool LIMIT ?", SAVE_CHUNK_DEFAULT).toArray();
			if (!rows.length) break;
			storage.transactionSync(() => {
				for (const r of rows) {
					if (r.d === null) sql.exec("DELETE FROM blk WHERE n = ?", r.n);
					else sql.exec("INSERT OR REPLACE INTO blk (n, d) VALUES (?, ?)", r.n, r.d);
					sql.exec("DELETE FROM blk_pool WHERE n = ?", r.n);
				}
			});
			n += rows.length;
			await storage.sync();
		}
	}
	const chunks = await deleteAllRows(storage, "chk") + await deleteAllRows(storage, "seg");
	await deleteAllRows(storage, "chk_undo");
	storage.transactionSync(() => {
		sql.exec("DELETE FROM blk_undo");
		sql.exec("DELETE FROM meta WHERE k = 'undo_seg'");
		if (pool.gen === null) sql.exec("DELETE FROM meta WHERE k = 'gen'");
		else sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", pool.gen);
		sql.exec("DELETE FROM meta WHERE k = 'pool_resetting'");
	});
	await storage.sync();
	return { blocks: n, chunks, ms: Date.now() - t0 };
}

/**
 * Make this object's disk a lazy shard of golden `g`: no rows are copied. The old disk goes (legacy
 * tables dropped, chunk rows deleted), then, in one transaction, identity, generation, pool and
 * overlay are set. A prepare cut short leaves `importing:` as the identity, which the next open()
 * clears.
 */
export async function startLazy(storage: DurableObjectStorage, g: LazyGolden, layout: Layout): Promise<{ dropped: number; chunks: number }> {
	if (!isLog(layout) && layoutKib(layout) !== g.kib) throw new Error(`internal: layout ${layout} with a ${g.kib} KiB golden layout`);
	const sql = storage.sql;
	ensureDiskTables(sql);
	storage.transactionSync(() => {
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('identity', ?)", `importing:${g.name}`);
		sql.exec("DELETE FROM meta WHERE k IN ('gen', 'golden', 'pool', 'pool_gen', 'pool_resetting', 'lazy', 'runbase', 'undo_seg')");
	});
	const dropped = dropLegacy(sql);
	const chunks = await deleteAllRows(storage, "chk") + await deleteAllRows(storage, "seg");
	await deleteAllRows(storage, "chk_undo");
	// Read-through rows of the old golden (a different one, or none).
	await deleteAllRows(storage, "gchk");
	storage.transactionSync(() => {
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('fmt', ?)", isLog(layout) ? "log" : "chunk");
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('seg_blocks', ?)", String(segBlocks(layout)));
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('chunk_kib', ?)", String(g.kib));
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('lazy', ?)", JSON.stringify(g));
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('identity', ?)", g.identity);
		if (g.gen !== null) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", g.gen);
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('golden', ?)", g.name);
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('pool', ?)", g.version);
		if (g.gen === null) sql.exec("DELETE FROM meta WHERE k = 'pool_gen'");
		else sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('pool_gen', ?)", g.gen);
	});
	await storage.sync();
	return { dropped, chunks };
}

/** The write generation stored with the blocks (CowDisk.snapshotState). */
export function storedGen(sql: SqlStorage): number | undefined {
	ensureDiskTables(sql);
	const v = metaGet(sql, "gen");
	return v === undefined ? undefined : Number(v);
}

/** Rows in the undo journal (chunks, plus any legacy block rows). */
export function journalRows(sql: SqlStorage): number {
	ensureDiskTables(sql);
	const mark = metaGet(sql, "undo_seg");
	const segs = mark === undefined ? 0 : Number(sql.exec("SELECT count(*) AS n FROM seg WHERE s > ?", Number(mark)).one().n);
	return segs + Number(sql.exec("SELECT (SELECT count(*) FROM chk_undo) + (SELECT count(*) FROM blk_undo) AS n").one().n);
}

/** Drop the undo journal (a checkpoint or a finished run made the current disk the one to keep). */
export function clearJournal(sql: SqlStorage): void {
	sql.exec("DELETE FROM chk_undo");
	sql.exec("DELETE FROM blk_undo");
	// The log's journal is everything after its newest segment now (one row; none if unchanged).
	if (metaGet(sql, "fmt") === "log") {
		const top = String(sql.exec("SELECT COALESCE(max(s), 0) AS s FROM seg").one().s);
		if (metaGet(sql, "undo_seg") !== top) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('undo_seg', ?)", top);
	}
}

/**
 * Put every journaled chunk (and legacy block) back and the generation to `gen`, in parts (each
 * part applies and drops its rows in one transaction, so a reset part way leaves a journal that a
 * second call finishes).
 */
export async function rollbackJournal(storage: DurableObjectStorage, gen: number | undefined): Promise<number> {
	const sql = storage.sql;
	ensureDiskTables(sql);
	let n = 0;
	for (;;) {
		const rows = sql.exec("SELECT n, d FROM blk_undo LIMIT ?", SAVE_CHUNK_DEFAULT).toArray();
		if (!rows.length) break;
		storage.transactionSync(() => {
			for (const r of rows) {
				if (r.d === null) sql.exec("DELETE FROM blk WHERE n = ?", r.n);
				else sql.exec("INSERT OR REPLACE INTO blk (n, d) VALUES (?, ?)", r.n, r.d);
				sql.exec("DELETE FROM blk_undo WHERE n = ?", r.n);
			}
		});
		n += rows.length;
		await storage.sync();
	}
	for (;;) {
		// Rows of up to 1 MiB: 2 per transaction keeps one near SAVE_BYTES.
		const rows = sql.exec("SELECT c FROM chk_undo LIMIT 2").toArray().map((r) => r.c as number);
		if (!rows.length) break;
		storage.transactionSync(() => {
			for (const c of rows) {
				// Copied inside SQLite: the old chunk never passes through JS.
				sql.exec("DELETE FROM chk WHERE c = ?", c);
				sql.exec("INSERT INTO chk (c, d) SELECT c, d FROM chk_undo WHERE c = ? AND d IS NOT NULL", c);
				sql.exec("DELETE FROM chk_undo WHERE c = ?", c);
			}
		});
		n += rows.length;
		await storage.sync();
	}
	const mark = metaGet(sql, "undo_seg");
	if (mark !== undefined) n += await deleteAllRows(storage, "seg", Number(mark));
	if (gen === undefined) sql.exec("DELETE FROM meta WHERE k = 'gen'");
	else sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", String(gen));
	await storage.sync();
	return n;
}

/** Length of `buf` without its trailing all-zero 4 KiB blocks. */
function trimmedLength(buf: Uint8Array): number {
	const w = new Uint32Array(buf.buffer, buf.byteOffset, buf.length >> 2);
	let end = w.length;
	while (end > 0 && w[end - 1] === 0) end--;
	return Math.ceil((end * 4) / BLOCK) * BLOCK;
}

function isZero(b: Uint8Array): boolean {
	if ((b.byteOffset & 3) === 0 && (b.length & 3) === 0) {
		const w = new Uint32Array(b.buffer, b.byteOffset, b.length >> 2);
		for (let i = 0; i < w.length; i++) if (w[i]) return false;
		return true;
	}
	for (let i = 0; i < b.length; i++) if (b[i]) return false;
	return true;
}

/**
 * Every storage and memory knob of a VM's data disk, per VM and per job (/run/ `disk`, the job API's
 * `disk`, a CI run's `disk`); each result records the values it ran with. Defaults: DISK_DEFAULTS,
 * chosen by the sweeps (drops/chunks/sweeps). Guest-side ones (memory, swap, zswap) are applied by the
 * host (memoryMiB) or by a prelude command before the job (guestPrelude).
 */
export interface DiskConfig {
	/** Store layout: in place (c64 ... c1024: chunk KiB) or log (1 MiB or 4 MiB segments). Fixed when a disk is created or prepared. */
	layout: Layout;
	/** Data-disk bytes in JS memory before a write waits for a flush (index.ts gate). */
	dirtyBytes: number;
	/** Most chunk or segment bytes per storage transaction (then sync). */
	saveBytes: number;
	/** This object's row cache, and the isolate's golden chunk cache. */
	rowCacheBytes: number;
	goldenCacheBytes: number;
	/** Log compaction: run when this much is held by overwritten blocks (MiB); 0 = never. */
	compactMiB: number;
	/** A CI shard reads its golden lazily (true) or copies it into its own rows at prepare (false). */
	overlay: boolean;
	/** The log's golden read size (KiB: 64 ... 4096; 0 = 1024). In place it is always the chunk size. */
	goldenKiB: number;
	/** Golden chunks to fetch at open, from this shard's record of the chunks its last runs read (MiB; 0 = off). */
	prefetchMiB: number;
	/** Guest RAM (MiB; 48..128). */
	memoryMiB: number;
	/**
	 * A swapfile on /data (MiB), zswap in front of it (pool % of RAM, compressor). On by default (1 GiB, lz4,
	 * 20%): every workload is assumed to need more than guest RAM. 0 is a reference point only.
	 */
	swapMiB: number;
	zswap: boolean;
	zswapPct: number;
	zswapComp: "lz4" | "lzo" | "deflate" | "zstd" | "lz4hc" | "842";
	/** The data disk's size: the kernel bundle's template (4 GiB); other sizes need another template. */
	diskGiB: number;
}

export const DISK_DEFAULTS: DiskConfig = {
	layout: DEFAULT_LAYOUT, dirtyBytes: 4 << 20, saveBytes: 2 << 20, rowCacheBytes: 4 << 20, goldenCacheBytes: 12 << 20, compactMiB: 64,
	overlay: true, goldenKiB: 0, prefetchMiB: 0, memoryMiB: 96, swapMiB: 1024, zswap: true, zswapPct: ZSWAP_DEFAULT_PCT, zswapComp: "lz4", diskGiB: 4,
};

/** A config from defaults, then `base` (the VM Worker's env DISK_CONFIG), then `over` (the request), clamped. */
export function diskConfig(over?: unknown, base?: Partial<DiskConfig>): DiskConfig {
	const o = { ...DISK_DEFAULTS, ...base, ...(over && typeof over === "object" ? over as Partial<DiskConfig> : {}) };
	const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : d);
	const D = DISK_DEFAULTS;
	return {
		layout: parseLayout(o.layout) ?? D.layout,
		dirtyBytes: num(o.dirtyBytes, 256 << 10, 64 << 20, D.dirtyBytes),
		saveBytes: num(o.saveBytes, 64 << 10, 8 << 20, D.saveBytes),
		rowCacheBytes: num(o.rowCacheBytes, 0, 64 << 20, D.rowCacheBytes),
		goldenCacheBytes: num(o.goldenCacheBytes, 0, 64 << 20, D.goldenCacheBytes),
		compactMiB: num(o.compactMiB, 0, 1 << 20, D.compactMiB),
		overlay: typeof o.overlay === "boolean" ? o.overlay : D.overlay,
		goldenKiB: (CHUNK_KIBS as readonly number[]).includes(o.goldenKiB as number) ? o.goldenKiB : 0,
		prefetchMiB: num(o.prefetchMiB, 0, 64, D.prefetchMiB),
		memoryMiB: num(o.memoryMiB, 48, 128, D.memoryMiB),
		swapMiB: num(o.swapMiB, 0, 3 << 10, D.swapMiB),
		zswap: typeof o.zswap === "boolean" ? o.zswap : D.zswap,
		zswapPct: num(o.zswapPct, 1, 50, D.zswapPct),
		zswapComp: (["lz4", "lzo", "deflate", "zstd", "lz4hc", "842"] as const).includes(o.zswapComp as never) ? o.zswapComp : D.zswapComp,
		diskGiB: 4,
	};
}

/**
 * The guest commands for a config's zswap knobs (enabled, pool %, compressor), run after swap.ts has made and
 * turned on the swapfile (DiskConfig.swapMiB is swap.ts's size). Idempotent.
 */
export function guestPrelude(c: DiskConfig): string {
	return `sudo sh -c 'z=/sys/module/zswap/parameters; [ -d $z ] && { echo ${c.zswapComp} > $z/compressor 2>/dev/null; echo ${c.zswapPct} > $z/max_pool_percent; echo ${c.zswap ? 1 : 0} > $z/enabled; }; true'; `;
}

export interface SqlStoreOptions {
	/** Knobs (DiskConfig) this store uses. */
	saveBytes?: number;
	rowCacheBytes?: number;
	goldenCacheBytes?: number;
	prefetchMiB?: number;
	/** Keep golden chunks fetched from R2 in this object's rows (gchk); default true. */
	readThrough?: boolean;
	journal?: boolean;
	/** Layout for a disk this open creates (or a legacy disk it upgrades); an existing disk keeps its own (meta fmt, chunk_kib). */
	layout?: Layout;
	/** Where a lazy shard reads its golden (required to open one). */
	golden?: GoldenSource | null;
}

/** Log index entry: segment * SLOTS + data slot, or -1 - segment for a block that became zeros there. */
type LogRef = number;

export class SqlStore implements OverlayStore {
	readonly name = "do-sqlite:kwdata";
	#storage: DurableObjectStorage;
	#seed: () => Map<number, Uint8Array>;
	#journal: boolean;
	#src: GoldenSource | null;
	#want: Layout;
	#log = false;
	/** Chunk size of this disk (the golden's chunk size for the log), in bytes and in blocks. */
	#cb = CHUNK_KIB * 1024;
	#bpc = (CHUNK_KIB * 1024) / BLOCK;
	#legacy = false;
	#lazy: LazyGolden | null = null;
	#gchunks: Set<number> = new Set();
	#rows = new ChunkLru(ROW_CACHE_BYTES);
	#saveBytes = SAVE_BYTES;
	/** Golden chunks read in this session, in first-read order (the next open's prefetch list), and the ones prefetched. */
	#hot = new Set<number>();
	/** Called after each read that needed golden chunks (a traced request sets it; trace.ts). */
	onGoldenRead: ((r: GoldenRead) => void) | null = null;
	#prefetched = new Set<number>();
	/** Golden chunks this object holds in read-through rows (loaded at open; read-through adds to it). */
	#held = new Set<number>();
	prefetch = { chunks: 0, ms: 0 };
	/** The phase being recorded (prefetch.ts): first golden reads since t0. */
	recording: { t0: number; seen: Set<number>; touches: Touch[] } | null = null;
	/** Predictive prefetch counters: chunks issued / landed in rows, pack blocks, guest reads that waited on a
	 * prefetch in flight (waits) or started their own fetch (stalls) and their ms, rows written by prefetch. */
	pf = { issued: 0, fetched: 0, packBlocks: 0, waits: 0, stalls: 0, stallMs: 0, rows: 0, online: 0 };
	#pfQueue: number[] = [];
	#pfActive = 0;
	pfPar = 16;
	/** Readahead chunks while a profiled phase runs (prefetch.ts PfOpts.ra); -1: the source's own. */
	raOverride = -1;
	/** Chunks prefetch put in rows, and every golden chunk the guest read this session (waste = first minus second). */
	#pfDone = new Set<number>();
	#touched = new Set<number>();
	/** Online predictor (prefetch.ts successors); null: off. */
	successors: Map<number, number> | null = null;
	startRecording(): void { this.recording = { t0: Date.now(), seen: new Set(), touches: [] }; }
	takeRecording(): Touch[] { const r = this.recording; this.recording = null; return r ? r.touches : []; }
	/** Prefetched chunks the guest has not read (so far), and the golden chunks it read. */
	pfWaste(): { unused: number; used: number; touched: number[] } {
		let unused = 0;
		for (const c of this.#pfDone) if (!this.#touched.has(c)) unused++;
		return { unused, used: this.#pfDone.size - unused, touched: [...this.#touched] };
	}
	/** Queue golden chunks for prefetch into the read-through rows, at most pfPar fetches in flight (front: next). */
	prefetchChunks(cs: number[], front = false): void {
		if (!this.#lazy || !this.#src || !this.#readThrough) return;
		if (front) this.#pfQueue.unshift(...cs); else this.#pfQueue.push(...cs);
		this.#pump();
	}
	#pump(): void {
		const lazy = this.#lazy, src = this.#src;
		if (!lazy || !src) return;
		while (this.#pfActive < this.pfPar && this.#pfQueue.length) {
			const c = this.#pfQueue.shift()!, k = chunkKey(lazy.prefix, lazy.kib, c);
			if (!this.#gchunks.has(c) || this.#held.has(c) || goldenCache.has(k) || goldenLoading.has(k)) continue;
			this.#pfActive++; this.pf.issued++;
			const p = src.chunks(lazy.prefix, lazy.kib, [c]).then((b) => b[0]!);
			goldenLoading.set(k, p);
			p.then((d) => { this.#keep(c, d); }, () => {}).finally(() => { if (goldenLoading.get(k) === p) goldenLoading.delete(k); this.#pfActive--; this.#pump(); });
		}
	}
	/** A prefetched chunk into this object's read-through rows (once). */
	#keep(c: number, d: Uint8Array): void {
		this.pf.fetched++;
		if (this.#held.has(c)) return;
		this.#held.add(c); this.#pfDone.add(c);
		this.pf.rows += this.#storage.sql.exec("INSERT OR IGNORE INTO gchk (c, d) VALUES (?, ?)", c, d).rowsWritten;
	}
	/** Prefetch a pack (prefetch.ts Pack): its 1 MiB blocks, pfPar in flight, each block's chunks into the rows. */
	async prefetchPack(p: Pack): Promise<void> {
		const lazy = this.#lazy, src = this.#src;
		if (!lazy || !src?.pack || !this.#readThrough) return;
		const per = (1 << p.log2) / (lazy.kib * 1024), nb = Math.ceil(p.chunks.length / per);
		let next = 0;
		const worker = async (): Promise<void> => {
			for (let i = next++; i < nb; i = next++) {
				const cs = p.chunks.slice(i * per, (i + 1) * per);
				if (cs.every((c) => this.#held.has(c))) continue;
				const all = src.pack!(lazy.prefix, p.root, p.log2, i, cs);
				this.pf.packBlocks++;
				cs.forEach((c, j) => {
					const k = chunkKey(lazy.prefix, lazy.kib, c);
					if (this.#held.has(c) || goldenCache.has(k) || goldenLoading.has(k)) return;
					const one = all.then((b) => b[j]!);
					one.catch(() => {});
					goldenLoading.set(k, one);
					one.finally(() => { if (goldenLoading.get(k) === one) goldenLoading.delete(k); }).catch(() => {});
				});
				const bufs = await all.catch(() => null);
				if (bufs) { this.pf.issued += cs.length; cs.forEach((c, j) => this.#keep(c, bufs[j]!)); }
			}
		};
		await Promise.all(Array.from({ length: Math.min(this.pfPar, nb) }, worker));
	}
	#syncs: number[] = [];
	/** Sync latency percentiles (ms) of this store's saves so far. */
	syncPct(): { n: number; p50: number; p99: number; max: number } {
		const a = [...this.#syncs].sort((x, y) => x - y), q = (f: number) => a.length ? a[Math.min(a.length - 1, Math.floor(f * a.length))]! : 0;
		return { n: a.length, p50: q(0.5), p99: q(0.99), max: a.at(-1) ?? 0 };
	}
	#prefetchMiB = 0;
	#readThrough = true;
	/** The log: block -> where its newest copy is; live data slots per segment; the next segment number. */
	#ix = new Map<number, LogRef>();
	#live = new Map<number, number>();
	#nextSeg = 1;
	#segBlocks = SEG_BLOCKS;
	/** Chunk or segment buffers held by the save in flight (the dirty gate in index.ts counts them). */
	inflightBytes = 0;
	constructor(storage: DurableObjectStorage, seed: () => Map<number, Uint8Array>, { journal = false, layout = DEFAULT_LAYOUT, golden = null, saveBytes, rowCacheBytes, goldenCacheBytes, prefetchMiB, readThrough }: SqlStoreOptions = {}) {
		liveStores.add(new WeakRef(this));
		if (readThrough !== undefined) this.#readThrough = readThrough;
		if (saveBytes !== undefined) this.#saveBytes = saveBytes;
		if (rowCacheBytes !== undefined) this.#rows.cap = rowCacheBytes;
		if (goldenCacheBytes !== undefined) goldenCache.cap = goldenCacheBytes;
		if (prefetchMiB !== undefined) this.#prefetchMiB = prefetchMiB;
		this.#storage = storage;
		this.#seed = seed;
		this.#journal = journal;
		this.#src = golden;
		this.#want = layout;
	}
	get chunkKiB(): number { return this.#cb / 1024; }
	get layout(): Layout { return this.#log ? (this.#segBlocks === 1024 ? "log4" : this.#segBlocks === 512 ? "log2" : "log") : `c${this.chunkKiB}` as Layout; }
	get lazy(): LazyGolden | null { return this.#lazy; }
	/** Bytes of disk data this store holds in memory (its row cache and the save in flight); the isolate's golden cache is apart. */
	get memBytes(): number { return this.#rows.bytes + this.#segCacheBytes + this.inflightBytes; }
	/** Reads and writes so far, for the /run/ reply. */
	stats = { saves: 0, chunks: 0, rows: 0, blocks: 0, maxSaveRows: 0, syncMs: 0, maxSyncMs: 0, journaled: 0, rmwRows: 0, rmwLegacy: 0, rmwGolden: 0, reads: 0, rowReads: 0, legacyReads: 0, goldenReads: 0, zeroReads: 0, cacheHits: 0, peakBytes: 0, segs: 0, logEntries: 0, r2Chunks: 0, r2Bytes: 0, bytes: 0, gchkReads: 0, gchkRows: 0, raChunks: 0, segHits: 0, segLoads: 0, readMsTotal: 0, syncReads: 0, syncReadMs: 0, deferred: 0, capSyncs: 0, flushSyncs: 0 };
	/** Test only (/run/ failSaveAt): save number `failAt` throws the platform's reset error before writing anything. */
	failAt = 0;
	/** Does the guest wait at its next yield for each save's sync (default)? false = EXPERIMENT ONLY (meta 'nogate'): the
	 * guest runs on while the commit is in flight, so a DO reset can lose writes the guest believes durable. */
	gateGuest = true;
	/** Test only (E2E_SAVE_DELAY_MS with E2E_HOOKS): extra latency after each chunk's commit, as prod's storage has. */
	delayMs = 0;

	async open(identity: string, opts?: { onMismatch?: "clear" | "refuse" }): Promise<StoreIndex> {
		const sql = this.#storage.sql;
		ensureDiskTables(sql);
		const pool = poolOf(sql);
		// A disk whose reset was cut short is neither golden nor a job's: finish the reset first.
		if (pool?.resetting) await resetPool(this.#storage);
		const meta = new Map(sql.exec("SELECT k, v FROM meta").toArray().map((r) => [r.k as string, r.v as string]));
		// "refuse" (a restore): never wipe a disk whose identity is not the expected one.
		if (opts?.onMismatch === "refuse" && meta.has("identity") && meta.get("identity") !== identity)
			return { keys: new Set(), initialized: true, mismatch: meta.get("identity") };
		let cleared: string | undefined;
		if (meta.get("identity") !== identity) {
			cleared = meta.get("identity");
			this.#setLayout(this.#want);
			sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('identity', ?)", `clearing:${identity}`);
			dropLegacy(sql);
			for (const t of ["chk", "chk_undo", "seg", "gchk"] as const) await deleteAllRows(this.#storage, t);
			sql.exec("DELETE FROM meta WHERE k IN ('pool', 'pool_gen', 'pool_resetting', 'lazy', 'gen', 'golden', 'undo_seg', 'runbase')");
			this.#writeMeta();
			meta.delete("gen");
			meta.delete("lazy");
			this.#ix.clear(); this.#live.clear(); this.#nextSeg = 1; this.#segDrop();
			// The template's blocks, as any other first write (and in the same format), outside any journal.
			const journal = this.#journal;
			this.#journal = false;
			try { await this.save([...this.#seed()].filter(([, d]) => d.length && !isZero(d)), []); } finally { this.#journal = journal; }
			this.stats = { ...this.stats, saves: 0, chunks: 0, rows: 0, blocks: 0, segs: 0, logEntries: 0, bytes: 0 };
			sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('identity', ?)", identity);
		} else if (!meta.has("fmt")) {
			// A disk of an older version (4 KiB rows): it stays as it is, read through the legacy
			// layer; new writes go to this version's layout.
			this.#setLayout(this.#want);
			this.#writeMeta();
		} else {
			this.#setLayout(meta.get("fmt") === "log" ? (meta.get("seg_blocks") === "1024" ? "log4" : meta.get("seg_blocks") === "512" ? "log2" : "log") : `c${meta.get("chunk_kib")}` as Layout);
		}
		this.#legacy = hasLegacy(sql);
		this.#lazy = meta.has("lazy") ? JSON.parse(meta.get("lazy")!) as LazyGolden : null;
		const keys = new Set<number>();
		const addChunk = (c: number) => { for (let i = 0, b = c * this.#bpc; i < this.#bpc; i++, b++) keys.add(b); };
		if (this.#lazy) {
			if (this.#legacy) throw new Error("internal: a lazy disk with legacy rows");
			if (!this.#src) throw new Error("this disk reads a golden disk, and no golden source is bound (GOLDEN_RPC or GOLDEN)");
			// The log reads its golden at the golden layout's granularity (DiskConfig.goldenKiB); in place, it is the chunk size.
			if (this.#log) { this.#cb = this.#lazy.kib * 1024; this.#bpc = this.#cb / BLOCK; }
			else if (this.#lazy.kib !== this.chunkKiB) throw new Error(`internal: golden layout ${this.#lazy.kib} KiB on a ${this.chunkKiB} KiB disk`);
			const ix = await goldenIndex(this.#src, this.#lazy.prefix, this.#lazy.kib);
			this.#gchunks = new Set(ix.chunks);
			this.#held = new Set(gchkList(sql));
			for (const c of ix.chunks) addChunk(c);
			// Prefetch: the chunks this shard's last session read first, up to prefetchMiB, into the isolate's cache.
			const hot = meta.get("hot");
			if (this.#prefetchMiB > 0 && hot) {
				const want = (JSON.parse(hot) as number[]).filter((c) => this.#gchunks.has(c)).slice(0, Math.floor((this.#prefetchMiB * 1024) / this.#lazy.kib));
				for (const c of want) this.#prefetched.add(c);
				const t = Date.now(), lazy = this.#lazy;
				void goldenChunks(this.#src, lazy, want).then(() => { this.prefetch = { chunks: want.length, ms: Date.now() - t }; }, () => {});
			}
		}
		if (this.#log) {
			this.#loadLog();
			for (const b of this.#ix.keys()) keys.add(b);
			// The journal starts at what is there now when there is none yet (a new or upgraded disk), or
			// when this open keeps none (nothing it writes will be rolled back).
			const mark = metaGet(sql, "undo_seg"), top = String(this.#nextSeg - 1);
			if ((mark === undefined || !this.#journal) && mark !== top) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('undo_seg', ?)", top);
		} else for (const r of sql.exec("SELECT c FROM chk")) addChunk(r.c as number);
		if (this.#legacy) for (const r of sql.exec("SELECT n FROM blk")) keys.add(r.n as number);
		return { keys, initialized: true, cleared, gen: meta.has("gen") ? Number(meta.get("gen")) : undefined };
	}

	#setLayout(l: Layout): void {
		if (!LAYOUTS.includes(l)) throw new Error(`layout ${l}: not one of ${LAYOUTS.join(", ")}`);
		this.#log = isLog(l);
		this.#segBlocks = segBlocks(l);
		this.#cb = layoutKib(l) * 1024;
		this.#bpc = this.#cb / BLOCK;
	}

	#writeMeta(): void {
		const sql = this.#storage.sql;
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('fmt', ?)", this.#log ? "log" : "chunk");
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('seg_blocks', ?)", String(this.#segBlocks));
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('chunk_kib', ?)", String(this.chunkKiB));
	}

	/** Rebuild the log index from the segments' block lists, oldest first. */
	#loadLog(): void {
		this.#ix.clear(); this.#live.clear();
		let top = 0;
		for (const r of this.#storage.sql.exec("SELECT s, m FROM seg ORDER BY s")) {
			const s = r.s as number, m = new Uint32Array((r.m as ArrayBuffer).slice(0));
			top = s;
			let slot = 0;
			for (const e of m) {
				const zero = (e & ZBIT) !== 0, b = e & ~ZBIT;
				this.#unref(b);
				if (zero) this.#ix.set(b, -1 - s);
				else { this.#ix.set(b, s * SLOTS + slot++); this.#live.set(s, (this.#live.get(s) ?? 0) + 1); }
			}
		}
		this.#nextSeg = top + 1;
	}

	/** Block b's old copy (if any) is no longer live. */
	#unref(b: number): void {
		const old = this.#ix.get(b);
		if (old === undefined || old < 0) return;
		const s = Math.floor(old / SLOTS), n = (this.#live.get(s) ?? 1) - 1;
		if (n > 0) this.#live.set(s, n); else this.#live.delete(s);
	}

	/** Blocks (or deletions, null) grouped by chunk: chunk -> [index in chunk, data]. Ascending. */
	#group(items: Array<[number, Uint8Array | null]>): Map<number, Array<[number, Uint8Array | null]>> {
		const m = new Map<number, Array<[number, Uint8Array | null]>>();
		for (const [n, d] of items) {
			const c = Math.floor(n / this.#bpc);
			let a = m.get(c);
			if (!a) m.set(c, a = []);
			a.push([n - c * this.#bpc, d]);
		}
		return new Map([...m].sort((a, b) => a[0] - b[0]));
	}

	/**
	 * The content of chunks `cs` below this object's chunk rows or log (possibly shorter than a
	 * chunk: the rest is zeros): the legacy rows, the golden, or zeros. Buffers are shared: read only.
	 */
	/** Readahead (sources with readahead > 0): the golden chunks after the last one fetched, into the isolate's cache, not awaited. */
	#readahead(lazy: LazyGolden, fetched: number[]): void {
		const n = this.raOverride >= 0 ? this.raOverride : this.#src?.readahead ?? 0;
		if (!n || !fetched.length) return;
		const want: number[] = [];
		for (let c = Math.max(...fetched) + 1, k = 0; k < n * 4 && want.length < n; c++, k++) {
			if (!this.#gchunks.has(c) || this.#held.has(c)) continue;
			const key = chunkKey(lazy.prefix, lazy.kib, c);
			if (!goldenCache.has(key) && !goldenLoading.has(key)) want.push(c);
		}
		if (!want.length) return;
		const own = { r2Chunks: 0, r2Bytes: 0 };
		void goldenChunks(this.#src!, lazy, want, own).then(() => { this.stats.raChunks += own.r2Chunks; }, () => {});
	}

	async #lower(cs: number[], why: "read" | "rmw", out: Map<number, Uint8Array>): Promise<void> {
		const sql = this.#storage.sql, fromGolden: number[] = [];
		for (const c of cs) {
			if (this.#legacy) {
				const b0 = c * this.#bpc;
				const rs = sql.exec("SELECT n, d FROM blk WHERE n >= ? AND n < ?", b0, b0 + this.#bpc).toArray();
				if (rs.length) {
					const buf = new Uint8Array(this.#cb);
					for (const r of rs) { const d = new Uint8Array(r.d as ArrayBuffer); if (d.length) buf.set(d.subarray(0, BLOCK), ((r.n as number) - b0) * BLOCK); }
					out.set(c, buf);
					if (!this.#log) this.#rows.set(String(c), buf);
					if (why === "rmw") this.stats.rmwLegacy++; else this.stats.legacyReads++;
					continue;
				}
			}
			if (this.#lazy && this.#gchunks.has(c)) { fromGolden.push(c); continue; }
			out.set(c, new Uint8Array(0));
			this.stats.zeroReads++;
		}
		if (fromGolden.length) {
			for (const c of fromGolden) if (!this.#prefetched.has(c)) this.#hot.add(c);
			const t = Date.now(), lazy = this.#lazy!;
			// The isolate's cache first (no copy), then this object's read-through rows, then R2.
			const remote: number[] = [], local: number[] = [];
			for (const c of fromGolden) (goldenCache.has(chunkKey(lazy.prefix, lazy.kib, c)) ? remote : local).push(c);
			// Record (prefetch.ts): how the guest gets each chunk on its first read this phase.
			const how = (c: number): Touch["how"] => {
				const k = chunkKey(lazy.prefix, lazy.kib, c);
				return this.#held.has(c) || goldenCache.has(k) ? "local" : goldenLoading.has(k) ? "wait" : "fetch";
			};
			const hows = fromGolden.map(how), rec = this.recording;
			fromGolden.forEach((c, i) => {
				this.#touched.add(c);
				if (rec && !rec.seen.has(c) && rec.touches.length < 4 * 4096) { rec.seen.add(c); rec.touches.push({ c, t: Date.now() - rec.t0, how: hows[i]! }); }
			});
			const stalled = hows.some((h) => h !== "local");
			for (const h of hows) { if (h === "wait") this.pf.waits++; if (h === "fetch") this.pf.stalls++; }
			// Online predictor: on a stall at c, the chunks that followed c in this image's profiles.
			if (this.successors) {
				const chain: number[] = [];
				for (const [i, c0] of fromGolden.entries()) {
					if (hows[i] !== "fetch") continue;
					for (let c = this.successors.get(c0), d = 0; c !== undefined && d < ONLINE_DEPTH; c = this.successors.get(c), d++) if (!this.#held.has(c)) chain.push(c);
				}
				if (chain.length) { this.pf.online += chain.length; this.prefetchChunks(chain, true); }
			}
			const held = local.length ? gchkRows(sql, local) : new Map<number, Uint8Array>();
			for (const c of local) {
				const v = held.get(c);
				if (v) { out.set(c, v); goldenCache.set(chunkKey(lazy.prefix, lazy.kib, c), v); this.stats.gchkReads++; } else remote.push(c);
			}
			// This read's own fetches (not the store-wide counter's delta: reads overlap, and a delta also counted
			// the chunks other reads fetched meanwhile, which overstated fetches several times in the earlier traces).
			const own = { r2Chunks: 0, r2Bytes: 0 };
			const pending = remote.length ? goldenChunks(this.#src!, lazy, remote, own) : null;
			this.#readahead(lazy, remote);
			const got = pending ? await pending : new Map<number, Uint8Array>();
			this.stats.r2Chunks += own.r2Chunks; this.stats.r2Bytes += own.r2Bytes;
			for (const [c, v] of got) out.set(c, v);
			const fetched = own.r2Chunks;
			// Read-through: the chunks this read fetched go into this object's rows (once each; the golden's bytes).
			// (Also a chunk a readahead put in the isolate's cache: held is what this object has, not what it fetched.)
			if (this.#readThrough) {
				for (const [c, v] of got) {
					if (this.#held.has(c)) continue;
					this.#held.add(c);
					this.stats.gchkRows += sql.exec("INSERT OR IGNORE INTO gchk (c, d) VALUES (?, ?)", c, v).rowsWritten;
				}
			}
			// A read that waited on golden chunks (fetched now, or already in flight from a prefetch or another read).
			if (stalled) this.pf.stallMs += Date.now() - t;
			this.onGoldenRead?.({ first: fromGolden[0] ?? -1, chunks: fromGolden.length, fetched, kib: lazy.kib, bytes: own.r2Bytes, ms: Date.now() - t, why, held: held.size });
			if (why === "rmw") this.stats.rmwGolden += fromGolden.length; else this.stats.goldenReads += fromGolden.length;
		}
	}

	/** In-place layout: the current content of chunks `cs`, from the row cache, the rows, or below. */
	async #chunks(cs: number[], why: "read" | "rmw"): Promise<Map<number, Uint8Array>> {
		const sql = this.#storage.sql, out = new Map<number, Uint8Array>();
		const need: number[] = [];
		for (const c of cs) {
			const v = this.#rows.get(String(c));
			if (v) { out.set(c, v); this.stats.cacheHits++; } else need.push(c);
		}
		const rest: number[] = [];
		for (let i = 0; i < need.length; i += 32) {
			const part = need.slice(i, i + 32);
			const got = new Set<number>();
			for (const r of sql.exec(`SELECT c, d FROM chk WHERE c IN (${part.map(() => "?").join(",")})`, ...part)) {
				const v = new Uint8Array(r.d as ArrayBuffer);
				out.set(r.c as number, v);
				this.#rows.set(String(r.c), v);
				got.add(r.c as number);
				if (why === "rmw") this.stats.rmwRows++; else this.stats.rowReads++;
			}
			for (const c of part) if (!got.has(c)) rest.push(c);
		}
		if (rest.length) await this.#lower(rest, why, out);
		return out;
	}

	/** Is chunk c all zeros below this object's rows (no legacy row, not in the golden)? */
	#lowerZero(c: number): boolean {
		if (this.#lazy && this.#gchunks.has(c)) return false;
		if (this.#legacy) {
			const b0 = c * this.#bpc;
			if (this.#storage.sql.exec("SELECT n FROM blk WHERE n >= ? AND n < ? LIMIT 1", b0, b0 + this.#bpc).toArray().length) return false;
		}
		return true;
	}

	/** Whole log segments by number, most recent last, at most #segCacheCap bytes (SEG_CACHE_BYTES; 0 = off). */
	#segCache = new Map<number, Uint8Array>();
	#segCacheBytes = 0;
	#segCacheCap = SEG_CACHE_BYTES;
	set segCacheCap(n: number) { this.#segCacheCap = Math.max(0, n); if (!n) this.#segDrop(); }
	#segDrop(): void { this.#segCache.clear(); this.#segCacheBytes = 0; }
	#segGet(s: number): Uint8Array | null {
		const hit = this.#segCache.get(s);
		if (hit) { this.#segCache.delete(s); this.#segCache.set(s, hit); this.stats.segHits++; return hit; }
		const r = this.#storage.sql.exec("SELECT d FROM seg WHERE s = ?", s).toArray()[0];
		if (!r) return null;
		const d = new Uint8Array(r.d as ArrayBuffer);
		this.stats.segLoads++; this.stats.rowReads++;
		if (d.length > this.#segCacheCap) return d;
		this.#segCache.set(s, d); this.#segCacheBytes += d.length;
		for (const [k, v] of this.#segCache) { if (this.#segCacheBytes <= this.#segCacheCap) break; this.#segCache.delete(k); this.#segCacheBytes -= v.length; }
		return d;
	}

	async getBlocks(blocks: number[]): Promise<Map<number, Uint8Array>> {
		const t = performance.now();
		try { return await this.#getBlocks(blocks); }
		finally { const ms = performance.now() - t; this.stats.readMsTotal += ms; if (this.#readMs.length < 50000) this.#readMs.push(ms); }
	}
	#readMs: number[] = [];
	/** Store read latency (ms; a guest read that missed CowDisk's memory: swap-in, page cache misses), percentiles. */
	readPct(): { n: number; p50: number; p99: number; max: number } {
		const a = [...this.#readMs].sort((x, y) => x - y), q = (f: number) => a.length ? +a[Math.min(a.length - 1, Math.floor(f * a.length))]!.toFixed(2) : 0;
		return { n: a.length, p50: q(0.5), p99: q(0.99), max: a.length ? +a.at(-1)!.toFixed(2) : 0 };
	}
	async #getBlocks(blocks: number[]): Promise<Map<number, Uint8Array>> {
		this.stats.reads++;
		const out = new Map<number, Uint8Array>();
		const below: number[] = [];
		if (this.#log) {
			// Blocks in the log: their segment's slot, read inside SQLite (substr), one statement per run of slots.
			const sql = this.#storage.sql;
			const bySeg = new Map<number, Array<[number, number]>>();
			for (const b of blocks) {
				const r = this.#ix.get(b);
				if (r === undefined) { below.push(b); continue; }
				if (r < 0) { out.set(b, new Uint8Array(0)); continue; }
				const s = Math.floor(r / SLOTS);
				let a = bySeg.get(s);
				if (!a) bySeg.set(s, a = []);
				a.push([b, r % SLOTS]);
			}
			for (const [s, list] of bySeg) {
				list.sort((x, y) => x[1] - y[1]);
				// Segment cache (segments are immutable): one whole-row read serves every later slot of that segment.
				const whole = this.#segCacheCap > 0 ? this.#segGet(s) : null;
				if (whole) {
					for (const [b, slot] of list) out.set(b, whole.slice(slot * BLOCK, (slot + 1) * BLOCK));
					continue;
				}
				for (let i = 0; i < list.length;) {
					let j = i + 1;
					while (j < list.length && list[j]![1] === list[j - 1]![1] + 1) j++;
					const d = new Uint8Array(sql.exec("SELECT substr(d, ?, ?) AS x FROM seg WHERE s = ?", list[i]![1] * BLOCK + 1, (j - i) * BLOCK, s).one().x as ArrayBuffer);
					for (let k = i; k < j; k++) out.set(list[k]![0], d.slice((k - i) * BLOCK, (k - i + 1) * BLOCK));
					this.stats.rowReads++;
					i = j;
				}
			}
			if (!below.length) return out;
		} else below.push(...blocks);
		const cs = [...new Set(below.map((b) => Math.floor(b / this.#bpc)))];
		const got = new Map<number, Uint8Array>();
		if (this.#log) await this.#lower(cs, "read", got);
		else for (const [c, v] of await this.#chunks(cs, "read")) got.set(c, v);
		for (const b of below) {
			const c = Math.floor(b / this.#bpc), v = got.get(c)!, at = (b - c * this.#bpc) * BLOCK;
			// A copy: CowDisk keeps blocks (readahead) and must not pin a whole chunk buffer.
			out.set(b, at + BLOCK <= v.length ? v.slice(at, at + BLOCK) : at < v.length ? (() => { const x = new Uint8Array(BLOCK); x.set(v.subarray(at)); return x; })() : new Uint8Array(0));
		}
		return out;
	}

	/**
	 * The blocks now, without awaiting anything, or null when any of them needs an asynchronous read (a golden chunk
	 * that is neither in the isolate's cache nor in this object's read-through rows), or while a profile is recorded
	 * (its touches are taken on the async path). Log layout only. CowDisk's sync read path (syncRead, index.ts) uses
	 * it so a swap-in or page-cache miss served from local rows completes inside the block submit: no promise, no
	 * IRQ round trip, no guest idle wait. Same bytes as getBlocks: log slots, then read-through rows / cache.
	 */
	getBlocksSync(blocks: number[]): Map<number, Uint8Array> | null {
		if (!this.#log || this.#legacy || this.recording) return null;
		const t = performance.now(), sql = this.#storage.sql, lazy = this.#lazy, out = new Map<number, Uint8Array>();
		const below = new Map<number, number[]>();
		for (const b of blocks) {
			const r = this.#ix.get(b);
			if (r !== undefined && r < 0) { out.set(b, new Uint8Array(0)); continue; }
			if (r !== undefined) {
				const s = Math.floor(r / SLOTS), slot = r % SLOTS, whole = this.#segCacheCap > 0 ? this.#segGet(s) : null;
				out.set(b, whole ? whole.slice(slot * BLOCK, (slot + 1) * BLOCK) : new Uint8Array(sql.exec("SELECT substr(d, ?, ?) AS x FROM seg WHERE s = ?", slot * BLOCK + 1, BLOCK, s).one().x as ArrayBuffer));
				if (!whole) this.stats.rowReads++;
				continue;
			}
			const c = Math.floor(b / this.#bpc);
			const l = below.get(c);
			if (l) l.push(b); else below.set(c, [b]);
		}
		for (const [c, bs] of below) {
			const golden = lazy !== null && this.#gchunks.has(c);
			const k = golden ? chunkKey(lazy.prefix, lazy.kib, c) : "";
			const v = !golden ? new Uint8Array(0) : goldenCache.get(k) ?? (this.#held.has(c) ? gchkRows(sql, [c]).get(c) : undefined);
			if (v === undefined) return null;
			if (golden) { this.#touched.add(c); if (!this.#prefetched.has(c)) this.#hot.add(c); goldenCache.set(k, v); this.stats.gchkReads++; this.stats.goldenReads++; } else this.stats.zeroReads++;
			for (const b of bs) {
				const at = (b - c * this.#bpc) * BLOCK;
				out.set(b, at + BLOCK <= v.length ? v.slice(at, at + BLOCK) : at < v.length ? (() => { const x = new Uint8Array(BLOCK); x.set(v.subarray(at)); return x; })() : new Uint8Array(0));
			}
		}
		this.stats.reads++; this.stats.syncReads++;
		const ms = performance.now() - t; this.stats.readMsTotal += ms; this.stats.syncReadMs += ms;
		return out;
	}

	/**
	 * One guest flush, in transactions of at most SAVE_BYTES, each followed by storage.sync(), so no
	 * single commit is large and the next part starts only once the last one is durable. (One
	 * transaction of every dirty block, e.g. 10k+ rows after an untar, was followed by "storage
	 * operation exceeded timeout" resets.) The generation is written with the FIRST part: a reset
	 * part way through a save then leaves a store whose generation is not the one a snapshot sealed,
	 * so a restore refuses it instead of taking a disk with some of the newer blocks.
	 *   In place: the blocks are grouped by chunk, and each touched chunk is written once
	 *   (read-modify-write when the flush does not cover all of it).
	 *   Log: the blocks are appended as segments of up to SEG_BLOCKS blocks, in flush order.
	 */
	/** Called at the start of each save (a trace point: its size and first/last block, who called it). */
	onSave: ((r: { puts: number; dels: number; lo: number; hi: number; via: string }) => void) | null = null;
	async save(puts: Array<[number, Uint8Array]>, dels: number[], meta?: { gen: number }): Promise<void> {
		this.stats.saves++;
		if (this.onSave) {
			let lo = -1, hi = -1;
			for (const [b] of puts) { if (lo < 0 || b < lo) lo = b; if (b > hi) hi = b; }
			this.onSave({ puts: puts.length, dels: dels.length, lo, hi, via: (new Error().stack ?? "").split("\n").slice(2, 5).map((l) => l.trim().replace(/^at /, "").replace(/\(.*\//, "(")).join(" < ").slice(0, 200) });
		}
		if (this.failAt && this.stats.saves === this.failAt) throw new Error("Durable Object reset because its code was updated (simulated: failSaveAt)");
		this.stats.blocks += puts.length + dels.length;
		if (this.#log) return this.#saveLog(puts, dels, meta);
		const sql = this.#storage.sql, journal = this.#journal;
		const groups = [...this.#group([...puts, ...dels.map((n) => [n, null] as [number, null])])];
		this.stats.rows += groups.length;
		if (journal) this.stats.journaled += groups.length;
		this.stats.maxSaveRows = Math.max(this.stats.maxSaveRows, groups.length);
		const per = Math.max(1, Math.floor(this.#saveBytes / this.#cb));
		for (let i = 0; i < groups.length || i === 0; i += per) {
			const part = groups.slice(i, i + per), first = i === 0;
			// The chunks' current content, for the ones this flush does not cover whole.
			const partial = part.filter(([, items]) => items.length < this.#bpc || items.some(([, d]) => d === null)).map(([c]) => c);
			const cur = partial.length ? await this.#chunks(partial, "rmw") : new Map<number, Uint8Array>();
			const bufs: Array<[number, Uint8Array, number]> = [];
			for (const [c, items] of part) {
				const buf = new Uint8Array(this.#cb);
				const old = cur.get(c);
				if (old?.length) buf.set(old.subarray(0, this.#cb));
				for (const [k, d] of items) {
					if (d === null || !d.length) buf.fill(0, k * BLOCK, (k + 1) * BLOCK);
					else buf.set(d.subarray(0, BLOCK), k * BLOCK);
				}
				bufs.push([c, buf, trimmedLength(buf)]);
			}
			this.inflightBytes = bufs.length * this.#cb;
			if (this.memBytes > this.stats.peakBytes) this.stats.peakBytes = this.memBytes;
			const zeroBelow = new Map(bufs.filter(([, , len]) => len === 0).map(([c]) => [c, this.#lowerZero(c)]));
			this.#storage.transactionSync(() => {
				if (first && meta) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", String(meta.gen));
				for (const [c, buf, len] of bufs) {
					if (journal) sql.exec("INSERT OR IGNORE INTO chk_undo (c, d) VALUES (?, (SELECT d FROM chk WHERE c = ?))", c, c);
					// All zeros over zeros: no row at all (a deleted swap area costs nothing to keep).
					if (len === 0 && zeroBelow.get(c)) sql.exec("DELETE FROM chk WHERE c = ?", c);
					else { sql.exec("INSERT OR REPLACE INTO chk (c, d) VALUES (?, ?)", c, buf.subarray(0, len)); this.stats.bytes += len; }
				}
			});
			for (const [c, buf, len] of bufs) this.#rows.set(String(c), len === this.#cb ? buf : buf.slice(0, len));
			await this.#sync();
		}
	}

	/**
	 * Deferred durability (web disks; set by the opener): a save commits its transaction (the blocks are in this
	 * object's SQLite, and their buffers are released at once) and returns without waiting for storage.sync(). The
	 * guest's own flushes call syncNow(), which makes every earlier transaction durable too (one sync covers all
	 * writes before it). So forced saves (the dirty cap: swap-out, big writes the guest has not flushed) no longer
	 * wait for, or gate the guest on, a sync, and nothing the guest flushed is acknowledged before it is durable.
	 * At most UNSYNCED_MAX bytes are left unsynced: past that a save waits for a sync (not gating the guest).
	 */
	deferSync = false;
	#unsynced = 0;
	/** Make every committed transaction durable, holding the guest at its next yield meanwhile (a guest flush). */
	#syncing: Promise<void> | null = null;
	syncNow(): Promise<void> {
		if (this.#unsynced === 0) return this.#syncing ?? Promise.resolve();
		this.#unsynced = 0;
		this.stats.flushSyncs++;
		const p = this.#syncTimed(true).finally(() => { if (this.#syncing === p) this.#syncing = null; });
		this.#syncing = p;
		return p;
	}
	async #sync(): Promise<void> {
		if (!this.deferSync) return this.#syncTimed(true);
		this.#unsynced += Math.max(1, this.inflightBytes);
		this.inflightBytes = 0;
		this.stats.deferred++;
		if (this.#unsynced < UNSYNCED_MAX) return;
		this.#unsynced = 0;
		this.stats.capSyncs++;
		// Tracked like a flush sync: a guest flush with nothing new to commit must still wait for this sync, which
		// covers saves it may depend on (they were counted in #unsynced, which is now 0).
		const p = this.#syncTimed(false).finally(() => { if (this.#syncing === p) this.#syncing = null; });
		this.#syncing = p;
		await p;
	}
	/** Bytes committed but not yet synced (deferred durability), for the crash probe. */
	get unsyncedBytes(): number { return this.#unsynced; }
	async #syncTimed(gate: boolean): Promise<void> {
		this.stats.chunks++;
		const t = Date.now(), p0 = performance.now();
		// The guest waits at its next yield until this is durable (wasi.ts yieldGate).
		const synced = this.#storage.sync();
		if (gate && this.gateGuest) yieldGate.hold(synced);
		try { await synced; } finally { this.inflightBytes = 0; }
		if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
		const ms = Date.now() - t;
		if (this.#syncs.length < 20000) this.#syncs.push(ms);
		this.stats.syncMs += ms;
		if (ms > this.stats.maxSyncMs) this.stats.maxSyncMs = ms;
		syncHook.fn?.(p0, performance.now(), this.stats);
	}

	async #saveLog(puts: Array<[number, Uint8Array]>, dels: number[], meta?: { gen: number }): Promise<void> {
		const sql = this.#storage.sql;
		// Segments: up to SEG_BLOCKS data blocks each; deletions ride along (they carry no data).
		const segs: Array<{ m: number[]; data: Uint8Array[] }> = [];
		let cur = { m: [] as number[], data: [] as Uint8Array[] };
		const push = () => { if (cur.m.length) segs.push(cur); cur = { m: [], data: [] }; };
		for (const [n, d] of puts) {
			if (!d.length || isZero(d)) { cur.m.push((n | ZBIT) >>> 0); continue; }
			cur.m.push(n);
			cur.data.push(d);
			if (cur.data.length >= this.#segBlocks) push();
		}
		for (const n of dels) cur.m.push((n | ZBIT) >>> 0);
		push();
		this.stats.rows += segs.length;
		this.stats.maxSaveRows = Math.max(this.stats.maxSaveRows, segs.length);
		const per = Math.max(1, Math.floor(this.#saveBytes / (this.#segBlocks * BLOCK)));
		for (let i = 0; i < segs.length || i === 0; i += per) {
			const part = segs.slice(i, i + per), first = i === 0;
			const rows = part.map((g) => {
				const d = new Uint8Array(g.data.length * BLOCK);
				g.data.forEach((x, k) => d.set(x.subarray(0, BLOCK), k * BLOCK));
				return { s: this.#nextSeg++, m: new Uint8Array(new Uint32Array(g.m).buffer), d, list: g.m };
			});
			this.inflightBytes = rows.reduce((a, r) => a + r.d.length, 0);
			if (this.memBytes > this.stats.peakBytes) this.stats.peakBytes = this.memBytes;
			try {
				this.#storage.transactionSync(() => {
					if (first && meta) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", String(meta.gen));
					for (const r of rows) { sql.exec("INSERT INTO seg (s, m, d) VALUES (?, ?, ?)", r.s, r.m, r.d); this.stats.bytes += r.d.length + r.m.length; }
				});
			} catch (e) {
				// Nothing of this part was written: the numbers can be used again (the index is unchanged).
				this.#nextSeg = rows[0]?.s ?? this.#nextSeg;
				throw e;
			}
			// The index changes only once the rows are in (a failed transaction leaves it as it was).
			for (const r of rows) {
				let slot = 0;
				for (const e of r.list) {
					const zero = (e & ZBIT) !== 0, b = e & ~ZBIT;
					this.#unref(b);
					if (zero) this.#ix.set(b, -1 - r.s);
					else { this.#ix.set(b, r.s * SLOTS + slot++); this.#live.set(r.s, (this.#live.get(r.s) ?? 0) + 1); }
				}
				this.stats.segs++;
				this.stats.logEntries += r.list.length;
			}
			await this.#sync();
		}
	}

	async clear(): Promise<void> {
		const sql = this.#storage.sql;
		dropLegacy(sql);
		sql.exec("DELETE FROM chk");
		sql.exec("DELETE FROM chk_undo");
		sql.exec("DELETE FROM seg");
		sql.exec("DELETE FROM gchk");
		sql.exec("DELETE FROM meta");
		this.#held.clear();
		this.#rows.clear();
		this.#segDrop();
		this.#ix.clear(); this.#live.clear();
	}

	/** Record the golden chunks this session read (meta `hot`, one row) for the next open's prefetch. */
	saveHot(maxChunks = 256): void {
		if (!this.#lazy || !this.#hot.size) return;
		this.#storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('hot', ?)", JSON.stringify([...this.#hot].slice(0, maxChunks)));
	}

	/** Every block number with a record (export, digest). */
	async keys(identity: string): Promise<number[]> {
		const st = await this.open(identity, { onMismatch: "refuse" });
		if (st.mismatch !== undefined) throw new Error(`disk identity ${st.mismatch}, expected ${identity}`);
		return [...st.keys].sort((a, b) => a - b);
	}
}

/**
 * Give back the space of overwritten blocks in the log: segments less than half live are copied
 * (their live blocks, through JS) into new segments, and
 * deleted in the same transaction as the new segment that took their last live block. Only with no
 * journal open (between runs and jobs): a rollback deletes the segments after the mark, and a
 * compacted copy of older data must never be among them. The mark moves to the new top in the
 * same transaction. Rows written: new segments + segments deleted + 1.
 *
 * Each victim's row is read once (a substr() per block makes SQLite load the whole blob every time:
 * about 9x slower in a node:sqlite benchmark of 2048 moved blocks) and dropped before the next one, so the extra memory is
 * one source segment (seg_blocks x 4 KiB: 1 MiB, 4 MiB for log4) plus the output segment being filled.
 */
export async function compactLog(storage: DurableObjectStorage, { minDeadBytes = 64 << 20 } = {}): Promise<{ moved: number; freed: number; segs: number; rows: number } | null> {
	const sql = storage.sql;
	ensureDiskTables(sql);
	if (metaGet(sql, "fmt") !== "log") return null;
	const segN = Number(metaGet(sql, "seg_blocks") ?? SEG_BLOCKS);
	const mark = metaGet(sql, "undo_seg");
	const top = Number(sql.exec("SELECT COALESCE(max(s), 0) AS s FROM seg").one().s);
	if (mark === undefined || Number(mark) !== top) return null; // a journal is open
	// The index, as SqlStore builds it.
	const ix = new Map<number, number>(), live = new Map<number, number>(), size = new Map<number, number>();
	for (const r of sql.exec("SELECT s, m, length(d) AS n FROM seg ORDER BY s")) {
		const s = r.s as number, m = new Uint32Array((r.m as ArrayBuffer).slice(0));
		size.set(s, (r.n as number) / BLOCK);
		let slot = 0;
		for (const e of m) {
			const b = e & ~ZBIT, old = ix.get(b);
			if (old !== undefined && old >= 0) { const os = Math.floor(old / SLOTS); live.set(os, (live.get(os) ?? 1) - 1); }
			if (e & ZBIT) ix.set(b, -1 - s);
			else { ix.set(b, s * SLOTS + slot++); live.set(s, (live.get(s) ?? 0) + 1); }
		}
	}
	let dead = 0;
	for (const [s, n] of size) dead += (n - (live.get(s) ?? 0)) * BLOCK;
	if (dead < minDeadBytes) return { moved: 0, freed: 0, segs: 0, rows: 0 };
	const victimList = [...size.keys()].filter((s) => (live.get(s) ?? 0) * 2 < (size.get(s) ?? 0) || size.get(s) === 0);
	const victims = new Set(victimList);
	const bySeg = new Map<number, Array<[number, number]>>();
	for (const [b, r] of ix) { if (r < 0) continue; const s = Math.floor(r / SLOTS); if (!victims.has(s)) continue; let a = bySeg.get(s); if (!a) bySeg.set(s, a = []); a.push([b, r % SLOTS]); }
	// Zero entries in a victim that are still the newest word for their block must be carried too.
	const zeros = new Map<number, number[]>();
	for (const [b, r] of ix) { if (r >= 0) continue; const s = -1 - r; if (!victims.has(s)) continue; let a = zeros.get(s); if (!a) zeros.set(s, a = []); a.push(b); }
	let next = top + 1, moved = 0, freed = 0, made = 0, rows = 0;
	let m: number[] = [], out = new Uint8Array(segN * BLOCK), n = 0, done: number[] = [];
	const emit = async () => {
		if (!done.length) return;
		const s = next++, d = n === segN ? out : out.slice(0, n * BLOCK);
		storage.transactionSync(() => {
			if (m.length) { sql.exec("INSERT INTO seg (s, m, d) VALUES (?, ?, ?)", s, new Uint8Array(new Uint32Array(m).buffer), d); rows++; made++; }
			for (const v of done) rows += sql.exec("DELETE FROM seg WHERE s = ?", v).rowsWritten;
			sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('undo_seg', ?)", String(m.length ? s : top));
			rows++;
		});
		await storage.sync();
		freed += done.length;
		m = []; out = new Uint8Array(segN * BLOCK); n = 0; done = [];
	};
	for (const v of victimList.sort((a, b) => a - b)) {
		const list = (bySeg.get(v) ?? []).sort((x, y) => x[1] - y[1]);
		if (n + list.length > segN) await emit();
		// A victim with only zero entries left is not read.
		const src = list.length ? new Uint8Array(sql.exec("SELECT d FROM seg WHERE s = ?", v).one().d as ArrayBuffer) : new Uint8Array(0);
		for (const [b, slot] of list) {
			out.set(src.subarray(slot * BLOCK, slot * BLOCK + BLOCK), n++ * BLOCK);
			m.push(b);
			moved++;
		}
		for (const b of zeros.get(v) ?? []) m.push((b | ZBIT) >>> 0);
		done.push(v);
	}
	await emit();
	return { moved, freed, segs: made, rows };
}

/**
 * Every non-zero 4 KiB block of this object's data disk, ascending, through all layers (chunk rows or
 * the log, legacy rows, a lazy golden): for export and diskDigest. Batches of up to `batch` blocks.
 */
export async function* diskBlocks(storage: DurableObjectStorage, src: GoldenSource | null, batch = 1024): AsyncGenerator<Array<[number, Uint8Array]>> {
	const sql = storage.sql;
	ensureDiskTables(sql);
	const identity = metaGet(sql, "identity");
	if (!identity) throw new Error("this object has no data disk");
	// A store opened on the disk as it is (journal on: opening writes nothing).
	const store = new SqlStore(storage, () => new Map(), { journal: true, golden: src, readThrough: false });
	const keys = await store.keys(identity);
	for (let i = 0; i < keys.length; i += batch) {
		const part = keys.slice(i, i + batch);
		const m = await store.getBlocks(part);
		const out: Array<[number, Uint8Array]> = [];
		for (const b of part) { const d = m.get(b)!; if (d.length && !isZero(d)) out.push([b, d]); }
		if (out.length) yield out;
	}
}

/**
 * The logical digest of a disk: SHA-256 over the SHA-256s of groups of non-zero 4 KiB blocks, each
 * block as (u32 LE block number, 4096 bytes), in block order, groups of 1024. Independent of how
 * the disk is stored (4 KiB rows, chunk rows of any size, a golden in R2), so a shard after a reset,
 * a fresh shard and the golden's own export can be compared.
 */
export class DiskHasher {
	#parts: Uint8Array[] = [];
	#buf = new Uint8Array(1024 * (4 + BLOCK));
	#n = 0;
	blocks = 0;
	async add(n: number, d: Uint8Array): Promise<void> {
		if (d.length !== BLOCK) { const x = new Uint8Array(BLOCK); x.set(d.subarray(0, BLOCK)); d = x; }
		if (isZero(d)) return;
		const o = this.#n * (4 + BLOCK);
		new DataView(this.#buf.buffer).setUint32(o, n, true);
		this.#buf.set(d, o + 4);
		this.blocks++;
		if (++this.#n === 1024) await this.#flush();
	}
	async #flush(): Promise<void> {
		if (!this.#n) return;
		this.#parts.push(new Uint8Array(await crypto.subtle.digest("SHA-256", this.#buf.subarray(0, this.#n * (4 + BLOCK)))));
		this.#n = 0;
	}
	async hex(): Promise<string> {
		await this.#flush();
		const all = new Uint8Array(this.#parts.length * 32);
		this.#parts.forEach((p, i) => all.set(p, i * 32));
		return [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map((b) => b.toString(16).padStart(2, "0")).join("");
	}
}
