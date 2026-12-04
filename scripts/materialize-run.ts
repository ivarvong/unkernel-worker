// Local harness: node scripts/materialize-run.ts <package-lock.json> <out.tar> <report.json> [os cpu libc]
// Runs src/ci-server/materialize.ts with real fetch, streams the tar to disk, samples memory every 20 ms.
import { createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { materialize, cacheKey, type Libc } from "../src/ci-server/materialize.ts";

const [lockPath, outPath, reportPath, os = "linux", cpu = "arm64", libc = "glibc"] = process.argv.slice(2);
if (lockPath === undefined || outPath === undefined || reportPath === undefined) throw new Error("usage: materialize-run.ts <lock> <out.tar> <report.json> [os cpu libc]");
if (libc !== "glibc" && libc !== "musl") throw new Error("libc must be glibc|musl");
const platform = { os, cpu, libc: libc as Libc };

const peak = { rss: 0, heapUsed: 0, arrayBuffers: 0, external: 0 };
// MEMGC=1 (with --expose-gc): collect before each sample, so peaks are live bytes, not GC lag
const gc = process.env.MEMGC === "1" ? (globalThis as { gc?: () => void }).gc : undefined;
const sample = () => {
	gc?.();
	const m = process.memoryUsage();
	peak.rss = Math.max(peak.rss, m.rss);
	peak.heapUsed = Math.max(peak.heapUsed, m.heapUsed);
	peak.arrayBuffers = Math.max(peak.arrayBuffers, m.arrayBuffers);
	peak.external = Math.max(peak.external, m.external);
};
sample();
const base = { ...peak };
const timer = setInterval(sample, 20);

const lockBytes = await readFile(lockPath);
// SINK=null discards output (isolates the materializer's own memory from the fs write queue)
const w = process.env.SINK === "null" ? new WritableStream<Uint8Array>().getWriter() : Writable.toWeb(createWriteStream(outPath)).getWriter();
const t0 = performance.now();
const report = await materialize(lockBytes.toString("utf8"), platform, w);
await w.close();
const wallS = (performance.now() - t0) / 1000;
clearInterval(timer);
sample();
const out = { key: await cacheKey(new Uint8Array(lockBytes), platform), platform, wallS, memBaseline: base, memPeak: peak, ...report };
await writeFile(reportPath, JSON.stringify(out, null, 2));
const { skipped, installScripts, warnings, ...rest } = out;
console.log(JSON.stringify({ ...rest, skipped: skipped.length, installScripts: installScripts.map((s) => `${s.path} ${JSON.stringify(s.scripts)}`), warnings: warnings.slice(0, 10) }, null, 1));
