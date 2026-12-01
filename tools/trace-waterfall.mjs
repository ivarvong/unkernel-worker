#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// One traced web/exec (src/trace.ts) -> spans on the CLIENT ARRIVAL clock, a table sorted by self time, a closure
// check, and a waterfall SVG (no dependencies). Input: the client's capture, one line per received line, as
// "<ms since the request was sent> <line>" (the e2e stage and the scripts write this). Optional second input: the
// traced /warm/<name>/clone reply (JSON, Worker I/O clock), drawn before the exec.
//   node tools/trace-waterfall.mjs capture.ndjson [--clone clone.json] [--svg out.svg] [--json out.json]
import fs from "node:fs";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const file = args[0];

/** Parse the capture: marks (arrival-timed), pi rpc events, the OTLP trace, and the end-of-response time. */
export function parse(text) {
	const marks = [], pi = [], lines = [];
	let otlp = null, lastMs = 0;
	for (const raw of text.split("\n")) {
		const m = /^(\d+) (.*)$/.exec(raw);
		if (!m) continue;
		const ms = Number(m[1]); lastMs = Math.max(lastMs, ms);
		// A relay may prefix each guest line with the guest's uptime ms ("<ms> {json}"): drop it.
		const body = /^\d+ (\{.*)$/.exec(m[2])?.[1] ?? m[2];
		let j; try { j = JSON.parse(body); } catch { lines.push({ ms, text: m[2] }); continue; }
		if (j?.event === "mark") marks.push({ ...j, arr: ms });
		else if (j?.event === "trace") otlp = j.otlp;
		else if (typeof j?.type === "string") pi.push({ ms, type: j.type, role: j.message?.role ?? null, sub: j.assistantMessageEvent?.type ?? null });
		else lines.push({ ms, text: m[2] });
	}
	return { marks, pi, otlp, lines, wallMs: lastMs };
}

/** Spans on the arrival clock. Guest-clock spans (hygiene.*) are placed inside the boot.hygiene step by their offsets. */
export function spans({ marks, pi, otlp, wallMs }) {
	const out = new Map(), lastStep = new Map();
	for (const k of marks) {
		if (k.ph === "B") out.set(k.id, { id: k.id, parent: k.parent, name: k.name, start: k.arr, end: null, clock: "arrival", attrs: k.attrs });
		else if (k.ph === "E") { const s = out.get(k.id); if (s) { s.end = k.arr; s.attrs = { ...s.attrs, ...k.attrs }; } }
		else if (k.ph === "S") {
			const start = lastStep.get(k.parent) ?? out.get(k.parent)?.start ?? k.arr;
			out.set(k.id, { id: k.id, parent: k.parent, name: k.name, start, end: k.arr, clock: "arrival", attrs: k.attrs });
			lastStep.set(k.parent, k.arr);
		} else out.set(k.id, { id: k.id, parent: k.parent, name: k.name, start: k.arr, end: k.arr, clock: "arrival", attrs: k.attrs, point: true });
	}
	const all = [...out.values()];
	// Guest-clock children from the OTLP spans.
	const gs = (otlp?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? []).filter((s) => (s.attributes ?? []).some((a) => a.key === "clock.start" && a.value.stringValue === "guest"));
	const hy = all.find((s) => s.name === "boot.hygiene");
	if (hy && gs.length) {
		const t0 = Math.min(...gs.map((s) => Number(BigInt(s.startTimeUnixNano) / 1000000n)));
		for (const s of gs) {
			const a = Number(BigInt(s.startTimeUnixNano) / 1000000n) - t0, b = Number(BigInt(s.endTimeUnixNano) / 1000000n) - t0;
			all.push({ id: s.spanId, parent: hy.id, name: s.name, start: hy.start + a, end: hy.start + b, clock: "guest", attrs: { guestMs: b - a } });
		}
	}
	// pi's rpc events (client arrival of each line): phases under guest.exec.
	const ex = all.find((s) => s.name === "guest.exec");
	if (ex && pi.length) {
		const first = (f) => pi.find(f)?.ms ?? null;
		const pts = [
			["pi.prompt_accepted (relay+pi stdin)", first((e) => e.type === "response")],
			["pi.agent_start", first((e) => e.type === "agent_start")],
			["pi.assistant_start", first((e) => e.type === "message_start" && e.role === "assistant")],
			["pi.first_thinking", first((e) => e.sub === "thinking_delta")],
			["pi.first_text", first((e) => e.sub === "text_delta")],
			["pi.first_toolcall", first((e) => e.type === "tool_execution_start")],
			["pi.agent_end", first((e) => e.type === "agent_end")],
		].filter(([, ms]) => ms !== null).sort((a, b) => a[1] - b[1]);
		let prev = ex.start;
		for (const [n, ms] of pts) { all.push({ id: n, parent: ex.id, name: `${n} (until)`, start: prev, end: ms, clock: "arrival", attrs: {} }); prev = ms; }
	}
	// The request path before the first mark: Worker fetch, DO stub call, network (client clock only).
	const root = all.find((s) => s.parent === null);
	if (root) all.push({ id: "req", parent: null, name: "request→first mark (worker+DO stub+net)", start: 0, end: root.start, clock: "arrival", attrs: {} });
	if (root) all.push({ id: "tail", parent: null, name: "root end→last byte", start: root.end ?? wallMs, end: wallMs, clock: "arrival", attrs: {} });
	for (const s of all) { s.end ??= wallMs; s.dur = s.end - s.start; }
	// Self time: duration minus the union of the children's intervals.
	for (const s of all) {
		const kids = all.filter((c) => c.parent === s.id && !c.point).map((c) => [Math.max(c.start, s.start), Math.min(c.end, s.end)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
		let cov = 0, cur = null;
		for (const [a, b] of kids) { if (!cur || a > cur[1]) { if (cur) cov += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b); }
		if (cur) cov += cur[1] - cur[0];
		s.self = s.dur - cov;
	}
	return all;
}

/** Closure: the request path, the tail, and the ROOT's direct children against the client wall; the rest is unexplained. */
export function closure(all, wallMs) {
	const root = all.find((s) => s.parent === null && s.id !== "req" && s.id !== "tail");
	const top = all.filter((s) => !s.point && (s.id === "req" || s.id === "tail" || (root && s.parent === root.id)));
	const sum = top.reduce((a, s) => a + s.dur, 0);
	return { wallMs, topSumMs: sum, remainderMs: wallMs - sum, remainderPct: wallMs ? +((wallMs - sum) / wallMs * 100).toFixed(2) : 0, top: top.map((s) => [s.name, s.dur]) };
}

export function table(all) {
	return all.filter((s) => !s.point).sort((a, b) => b.self - a.self).map((s) => `${String(s.self).padStart(7)} ${String(s.dur).padStart(7)}  ${s.clock.padEnd(7)} ${s.name}`).join("\n");
}

const depthOf = (all, s) => { let d = 0, p = s.parent; while (p) { d++; p = all.find((x) => x.id === p)?.parent ?? null; } return d; };

export function svg(all, title, wallMs) {
	const rows = [];
	const walk = (parent) => all.filter((s) => s.parent === parent && !(s.point && (s.name === "gw.chunk" || s.name === "disk.golden.read"))).sort((a, b) => a.start - b.start).forEach((s) => { rows.push(s); walk(s.id); });
	walk(null);
	const W = 1100, L = 330, H = 22, top = 40, x = (ms) => L + (ms / Math.max(1, wallMs)) * (W - L - 20);
	const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
	const col = { arrival: "#f6821f", guest: "#2c7cb0", worker: "#5a9e47" };
	let o = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${top + (rows.length + 2) * H + 40}" font-family="Helvetica,Arial,sans-serif" font-size="11"><rect width="100%" height="100%" fill="#fff"/>`;
	o += `<text x="10" y="20" font-size="14" font-weight="bold">${esc(title)}</text>`;
	for (let t = 0; t <= wallMs; t += wallMs > 20000 ? 5000 : wallMs > 5000 ? 1000 : 250) o += `<line x1="${x(t)}" x2="${x(t)}" y1="${top - 5}" y2="${top + rows.length * H}" stroke="#eee"/><text x="${x(t)}" y="${top - 8}" fill="#888" text-anchor="middle">${t / 1000}s</text>`;
	rows.forEach((s, i) => {
		const y = top + i * H, d = depthOf(all, s);
		o += `<text x="${10 + d * 10}" y="${y + 15}">${esc(s.name.slice(0, 44))}</text>`;
		if (s.point) o += `<circle cx="${x(s.start)}" cy="${y + 11}" r="3" fill="#555"/>`;
		else o += `<rect x="${x(s.start)}" y="${y + 4}" width="${Math.max(1, x(s.end) - x(s.start))}" height="${H - 8}" fill="${col[s.clock] ?? "#999"}"/><text x="${Math.min(W - 60, x(s.end) + 4)}" y="${y + 15}" fill="#444">${s.dur} ms</text>`;
	});
	// gw.chunk points on one row
	const ch = all.filter((s) => s.name === "gw.chunk");
	if (ch.length) { const y = top + rows.length * H; o += `<text x="10" y="${y + 15}">gw.chunk ×${ch.length} (kind)</text>`; for (const c of ch) o += `<circle cx="${x(c.start)}" cy="${y + 11}" r="2.5" fill="${c.attrs.kind === "text" ? "#d62728" : c.attrs.kind === "reasoning" ? "#9467bd" : c.attrs.kind === "tool_call" ? "#17becf" : "#999"}"/>`; }
	// disk.golden.read points (a read that waited on lazy golden chunks from R2) on one row
	const dr = all.filter((s) => s.name === "disk.golden.read");
	if (dr.length) { const y = top + (rows.length + 1) * H; o += `<text x="10" y="${y + 15}">disk.golden.read ×${dr.length}, ${dr.reduce((a, s) => a + (s.attrs.fetched ?? 0), 0)} chunks fetched</text>`; for (const c of dr) o += `<circle cx="${x(c.start)}" cy="${y + 11}" r="2" fill="${(c.attrs.ms ?? 0) > 0 ? "#8c564b" : "#ccc"}"/>`; }
	o += `<text x="10" y="${top + (rows.length + 2) * H + 35}" fill="#666">orange: client arrival of streamed marks; blue: guest clock (placed inside boot.hygiene); chunks: purple reasoning, red text, teal tool call; disk reads: brown waited</text></svg>`;
	return o;
}

if (file) {
	const p = parse(fs.readFileSync(file, "utf8"));
	const all = spans(p);
	const c = closure(all, p.wallMs);
	console.log(`# ${file}\nclient wall ${p.wallMs} ms; top-level sum ${c.topSumMs} ms; unexplained ${c.remainderMs} ms (${c.remainderPct}%)`);
	console.log("   self     dur  clock   span\n" + table(all));
	const ch = all.filter((s) => s.name === "gw.chunk");
	if (ch.length) console.log(`gw.chunk: ${ch.length} (${["reasoning", "text", "tool_call", "usage", "other"].map((k) => `${k} ${ch.filter((s) => s.attrs.kind === k).length}`).join(", ")}); first reasoning ${ch.find((s) => s.attrs.kind === "reasoning")?.start ?? "-"} ms, first text ${ch.find((s) => s.attrs.kind === "text")?.start ?? "-"} ms`);
	const cs = all.find((s) => s.name === "counters.start")?.attrs, ce = all.find((s) => s.name === "counters.end")?.attrs;
	if (cs && ce) console.log("counters (end - start): " + Object.keys(ce).filter((k) => typeof ce[k] === "number" && k in cs).map((k) => `${k}=${ce[k] - cs[k]}`).join(" "));
	if (opt("--svg")) fs.writeFileSync(opt("--svg"), svg(all, opt("--title") ?? file.split("/").pop(), p.wallMs));
	if (opt("--json")) fs.writeFileSync(opt("--json"), JSON.stringify({ closure: c, spans: all.map(({ id, parent, name, start, end, dur, self, clock, attrs }) => ({ id, parent, name, start, end, dur, self, clock, attrs })), counters: { start: cs ?? null, end: ce ?? null } }));
}
