// substr-probe.mjs: does SQLite's substr(blob, off, 4096) read the whole 1 MiB segment? (node:sqlite, file DB, simulated)
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
const f = new URL("./tmp/probe.db", import.meta.url).pathname; rmSync(f, { force: true });
const db = new DatabaseSync(f);
db.exec("CREATE TABLE seg (s INTEGER PRIMARY KEY, m BLOB, d BLOB)");
const N = 64, SEG = 256 * 4096, ins = db.prepare("INSERT INTO seg (s, m, d) VALUES (?, ?, ?)");
db.exec("BEGIN"); for (let s = 1; s <= N; s++) { const d = new Uint8Array(SEG); for (let i = 0; i < SEG; i += 4096) d[i] = s; ins.run(s, new Uint8Array(4), d); } db.exec("COMMIT");
const sub = db.prepare("SELECT substr(d, ?, ?) AS x FROM seg WHERE s = ?"), whole = db.prepare("SELECT d FROM seg WHERE s = ?");
const K = 32; // blocks moved per segment
let t = performance.now(), ok = 0;
for (let s = 1; s <= N; s++) for (let k = 0; k < K; k++) { const x = sub.get(k * 4096 + 1, 4096, s).x; ok += x[0] === s ? 1 : 0; }
const tSub = performance.now() - t; t = performance.now(); let ok2 = 0;
for (let s = 1; s <= N; s++) { const d = whole.get(s).d; for (let k = 0; k < K; k++) ok2 += d.subarray(k * 4096, k * 4096 + 4096)[0] === s ? 1 : 0; }
const tWhole = performance.now() - t;
console.log(JSON.stringify({ segs: N, blocksPerSeg: K, substrMs: +tSub.toFixed(1), perSegReadMs: +tWhole.toFixed(1), ratio: +(tSub / tWhole).toFixed(1), ok, ok2 }));
