#!/usr/bin/env node
// HTTP load for docs/fastapi/README.md: keep-alive fetch, c workers, n requests (or -d seconds) per case.
// usage: fastapi-bench.mjs <base> <case> <c> <n>   base e.g. http://127.0.0.1:18080 or $URL/vm/fastapi/http
//   case: health | get | post | list ; Authorization: Bearer $RUN_TOKEN is sent when AUTH=1 (never printed).
// Prints one JSON line: {case, c, n, ok, errors, rps, p50Ms, p90Ms, p99Ms, maxMs, wallMs, codes}.
const [base, kind, cArg, nArg] = process.argv.slice(2);
const c = Number(cArg) || 1, n = Number(nArg) || 200, maxId = Number(process.env.MAX_ID) || 1000;
// HDR='{"k":"v"}': extra request headers (A/B arms). POOL=0: x-uk-pool: 0, the Worker's per-request kwtty CONNECT path instead of keep-alive (docs/fastapi/README.md).
const headers = { ...(process.env.AUTH === "1" ? { authorization: `Bearer ${process.env.RUN_TOKEN}` } : {}), ...(process.env.POOL === "0" ? { "x-uk-pool": "0" } : {}), ...(process.env.HDR ? JSON.parse(process.env.HDR) : {}) };
const req = () => {
	if (kind === "health") return [`${base}/health`, { headers }];
	if (kind === "get") return [`${base}/items/${1 + Math.floor(Math.random() * maxId)}`, { headers }];
	if (kind === "list") return [`${base}/items?limit=10`, { headers }];
	if (kind === "post") return [`${base}/items`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ name: `item-${Math.random().toString(36).slice(2, 10)}`, price: 9.99 }) }];
	throw new Error(`case ${kind}`);
};
const lat = [], codes = {};
let i = 0, errors = 0;
const t0 = performance.now();
await Promise.all(Array.from({ length: c }, async () => {
	while (i < n) {
		i++;
		const [u, o] = req(), t = performance.now();
		try { const r = await fetch(u, o); await r.arrayBuffer(); codes[r.status] = (codes[r.status] ?? 0) + 1; if (r.status >= 400) errors++; }
		catch { errors++; codes.err = (codes.err ?? 0) + 1; }
		lat.push(performance.now() - t);
	}
}));
const wall = performance.now() - t0;
lat.sort((a, b) => a - b);
const q = (p) => +lat[Math.min(lat.length - 1, Math.floor(p * lat.length))].toFixed(2);
console.log(JSON.stringify({ case: kind, c, n: lat.length, ok: lat.length - errors, errors, rps: +(lat.length / wall * 1000).toFixed(1), p50Ms: q(0.5), p90Ms: q(0.9), p99Ms: q(0.99), maxMs: +lat.at(-1).toFixed(2), wallMs: Math.round(wall), codes }));
