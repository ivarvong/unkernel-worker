#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// restrace-chart.mjs: one resource trace (src/restrace.ts) as a dependency-free SVG, five panels on one time axis:
//   memory (stacked anon / file cache / free / kernel+other, MiB, with swap used and the zswap pool as lines),
//   faults and swap (pages/s), I/O (disk read/write and golden/R2 fetch, MB/s), CPU (user/system/iowait/idle %,
//   host instructions/s if the kernel exposes them), and the top processes' RSS. Vertical lines: phase marks.
//   node tools/restrace-chart.mjs <reply.json | trace.ndjson> [out.svg] [--clock host|guest] [--title T]
// x is seconds on the HOST arrival clock (`ht`) by default, or on the guest clock (`gt`). Guest counters are
// per-interval deltas divided by the GUEST interval; host counters (R2 bytes, instructions) by the host interval.
// To PNG: rsvg-convert -o out.png out.svg (or any SVG renderer).
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const clock = opt("--clock", "host"), title = opt("--title", "");
const [inp, outp = inp.replace(/\.(json|ndjson)$/, "") + ".svg"] = args;
if (!inp) { console.error("usage: restrace-chart.mjs <reply.json | trace.ndjson> [out.svg] [--clock host|guest] [--title T]"); process.exit(2); }
let text = readFileSync(inp, "utf8");
if (inp.endsWith(".json")) { const j = JSON.parse(text); text = j.restrace?.ndjson ?? j.ndjson ?? ""; }
const rows = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
const marks = rows.filter((r) => r.mark), S = rows.filter((r) => r.seq !== undefined).sort((a, b) => a.seq - b.seq);
if (S.length < 2) { console.error("fewer than 2 samples"); process.exit(1); }

const tx = (s) => (clock === "guest" ? s.gt - S[0].gt : s.ht) / 1000;
const markX = (m) => clock === "guest" ? null : m.ht / 1000; // marks are host-clock only
const KB = 1024, MiB = (kb) => kb / KB;
const m = (s, k) => s.mem?.[k] ?? 0, v = (s, k) => s.vm?.[k] ?? 0, c = (s, k) => s.cpu?.[k] ?? 0, h = (s, k) => s.host?.[k];
const gdt = S.map((s, i) => i ? Math.max(1, s.gt - S[i - 1].gt) / 1000 : 1);
const hdt = S.map((s, i) => i ? Math.max(1, s.ht - S[i - 1].ht) / 1000 : 1);
const X = S.map(tx);

