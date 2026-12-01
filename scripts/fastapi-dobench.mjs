#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// In-DO / Worker-side bench (docs/fastapi/README.md "Speed"): n traced requests at concurrency c, then the DO's
// records (GET /vm/<vm>/web/traces): p50/p90 of the DO's time to response head on the Worker's (wall) clock minus
// the Worker->DO ping, the Worker's arrival -> response head, and Worker-side req/s (n over first Worker arrival to
// last Worker end), so the client's network is out of the numbers. URL and RUN_TOKEN from env, never printed.
// HDR='{"k":"v"}': extra request headers (A/B arms). Prints one JSON line.
// usage: node scripts/fastapi-dobench.mjs <vm> <health|get|post> [c=1] [n=60]
const [vm = "fastapi", kind = "health", c0 = "1", n0 = "60"] = process.argv.slice(2);
const c = Number(c0), n = Number(n0);
const { URL: base, RUN_TOKEN: tok } = process.env;
const auth = { authorization: `Bearer ${tok}` };
const hex = (b) => [...crypto.getRandomValues(new Uint8Array(b))].map((x) => x.toString(16).padStart(2, "0")).join("");
const extra = process.env.HDR ? JSON.parse(process.env.HDR) : {};
async function one(i) {
	const traceId = hex(16);
	const [u, o] = kind === "post"
		? [`${base}/vm/${vm}/http/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `b-${i}`, price: 2.5 }) }]
		: [`${base}/vm/${vm}/http/${kind === "get" ? `items/${1 + ((i * 37) % 1000)}` : "health"}`, { headers: {} }];
	o.headers = { ...o.headers, ...auth, traceparent: `00-${traceId}-${hex(8)}-01`, ...extra };
	const r = await fetch(u, o); await r.arrayBuffer();
	return { traceId, status: r.status };
}
await fetch(`${base}/vm/${vm}/web/traces`, { headers: auth }).then((r) => r.text());
for (let i = 0; i < c; i++) await one(-1 - i); // warm
await fetch(`${base}/vm/${vm}/web/traces`, { headers: auth }).then((r) => r.text());
const sent = []; let next = 0;
await Promise.all(Array.from({ length: c }, async () => { while (next < n) { const i = next++; sent.push(await one(i)); } }));
await new Promise((r) => setTimeout(r, 5500));
const { traces } = await fetch(`${base}/vm/${vm}/web/traces`, { headers: auth }).then((r) => r.json());
const T = new Map(traces.map((t) => [t.traceId, t]));
const ws = sent.map((s) => T.get(s.traceId)?.worker).filter(Boolean);
const q = (xs, p) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(2) : null; };
const doMs = ws.map((w) => w.head - w.start - (w.pingMs ?? 0)), wMs = ws.map((w) => w.head - w.start);
const syncs = sent.map((s) => T.get(s.traceId)).filter(Boolean).map((t) => t.syncs.reduce((x, [a, b]) => x + b - a, 0));
const span = Math.max(...ws.map((w) => w.end)) - Math.min(...ws.map((w) => w.start));
const codes = sent.reduce((a, s) => ((a[s.status] = (a[s.status] ?? 0) + 1), a), {});
console.log(JSON.stringify({ case: kind, c, n, matched: ws.length, codes, doP50: q(doMs, 0.5), doP90: q(doMs, 0.9), workerP50: q(wMs, 0.5), syncMsInDoP50: q(syncs, 0.5), syncMsInDoMean: syncs.length ? +(syncs.reduce((a, b) => a + b, 0) / syncs.length).toFixed(2) : null, workerRps: +(ws.length / (span / 1000)).toFixed(1) }));
