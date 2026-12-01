#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// End-to-end traces of the FastAPI guest (docs/fastapi/otel/README.md). Sends n traced requests per kind at c=1
// (a W3C traceparent from this client), reads the DO's records (GET /vm/<vm>/web/traces), puts every hop on one
// clock and writes, per kind, the median request as OTLP JSON (<kind>.otlp.json) and every request's hop breakdown
// (summary.json). URL and RUN_TOKEN from env, never printed.
// HDR='{"k":"v"}': extra request headers (A/B arms).
// usage: node scripts/otel-collect.mjs <vm> <outdir> <label> [n=30] [kinds=health,get,post] [pool=1]
import { mkdirSync, writeFileSync } from "node:fs";

const [vm = "fastapi", outdir = "docs/fastapi/otel/local", label = "local", n0 = "30", kinds0 = "health,get,post", pool0 = "1"] = process.argv.slice(2);
const n = Number(n0), kinds = kinds0.split(","), pool = pool0 !== "0";
const { URL: base, RUN_TOKEN: tok } = process.env;
const auth = { authorization: `Bearer ${tok}` };
const now = () => performance.timeOrigin + performance.now(); // epoch ms, sub-ms
const hex = (b) => [...crypto.getRandomValues(new Uint8Array(b))].map((x) => x.toString(16).padStart(2, "0")).join("");

const laneOf = (comm) => /^python|uvicorn|gunicorn/.test(comm) ? "uvicorn / python" : /^postgres|^postmaster/.test(comm) ? "postgres" : "guest kernel";

