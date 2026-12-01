// SPDX-License-Identifier: MIT
// replay.ts <log.kwtel.gz> [endpoint] [--text N] [--ratio R] [--slow-ms M] [--quiet]: feed a stored kwtel log (kernel v2, with DATA and PATH records)
// through kotel offline, as the live path would; print per-request rows, the assembler's cost, and the first N trees.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Kotel, traceText, type KotelTrace } from "../../unkernel/js/core/kotel.ts";
const flag = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const [log, endpoint] = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !(all[i - 1] ?? "").startsWith("--"));
const ti = process.argv.indexOf("--text"), ntext = ti > 0 ? Number(process.argv[ti + 1]) : 1;
const b = gunzipSync(readFileSync(log!));
const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
const traces: KotelTrace[] = [];
const k = new Kotel({ sampleRatio: flag("--ratio") ? Number(flag("--ratio")) : undefined, slowMs: flag("--slow-ms") ? Number(flag("--slow-ms")) : undefined, endpoint: endpoint?.startsWith("http") ? endpoint : undefined, onTrace: (t) => traces.push(t), epochOffsetNs: BigInt(Date.now()) * 1000000n - 3600n * 1000000000n });
let n = 0, data = 0;
const t0 = performance.now();
for (let p = 0; p + 16 <= b.length;) {
	const len = dv.getUint16(p + 2, true);
	if (len < 16) break;
	if (dv.getUint16(p, true) === 14) data++;
	k.feed(dv, p);
	if ((++n & 4095) === 0) k.tick();
	p += len;
}
k.tick();
const feedMs = performance.now() - t0;
await k.close();
console.log(JSON.stringify({ records: n, dataRecords: data, feedMs: +feedMs.toFixed(1), usPerRecord: +((1000 * feedMs) / n).toFixed(3), stats: k.stats() }));
if (!process.argv.includes("--quiet")) for (const t of traces) console.log(JSON.stringify({ name: t.root.name, status: t.status, ms: +t.durMs.toFixed(1), coverage: +t.coverage.toFixed(4), spans: t.spans.length, queries: t.queries, sql: t.spans.filter((s) => s.attrs["db.query.text"] !== undefined).length }));
for (const t of traces.slice(0, ntext)) console.log(traceText(t, 60, (g) => k.comm.get(g) ?? "?"));
