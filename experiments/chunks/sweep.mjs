#!/usr/bin/env node
// sweep.mjs <grid.json> [outdir]: run every point of a grid on fresh VMs over local cf dev instances (or prod with
// BASE=https://...), in parallel across instances, and write <outdir>/<grid>.{json,csv,md}.
//
// grid: { name, workload, golden, instances: [1..8], base: {DiskConfig...}, points: [{id, disk: {...}}],
//         passes: ["cold"] | ["cold","warm"], jobs?: "<regex>" (mpl subset), params?: {...}, seed?: n }
// Workloads: mpl (the 125 jobs of mpl-jobs.json, or the subset), hog (random-access working set of
// params.ws MiB), npm, tsc, issue14, seqwrite (params.mib), cmd (params.cmd), wp (drops/wp).
// Each point: VMs `chunks-local-<grid>-<point>-<k>` (a new run id per sweep, so cold is cold), prepared lazily on the
// golden, one VM per instance at a time (workerd runs one thread per process).
// Columns: wall, busy, rows written/read (cursor counters), stored bytes (VM databaseSize), $/run, peak workerd
// RSS (ps; the isolate-memory proxy, local only), sync p50/p99 (store.ts), pass/fail, resets.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const S = "$S";
const DEVS = `${S}/chunks-devs`;
const grid = JSON.parse(readFileSync(process.argv[2], "utf8"));
const outDir = process.argv[3] ?? `${S}/drops/chunks/sweeps`;
mkdirSync(outDir, { recursive: true });
const PROD = process.env.BASE; // e.g. https://unkernel-chunks.<acct>.workers.dev (token from PROD_TOKEN_FILE)
const tok = PROD ? readFileSync(process.env.PROD_TOKEN_FILE, "utf8").match(/^RUN_TOKEN=(.*)$/m)[1].trim() : readFileSync(`${DEVS}/tok.vars`, "utf8").match(/RUN_TOKEN=(.*)/)[1].trim();
const base = (i) => PROD ?? `http://127.0.0.1:${9170 + i}`;
const runId = (process.env.RUN_ID ?? Date.now().toString(36)).slice(-6);
const prefix = PROD ? "chunks" : "chunks-local";
const freeGiB = () => { try { return Number(execFileSync("df", ["-k", "/private/tmp"], { encoding: "utf8" }).trim().split("\n").at(-1).split(/\s+/)[3]) / 1048576; } catch { return 99; } };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function call(i, method, path, body) {
	for (let attempt = 0; ; attempt++) {
		try {
			const r = await fetch(base(i) + path, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(4 * 3600e3) });
			const t = (await r.text()).trim();
			try { return JSON.parse(t.split("\n").filter(Boolean).at(-1) ?? "{}"); } catch { return { failed: `HTTP ${r.status}: ${t.slice(0, 300)}` }; }
		} catch (e) { if (attempt >= 3) return { failed: String(e) }; await new Promise((r) => setTimeout(r, 3000)); }
	}
}

