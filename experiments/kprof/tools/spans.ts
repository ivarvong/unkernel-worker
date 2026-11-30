// SPDX-License-Identifier: MIT
// spans.ts <log.kwtel.gz> <bench.json> <out-prefix> [folded]: per-request span trees from kernel events alone
// (the bench's client -> nginx -> FastCGI over the Unix socket -> php-fpm -> MariaDB's Unix socket), with CPU,
// swap-in waits, block I/O and DB time per request; the check against the bench's own numbers; OTLP JSON.
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const [logPath, benchPath, out, foldedPath] = process.argv.slice(2);
const b = gunzipSync(readFileSync(logPath!));
const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
const bench = JSON.parse(readFileSync(benchPath!, "utf8"));
const dec = new TextDecoder();
const cstr = (at: number, n: number) => { const u = b.subarray(at, at + n); const z = u.indexOf(0); return dec.decode(z < 0 ? u : u.subarray(0, z)); };

interface Sock { ts: number; tid: number; tgid: number; op: number; fam: number; fd: number; ret: number; dur: number; sk: bigint; peer: bigint; lport: number; rport: number }
interface Sys { ts: number; tid: number; nr: number; ret: number; dur: number }
interface Fault { ts: number; tid: number; dur: number; major: boolean }
interface Vm { ts: number; tid: number; nr: number; ev: number[] }
interface Blk { ts: number; tid: number; id: bigint; op: number; phase: number; bytes: number }
interface Sw { ts: number; prev: number; next: number; comm: string; prevState: number }
interface Samp { ts: number; tid: number; stack: number }
const socks: Sock[] = [], syss: Sys[] = [], faults: Fault[] = [], vms: Vm[] = [], blks: Blk[] = [], sws: Sw[] = [], samps: Samp[] = [];
const comm = new Map<number, string>(), tgidOf = new Map<number, number>();
let period = 0;
for (let p = 0; p + 16 <= b.length;) {
	const type = dv.getUint16(p, true), len = dv.getUint16(p + 2, true);
	if (len < 16) break;
	const tid = dv.getUint32(p + 4, true), ts = Number(dv.getBigUint64(p + 8, true)), q = p + 16;
	switch (type) {
	case 13: period = Number(dv.getBigUint64(q, true)); break;
	case 2: { const next = dv.getUint32(q, true); const c = cstr(q + 32, 16); comm.set(next, c); tgidOf.set(next, dv.getUint32(q + 4, true)); sws.push({ ts, prev: tid, next, comm: c, prevState: dv.getUint32(q + 12, true) }); break; }
	case 3: comm.set(tid, cstr(q + 8, 16)); break;
	case 5: syss.push({ ts, tid, nr: dv.getUint32(q, true), ret: Number(dv.getBigInt64(q + 8, true)), dur: Number(dv.getBigUint64(q + 16, true)) }); break;
	case 6: faults.push({ ts, tid, dur: Number(dv.getBigUint64(q + 8, true)), major: (dv.getUint32(q + 24, true) & 0x10) !== 0 }); break;
	case 7: { const ev: number[] = []; for (let i = 0; i < 6; i++) ev.push(dv.getUint32(q + 8 + 4 * i, true)); vms.push({ ts, tid, nr: dv.getInt32(q, true), ev }); break; }
	case 8: socks.push({ ts, tid, tgid: dv.getUint32(q + 60, true), op: dv.getUint16(q, true), fam: dv.getUint16(q + 2, true), fd: dv.getUint32(q + 4, true), ret: Number(dv.getBigInt64(q + 8, true)), dur: Number(dv.getBigUint64(q + 16, true)), sk: dv.getBigUint64(q + 24, true), peer: dv.getBigUint64(q + 32, true), lport: dv.getUint16(q + 56, true), rport: dv.getUint16(q + 58, true) }); break;
	case 9: blks.push({ ts, tid, id: dv.getBigUint64(q, true), op: dv.getUint8(q + 22), phase: dv.getUint8(q + 23), bytes: dv.getUint32(q + 16, true) }); break;
	case 101: samps.push({ ts, tid, stack: dv.getUint32(q + 4, true) }); break;
	}
	p += len;
}
// A VM record is a per-CPU delta over the syscall or fault just before it (same tid): exact only if the task did
// not switch out meanwhile (else other tasks' events are in it). Keep those with a known, switch-free interval.
interface Iv { tid: number; a: number; z: number }
const lastIv = new Map<number, Iv>();
const ivOf = new Map<Vm, Iv>();
{
	let si = 0, fi = 0, vi = 0;
	const all: { ts: number; k: number; i: number }[] = [];
	for (let i = 0; i < syss.length; i++) all.push({ ts: syss[i]!.ts + syss[i]!.dur, k: 0, i });
	for (let i = 0; i < faults.length; i++) all.push({ ts: faults[i]!.ts + faults[i]!.dur, k: 1, i });
	for (let i = 0; i < vms.length; i++) all.push({ ts: vms[i]!.ts, k: 2, i });
	all.sort((x, y) => x.ts - y.ts || x.k - y.k);
	for (const e of all) {
		if (e.k === 0) { const x = syss[e.i]!; lastIv.set(x.tid, { tid: x.tid, a: x.ts, z: x.ts + x.dur }); }
		else if (e.k === 1) { const x = faults[e.i]!; lastIv.set(x.tid, { tid: x.tid, a: x.ts, z: x.ts + x.dur }); }
		else { const v = vms[e.i]!; const iv = lastIv.get(v.tid); if (iv) ivOf.set(v, iv); }
	}
	void si; void fi; void vi;
}
const swOut = new Map<number, number[]>();
for (const s of sws) (swOut.get(s.prev) ?? swOut.set(s.prev, []).get(s.prev)!).push(s.ts);
const switchedIn = (iv: Iv) => (swOut.get(iv.tid) ?? []).some((t) => t > iv.a && t < iv.z);
// Only faults' deltas: a syscall's per-CPU delta also takes in what interrupts and other tasks did around it (in a
// WordPress run they sum to 14x the true zswpin total); a fault's swap-in is its own (the fault records sum below it).
const exactVm = vms.filter((v) => { const iv = ivOf.get(v); return v.nr === -1 && iv && !switchedIn(iv); });
const S = { ACCEPT: 1, CONNECT: 2, READ: 3, WRITE: 4, CLOSE: 5 };
const AF_UNIX = 1;
const ms = (ns: number) => +(ns / 1e6).toFixed(3);

