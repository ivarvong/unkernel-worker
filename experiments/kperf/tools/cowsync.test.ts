// SPDX-License-Identifier: MIT
// cowsync.test.ts: CowDisk over a store with getBlocksSync (reads complete inside submit) against the same disk over
// the same store without it (the asynchronous path), under a random mix of reads (aligned, unaligned, multi-block,
// sequential runs for readahead), writes, flushes in flight, discards and re-opens. Every read must return the same
// bytes on both; at the end both stores must hold the same records. node tools-kperf/cowsync.test.ts [seeds]
import assert from "node:assert/strict";
import { CowDisk, ZeroBase, type OverlayStore, type StoreIndex } from "../js/core/block.ts";

class MemStore implements OverlayStore {
	rows = new Map<number, Uint8Array>();
	gen: number | undefined;
	syncReads = 0;
	constructor(sync: boolean) { if (!sync) (this as { getBlocksSync?: unknown }).getBlocksSync = undefined; }
	async open(): Promise<StoreIndex> { return { keys: new Set(this.rows.keys()), initialized: true, gen: this.gen }; }
	async getBlocks(b: number[]): Promise<Map<number, Uint8Array>> { await new Promise((r) => setTimeout(r, Math.random() < 0.5 ? 0 : 1)); return this.#get(b); }
	getBlocksSync(b: number[]): Map<number, Uint8Array> { this.syncReads++; return this.#get(b); }
	#get(b: number[]): Map<number, Uint8Array> { const m = new Map<number, Uint8Array>(); for (const n of b) { const v = this.rows.get(n); if (v) m.set(n, v.slice()); } return m; }
	async save(puts: Array<[number, Uint8Array]>, dels: number[], meta?: { gen: number }): Promise<void> {
		await new Promise((r) => setTimeout(r, Math.random() < 0.5 ? 0 : 2));
		for (const [n, d] of puts) this.rows.set(n, d.slice());
		for (const n of dels) this.rows.delete(n);
		if (meta) this.gen = meta.gen;
	}
	async clear(): Promise<void> { this.rows.clear(); }
}

function rng(seed: number) { let s = seed >>> 0 || 1; return () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32); }
const SIZE = 4 << 20, BLK = 4096;
const resolve = <T,>(r: T | Promise<T>) => Promise.resolve(r);

async function one(seed: number): Promise<number> {
	const R = rng(seed);
	const ss = new MemStore(true), as = new MemStore(false);
	const open = async (st: MemStore) => new CowDisk(new ZeroBase(SIZE), { store: st }).open();
	let ds = await open(ss), da = await open(as);
	let syncHits = 0;
	for (let step = 0; step < 400; step++) {
		const k = R();
		if (k < 0.45) {
			// a read: sequential runs now and then (readahead), unaligned now and then
			const seqRun = R() < 0.3;
			const start = seqRun ? Math.floor(R() * 64) * BLK : Math.floor(R() * (SIZE - 64 * 1024));
			const runs = seqRun ? 1 + Math.floor(R() * 12) : 1;
			for (let i = 0; i < runs; i++) {
				const off = (seqRun ? start + i * 8 * BLK : start) & ~511;
				const len = seqRun ? 8 * BLK : 512 * (1 + Math.floor(R() * 40));
				const va = [new Uint8Array(len)], vs = [new Uint8Array(len)];
				const before = ss.syncReads;
				const rs = ds.read(off, vs);
				if (!(rs instanceof Promise) && ss.syncReads > before) syncHits++;
				await Promise.all([resolve(rs), resolve(da.read(off, va))]);
				assert.deepEqual(vs[0], va[0], `seed ${seed} step ${step}: read ${off}+${len} differs`);
			}
		} else if (k < 0.8) {
			const off = Math.floor(R() * (SIZE / 512 - 80)) * 512, len = 512 * (1 + Math.floor(R() * 64));
			const d = new Uint8Array(len); for (let i = 0; i < len; i += 97) d[i] = Math.floor(R() * 256);
			await Promise.all([resolve(ds.write(off, [d.slice()])), resolve(da.write(off, [d.slice()]))]);
		} else if (k < 0.9) {
			// a flush that may still be in flight when the next reads come
			const fs = ds.flush(), fa = da.flush();
			if (R() < 0.5) await Promise.all([fs, fa]);
			else void Promise.all([fs, fa]);
		} else if (k < 0.95) {
			const off = Math.floor(R() * (SIZE / BLK - 16)) * BLK, len = BLK * (1 + Math.floor(R() * 8));
			await Promise.all([resolve(ds.discard?.(off, len)), resolve(da.discard?.(off, len))]);
		} else {
			await Promise.all([ds.flush(), da.flush()]);
			ds = await open(ss); da = await open(as);
		}
	}
	await Promise.all([ds.flush(), da.flush()]);
	assert.deepEqual([...ss.rows.keys()].sort((a, b) => a - b), [...as.rows.keys()].sort((a, b) => a - b), `seed ${seed}: store keys differ`);
	for (const [n, v] of ss.rows) assert.deepEqual(v, as.rows.get(n), `seed ${seed}: block ${n} differs`);
	return syncHits;
}

const seeds = Number(process.argv[2] ?? 60);
let hits = 0;
for (let s = 1; s <= seeds; s++) hits += await one(s);
assert.ok(hits > 0, "the synchronous path never ran");
console.log(`cowsync: ${seeds} seeds OK, ${hits} reads completed synchronously from the store`);
