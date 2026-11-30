// SPDX-License-Identifier: MIT
// The data disk's blocks in the Durable Object's SQLite storage, so the
// guest's /data (and its root overlay's upper layer) is not in the isolate's
// memory and outlives the kernel. Seeded from the bundle's data disk template.
//
// Undo journal (jobs, job.ts): with `journal` on, the first change to a block
// since the journal was last cleared also stores the block's previous row in
// `blk_undo` (NULL: it had none), in the same transaction. A job clears the
// journal when a checkpoint is committed, so rollbackJournal() puts the disk
// back exactly as it was at the last checkpoint after a hop that died before
// its next one.
//
// Pool journal (CI shard pools, ci.ts): once a golden disk is imported, meta
// `pool` names it and every first change to a block since then keeps the
// block's golden row in `blk_pool` (NULL: it had none), in the same
// transaction as the change. resetPool() writes those rows back and drops
// them, so a shard returns to the golden disk by rewriting only the blocks its
// jobs dirtied (rows written ~ 2 x dirtied, instead of a ~64k-row import).
// It is independent of the job journal: a job hop's rollback only rewrites
// blocks that are already in blk_pool.
import type { OverlayStore, StoreIndex } from "../unkernel/js/core/block.ts";
import { starve, yieldGate } from "../unkernel/js/core/wasi.ts";

/** Most rows (4 KiB blocks) in one storage transaction. Override per SqlStore.chunkSize (hillclimb SAVE_CHUNK). */
const SAVE_CHUNK_DEFAULT = 1024;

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
}

/** The golden disk this store is pooled on (meta `pool`), if any. */
export function poolOf(sql: SqlStorage): { golden: string; gen: string | null; resetting: boolean } | undefined {
	ensureDiskTables(sql);
	const meta = new Map(sql.exec("SELECT k, v FROM meta WHERE k IN ('pool', 'pool_gen', 'pool_resetting')").toArray().map((r) => [r.k as string, r.v as string]));
	const golden = meta.get("pool");
	return golden ? { golden, gen: meta.get("pool_gen") ?? null, resetting: meta.has("pool_resetting") } : undefined;
}

/** Start the pool journal on a disk that is exactly golden `name` (generation `gen`) now. */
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

/** Rows in the pool journal: blocks that differ from the golden disk. */
export function poolRows(sql: SqlStorage): number {
	ensureDiskTables(sql);
	return Number(sql.exec("SELECT count(*) AS n FROM blk_pool").one().n);
}

/**
 * Put the disk back to the golden disk it is pooled on: every block in
 * blk_pool gets its golden row back (or loses its row), the generation goes
 * back to the golden's, and the job journal is dropped (it describes writes
 * that are being undone). In chunks, each one transaction; `pool_resetting`
 * is set first and cleared last, so a reset cut short is finished by the next
 * call and a half-reset disk is never mistaken for a clean one.
 */
export async function resetPool(storage: DurableObjectStorage): Promise<{ blocks: number; ms: number }> {
	const sql = storage.sql, t0 = Date.now();
	const pool = poolOf(sql);
	if (!pool) throw new Error("this disk is not pooled");
	sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('pool_resetting', '1')");
	let n = 0;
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
	storage.transactionSync(() => {
		sql.exec("DELETE FROM blk_undo");
		if (pool.gen === null) sql.exec("DELETE FROM meta WHERE k = 'gen'");
		else sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", pool.gen);
		sql.exec("DELETE FROM meta WHERE k = 'pool_resetting'");
	});
	await storage.sync();
	return { blocks: n, ms: Date.now() - t0 };
}

/** The write generation stored with the blocks (CowDisk.snapshotState). */
export function storedGen(sql: SqlStorage): number | undefined {
	ensureDiskTables(sql);
	const v = sql.exec("SELECT v FROM meta WHERE k = 'gen'").toArray()[0]?.v;
	return v === undefined ? undefined : Number(v);
}

/** Rows in the undo journal. */
export function journalRows(sql: SqlStorage): number {
	ensureDiskTables(sql);
	return Number(sql.exec("SELECT count(*) AS n FROM blk_undo").one().n);
}

