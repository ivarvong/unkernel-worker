// del-probe.mjs: cost of compactLog's other SQL on 1 MiB segments (node:sqlite, file DB, simulated): length(d) scan, DELETE, INSERT
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
const f = new URL("./tmp/probe2.db", import.meta.url).pathname; rmSync(f, { force: true }); rmSync(f + "-wal", { force: true });
const db = new DatabaseSync(f); db.exec("PRAGMA journal_mode=WAL");
db.exec("CREATE TABLE seg (s INTEGER PRIMARY KEY, m BLOB, d BLOB)");
const N = 200, SEG = 256 * 4096, ins = db.prepare("INSERT INTO seg (s, m, d) VALUES (?, ?, ?)"), d = new Uint8Array(SEG).fill(7);
let t = performance.now(); db.exec("BEGIN"); for (let s = 1; s <= N; s++) ins.run(s, new Uint8Array(1024), d); db.exec("COMMIT"); const tIns = performance.now() - t;
t = performance.now(); let n = 0; for (const r of db.prepare("SELECT s, m, length(d) AS n FROM seg ORDER BY s").all()) n += r.n; const tLen = performance.now() - t;
t = performance.now(); db.exec("BEGIN"); const del = db.prepare("DELETE FROM seg WHERE s = ?"); for (let s = 1; s <= N; s++) del.run(s); db.exec("COMMIT"); const tDel = performance.now() - t;
console.log(JSON.stringify({ segs: N, insertMBps: +(N / (tIns / 1000)).toFixed(0), insertMs: +tIns.toFixed(1), lengthScanMs: +tLen.toFixed(1), deleteMs: +tDel.toFixed(1), bytes: n }));