async function one(kind, i) {
	const traceId = hex(16), span = hex(8);
	const [u, o] = kind === "post"
		? [`${base}/vm/${vm}/http/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `otel-${i}`, price: 2.5 }) }]
		: [`${base}/vm/${vm}/http/${kind === "get" ? `items/${1 + ((i * 37) % 1000)}` : "health"}`, { headers: {} }];
	o.headers = { ...o.headers, ...auth, traceparent: `00-${traceId}-${span}-01`, ...(pool ? {} : { "x-uk-pool": "0" }), ...(process.env.HDR ? JSON.parse(process.env.HDR) : {}) };
	const start = now();
	const r = await fetch(u, o);
	const head = now();
	await r.arrayBuffer();
	return { kind, traceId, span, status: r.status, start, head, end: now(), url: u.replace(base, ""), method: o.method ?? "GET" };
}

/**
 * The Worker's and the client's clocks onto the DO's, NTP style: theta = ((t1 - t0) + (t2 - t3)) / 2 with t0/t3 the
 * caller's send and response head, t1/t2 the callee's arrival and response head; the error is at most half the round
 * trip outside the callee (delta). Returns { wTheta, cTheta, wDelta, cDelta } (ms to add to each clock).
 */
function align(c, t) {
	const M = Object.fromEntries(t.marks.map((m) => [m[0], m[2]]));
	const doHead = M.head ?? M.end;
	if (!t.worker || doHead === undefined) return { wTheta: 0, cTheta: 0, wDelta: null, cDelta: null };
	const w = t.worker;
	const wTheta = ((t.p0 - w.start) + (doHead - w.head)) / 2, wDelta = (w.head - w.start) - (doHead - t.p0);
	const cTheta = ((w.start - c.start) + (w.head - c.head)) / 2, cDelta = (c.head - c.start) - (w.head - w.start);
	return { wTheta, cTheta: cTheta + wTheta, wDelta, cDelta };
}

/** One trace on one clock (the DO's, epoch ms): spans [lane, name, start, end, attrs, id, parent]. */
function build(c, t, D) {
	const A = align(c, t);
	const spans = [];
	const id = () => hex(8);
	const add = (lane, name, s, e, attrs = {}, sid = id(), parent = null) => { if (Number.isFinite(s) && Number.isFinite(e)) spans.push({ lane, name, s, e: Math.max(e, s), attrs, sid, parent }); return sid; };
	const M = Object.fromEntries(t.marks.map((m) => [m[0], m[2]])); // the DO's clock (guestPeekMs)
	add("client", `${c.method} ${c.url.replace(/\?.*/, "")}`, c.start + A.cTheta, c.end + A.cTheta, { "http.status_code": c.status, "client.head_ms": +(c.head - c.start).toFixed(3), "clock.theta_ms": +A.cTheta.toFixed(3), "clock.rtt_outside_worker_ms": A.cDelta }, c.span);
	if (t.worker) add("Worker", "worker fetch", t.worker.start + A.wTheta, t.worker.end + A.wTheta, { "worker.head_ms": t.worker.head - t.worker.start, "worker.ping_ms": t.worker.pingMs ?? -1, "worker.colo": t.worker.colo ?? "?", "clock.theta_ms": +A.wTheta.toFixed(3), "clock.rtt_outside_do_ms": A.wDelta }, t.parent, c.span);
	if (t.worker?.pingMs != null) add("Worker", "Worker <-> DO ping RPC (round trip alone)", t.worker.start - t.worker.pingMs + A.wTheta, t.worker.start + A.wTheta, { "rpc.round_trip_ms": t.worker.pingMs }, id(), c.span);
	if (t.worker) add("Worker", "DO stub fetch -> response head", t.worker.start + A.wTheta, t.worker.head + A.wTheta, {}, id(), t.parent);
	const doEnd = M.end ?? M.body ?? M.head;
	add("DO host", "DO webFetch", t.p0, doEnd, { "do.yields": t.yields, "do.gated_yields": t.gatedYields, "do.gate_wait_ms": t.gateWaitMs, "vclock.lead_ms": t.leadMs }, t.span, t.parent);
	if (M.ensured > t.p0) add("DO host", "ensureWeb", t.p0, M.ensured, {}, id(), t.span);
	for (const [s, e, rows, bytes] of t.syncs) add("DO host", "storage.sync (disk save)", s, e, { "store.rows_total": rows, "store.bytes_total": bytes }, id(), t.span);
	const bStart = M.connect ?? M.reuse ?? M.fetchOver ?? M.write;
	const bridge = add("bridge", M.reuse !== undefined ? "bridge (keep-alive)" : "bridge (new kwtty CONNECT)", bStart, M.body ?? M.head ?? doEnd, {}, t.bridge, t.span);
	if (M.connect !== undefined) add("bridge", "kwtty CONNECT + guest TCP connect", M.connect, M.connected, {}, id(), bridge);
	if (M.write !== undefined) add("bridge", "write request", M.write, M.written, {}, id(), bridge);
	if (M.written !== undefined) add("bridge", "wait for first response byte", M.written, M.read0, {}, id(), bridge);
	if (M.read0 !== undefined) add("bridge", "read response", M.read0, M.body ?? M.head, {}, id(), bridge);
	for (const [s, e, byTimer] of t.idle) add("guest kernel", "guest idle", s, e, { "idle.woken_by": byTimer ? "timer" : "host wake" }, id(), t.span);
	// Guest app spans: CLOCK_MONOTONIC ns + D (ms).
	const g = t.guest?.spans ?? [];
	const asgi = g.find((x) => x[0].startsWith("asgi"));
	// kotel's server span of the request (the guest kernel's view of uvicorn's socket), else the bridge.
	const kroot = (t.kotel?.spans ?? []).find((k) => k.parent === t.bridge)?.id ?? t.bridge;
	let asgiId = null;
	if (asgi) asgiId = add("uvicorn / python", asgi[0], asgi[1] / 1e6 + D, (M.body ?? M.head) , { ...asgi[3], "asgi.response_start": asgi[2] / 1e6 + D }, id(), kroot);
	for (const x of g) if (x !== asgi) add(x[0].startsWith("pg") ? "postgres" : "uvicorn / python", x[0], x[1] / 1e6 + D, x[2] / 1e6 + D, x[3] ?? {}, id(), asgiId ?? kroot);
	// Guest kernel: kotel's spans of the request (js/core/kotel.ts, from kwtel records), already on the DO's clock
	// (src/otel.ts kotelSpans). Its root's parent is the bridge span; lanes by process.
	for (const k of t.kotel?.spans ?? []) add("guest kernel", `${k.name} (kotel: ${k.proc})`, k.start, k.end, { ...k.attrs, "process.pid": k.tgid, "process.executable.name": k.proc, "telemetry.sdk.name": "kotel", ...(k.error ? { error: k.error } : {}) }, k.id, k.parent);
	return spans;
}

/** OTLP JSON (one resource per lane = service). */
function otlp(traceId, spans, label) {
	const byLane = new Map();
	for (const s of spans) (byLane.get(s.lane) ?? byLane.set(s.lane, []).get(s.lane)).push(s);
	const av = (v) => typeof v === "number" ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { boolValue: v } : { stringValue: String(v) };
	const ns = (ms) => String(BigInt(Math.round(ms * 1e6)));
	return { resourceSpans: [...byLane].map(([lane, ss]) => ({
		resource: { attributes: [{ key: "service.name", value: { stringValue: lane } }, { key: "deployment.environment", value: { stringValue: label } }] },
		scopeSpans: [{ scope: { name: "unkernel-worker/otel" }, spans: ss.map((s) => ({ traceId, spanId: s.sid, ...(s.parent ? { parentSpanId: s.parent } : {}), name: s.name, kind: s.lane === "client" ? 3 : s.name === "DO webFetch" || s.name === "worker fetch" ? 2 : 1, startTimeUnixNano: ns(s.s), endTimeUnixNano: ns(s.e), attributes: Object.entries(s.attrs).filter(([, v]) => v !== undefined && typeof v !== "object").map(([key, v]) => ({ key, value: av(v) })) })) }],
	})) };
}

const all = [];
for (const kind of kinds) {
	await fetch(`${base}/vm/${vm}/web/traces`, { headers: auth }).then((r) => r.text()); // drop older
	await one(kind, -1); // warm (not kept)
	await fetch(`${base}/vm/${vm}/web/traces`, { headers: auth }).then((r) => r.text());
	const cs = [];
	for (let i = 0; i < n; i++) cs.push(await one(kind, i));
	await new Promise((r) => setTimeout(r, 5500)); // the Worker's report (waitUntil); kotel ends a keep-alive request's trace at the next request or when the pool closes the idle connection (4 s)
	const { traces, pool: poolStats } = await fetch(`${base}/vm/${vm}/web/traces`, { headers: auth }).then((r) => r.json());
	const T = new Map(traces.map((t) => [t.traceId, t]));
	// Guest CLOCK_MONOTONIC to host ms: D in [max(written - asgi start), min(read0 - asgi response start)] over all.
	let lo = -Infinity, hi = Infinity;
	for (const c of cs) {
		const t = T.get(c.traceId), a = t?.guest?.spans?.find((x) => x[0].startsWith("asgi"));
		const P = t && Object.fromEntries(t.marks.map((m) => [m[0], m[2]]));
		if (!a || P.written === undefined || P.read0 === undefined) continue;
		lo = Math.max(lo, P.written - a[1] / 1e6);
		hi = Math.min(hi, P.read0 - a[2] / 1e6);
	}
	const D = Number.isFinite(lo) && Number.isFinite(hi) ? (lo + hi) / 2 : 0;
	const rows = [];
	for (const c of cs) {
		const t = T.get(c.traceId);
		if (!t) { rows.push({ status: c.status, missing: true, totalMs: c.end - c.start }); continue; }
		const M = Object.fromEntries(t.marks.map((m) => [m[0], m[2]]));
		const a = t.guest?.spans?.find((x) => x[0].startsWith("asgi"));
		const inWin = (s, e) => t.idle.reduce((acc, [is, ie]) => acc + Math.max(0, Math.min(ie, e) - Math.max(is, s)), 0);
		const doEnd = M.end ?? M.body ?? M.head;
		const A = align(c, t);
		const seg = {
			"client <-> Worker round trip (outside the Worker)": A.cDelta,
			"Worker <-> DO round trip (outside the DO)": A.wDelta,
			"DO ensureWeb": M.ensured - t.p0,
			"bridge connect (kwtty CONNECT)": M.connect !== undefined ? M.connected - M.connect : 0,
			"bridge write": M.written - M.write,
			"guest: written -> asgi start": a ? a[1] / 1e6 + D - M.written : null,
			"guest: asgi (FastAPI) to response start": a ? (a[2] - a[1]) / 1e6 : null,
			"guest: response start -> first byte at DO": a ? M.read0 - (a[2] / 1e6 + D) : null,
			"bridge wait first byte (total)": M.read0 - M.written,
			"bridge read response": (M.body ?? M.head) - M.read0,
			"Worker: arrival -> DO response head (Worker clock)": t.worker ? t.worker.head - t.worker.start : null,
			"Worker <-> DO trivial RPC round trip (ping, just before)": t.worker?.pingMs ?? null,
			"DO time to response head (Worker clock - ping)": t.worker?.pingMs != null ? t.worker.head - t.worker.start - t.worker.pingMs : null,
			"client total": c.end - c.start,
			"DO total": doEnd - t.p0,
			"guest idle in DO window": inWin(t.p0, doEnd),
			"disk syncs in DO window (ms)": t.syncs.reduce((x, [s, e]) => x + e - s, 0),
		};
		rows.push({ traceId: c.traceId, status: c.status, colo: t.worker?.colo, reused: M.reuse !== undefined, seg, syncs: t.syncs.length, yields: t.yields, gatedYields: t.gatedYields, gateWaitMs: t.gateWaitMs, leadMs: t.leadMs, kotelSpans: t.kotel?.spans.length ?? 0, error: t.error });
	}
	const ok = rows.filter((r) => r.seg);
	const keys = ok.length ? Object.keys(ok[0].seg) : [];
	const med = (xs) => { const s = xs.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b); return s.length ? +s[Math.floor(s.length / 2)].toFixed(3) : null; };
	const mean = (xs) => { const s = xs.filter((x) => x != null && Number.isFinite(x)); return s.length ? +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(3) : null; };
	const p50 = Object.fromEntries(keys.map((k) => [k, med(ok.map((r) => r.seg[k]))]));
	const avg = Object.fromEntries(keys.map((k) => [k, mean(ok.map((r) => r.seg[k]))]));
	// The median request (client total) is the one drawn.
	const pick = ok.slice().sort((a, b) => a.seg["client total"] - b.seg["client total"])[Math.floor(ok.length / 2)];
	const c = cs.find((x) => x.traceId === pick.traceId), t = T.get(pick.traceId);
	const spans = build(c, t, D);
	mkdirSync(outdir, { recursive: true });
	writeFileSync(`${outdir}/${kind}.raw.json`, JSON.stringify({ D, client: cs, traces }));
	mkdirSync(outdir, { recursive: true });
	writeFileSync(`${outdir}/${kind}.otlp.json`, JSON.stringify(otlp(c.traceId, spans, label)));
	const statuses = rows.reduce((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {});
	all.push({ kind, n, pool, statuses, poolStats, clock: { D_ms: D, bracket_ms: [lo, hi], halfWidth_ms: (hi - lo) / 2, leadMs_max: Math.max(...ok.map((r) => r.leadMs)) }, p50, mean: avg, picked: pick.traceId, rows });
	console.log(kind, JSON.stringify({ statuses, poolStats, D_ms: +D.toFixed(3), halfWidth_ms: +((hi - lo) / 2).toFixed(3) }));
	console.table(Object.fromEntries(keys.map((k) => [k, { p50: p50[k], mean: avg[k] }])));
}
writeFileSync(`${outdir}/summary.json`, JSON.stringify({ label, vm, at: new Date().toString(), base: base.replace(/\/\/[^/]*@/, "//"), kinds: all }, null, 1));