// Running intervals per tid from the switch records.
const runs = new Map<number, [number, number][]>();
{
	let cur = -1, since = 0;
	for (const s of sws) {
		if (cur >= 0 && cur === s.prev) (runs.get(cur) ?? runs.set(cur, []).get(cur)!).push([since, s.ts]);
		cur = s.next; since = s.ts;
	}
}
function runIn(tid: number, a: number, z: number): number {
	let t = 0;
	for (const [s, e] of runs.get(tid) ?? []) { const lo = Math.max(s, a), hi = Math.min(e, z); if (hi > lo) t += hi - lo; }
	return t;
}

// The requests: the bench client's connects to :80, in order.
const clientConnects = socks.filter((s) => s.op === S.CONNECT && s.fam !== AF_UNIX && s.rport === 80);
const warm = bench.params?.warm ?? 20, n = bench.params?.n ?? 100;
interface Span { name: string; start: number; end: number; tid?: number; attrs: Record<string, unknown>; kids: Span[] }
interface Req { i: number; measured: boolean; root: Span; tids: Map<number, [number, number][]>; cpu: Record<string, number>; swapWaitNs: number; swapIns: number; zswapIns: number; swapOuts: number; majFaults: number; blk: { reads: number; writes: number; bytes: number; ioNs: number }; dbNs: number; fcgiNs: number; samples: Map<number, number> }
const reqs: Req[] = [];
const addWin = (m: Map<number, [number, number][]>, tid: number, a: number, z: number) => (m.get(tid) ?? m.set(tid, []).get(tid)!).push([a, z]);
for (let i = 0; i < clientConnects.length; i++) {
	const c = clientConnects[i]!;
	const cclose = socks.find((s) => s.op === S.CLOSE && s.sk === c.sk && s.tid === c.tid && s.ts >= c.ts);
	const end = cclose ? cclose.ts + cclose.dur : c.ts;
	const root: Span = { name: `GET (request ${i})`, start: c.ts, end, tid: c.tid, attrs: { "client.port": c.lport }, kids: [] };
	const tids = new Map<number, [number, number][]>();
	const r: Req = { i, measured: i >= warm && i < warm + n, root, tids, cpu: {}, swapWaitNs: 0, swapIns: 0, zswapIns: 0, swapOuts: 0, majFaults: 0, blk: { reads: 0, writes: 0, bytes: 0, ioNs: 0 }, dbNs: 0, fcgiNs: 0, samples: new Map() };
	// nginx: the accept of this connection (its remote port is the client's local port).
	const acc = socks.find((s) => s.op === S.ACCEPT && s.lport === 80 && s.rport === c.lport && s.ts + s.dur >= c.ts);
	if (acc) {
		const nstart = acc.ts + acc.dur;
		const nclose = socks.find((s) => s.op === S.CLOSE && s.sk === acc.sk && s.tgid === acc.tgid && s.ts >= nstart);
		const nend = nclose ? nclose.ts + nclose.dur : end;
		const ng: Span = { name: "nginx", start: nstart, end: nend, tid: acc.tid, attrs: { comm: comm.get(acc.tid), tid: acc.tid }, kids: [] };
		root.kids.push(ng);
		addWin(tids, acc.tid, nstart, nend);
		const nreads = socks.filter((s) => s.sk === acc.sk && s.tgid === acc.tgid && s.op === S.READ && s.ts >= nstart && s.ts <= nend);
		const nwrites = socks.filter((s) => s.sk === acc.sk && s.tgid === acc.tgid && s.op === S.WRITE && s.ts >= nstart && s.ts <= nend);
		if (nwrites.length) ng.kids.push({ name: "response write", start: nwrites[0]!.ts, end: nwrites.at(-1)!.ts + nwrites.at(-1)!.dur, attrs: { bytes: nwrites.reduce((a, s) => a + Math.max(0, s.ret), 0), writes: nwrites.length }, kids: [] });
		ng.attrs["request.bytes"] = nreads.reduce((a, s) => a + Math.max(0, s.ret), 0);
		// FastCGI: nginx's connect to the php-fpm socket during this request.
		const fc = socks.find((s) => s.op === S.CONNECT && s.fam === AF_UNIX && s.tgid === acc.tgid && s.ts >= acc.ts && s.ts <= nend);
		if (fc) {
			const fclose = socks.find((s) => s.op === S.CLOSE && s.sk === fc.sk && s.tgid === fc.tgid && s.ts >= fc.ts);
			const fend = fclose ? fclose.ts + fclose.dur : nend;
			const fs: Span = { name: "fastcgi (unix)", start: fc.ts, end: fend, tid: fc.tid, attrs: {}, kids: [] };
			ng.kids.push(fs);
			r.fcgiNs = fend - fc.ts;
			const pacc = socks.find((s) => s.op === S.ACCEPT && s.sk === fc.peer && s.ts + s.dur >= fc.ts);
			if (pacc) {
				const pstart = pacc.ts + pacc.dur;
				const pclose = socks.find((s) => s.op === S.CLOSE && s.sk === pacc.sk && s.tid === pacc.tid && s.ts >= pstart);
				const pend = pclose ? pclose.ts + pclose.dur : fend;
				const ph: Span = { name: "php-fpm", start: pstart, end: pend, tid: pacc.tid, attrs: { comm: comm.get(pacc.tid), tid: pacc.tid }, kids: [] };
				fs.kids.push(ph);
				addWin(tids, pacc.tid, pstart, pend);
				// MariaDB: php's connects to the server's socket.
				for (const dc of socks.filter((s) => s.op === S.CONNECT && s.tid === pacc.tid && s.ts >= pstart && s.ts <= pend && s.sk !== pacc.sk)) {
					const dclose = socks.find((s) => s.op === S.CLOSE && s.sk === dc.sk && s.tid === dc.tid && s.ts >= dc.ts);
					const dend = dclose ? dclose.ts + dclose.dur : pend;
					const dreads = socks.filter((s) => s.sk === dc.sk && s.tid === dc.tid && s.op === S.READ && s.ts >= dc.ts && s.ts <= dend);
					const dwrites = socks.filter((s) => s.sk === dc.sk && s.tid === dc.tid && s.op === S.WRITE && s.ts >= dc.ts && s.ts <= dend);
					// php's wait for each result: its write of the query to the end of the read that returns data.
					let waitNs = 0;
					for (const w of dwrites) { const rd = dreads.find((x) => x.ts >= w.ts && x.ret > 0); if (rd) waitNs += rd.ts + rd.dur - w.ts; }
					r.dbNs += waitNs;
					const ds: Span = { name: "mariadb connection", start: dc.ts, end: dend, attrs: { queries: dwrites.length, "wait.ms": ms(waitNs), "bytes.in": dreads.reduce((a, s) => a + Math.max(0, s.ret), 0) }, kids: [] };
					ph.kids.push(ds);
					// The server side: the accepted socket's reads and writes, by its threads.
					const macc = socks.find((s) => s.op === S.ACCEPT && (dc.fam === AF_UNIX ? s.sk === dc.peer : s.rport === dc.lport) && s.ts + s.dur >= dc.ts);
					if (macc) {
						const msock = socks.filter((s) => s.sk === macc.sk && s.tgid === macc.tgid && s.ts >= macc.ts && s.ts <= dend);
						const mtids = new Set(msock.map((s) => s.tid));
						for (const t of mtids) addWin(tids, t, dc.ts, dend);
						ds.attrs["server.tids"] = [...mtids];
					}
					// Each query: php's write, then the read that returns its result.
					for (const w of dwrites) {
						const rd = dreads.find((x) => x.ts >= w.ts && x.ret > 0);
						if (rd) ds.kids.push({ name: "query", start: w.ts, end: rd.ts + rd.dur, attrs: { "bytes.out": w.ret, "bytes.in": rd.ret }, kids: [] });
					}
				}
			}
		}
	}
	reqs.push(r);
}

