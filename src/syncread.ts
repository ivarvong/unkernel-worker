// SPDX-License-Identifier: MIT
// Synchronous local reads for the data disk (web exec {syncRead: true} on the booting exec). CowDisk.read returns a
// promise whenever a block is not in its memory, so every swap-in or page-cache miss served from this object's
// SQLite rows still costs a promise chain, a block IRQ and a guest wake-up (block.ts BlockHost.submit: async = 1).
// Here a read whose blocks are all stored, not in CowDisk's memory, readahead buffer or flight, and all served by
// SqlStore.getBlocksSync (log slots, read-through rows, the isolate's golden cache) completes inside the submit
// (status 0). Anything else takes CowDisk's own path. The bytes are the ones getBlocks would return.
import type { CowDisk } from "../unkernel/js/core/block.ts";
import type { SqlStore } from "./store.ts";

const BLOCK = 4096;

export interface SyncReadStats { reads: number; blocks: number; fallbacks: number }

export function installSyncRead(disk: CowDisk, store: SqlStore): SyncReadStats {
	const st: SyncReadStats = { reads: 0, blocks: 0, fallbacks: 0 };
	const read = disk.read.bind(disk);
	const local = (b: number): boolean => disk.stored.has(b) && !disk.mem.has(b) && !disk.ahead.has(b) && !disk.aheadPending.has(b) && !disk.loading.has(b) && !disk.busy.has(b);
	disk.read = (off: number, views: Uint8Array[]) => {
		const len = views.reduce((n, v) => n + v.length, 0);
		const b0 = Math.floor(off / BLOCK), b1 = Math.floor((off + len - 1) / BLOCK);
		const blocks: number[] = [];
		for (let b = b0; b <= b1; b++) blocks.push(b);
		const m = blocks.every(local) ? store.getBlocksSync(blocks) : null;
		if (m === null) { st.fallbacks++; return read(off, views); }
		const out = new Uint8Array(len);
		for (const b of blocks) {
			const v = m.get(b), s = Math.max(off, b * BLOCK), e = Math.min(off + len, (b + 1) * BLOCK);
			if (v !== undefined && v.length) out.set(v.subarray(s - b * BLOCK, e - b * BLOCK), s - off);
		}
		let o = 0;
		for (const v of views) { v.set(out.subarray(o, o + v.length)); o += v.length; }
		st.reads++; st.blocks += blocks.length;
		return undefined;
	};
	return st;
}
