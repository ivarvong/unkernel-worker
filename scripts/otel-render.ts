// SPDX-License-Identifier: MIT
// Waterfall PNG of one OTLP JSON trace (scripts/otel-collect.mjs): one band per lane (client, Worker, DO host,
// bridge, guest kernel, uvicorn / python, postgres), rows inside a band by kind of span, x in ms since the client
// sent the request. Drawn with mpljs (github.com/ivarvong/mpl, matplotlib's pixels in TypeScript), from a checkout
// at $MPL (default /workspace/mpl).
// usage: node scripts/otel-render.ts <trace.otlp.json> <out.png> [title]
import { readFileSync, writeFileSync } from "node:fs";

const MPL = process.env.MPL ?? "/workspace/mpl";
const { registerFonts, subplots } = await import(`${MPL}/src/index.ts`);
const { interRegular } = await import(`${MPL}/src/fonts/inter-regular.ts`);
const { interSemibold } = await import(`${MPL}/src/fonts/inter-semibold.ts`);
registerFonts(interRegular, interSemibold);

const [file, out, title = file] = process.argv.slice(2);
type S = { lane: string; name: string; s: number; e: number; id: string; parent?: string; attrs: Record<string, string | number | boolean> };
const j = JSON.parse(readFileSync(file, "utf8"));
const spans: S[] = [];
for (const rs of j.resourceSpans) {
	const lane = rs.resource.attributes.find((a: { key: string }) => a.key === "service.name").value.stringValue;
	for (const ss of rs.scopeSpans) for (const sp of ss.spans) {
		const attrs: S["attrs"] = {};
		for (const a of sp.attributes ?? []) attrs[a.key] = a.value.stringValue ?? Number(a.value.intValue ?? a.value.doubleValue) ?? a.value.boolValue;
		spans.push({ lane, name: sp.name, s: Number(BigInt(sp.startTimeUnixNano)) / 1e6, e: Number(BigInt(sp.endTimeUnixNano)) / 1e6, id: sp.spanId, parent: sp.parentSpanId, attrs });
	}
}
const root = spans.find((s) => s.lane === "client")!;
const t0 = root.s;
const LANES = ["client", "Worker", "DO host", "bridge", "guest kernel", "uvicorn / python", "postgres"];
const kindOf = (s: S) => s.name === "guest idle" ? "idle" : s.name.startsWith("run ") ? "cpu" : /^(sys|sock) /.test(s.name) ? "sys" : /^(blk|swap|major fault)/.test(s.name) ? "io" : "span";
// Rows: spans by nesting depth (within the lane), then cpu, sys, io; idle shares the kernel's first row.
const byId = new Map(spans.map((s) => [s.id, s]));
const depth = (s: S) => { let d = 0; for (let p = s.parent && byId.get(s.parent); p && p.lane === s.lane; p = p.parent ? byId.get(p.parent) : undefined) d++; return d; };
const rowKey = (s: S) => { const k = kindOf(s); return k === "span" ? `span${depth(s)}` : k === "idle" ? "cpu" : k; };
const ORDER = ["span0", "span1", "span2", "span3", "cpu", "sys", "io"];
const rows: { lane: string; key: string }[] = [];
for (const lane of LANES) {
	const keys = [...new Set(spans.filter((s) => s.lane === lane).map(rowKey))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
	for (const key of keys) rows.push({ lane, key });
}
const rowOf = (s: S) => rows.findIndex((r) => r.lane === s.lane && r.key === rowKey(s));
const COLOR: Record<string, string> = { client: "#64748b", Worker: "#f59e0b", "DO host": "#ef4444", bridge: "#8b5cf6", "guest kernel": "#0ea5e9", "uvicorn / python": "#22c55e", postgres: "#2563eb" };
const tEnd = Math.max(...spans.map((s) => s.e)) - t0;

const [fig, ax] = subplots({ style: "pro-slate", rc: { "figure.figsize": [13, 0.34 * rows.length + 2.2], "figure.dpi": 150 } });
let band = 0;
for (const lane of LANES) {
	const idx = rows.map((r, i) => [r, i] as const).filter(([r]) => r.lane === lane).map(([, i]) => i);
	if (!idx.length) continue;
	if (band++ % 2 === 0) ax.axhspan(Math.min(...idx) - 0.5, Math.max(...idx) + 0.5, { color: "#94a3b8", alpha: 0.08, linewidth: 0 });
}
const bars = spans.filter((s) => s.e > s.s || kindOf(s) !== "io");
for (const kind of ["span", "cpu", "idle", "sys"]) {
	const ss = bars.filter((s) => kindOf(s) === kind);
	if (!ss.length) continue;
	ax.barh(ss.map(rowOf), ss.map((s) => Math.max(s.e - s.s, tEnd / 1500)), {
		left: ss.map((s) => s.s - t0), height: kind === "span" ? 0.62 : kind === "sys" ? 0.42 : 0.5,
		color: ss.map((s) => kind === "idle" ? "#cbd5e1" : COLOR[s.lane]), alpha: kind === "span" ? 0.95 : kind === "cpu" ? 0.55 : kind === "sys" ? 0.8 : 1,
		edgecolor: kind === "idle" ? "#94a3b8" : kind === "span" ? "#ffffff" : "none", linewidth: kind === "span" ? 0.8 : 0.4,
	});
}
const io = spans.filter((s) => kindOf(s) === "io");
if (io.length) ax.scatter(io.map((s) => s.s - t0), io.map(rowOf), { s: 14, marker: "|", color: io.map((s) => s.name.startsWith("swap") ? "#e11d48" : "#0f172a") });
// Labels: named spans long enough to read.
for (const s of spans) {
	const d = s.e - s.s, x = s.s - t0;
	if (kindOf(s) === "sys" && d > tEnd * 0.05) { ax.text(x + d / 2, rowOf(s) + 0.05, `${s.name} ${d.toFixed(1)}`, { ha: "center", va: "center", fontsize: 5.5, color: "#ffffff" }); continue; }
	if (kindOf(s) !== "span" || (d < tEnd * 0.06 && depth(s) > 0)) continue;
	const lbl = `${s.name}  ${d.toFixed(d < 10 ? 2 : 1)} ms`;
	const right = x > tEnd * 0.62;
	ax.text(right ? x + d : x, rowOf(s) - 0.36, lbl, { ha: right ? "right" : "left", va: "bottom", fontsize: 6.5, color: "#0f172a" });
}
ax.set_yticks(rows.map((_, i) => i), rows.map((r, i) => (i === 0 || rows[i - 1]!.lane !== r.lane ? r.lane : "") + (r.key.startsWith("span") ? "" : `  · ${r.key}`)));
ax.tick_params({ axis: "y", labelsize: 7.5 });
ax.set_ylim(rows.length - 0.5, -0.9);
ax.set_xlim(-tEnd * 0.01, tEnd * 1.02);
ax.grid(false, { axis: "y" });
ax.grid(true, { axis: "x" });
ax.set_xlabel("ms since the client sent the request (one clock: the DO's; guest clocks mapped, see README)");
ax.set_title(title, { fontsize: 10 });
fig.tight_layout();
writeFileSync(out, fig.toPNGSync());
console.log(`wrote ${out} (${spans.length} spans, ${rows.length} rows, ${tEnd.toFixed(1)} ms)`);