// Block requests: issue paired with its completion (ids are reused after completion).
const blkPairs: [Blk, number | undefined][] = [];
{
	const open = new Map<bigint, number>();
	for (const x of blks) {
		if (x.phase === 0) { open.set(x.id, blkPairs.length); blkPairs.push([x, undefined]); }
		else { const i = open.get(x.id); if (i !== undefined) { blkPairs[i]![1] = x.ts; open.delete(x.id); } }
	}
}
// Per-request totals over the request's tids and windows.
const inWin = (r: Req, tid: number, ts: number) => (r.tids.get(tid) ?? []).some(([a, z]) => ts >= a && ts <= z);
const group = (tid: number) => { const c = comm.get(tgidOf.get(tid) ?? tid) ?? comm.get(tid) ?? ""; return c.startsWith("php") ? "php" : c.startsWith("mariadb") || c.startsWith("mysqld") || c.startsWith("my") ? "mariadb" : c.startsWith("nginx") ? "nginx" : c; };
for (const r of reqs) {
	for (const [tid, ws] of r.tids) for (const [a, z] of ws) r.cpu[group(tid)] = (r.cpu[group(tid)] ?? 0) + runIn(tid, a, z);
	for (const f of faults) if (inWin(r, f.tid, f.ts) && f.major) { r.swapWaitNs += f.dur; r.majFaults++; }
	for (const v of exactVm) if (inWin(r, v.tid, v.ts)) { r.swapIns += v.ev[0]!; r.swapOuts += v.ev[1]! + v.ev[3]!; r.zswapIns += v.ev[2]!; }
	for (const [x, done] of blkPairs) {
		if (!inWin(r, x.tid, x.ts)) continue;
		if (x.op === 0) r.blk.reads++; else r.blk.writes++;
		r.blk.bytes += x.bytes;
		if (done) r.blk.ioNs += done - x.ts;
	}
	for (const s of samps) if (inWin(r, s.tid, s.ts)) r.samples.set(s.tid, (r.samples.get(s.tid) ?? 0) + 1);
}

