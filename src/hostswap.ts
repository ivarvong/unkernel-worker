// SPDX-License-Identifier: MIT
// Host swap device (spike, DiskConfig.swapDev "host"): a second kwblk disk that only the guest's swap uses. Each
// 4 KiB block is one row of this object's SQLite (`hswap`), written synchronously inside the block submit and
// never followed by storage.sync(): swap is volatile, so there is no journal, no dirty gate and no flush. Zero
// pages are not stored (a missing row reads as zeros); other pages are deflated natively (node:zlib, level 1) and
// kept raw when that saves less than 1/8. Reads are synchronous SELECTs (no promise, no IRQ round trip).
// Not part of a snapshot: snapshotState() throws, so a job hop (Kernel.snapshot) refuses a kernel that has it.

import zlib from "node:zlib";
import type { BlockDevice } from "../unkernel/js/core/block.ts";

const PAGE = 4096;
const F_DISCARD = 4;
type Enc = 0 | 1; // 0 raw, 1 deflate

export interface HostSwapStats {
	pagesOut: number; pagesIn: number; zeroOut: number; zeroIn: number; discards: number;
	rawBytes: number; storedBytes: number; writeMs: number; readMs: number; compressMs: number;
}

export class HostSwap implements BlockDevice {
	readonly size: number;
	readonly blockSize = PAGE;
	readonly flags = F_DISCARD;
	readonly stats: HostSwapStats = { pagesOut: 0, pagesIn: 0, zeroOut: 0, zeroIn: 0, discards: 0, rawBytes: 0, storedBytes: 0, writeMs: 0, readMs: 0, compressMs: 0 };
	readonly #sql: SqlStorage;

	constructor(sql: SqlStorage, mib: number) {
		this.size = mib * 1024 * 1024;
		this.#sql = sql;
		sql.exec("CREATE TABLE IF NOT EXISTS hswap (slot INTEGER PRIMARY KEY, enc INTEGER NOT NULL, data BLOB NOT NULL)");
		sql.exec("DELETE FROM hswap"); // volatile: a new boot owns no slots
	}

	read(off: number, views: Uint8Array[]): void {
		const t = performance.now();
		let slot = off / PAGE;
		for (const v of views) for (let o = 0; o < v.length; o += PAGE, slot++) this.#readPage(slot, v.subarray(o, o + PAGE));
		this.stats.readMs += performance.now() - t;
	}

	#readPage(slot: number, dst: Uint8Array): void {
		const row = this.#sql.exec<{ enc: Enc; data: ArrayBuffer }>("SELECT enc, data FROM hswap WHERE slot = ?", slot).toArray()[0];
		this.stats.pagesIn++;
		if (row === undefined) { dst.fill(0); this.stats.zeroIn++; return; }
		const b = new Uint8Array(row.data);
		dst.set(row.enc === 1 ? zlib.inflateRawSync(b) : b);
	}

	write(off: number, views: Uint8Array[]): void {
		const t = performance.now();
		let slot = off / PAGE;
		for (const v of views) for (let o = 0; o < v.length; o += PAGE, slot++) this.#writePage(slot, v.subarray(o, o + PAGE));
		this.stats.writeMs += performance.now() - t;
	}

	#writePage(slot: number, src: Uint8Array): void {
		this.stats.pagesOut++;
		this.stats.rawBytes += PAGE;
		if (isZero(src)) { this.#sql.exec("DELETE FROM hswap WHERE slot = ?", slot); this.stats.zeroOut++; return; }
		const t = performance.now();
		const z = zlib.deflateRawSync(src, { level: 1 });
		this.stats.compressMs += performance.now() - t;
		const [enc, data]: [Enc, Uint8Array] = z.length < PAGE - PAGE / 8 ? [1, z] : [0, src];
		this.stats.storedBytes += data.length;
		this.#sql.exec("INSERT OR REPLACE INTO hswap (slot, enc, data) VALUES (?, ?, ?)", slot, enc, data);
	}

	flush(): void {}

	discard(off: number, len: number): void {
		this.stats.discards++;
		this.#sql.exec("DELETE FROM hswap WHERE slot >= ? AND slot < ?", off / PAGE, (off + len) / PAGE);
	}

	snapshotState(): never {
		throw new Error("host swap is volatile: not part of a snapshot");
	}
}

function isZero(p: Uint8Array): boolean {
	const w = new BigUint64Array(p.buffer, p.byteOffset, p.length / 8);
	for (let i = 0; i < w.length; i++) if (w[i] !== 0n) return false;
	return true;
}
