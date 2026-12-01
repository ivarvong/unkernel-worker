#!/usr/bin/env node
// The docs/fastapi/README.md matrix against the Worker: for each case x concurrency, GET /vm/<vm>/web before and after
// (this object's SQLite rows written, data-disk store saves/rows/bytes) and the bench line. URL, RUN_TOKEN from env.
// usage: fastapi-matrix.mjs <vm> <n> [cases=health,get,post] [cs=1,8,16]  -> JSON lines on stdout
import { execFileSync } from "node:child_process";
const { URL: url, RUN_TOKEN: token } = process.env;
const [vm, nArg, casesArg = "health,get,post", csArg = "1,8,16"] = process.argv.slice(2);
const auth = { authorization: `Bearer ${token}` };
const stats = async () => (await fetch(`${url}/vm/${vm}/web`, { headers: auth })).json();
const pick = (s) => ({ rows: s.acct?.rows ?? 0, saves: s.store?.saves ?? 0, segRows: s.store?.rows ?? 0, blocks: s.store?.blocks ?? 0, bytes: s.store?.bytes ?? 0, flushes: s.disk?.flushes ?? 0 });
const bench = new URL("./fastapi-bench.mjs", import.meta.url).pathname;
for (const k of casesArg.split(",")) for (const c of csArg.split(",").map(Number)) {
	const a = pick(await stats());
	const out = execFileSync(process.execPath, [bench, `${url}/vm/${vm}/http`, k, String(c), nArg], { env: { ...process.env, AUTH: "1" } }).toString().trim();
	await new Promise((r) => setTimeout(r, 1500)); // let the in-flight flush land
	const b = pick(await stats()), r = JSON.parse(out), n = r.n;
	const d = Object.fromEntries(Object.keys(a).map((key) => [key, b[key] - a[key]]));
	console.log(JSON.stringify({ ...r, perReq: { sqliteRows: +(d.rows / n).toFixed(2), storeSaves: +(d.saves / n).toFixed(3), storeRows: +(d.segRows / n).toFixed(3), blocks4k: +(d.blocks / n).toFixed(2), bytes: Math.round(d.bytes / n) }, delta: d }));
}