const M = reqs.filter((r) => r.measured);
const avg = (f: (r: Req) => number) => M.length ? M.reduce((a, r) => a + f(r), 0) / M.length : 0;
const derived = {
	requests: M.length,
	latencyMs: ms(avg((r) => r.root.end - r.root.start)),
	cpuMs: { php: ms(avg((r) => r.cpu.php ?? 0)), mariadb: ms(avg((r) => r.cpu.mariadb ?? 0)), nginx: ms(avg((r) => r.cpu.nginx ?? 0)) },
	dbWaitMs: ms(avg((r) => r.dbNs)),
	swapInWaitMs: ms(avg((r) => r.swapWaitNs)),
	swapInsPerReq: +avg((r) => r.swapIns).toFixed(2),
	zswapInsPerReq: +avg((r) => r.zswapIns).toFixed(2),
	majFaultsPerReq: +avg((r) => r.majFaults).toFixed(2),
	blkPerReq: { reads: +avg((r) => r.blk.reads).toFixed(2), writes: +avg((r) => r.blk.writes).toFixed(2), kib: +(avg((r) => r.blk.bytes) / 1024).toFixed(1), ioMs: ms(avg((r) => r.blk.ioNs)) },
	samplesPerReq: +avg((r) => [...r.samples.values()].reduce((a, n) => a + n, 0)).toFixed(1),
};
// Whole-process CPU over the measured phase (what the bench measures: utime+stime of every process of the group / n).
let mStart = M[0]?.root.start ?? 0, mEnd = M.at(-1)?.root.end ?? 0;
const groupCpu: Record<string, number> = {};
for (const [tid] of runs) { const g = group(tid); if (["php", "mariadb", "nginx"].includes(g)) groupCpu[g] = (groupCpu[g] ?? 0) + runIn(tid, mStart, mEnd); }
// The bench client is a php process too: take it out of "php".
const clientTid = clientConnects[0]?.tid;
if (clientTid !== undefined) groupCpu.php = (groupCpu.php ?? 0) - runIn(clientTid, mStart, mEnd);
const derivedWhole = Object.fromEntries(Object.entries(groupCpu).map(([g, ns]) => [g, ms(ns / Math.max(1, M.length))]));
const bm = bench.measured ?? {}, bp = bench.perRequestMs ?? {};
const pct = (a: number, b: number) => (b ? +((100 * (a - b)) / b).toFixed(1) : null);
const check = {
	latencyMeanMs: { bench: bm.latencyMs?.mean, derived: derived.latencyMs, diffPct: pct(derived.latencyMs, bm.latencyMs?.mean) },
	wallPerReqMs: { bench: bp.wall, derived: ms((mEnd - mStart) / Math.max(1, M.length)), diffPct: pct((mEnd - mStart) / 1e6 / Math.max(1, M.length), bp.wall) },
	phpCpuMs: { bench: bp.php, derivedWholeProcess: derivedWhole.php, derivedInSpans: derived.cpuMs.php, diffPct: pct(derivedWhole.php ?? 0, bp.php) },
	mariadbCpuMs: { bench: bp.mariadb, derivedWholeProcess: derivedWhole.mariadb, derivedInSpans: derived.cpuMs.mariadb, diffPct: pct(derivedWhole.mariadb ?? 0, bp.mariadb) },
	nginxCpuMs: { bench: bp.nginx, derivedWholeProcess: derivedWhole.nginx, derivedInSpans: derived.cpuMs.nginx, diffPct: pct(derivedWhole.nginx ?? 0, bp.nginx) },
	requests: { bench: bm.requests, derived: M.length, clientConnects: clientConnects.length },
	swapIns: { benchPswpin: bench.swap?.pswpin, benchZswpin: bench.swap?.zswpin, derivedInSpans: M.reduce((a, r) => a + r.swapIns, 0), derivedZswapInSpans: M.reduce((a, r) => a + r.zswapIns, 0) },
};

