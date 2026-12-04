// bench.ts: compactLog CPU before vs after reading each victim segment once (simulated: node:sqlite file DB on a Mac SSD,
// not DO SQLite). 64 segments of 256 blocks (1 MiB), then overwrites leave 32 of them 64-live: 2048 blocks moved,
// the shape of wave 12's substr-probe. Usage, from the worktree: node experiments/kwnative-compact/bench.ts <store.ts path> <db path> [runs]
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { sqliteStorage, logContents, putSeg } from "../../test/sqlite-storage.ts";

const [mod, dbPath, runsArg] = process.argv.slice(2);
if (!mod || !dbPath) throw new Error("usage: bench.ts <store.ts> <db> [runs]");
const { compactLog, ensureDiskTables } = await import(resolve(mod));
const range = (a: number, n: number) => Array.from({ length: n }, (_, i) => a + i);
const out: Array<Record<string, unknown>> = [];
for (let run = 0; run < Number(runsArg ?? 3); run++) {
	for (const s of ["", "-wal", "-shm", "-journal"]) rmSync(dbPath + s, { force: true });
	const db = new DatabaseSync(dbPath), storage = sqliteStorage(db);
	ensureDiskTables(storage.sql);
	db.exec("BEGIN");
	for (let s = 1; s <= 64; s++) putSeg(db, s, range((s - 1) * 256, 256));
	const over = range(0, 32).flatMap((k) => range(k * 256 + 64, 192));
	for (let i = 0; i < over.length; i += 256) putSeg(db, 65 + i / 256, over.slice(i, i + 256));
	const top = 64 + over.length / 256;
	db.prepare("INSERT INTO meta (k, v) VALUES ('fmt', 'log'), ('undo_seg', ?)").run(String(top));
	db.exec("COMMIT");
	const before = logContents(db);
	const t = performance.now();
	const r = await compactLog(storage, { minDeadBytes: 1 });
	const ms = performance.now() - t;
	const after = logContents(db);
	const same = before.size === after.size && [...before].every(([b, v]) => { const w = after.get(b); return v === null ? w === null : w != null && Buffer.compare(v, w) === 0; });
	out.push({ run, ms: +ms.toFixed(1), ...r, byteExact: same });
	db.close();
}
console.log(JSON.stringify({ mod, runs: out }));
