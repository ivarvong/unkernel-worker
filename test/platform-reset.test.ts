// node --test test/platform-reset.test.ts
// A /data save that fails with the platform's isolate memory reset is a platform reset (the run is stopped and
// replayed), not a disk error. Before platform-reset.ts listed it, the CI shard's saves failed three times and it
// ended "disk not synced: synced=false, saveErrors=3" (wave 9, prod, 2026-12-04).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CowDisk, ZeroBase, type OverlayStore } from "../unkernel/js/core/block.ts";
import { isPlatformReset } from "../src/platform-reset.ts";

/** The message workerd gave every failed save in the 216 raw replies kept from 2026-12-03/04 prod runs. */
const MEMORY_RESET = "Durable Object's isolate exceeded its memory limit and was reset.";

/** A store whose every save fails as the reset object's SQLite did. */
function resetStore(msg: string): OverlayStore & { saves: number } {
	return {
		name: "reset-store", saves: 0,
		open: async () => ({ keys: new Set<number>(), initialized: true }),
		getBlocks: async () => new Map(),
		async save() { this.saves++; throw new Error(msg); },
		clear: async () => {},
	};
}

test("a save failing with the isolate memory reset is classified as a platform reset", async () => {
	const store = resetStore(MEMORY_RESET), errors: unknown[] = [];
	const disk = await new CowDisk(new ZeroBase(1 << 20), { store, log: () => {}, onError: (e) => errors.push(e) }).open();
	await disk.write(0, [new Uint8Array(4096).fill(7)]);
	await assert.rejects(async () => { await disk.flush(); }, { message: MEMORY_RESET });
	assert.equal(disk.stats.saveErrors, 1);
	assert.equal(store.saves, 1);
	assert.equal(errors.length, 1);
	// The VM's onSaveError (index.ts #selftest) stops the kernel and replays the run only when this is true.
	assert.equal(isPlatformReset(errors[0]), true);
});

test("the other platform resets still classify; guest and disk failures do not", () => {
	for (const m of [
		"Durable Object reset because its code was updated.",
		"Durable Object storage operation exceeded timeout which caused object to be reset.",
		"Network connection lost.",
		"Durable Object is overloaded. Too many requests queued.",
		MEMORY_RESET,
	]) assert.equal(isPlatformReset(new Error(m)), true, m);
	for (const m of [
		"disk not synced: synced=false, saveErrors=3; the run's writes to /data may be lost",
		"SQLITE_FULL: database or disk is full",
		"No space left on device",
		"Worker exceeded memory limit.", // a Worker Loader isolate (knode), counted as a loader reset, not replayed here
		"Exceeded CPU time limit",
	]) assert.equal(isPlatformReset(new Error(m)), false, m);
});