// Span JSON (ms relative to the request start), the slowest-but-typical request (the median by latency) as the example.
const rel = (s: Span, t0: number): unknown => ({ name: s.name, startMs: ms(s.start - t0), durMs: ms(s.end - s.start), ...(s.tid ? { tid: s.tid } : {}), ...s.attrs, children: s.kids.map((k) => rel(k, t0)) });
const sorted = [...M].sort((a, b) => (a.root.end - a.root.start) - (b.root.end - b.root.start));
const pick = sorted[Math.floor(sorted.length / 2)];
const phases = (r: Req) => ({ totalMs: ms(r.root.end - r.root.start), cpuMs: Object.fromEntries(Object.entries(r.cpu).map(([k, v]) => [k, ms(v)])), dbWaitMs: ms(r.dbNs), swapInWaitMs: ms(r.swapWaitNs), majorFaults: r.majFaults, swapIns: r.swapIns, zswapIns: r.zswapIns, swapOuts: r.swapOuts, blockIo: { ...r.blk, ioMs: ms(r.blk.ioNs) }, samples: [...r.samples.values()].reduce((a, n) => a + n, 0) });
const result = { period, bench: { label: bench.label, rps: bm.rps, latencyMs: bm.latencyMs, perRequestMs: bp }, derived, derivedWholeProcessCpuMs: derivedWhole, check, example: pick && { request: pick.i, phases: phases(pick), tree: rel(pick.root, pick.root.start) },
	exampleMostSwapWait: (() => { const w = [...M].sort((a, b) => b.swapWaitNs - a.swapWaitNs)[0]; return w && w.swapWaitNs > 0 ? { request: w.i, phases: phases(w), tree: rel(w.root, w.root.start) } : null; })(), requests: M.map((r) => ({ i: r.i, ...phases(r) })) };