/**
 * Put every journaled block back and the generation to `gen`, in chunks
 * (each chunk applies and drops its rows in one transaction, so a reset
 * part way leaves a journal that a second call finishes).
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
	if (gen === undefined) sql.exec("DELETE FROM meta WHERE k = 'gen'");
	else sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", String(gen));
	await storage.sync();
	return n;
}

export class SqlStore implements OverlayStore {
	readonly name = "do-sqlite:kwdata";
	#storage: DurableObjectStorage;
	#seed: () => Map<number, Uint8Array>;
	#journal: boolean;
	constructor(storage: DurableObjectStorage, seed: () => Map<number, Uint8Array>, { journal = false }: { journal?: boolean } = {}) {
		this.#storage = storage;
		this.#seed = seed;
		this.#journal = journal;
	}
	/** Golden-pool journal on (meta `pool` set when the store was opened). */
	#pool = false;
	async open(identity: string, opts?: { onMismatch?: "clear" | "refuse" }): Promise<StoreIndex> {
		const sql = this.#storage.sql;
		ensureDiskTables(sql);
		const pool = poolOf(sql);
		// A disk whose reset was cut short is neither golden nor a job's: finish the reset first.
		if (pool?.resetting) await resetPool(this.#storage);
		this.#pool = !!pool;
		const meta = new Map(sql.exec("SELECT k, v FROM meta").toArray().map((r) => [r.k as string, r.v as string]));
		// "refuse" (a restore): never wipe a disk whose identity is not the expected one.
		if (opts?.onMismatch === "refuse" && meta.has("identity") && meta.get("identity") !== identity)
			return { keys: new Set(), initialized: true, mismatch: meta.get("identity") };
		let cleared: string | undefined;
		if (meta.get("identity") !== identity) {
			cleared = meta.get("identity");
			this.#storage.transactionSync(() => {
				sql.exec("DELETE FROM blk");
				sql.exec("DELETE FROM blk_undo");
				sql.exec("DELETE FROM blk_pool");
				sql.exec("DELETE FROM meta WHERE k IN ('pool', 'pool_gen', 'pool_resetting')");
				for (const [n, d] of this.#seed()) sql.exec("INSERT INTO blk (n, d) VALUES (?, ?)", n, d);
				sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('identity', ?)", identity);
				sql.exec("DELETE FROM meta WHERE k = 'gen'");
			});
			meta.delete("gen");
			this.#pool = false;
		}
		const keys = new Set(sql.exec("SELECT n FROM blk").toArray().map((r) => r.n as number));
		return { keys, initialized: true, cleared, gen: meta.has("gen") ? Number(meta.get("gen")) : undefined };
	}
	async getBlocks(blocks: number[]): Promise<Map<number, Uint8Array>> {
		const out = new Map<number, Uint8Array>();
		const sql = this.#storage.sql;
		for (let i = 0; i < blocks.length; i += 64) {
			const part = blocks.slice(i, i + 64);
			for (const r of sql.exec(`SELECT n, d FROM blk WHERE n IN (${part.map(() => "?").join(",")})`, ...part))
				out.set(r.n as number, new Uint8Array(r.d as ArrayBuffer));
		}
		return out;
	}
	/** Writes per save so far, for the /run/ reply. */
	stats = { saves: 0, chunks: 0, rows: 0, maxSaveRows: 0, syncMs: 0, journaled: 0 };
	/** Rows per storage transaction (default 1024). */
	chunkSize = SAVE_CHUNK_DEFAULT;
	/** Test only (/run/ failSaveAt): save number `failAt` throws the platform's reset error before writing anything. */
	failAt = 0;
	/** Test only (E2E_SAVE_DELAY_MS with E2E_HOOKS): extra latency after each chunk's commit, as prod's storage has. */
	delayMs = 0;

	/**
	 * One guest flush. Written in transactions of at most SAVE_CHUNK rows, each
	 * followed by storage.sync(), so no single commit is large and the next chunk
	 * starts only once the last one is durable. (One transaction of every dirty
	 * block, e.g. 10k+ rows after an untar, was followed by "storage operation
	 * exceeded timeout" resets.) The generation is written with the FIRST chunk:
	 * a reset part way through a save then leaves a store whose generation is not
	 * the one a snapshot sealed, so a restore refuses it instead of taking a disk
	 * with some of the newer blocks.
	 */
	async save(puts: Array<[number, Uint8Array]>, dels: number[], meta?: { gen: number }): Promise<void> {
		const sql = this.#storage.sql;
		const journal = this.#journal, pool = this.#pool;
		const keep = (n: number) => {
			if (journal) sql.exec("INSERT OR IGNORE INTO blk_undo (n, d) VALUES (?, (SELECT d FROM blk WHERE n = ?))", n, n);
			if (pool) sql.exec("INSERT OR IGNORE INTO blk_pool (n, d) VALUES (?, (SELECT d FROM blk WHERE n = ?))", n, n);
		};
		const ops: Array<() => void> = [
			...puts.map(([n, d]) => () => { keep(n); sql.exec("INSERT OR REPLACE INTO blk (n, d) VALUES (?, ?)", n, d); }),
			...dels.map((n) => () => { keep(n); sql.exec("DELETE FROM blk WHERE n = ?", n); }),
		];
		this.stats.saves++;
		if (this.failAt && this.stats.saves === this.failAt) throw new Error("Durable Object reset because its code was updated (simulated: failSaveAt)");
		this.stats.rows += ops.length;
		if (journal) this.stats.journaled += ops.length;
		this.stats.maxSaveRows = Math.max(this.stats.maxSaveRows, ops.length);
		const chunk = this.chunkSize || SAVE_CHUNK_DEFAULT;
		for (let i = 0; i < ops.length || i === 0; i += chunk) {
			const part = ops.slice(i, i + chunk), first = i === 0;
			this.#storage.transactionSync(() => {
				if (first && meta) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", String(meta.gen));
				for (const op of part) op();
			});
			this.stats.chunks++;
			const t = Date.now();
			// The guest waits at its next yield until this is durable (wasi.ts yieldGate).
			const synced = this.#storage.sync();
			yieldGate.hold(synced);
			await synced;
			if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
			this.stats.syncMs += Date.now() - t;
		}
	}
	async clear(): Promise<void> {
		this.#storage.sql.exec("DELETE FROM blk");
		this.#storage.sql.exec("DELETE FROM blk_undo");
		this.#storage.sql.exec("DELETE FROM blk_pool");
		this.#storage.sql.exec("DELETE FROM meta");
	}
}