// series
const anon = S.map((s) => MiB(m(s, "AnonPages")));
const cache = S.map((s) => MiB(m(s, "Cached") + m(s, "Buffers"))); // Cached excludes the swap cache
const swcache = S.map((s) => MiB(m(s, "SwapCached")));
const free = S.map((s) => MiB(m(s, "MemFree")));
// SwapCached pages can also be counted in AnonPages (mapped ones), so the swap cache is a line, not a layer.
const other = S.map((s, i) => Math.max(0, MiB(m(s, "MemTotal")) - anon[i] - cache[i] - free[i]));
const swapUsed = S.map((s) => MiB(m(s, "SwapTotal") - m(s, "SwapFree")));
const zswap = S.map((s) => MiB(m(s, "Zswap")));
const rate = (f, dt) => S.map((s, i) => i ? f(s, i) / dt[i] : 0);
const majf = rate((s) => v(s, "pgmajfault"), gdt), swin = rate((s) => v(s, "pswpin"), gdt), swout = rate((s) => v(s, "pswpout"), gdt);
const dsum = (s, j) => Object.values(s.disk ?? {}).reduce((a, d) => a + d[j], 0);
const dread = rate((s) => dsum(s, 1) * 512 / 1e6, gdt), dwrite = rate((s) => dsum(s, 3) * 512 / 1e6, gdt);
const hostDelta = (k) => (s, i) => { const a = h(s, k), b = h(S[i - 1], k); return a === undefined || b === undefined ? 0 : Math.max(0, a - b); };
const r2 = rate((s, i) => (hostDelta("gBytes")(s, i) + hostDelta("r2Bytes")(s, i)) / 1e6, hdt);
const tick = S.map((s) => ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"].reduce((a, k) => a + c(s, k), 0) || 1);
const cuser = S.map((s, i) => 100 * (c(s, "user") + c(s, "nice")) / tick[i]), csys = S.map((s, i) => 100 * (c(s, "system") + c(s, "irq") + c(s, "softirq")) / tick[i]);
const cio = S.map((s, i) => 100 * c(s, "iowait") / tick[i]), cidle = S.map((s, i) => 100 * c(s, "idle") / tick[i]);
const hasInsns = S.some((s) => h(s, "insns") !== undefined);
const ips = hasInsns ? rate(hostDelta("insns"), hdt) : null;
const idleW = rate((s, i) => hostDelta("idleWallMs")(s, i) / 10, hdt); // ms per s -> % of host wall
// top processes by peak RSS
const peaks = new Map();
for (const s of S) for (const [pid, comm, rss] of s.top ?? []) { const k = `${comm}:${pid}`; peaks.set(k, Math.max(peaks.get(k) ?? 0, rss)); }
const topK = [...peaks.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k);
const rssOf = (k) => S.map((s) => { const p = (s.top ?? []).find(([pid, comm]) => `${comm}:${pid}` === k); return p ? MiB(p[2]) : null; });

// drawing
const W = 1100, L = 70, R = 190, PH = 150, GAP = 34, TOP = 60;
const panels = 5, H = TOP + panels * (PH + GAP) + 20;
const xmax = Math.max(...X), x = (t) => L + (W - L - R) * t / (xmax || 1);
const pal = ["#4290F0", "#F5B647", "#E8649D", "#8D58EE", "#50C3B6", "#D37536", "#6B7280"];
const esc = (s) => String(s).replace(/[<>&"]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[ch]));
let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Helvetica,Arial,sans-serif" font-size="11"><rect width="100%" height="100%" fill="#fff"/>`;
svg += `<text x="${L}" y="22" font-size="14" font-weight="600">${esc(title || inp.split("/").pop())}</text>`;
svg += `<text x="${W - R}" y="22" font-size="10" fill="#6B7280" text-anchor="end">x: seconds, ${clock} clock; ${S.length} samples</text>`;
const nice = (mx) => { const p = 10 ** Math.floor(Math.log10(mx || 1)), n = (mx || 1) / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; };
function panel(i, name, unit, series, { stack = false, ymax } = {}) {
	const y0 = TOP + i * (PH + GAP) + PH, top = y0 - PH;
	const stacked = stack ? X.map((_, j) => series.filter((s) => s.stack).reduce((a, s) => a + (s.y[j] ?? 0), 0)) : [];
	const mx = ymax ?? nice(Math.max(1e-9, ...stacked, ...series.flatMap((s) => s.y.filter((q) => q !== null))));
	const y = (q) => y0 - PH * Math.min(1, q / mx);
	svg += `<text x="${L}" y="${top - 10}" font-weight="600">${esc(name)} <tspan font-weight="400" fill="#6B7280">(${esc(unit)})</tspan></text>`;
	for (let g = 0; g <= 4; g++) { const q = mx * g / 4, yy = y(q); svg += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="#e5e7eb" stroke-dasharray="${g ? "3,3" : ""}"/><text x="${L - 6}" y="${yy + 4}" text-anchor="end" fill="#6B7280">${+q.toPrecision(3)}</text>`; }
	const base = X.map(() => 0);
	series.forEach((s, k) => {
		const col = s.color ?? pal[k % pal.length];
		if (s.stack) {
			const lo = [...base]; s.y.forEach((q, j) => { base[j] += q ?? 0; });
			const pts = X.map((t, j) => `${x(t)},${y(base[j])}`).concat(X.map((t, j) => `${x(t)},${y(lo[j])}`).reverse());
			svg += `<polygon points="${pts.join(" ")}" fill="${col}" fill-opacity="0.9" stroke="none"/>`;
		} else {
			let d = "", pen = false;
			X.forEach((t, j) => { const q = s.y[j]; if (q === null || q === undefined) { pen = false; return; } d += `${pen ? "L" : "M"}${x(t).toFixed(1)},${y(q).toFixed(1)}`; pen = true; });
			svg += `<path d="${d}" fill="none" stroke="${col}" stroke-width="${s.width ?? 1.6}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/>`;
		}
		const ly = top + 10 + k * 14;
		svg += `<rect x="${W - R + 10}" y="${ly - 8}" width="10" height="${s.stack ? 10 : 3}" fill="${col}"/><text x="${W - R + 25}" y="${ly}">${esc(s.label)}</text>`;
	});
	for (const mk of marks) { const t = markX(mk); if (t === null || t < 0 || t > xmax) continue; svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${y0}" stroke="#FC574A" stroke-width="1" stroke-dasharray="4,3"/>`; if (i === 0) svg += `<text x="${x(t) + 3}" y="${top + 10}" fill="#FC574A" font-size="10">${esc(mk.mark)}</text>`; }
	const step = nice(xmax / 10);
	for (let t = 0; t <= xmax + 1e-9; t += step) svg += `<text x="${x(t)}" y="${y0 + 13}" text-anchor="middle" fill="#6B7280">${+t.toPrecision(4)}</text>`;
	X.forEach((t) => { svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${y0}" y2="${y0 + 3}" stroke="#9CA3AF"/>`; });
}
const memTotal = MiB(m(S[0], "MemTotal"));
panel(0, `Memory (MemTotal ${memTotal.toFixed(1)} MiB)`, "MiB", [
	{ label: "anon", y: anon, stack: true, color: "#4290F0" }, { label: "file cache", y: cache, stack: true, color: "#50C3B6" }, 
	{ label: "kernel/other", y: other, stack: true, color: "#CBCBCB" }, { label: "free", y: free, stack: true, color: "#EEF2F7" },
	{ label: "swap used", y: swapUsed, color: "#FC574A", width: 2 }, { label: "zswap pool", y: zswap, color: "#8D58EE", dash: "5,3" }, { label: "swap cache (overlaps anon)", y: swcache, color: "#F5B647", dash: "2,2" },
], { stack: true, ymax: Math.max(nice(memTotal), nice(Math.max(...swapUsed))) });
panel(1, "Faults and swap", "pages/s", [{ label: "major faults/s", y: majf }, { label: "swap-in pages/s", y: swin }, { label: "swap-out pages/s", y: swout }]);
panel(2, "I/O", "MB/s", [{ label: "disk read MB/s", y: dread }, { label: "disk write MB/s", y: dwrite }, { label: "R2/golden fetch MB/s", y: r2 }]);
const cpuS = [{ label: "user %", y: cuser, stack: true, color: "#4290F0" }, { label: "system %", y: csys, stack: true, color: "#F5B647" }, { label: "iowait %", y: cio, stack: true, color: "#FC574A" }, { label: "idle %", y: cidle, stack: true, color: "#EEF2F7" }, { label: "host idle wall % (guest waits)", y: idleW, color: "#111827", dash: "4,2" }];
if (ips) { const mx = Math.max(...ips) || 1; cpuS.push({ label: `insns/s (max ${(mx / 1e6).toFixed(0)} M = 100)`, y: ips.map((q) => 100 * q / mx), color: "#8D58EE" }); }
panel(3, "CPU (guest /proc/stat)", "%", cpuS, { stack: true, ymax: 100 });
panel(4, "Top processes RSS", "MiB", topK.map((k) => ({ label: k, y: rssOf(k) })));
svg += "</svg>\n";
writeFileSync(outp, svg);
console.log(outp);