writeFileSync(out + ".spans.json", JSON.stringify(result, null, 1));

// OTLP JSON (one trace per request).
const hex = (v: number, w: number) => v.toString(16).padStart(w, "0").slice(-w);
let sid = 1;
const otlpSpans: unknown[] = [];
// Guest ns since boot -> Unix ns: the /run/ reply's start ("at", next to the bench JSON) plus its boot time.
let bootEpochNs = 0n;
try {
	const reply = JSON.parse(readFileSync(benchPath!.replace(/\.json$/, ".reply.json"), "utf8"));
	const at = Date.parse(reply.at);
	if (at) bootEpochNs = BigInt(at) * 1_000_000n;
} catch { /* relative times */ }
for (const r of M) {
	const trace = hex(r.i + 1, 32);
	const walk = (s: Span, parent: string | undefined) => {
		const id = hex(sid++, 16);
		otlpSpans.push({ traceId: trace, spanId: id, ...(parent ? { parentSpanId: parent } : {}), name: s.name, kind: parent ? 1 : 2,
			startTimeUnixNano: String(bootEpochNs + BigInt(Math.round(s.start))), endTimeUnixNano: String(bootEpochNs + BigInt(Math.round(s.end))),
			attributes: Object.entries(s.attrs).filter(([, v]) => v !== undefined).map(([k, v]) => ({ key: k, value: typeof v === "number" ? { doubleValue: v } : { stringValue: String(v) } })) });
		for (const k of s.kids) walk(k, id);
	};
	walk(r.root, undefined);
}
writeFileSync(out + ".otlp.json", JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "wordpress-guest (kwtel)" } }] }, scopeSpans: [{ scope: { name: "kwtel" }, spans: otlpSpans }] }] }));
console.log(JSON.stringify({ derived, check, example: result.example?.phases }, null, 1));
void foldedPath;