// --- RSS sampler: workerd processes, by the dev dir they run in (local only).
const rss = new Map(); // instance -> peak KiB
let rssTimer;
function workerdPids() {
	const out = new Map();
	let ps = "";
	try { ps = execFileSync("pgrep", ["-f", "workerd serve"], { encoding: "utf8" }); } catch { return out; }
	for (const pid of ps.split("\n").filter(Boolean)) {
		try {
			const cwd = execFileSync("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"], { encoding: "utf8" }).split("\n").find((l) => l.startsWith("n"))?.slice(1) ?? "";
			const m = /chunks-devs\/d(\d+)/.exec(cwd);
			if (m) out.set(Number(m[1]), pid);
		} catch { /* gone */ }
	}
	return out;
}
let pids = new Map();
function sampleRss() {
	if (PROD) return;
	if (!pids.size) pids = workerdPids();
	for (const [i, pid] of pids) {
		try {
			const kb = Number(execFileSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf8" }).trim());
			if (kb > (rss.get(i) ?? 0)) rss.set(i, kb);
		} catch { pids.clear(); }
	}
}

// --- workloads
const mplJobs = JSON.parse(readFileSync(`${S}/chunks-sweep/mpl-jobs.json`, "utf8"));
const MPL = "/data/w/mpl";
const hogJs = (ws, touches, seed) => `
const W=${ws}, T=${touches}; let x=${seed}>>>0||1; const r=()=>{x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;return x>>>=0;};
const P=W*256, buf=Buffer.allocUnsafe(W<<20), tpl=Buffer.alloc(65536); for(let i=0;i<65536;i+=4) tpl.writeUInt32LE(r(),i);
const t0=Date.now(); for(let p=0;p<P;p++){ tpl.copy(buf,p*4096,(p%16)*4096,(p%16)*4096+4096); buf.writeUInt32LE(p,p*4096); }
const t1=Date.now(); let bad=0; for(let i=0;i<T;i++){ const p=r()%P, o=p*4096; if(buf.readUInt32LE(o)!==p+(buf.readUInt32LE(o+4)===0xfeedf00d?1:0)*0) bad++; buf.writeUInt32LE(0xfeedf00d,o+4); }
let ok=0; for(let p=0;p<P;p++) if(buf.readUInt32LE(p*4096)===p) ok++;
console.log(JSON.stringify({hog:{ws:W,pages:P,touches:T,fillMs:t1-t0,touchMs:Date.now()-t1,bad,ok,okAll:ok===P&&bad===0}}));`;
function workload(g, pt) {
	const p = { ...(g.params ?? {}), ...(pt.params ?? {}) };
	switch (g.workload) {
		case "mpl": {
			const re = g.jobs ? new RegExp(g.jobs) : null;
			return mplJobs.filter((j) => !re || re.test(j.name)).map((j) => ({ ...j, disk: { memoryMiB: j.memoryMiB, ...(j.swap ? {} : {}) } }));
		}
		case "hog": {
			const b64 = Buffer.from(hogJs(p.ws, p.touches ?? 50000, g.seed ?? 1)).toString("base64");
			return [{ name: `hog-${p.ws}`, mode: p.mode ?? "run", timeoutSec: p.timeoutSec ?? 3600, cmd: `echo ${b64} | base64 -d > /tmp/hog.js && node /tmp/hog.js; rc=$?; grep -E 'pswp(in|out)' /proc/vmstat | tr '\\n' ' '; exit $rc` }];
		}
		case "npm": return [{ name: "npm-ci", mode: p.mode ?? "run", timeoutSec: 3600, cmd: `cd ${MPL} && rm -rf node_modules && npm ci --ignore-scripts --no-audit --no-fund --maxsockets=1 > /tmp/npm.log 2>&1; rc=$?; tail -c 600 /tmp/npm.log; du -sh node_modules; exit $rc` }];
		case "tsc": return [{ name: "tsc", mode: p.mode ?? "run", timeoutSec: 3600, cmd: `cd ${MPL} && export PATH=$PWD/node_modules/.bin:$PATH && /usr/bin/time -v tsc -p . > /tmp/tsc.log 2>&1; rc=$?; tail -c 1500 /tmp/tsc.log; exit $rc` }];
		case "issue14": { const j = mplJobs.find((x) => x.name === "test:issue14"); return [{ ...j, mode: p.mode ?? j.mode }]; }
		case "seqwrite": return [{ name: `seqwrite-${p.mib}`, mode: p.mode ?? "run", timeoutSec: 3600, cmd: `t0=$(date +%s); yes 0123456789abcdefghijklmnopqrstuvwxyz | head -c ${p.mib}M > /data/w/big && sync; t1=$(date +%s); ls -la /data/w/big; rm /data/w/big; sync; echo "seqwrite ${p.mib} MiB in $((t1-t0)) s"; df -h /data | tail -1` }];
		case "cmd": return [{ name: p.name ?? "cmd", mode: p.mode ?? "run", timeoutSec: p.timeoutSec ?? 3600, cmd: p.cmd }];
		case "wp": { const w = JSON.parse(readFileSync(`${S}/drops/wp/harness.json`, "utf8")); return w.jobs; }
		default: throw new Error(`workload ${g.workload}?`);
	}
}

// --- one job on one VM
async function runJob(i, vm, j, disk) {
	const t0 = Date.now();
	if ((j.mode ?? "run") === "job") {
		const st = await call(i, "POST", `/job/${vm}`, { cmds: [j.cmd], memoryMiB: disk.memoryMiB ?? j.memoryMiB, timeoutSec: Math.max(j.timeoutSec ?? 0, 7200), maxHops: j.maxHops ?? 60, disk });
		if (!st.id) return { name: j.name, pass: false, note: `jobStart: ${JSON.stringify(st).slice(0, 300)}`, wallMs: Date.now() - t0, rows: 0, reads: 0 };
		for (;;) {
			await new Promise((r) => setTimeout(r, 10000));
			sampleRss();
			const s = await call(i, "GET", `/job/${vm}/${st.id}`);
			if (s.state && s.state !== "running") {
				const hops = s.hopLog ?? [];
				const syncs = hops.map((h) => h.disk?.sync).filter(Boolean);
				return { name: j.name, mode: "job", pass: s.state === "done" && s.rc === 0, rc: s.rc, state: s.state, wallMs: Date.now() - t0, busyMs: hops.reduce((a, h) => a + (h.wallMs ?? 0), 0), rows: s.rowsWritten ?? 0, reads: 0, hops: hops.length,
					died: hops.filter((h) => !h.end).length, sync: syncs, read: hops.map((h) => h.disk?.read).filter(Boolean), host: Math.max(0, ...hops.map((h) => h.disk?.maxHostBytes ?? 0)), golden: hops.at(-1)?.disk?.golden, store: hops.map((h) => h.disk?.store).filter(Boolean), tail: String(s.outTail ?? "").slice(-400), config: s.config };
			}
		}
	}
	const r = await call(i, "POST", `/run/${vm}`, { cmds: [j.cmd], memoryMiB: disk.memoryMiB ?? j.memoryMiB, timeoutSec: j.timeoutSec ?? 3600, disk });
	const res = r.results?.[0];
	return { name: j.name, mode: "run", pass: r.done === true && res?.code === 0, rc: res?.code, wallMs: Date.now() - t0, busyMs: r.elapsedMs ?? 0, rows: r.rowsWritten ?? 0, reads: r.rowsRead ?? 0, recycles: r.recycles ?? 0,
		note: r.failed ?? r.error?.slice(0, 300), sync: r.disk?.sync ? [r.disk.sync] : [], read: r.disk?.read ? [r.disk.read] : [], host: r.disk?.maxHostBytes ?? 0, golden: r.disk?.golden, store: r.disk?.store ? [r.disk.store] : [], tail: String(res?.out ?? "").slice(-400), config: r.config, compact: r.compact };
}

// --- one point: shards over the instances, a queue of jobs (heaviest first), reset before each job
async function runPoint(g, pt, insts) {
	const disk = { ...(g.base ?? {}), ...(pt.disk ?? {}) };
	const jobs = workload(g, pt).sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0));
	// One VM per instance slot, reused across points and wiped (uncounted) before each: the local disk is small.
	const shards = insts.map((i, k) => ({ i, vm: `${prefix}-${g.name}-${runId}-s${i}-${k}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) }));
	for (const sh of shards) { await call(sh.i, "POST", `/ci/vm/${sh.vm}/wipe`); await new Promise((r) => setTimeout(r, 300)); }
	const passes = [];
	for (const pass of g.passes ?? ["cold"]) {
		const q = [...jobs], results = [], prep = [];
		const t0 = Date.now();
		await Promise.all(shards.map(async (sh) => {
			for (;;) {
				const j = q.shift();
				if (!j) return;
				// The Mac's disk filled once (SQLITE_FULL): wait while under 5 GiB free.
				while (!PROD && freeGiB() < 5) { log(`disk: ${freeGiB().toFixed(1)} GiB free, waiting`); await new Promise((r) => setTimeout(r, 30000)); }
				const pr = await call(sh.i, "POST", `/ci/vm/${sh.vm}/prepare`, { golden: g.golden, disk });
				prep.push({ vm: sh.vm, rows: pr.rowsWritten ?? 0, reused: pr.reused, ms: pr.resetMs ?? pr.ms, failed: pr.failed });
				const r = await runJob(sh.i, sh.vm, j, disk);
				sampleRss();
				log(`${g.name} ${pt.id} ${pass} ${j.name}: ${r.pass ? "pass" : "FAIL"} ${Math.round(r.wallMs / 1000)} s rows ${r.rows}${r.pass ? "" : " " + (r.note ?? r.tail?.slice(-160) ?? "")}`);
				results.push(r);
			}
		}));
		const wallMs = Date.now() - t0;
		// stored bytes: each shard's databaseSize after the pass
		const info = await Promise.all(shards.map((sh) => call(sh.i, "GET", `/ci/vm/${sh.vm}/info`)));
		passes.push({ pass, wallMs, results, prep, stored: info.reduce((a, x) => a + (x.databaseSize ?? 0), 0), info });
	}
	return { id: pt.id, disk, passes };
}

function pct(a, f) { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(f * s.length))] : null; }
const COST = { row: 1e-6, read: 1e-9, gbS: 12.5e-6, r2read: 0.36e-6 };
function summarize(pt, ps, rssPeak, rssBase) {
	const rows = ps.results.reduce((a, r) => a + r.rows, 0) + ps.prep.reduce((a, p) => a + p.rows, 0);
	const reads = ps.results.reduce((a, r) => a + (r.reads ?? 0), 0);
	const busy = ps.results.reduce((a, r) => a + (r.busyMs ?? r.wallMs), 0);
	const syncs = ps.results.flatMap((r) => r.sync ?? []);
	const reads_ = ps.results.flatMap((r) => r.read ?? []).filter((x) => x.n > 0);
	// Swap traffic the workload printed (hog: /proc/vmstat pswpin/pswpout, pages).
	const sw = ps.results.map((r) => /pswpin (\d+) pswpout (\d+)/.exec(r.tail ?? "")).filter(Boolean);
	const swOutGiB = sw.reduce((a, m) => a + Number(m[2]), 0) * 4096 / 2 ** 30, swInGiB = sw.reduce((a, m) => a + Number(m[1]), 0) * 4096 / 2 ** 30;
	const goldenGets = ps.results.reduce((a, r) => a + (r.store ?? []).reduce((b, s) => b + (s.r2Chunks ?? 0), 0), 0);
	const goldenMB = ps.results.reduce((a, r) => a + (r.store ?? []).reduce((b, s) => b + (s.r2Bytes ?? 0), 0), 0) / 1e6;
	const usd = rows * COST.row + reads * COST.read + (busy / 1000) * 0.125 * COST.gbS + goldenGets * COST.r2read;
	return {
		point: pt.id, pass: ps.pass, layout: pt.disk.layout ?? "default", wall_s: +(ps.wallMs / 1000).toFixed(0), busy_s: +(busy / 1000).toFixed(0),
		rows_written: rows, rows_prepare: ps.prep.reduce((a, p) => a + p.rows, 0), rows_read: reads, golden_gets: goldenGets, golden_mb: +goldenMB.toFixed(1), stored_mb: +(ps.stored / 1e6).toFixed(1),
		usd: +usd.toFixed(4), usd_rows: +(rows * COST.row).toFixed(4), rss_peak_mb: rssPeak ? +(rssPeak / 1024).toFixed(0) : null,
		rss_delta_mb: rssPeak && rssBase ? +((rssPeak - rssBase) / 1024).toFixed(0) : null,
		// workerd RSS growth over the idle instance, beyond guest RAM: the isolate-headroom proxy (flag > 128 MB).
		host_over_guest_mb: rssPeak && rssBase ? +((rssPeak - rssBase) / 1024 - (pt.disk.memoryMiB ?? Math.max(...ps.results.map((r) => r.config?.memoryMiB ?? 96)))).toFixed(0) : null,
		host_disk_peak_mb: +(Math.max(0, ...ps.results.map((r) => r.host ?? 0)) / 1e6).toFixed(1),
		swap_out_gib: sw.length ? +swOutGiB.toFixed(3) : null, swap_in_gib: sw.length ? +swInGiB.toFixed(3) : null,
		rows_per_gib_swapout: sw.length && swOutGiB > 0.01 ? Math.round(ps.results.reduce((a, r) => a + r.rows, 0) / swOutGiB) : null,
		read_p50_ms: reads_.length ? pct(reads_.map((s) => s.p50), 0.5) : null, read_p99_ms: reads_.length ? Math.max(...reads_.map((s) => s.p99)) : null,
		sync_p50_ms: pct(syncs.map((s) => s.p50), 0.5), sync_p99_ms: syncs.length ? Math.max(...syncs.map((s) => s.p99)) : null,
		jobs: ps.results.length, passed: ps.results.filter((r) => r.pass).length, failed: ps.results.filter((r) => !r.pass).map((r) => r.name).join(" "),
		resets: ps.results.reduce((a, r) => a + (r.recycles ?? 0) + (r.died ?? 0), 0), hops: ps.results.reduce((a, r) => a + (r.hops ?? 0), 0),
	};
}

const t0 = Date.now();
const insts = grid.instances ?? [1];
// A warm-up run per instance first, so the RSS baseline includes the compiled kernel and an isolate that has run a guest.
const warm = (i) => call(i, "POST", `/run/${prefix}-warm-${i}`, { cmds: ["true"], memoryMiB: 48, disk: { swapMiB: 0 } });
await Promise.all(insts.map(warm));
rssTimer = setInterval(sampleRss, 2000);
const points = [];
// After every point: what is done so far (a sweep cut short keeps its points).
const partial = () => writeFileSync(`${outDir}/${grid.name}.partial.json`, JSON.stringify({ grid, runId, local: !PROD, points: points.map((p) => ({ ...p, rss: [...p.rss], base: [...p.base] })) }));
// mpl spreads one point over all instances; the single-VM workloads run one point per instance, in parallel.
if (grid.workload === "mpl") {
	for (const pt of grid.points) { await Promise.all(insts.map(warm)); rss.clear(); sampleRss(); const base = new Map(rss); points.push({ pt: await runPoint(grid, pt, insts), rss: new Map(rss), base }); partial(); }
} else {
	const q = [...grid.points];
	await Promise.all(insts.map(async (i) => {
		for (;;) {
			const pt = q.shift();
			if (!pt) return;
			await warm(i); rss.set(i, 0); sampleRss(); const b0 = rss.get(i);
			const r = await runPoint(grid, pt, [i]);
			points.push({ pt: r, rss: new Map([[i, rss.get(i)]]), base: new Map([[i, b0]]) }); partial();
		}
	}));
}
clearInterval(rssTimer);
const rows = [];
for (const { pt, rss: rr, base: bb } of points) for (const ps of pt.passes) rows.push(summarize(pt, ps, Math.max(0, ...rr.values()), Math.min(...[...bb.values()].filter(Boolean))));
for (const r of rows) r.flag = r.host_over_guest_mb > 128 ? "RSS>128MB headroom" : "";
const name = grid.name;
writeFileSync(`${outDir}/${name}.json`, JSON.stringify({ grid, runId, startedAt: new Date(t0).toISOString(), wallS: (Date.now() - t0) / 1000, local: !PROD, rows, points }, null, 1));
const cols = Object.keys(rows[0] ?? {});
writeFileSync(`${outDir}/${name}.csv`, [cols.join(","), ...rows.map((r) => cols.map((c) => JSON.stringify(r[c] ?? "")).join(","))].join("\n") + "\n");
const md = [`# ${name} (${PROD ? "production" : "local cf dev"}, run ${runId})`, "", `workload ${grid.workload}${grid.jobs ? ` /${grid.jobs}/` : ""}, golden ${grid.golden}, instances ${insts.length}, base ${JSON.stringify(grid.base ?? {})}`, "",
	PROD ? "" : "Local: wall, busy and sync latency do not carry over to production (Mac ~197 MIPS vs prod 90-100; local SQLite fsync); storage timeouts, platform resets and clock freezes do not occur locally. rss_peak_mb is the workerd process (all its isolates). Rows, stored bytes and $ from rows do carry over.", "",
	`| ${cols.join(" | ")} |`, `|${cols.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${cols.map((c) => r[c] ?? "").join(" | ")} |`), ""].join("\n");
writeFileSync(`${outDir}/${name}.md`, md);
console.log(md);
