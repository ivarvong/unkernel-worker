// compactLog (src/store.ts) over node:sqlite: a log disk keeps every block byte for byte across a compaction that
// spans several victim and output segments, and each victim segment is read once (no per-block substr()).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { compactLog, ensureDiskTables } from "../src/store.ts";
import { sqliteStorage, logContents, putSeg } from "./sqlite-storage.ts";

const range = (a: number, n: number) => Array.from({ length: n }, (_, i) => a + i);
/** Block numbers whose contents differ (a short list on failure, where a deep diff of 6 MB would hang). */
const changed = (a: Map<number, Uint8Array | null>, b: Map<number, Uint8Array | null>) =>
	[...new Set([...a.keys(), ...b.keys()])].filter((k) => {
		const x = a.get(k), y = b.get(k);
		return x === undefined || y === undefined || (x === null ? y !== null : y === null || Buffer.compare(x, y) !== 0);
	});

function disk() {
	const db = new DatabaseSync(":memory:"), queries: string[] = [];
	const storage = sqliteStorage(db, (q) => queries.push(q));
	ensureDiskTables(storage.sql as never);
	// Segments 1-6: blocks 0-1535, 256 each; segment 3 ends in six blocks that became zeros.
	for (let s = 1; s <= 6; s++) putSeg(db, s, range((s - 1) * 256, 256), s === 3 ? new Set(range(762, 6)) : new Set());
	// Segments 7-9 overwrite blocks 0-159 of segments 1-4 (each left 96 live, segment 3 90 and 6 zeros); 10 overwrites all of 6.
	const over = [0, 1, 2, 3].flatMap((k) => range(k * 256, 160));
	putSeg(db, 7, over.slice(0, 256)); putSeg(db, 8, over.slice(256, 512)); putSeg(db, 9, over.slice(512));
	putSeg(db, 10, range(1280, 256));
	db.prepare("INSERT INTO meta (k, v) VALUES ('fmt', 'log'), ('undo_seg', '10')").run();
	return { db, storage, queries };
}

test("compactLog keeps every block byte-exact across several victim and output segments", async () => {
	const { db, storage } = disk();
	const before = logContents(db);
	assert.equal(before.size, 1536);
	assert.equal([...before.values()].filter((v) => v === null).length, 6);
	const r = await compactLog(storage as never, { minDeadBytes: 1 });
	assert.deepEqual(r, { moved: 96 * 3 + 90, freed: 5, segs: 2, rows: 2 + 5 + 2 });
	assert.deepEqual(changed(logContents(db), before), []);
	const segs = db.prepare("SELECT s, length(d) AS n FROM seg ORDER BY s").all().map((x) => [x.s, Number(x.n) / 4096]);
	assert.deepEqual(segs, [[5, 256], [7, 256], [8, 256], [9, 128], [10, 256], [11, 96 + 96], [12, 96 + 90]]);
	assert.equal(db.prepare("SELECT v FROM meta WHERE k = 'undo_seg'").get()?.v, "12");
	// A second pass finds nothing worth moving.
	assert.deepEqual(await compactLog(storage as never, { minDeadBytes: 1 }), { moved: 0, freed: 0, segs: 0, rows: 0 });
	assert.deepEqual(changed(logContents(db), before), []);
});

test("compactLog reads each victim segment once, and not one with no live data", async () => {
	const { storage, queries } = disk();
	await compactLog(storage as never, { minDeadBytes: 1 });
	assert.equal(queries.filter((q) => /substr/i.test(q)).length, 0);
	assert.equal(queries.filter((q) => /^SELECT d FROM seg WHERE s = \?$/.test(q)).length, 4);
});

test("compactLog leaves the log alone while a journal is open", async () => {
	const { db, storage } = disk();
	db.prepare("UPDATE meta SET v = '9' WHERE k = 'undo_seg'").run();
	assert.equal(await compactLog(storage as never, { minDeadBytes: 1 }), null);
});