// ---- the flame graph of the measured requests: user stacks (samples in the request windows) plus kernel time ----
// Needs <log>.syms.json (the worker's ELF symbol cache for the run, KPROF_LOCAL) for names; without it, file+offset.
{
	const { TelDecoder, folded, flameSvg, foldedText } = await import("../js/core/kwtel-report.ts");
	const { existsSync } = await import("node:fs");
	const d = new TelDecoder(3_000_000, 1_000_000);
	d.feedLog(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
	const cache = new Map<string, any>();
	const symsPath = logPath!.replace(/\.kwtel\.gz$/, ".syms.json");
	if (existsSync(symsPath)) for (const [p, e] of Object.entries(JSON.parse(readFileSync(symsPath, "utf8")) as Record<string, any>)) cache.set(p, e && { ...e, starts: e.starts ? Float64Array.from(e.starts) : undefined });
	const inAny = (tid: number, ts: number) => M.some((r) => inWin(r, tid, ts));
	const f = await folded(d, undefined, { skip: (s) => !inAny(s.tid, s.ts) }, cache);
	// Kernel time on CPU inside the windows, in sample units of the task (its samples per user ns).
	const NR: Record<number, string> = { 17: "getcwd", 25: "fcntl", 29: "ioctl", 35: "unlinkat", 48: "faccessat", 56: "openat", 57: "close", 61: "getdents64", 62: "lseek", 63: "read", 64: "write", 65: "readv", 66: "writev", 67: "pread64", 68: "pwrite64", 71: "sendfile", 72: "pselect6", 73: "ppoll", 78: "readlinkat", 79: "newfstatat", 80: "fstat", 82: "fsync", 83: "fdatasync", 98: "futex", 101: "nanosleep", 113: "clock_gettime", 124: "sched_yield", 134: "rt_sigaction", 135: "rt_sigprocmask", 198: "socket", 203: "connect", 202: "accept", 206: "sendto", 207: "recvfrom", 208: "setsockopt", 210: "shutdown", 211: "sendmsg", 212: "recvmsg", 214: "brk", 215: "munmap", 216: "mremap", 222: "mmap", 226: "mprotect", 233: "madvise", 242: "accept4", 260: "wait4", 291: "statx", 22: "epoll_pwait", 20: "epoll_create1", 21: "epoll_ctl", 220: "clone", 221: "execve", 93: "exit", 94: "exit_group", 46: "ftruncate", 285: "copy_file_range", 276: "renameat2", 34: "mkdirat", 53: "fchmodat", 88: "utimensat", 172: "getpid", 178: "gettid", 278: "getrandom", 160: "uname", 167: "prctl", 261: "prlimit64", 59: "pipe2", 23: "dup", 24: "dup3" };
	const pcomm = (tid: number) => comm.get(tgidOf.get(tid) ?? tid) ?? comm.get(tid) ?? "?";
	const kern = new Map<string, number>();
	const kernNsTid = new Map<number, number>(), runNsTid = new Map<number, number>(), sampTid = new Map<number, number>();
	for (const r of M) for (const [tid, ws] of r.tids) for (const [a, z] of ws) runNsTid.set(tid, (runNsTid.get(tid) ?? 0) + runIn(tid, a, z));
	for (const s of d.samples()) if (inAny(s.tid, s.ts)) sampTid.set(s.tid, (sampTid.get(s.tid) ?? 0) + 1);
	const addK = (tid: number, what: string, ns: number) => { if (ns <= 0) return; kernNsTid.set(tid, (kernNsTid.get(tid) ?? 0) + ns); const k = `${tid}\u0000${what}`; kern.set(k, (kern.get(k) ?? 0) + ns); };
	for (const x of syss) if (inAny(x.tid, x.ts)) addK(x.tid, `sys_${NR[x.nr] ?? x.nr}`, runIn(x.tid, x.ts, x.ts + x.dur));
	for (const x of faults) if (inAny(x.tid, x.ts)) addK(x.tid, x.major ? "page_fault (major)" : "page_fault", runIn(x.tid, x.ts, x.ts + x.dur));
	let kernSamples = 0;
	// One rate for all tasks: user samples per user ns over every window (the interpreter's speed is about the same).
	let allSamp = 0, allUser = 0;
	for (const [tid, run] of runNsTid) { allSamp += sampTid.get(tid) ?? 0; allUser += Math.max(0, run - (kernNsTid.get(tid) ?? 0)); }
	const rate = allSamp / Math.max(1, allUser);
	for (const [k, ns] of kern) {
		const [tidS, what] = k.split("\u0000");
		const tid = Number(tidS);
		const n = Math.round(ns * rate);
		if (!n) continue;
		const line = `${pcomm(tid)};[kernel];${what}`;
		f.lines.set(line, (f.lines.get(line) ?? 0) + n);
		kernSamples += n;
	}
	// Roots by process (the thread's command is the first frame; group under the process).
	const byProc = new Map<string, number>();
	for (const [l, n] of f.lines) {
		const i = l.indexOf(";");
		const head = l.slice(0, i);
		const g = head.startsWith("php") ? "php-fpm" : head === "nginx" ? "nginx" : head.startsWith("maria") || ["one_connection", "ib_tpool_worker", "page_cleaner"].includes(head) ? "mariadb" : head;
		const nl = `${g};${l}`;
		byProc.set(nl, (byProc.get(nl) ?? 0) + n);
	}
	writeFileSync(out + ".requests.folded", foldedText({ ...f, lines: byProc }));
	writeFileSync(out + ".requests.svg", flameSvg(byProc, `WordPress: ${M.length} measured requests (${bench.label})`, `on-CPU in the request windows: user stacks (${f.samples} samples x ${period.toLocaleString("en-US")} insns) + kernel time as [kernel] frames (${kernSamples} sample-equivalents); symbols ${cache.size ? "from the run" : "missing (file+offset)"}`));
	console.error(`flame: ${f.samples} user samples, ${kernSamples} kernel sample-equivalents, ${byProc.size} stacks`);
}
