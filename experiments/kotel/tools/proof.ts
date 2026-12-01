// SPDX-License-Identifier: MIT
// proof.ts <runs dir> <label>: the WordPress proof from a kotel run: one trace per request, the share of each
// request's wall time its span tree covers, SQL spans against MariaDB's own counters, latency against the bench.
import { readFileSync } from "node:fs";
const [dir, L] = process.argv.slice(2);
const k = JSON.parse(readFileSync(`${dir}/${L}.kotel.json`, "utf8"));
const b = JSON.parse(readFileSync(`${dir}/${L}.json`, "utf8"));
const n = b.params.n, warm = b.params.warm;
const rows = [...k.rows].sort((x: any, y: any) => x.t - y.t);
const bench = rows.filter((r: any) => r.name !== undefined);
const M = bench.slice(warm, warm + n);
const q = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const cov = M.map((r: any) => r.coverage);
const ops: Record<string, number> = {};
for (const r of M) for (const [o, c] of Object.entries(r.ops as Record<string, number>)) ops[o] = (ops[o] ?? 0) + c;
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
const lat = M.map((r: any) => r.ms);
const st = b.db?.status ?? {};
const kinds: Record<string, number> = {};
for (const r of M) for (const [o, c] of Object.entries(r.kinds as Record<string, number>)) kinds[o] = (kinds[o] ?? 0) + c;
console.log(JSON.stringify({
	label: L, traces: rows.length, benchRequests: b.warmup.requests + b.measured.requests, measured: M.length,
	coverage: { min: Math.min(...cov), p5: q(cov, 0.05), median: q(cov, 0.5), below95: cov.filter((c: number) => c < 0.95).length },
	sql: { spans: M.reduce((a: number, r: any) => a + r.sqlSpans, 0), commands: M.reduce((a: number, r: any) => a + r.queries, 0), perRequest: +mean(M.map((r: any) => r.sqlSpans)).toFixed(1), minPerRequest: Math.min(...M.map((r: any) => r.sqlSpans)), ops,
		mariadb: { Com_select: st.Com_select, Com_insert: st.Com_insert, Com_update: st.Com_update, Com_delete: st.Com_delete, Questions: st.Questions } },
	latencyMs: { benchMean: b.measured.latencyMs.mean, traceMean: +mean(lat).toFixed(1), benchP50: b.measured.latencyMs.p50, traceP50: q(lat, 0.5) },
	status: Object.fromEntries(Object.entries(M.reduce((a: any, r: any) => { a[r.status] = (a[r.status] ?? 0) + 1; return a; }, {}))), benchCodes: b.measured.codes,
	spansPerRequest: +mean(M.map((r: any) => r.spans)).toFixed(1), spanKinds: kinds, kotel: k.stats,
}, null, 1));
