// SPDX-License-Identifier: MIT
// Public traces of the FastAPI demo (docs/fastapi/otel/README.md): a DO trace (src/otel.ts) turned into a sanitized,
// self-contained record (lanes Worker, DO host, bridge, guest kernel, uvicorn / python, postgres on the DO's clock),
// and server-side HTML + SVG waterfalls of them. No headers, cookies, tokens, client addresses or query strings are
// kept: only allowlisted span attributes. The same lane model as scripts/otel-collect.mjs (minus the client lane,
// which only a client can time).
import type { WebTrace } from "./otel.ts";

export type Attr = string | number | boolean;
export interface PubSpan { lane: string; name: string; s: number; e: number; d: number; a?: Record<string, Attr> }
export interface PubTrace {
	v: 1; traceId: string; at: number; method: string; path: string; status?: number; error?: string;
	/** Worker arrival to response end (Worker clock), DO arrival to end (DO clock), ms. */
	totalMs?: number; doMs: number;
	colo?: string; kernel: boolean; reused: boolean;
	/** Python clock bracket half width and the Worker alignment error bound (ms). */
	clock: { pyHalfMs?: number; workerErrMs?: number };
	spans: PubSpan[];
}

export const LANES = ["Worker", "DO host", "bridge", "guest kernel", "uvicorn / python", "postgres"] as const;
const COLOR: Record<string, string> = { Worker: "#f59e0b", "DO host": "#ef4444", bridge: "#8b5cf6", "guest kernel": "#0ea5e9", "uvicorn / python": "#22c55e", postgres: "#2563eb" };

const KEEP = /^(http\.(status_code|route|request\.method|response\.status_code)|db\.(system|statement)|kotel\.(cpu\.|db\.|tree\.)|process\.executable\.name|idle\.woken_by|store\.rows_total|rpc\.round_trip_ms|network\.protocol\.version)/;
function clean(a: Record<string, unknown> | undefined): Record<string, Attr> | undefined {
	if (!a) return undefined;
	const o: Record<string, Attr> = {};
	for (const [k, v] of Object.entries(a)) if (KEEP.test(k) && (typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length <= 300))) o[k] = v as Attr;
	return Object.keys(o).length ? o : undefined;
}
export const pathOnly = (p: string) => p.split("?")[0]!.slice(0, 200) + (p.includes("?") ? "?…" : "");

type GuestSpans = { pid?: number; spans?: [string, number, number, Record<string, unknown>?][] };

/** The sanitized record of a finished trace. D: guest CLOCK_MONOTONIC ns/1e6 + D = DO ms (undefined: no app lane). */
export function pubTrace(t: WebTrace, D: number | undefined, pyHalfMs: number | undefined): PubTrace {
	const M: Record<string, number> = {};
	for (const m of t.marks) M[m[0]] = m[2];
	const doHead = M.head ?? M.end ?? t.p0, doEnd = M.end ?? M.body ?? M.head ?? t.p0;
	const spans: PubSpan[] = [];
	const add = (lane: string, name: string, s: number | undefined, e: number | undefined, d: number, a?: Record<string, unknown>) => {
		if (s === undefined || e === undefined || !Number.isFinite(s) || !Number.isFinite(e)) return;
		spans.push({ lane, name, s, e: Math.max(e, s), d, ...(clean(a) ? { a: clean(a) } : {}) });
	};
	const w = t.worker;
	let theta = 0, werr: number | undefined;
	if (w) {
		theta = ((t.p0 - w.start) + (doHead - w.head)) / 2;
		werr = Math.max(0, (w.head - w.start) - (doHead - t.p0)) / 2;
		add("Worker", "Worker fetch", w.start + theta, w.end + theta, 0);
		add("Worker", "DO stub fetch → response head", w.start + theta, w.head + theta, 1);
		if (w.pingMs != null) add("Worker", "Worker↔DO ping RPC", w.start - w.pingMs + theta, w.start + theta, 1, { "rpc.round_trip_ms": w.pingMs });
	}
	add("DO host", "DO webFetch", t.p0, doEnd, 0);
	if (M.ensured !== undefined && M.ensured > t.p0) add("DO host", "ensureWeb", t.p0, M.ensured, 1);
	for (const [s, e, rows] of t.syncs) add("DO host", "storage.sync (disk save)", s, e, 1, { "store.rows_total": rows });
	const reused = M.reuse !== undefined;
	add("bridge", reused ? "bridge (keep-alive)" : "bridge (new kwtty CONNECT)", M.connect ?? M.reuse ?? M.write, M.body ?? M.head ?? doEnd, 0);
	if (M.connect !== undefined) add("bridge", "kwtty CONNECT + TCP connect", M.connect, M.connected, 1);
	add("bridge", "write request", M.write, M.written, 1);
	add("bridge", "wait for first byte", M.written, M.read0, 1);
	add("bridge", "read response", M.read0, M.body ?? M.head, 1);
	for (const [s, e, byTimer] of t.idle) add("guest kernel", "guest idle", s, e, 2, { "idle.woken_by": byTimer ? "timer" : "host wake" });
	// kotel's spans: depth from the parent chain (the root's parent is the bridge span).
	const ks = t.kotel?.spans ?? [];
	const kid = new Map(ks.map((k) => [k.id, k]));
	const kdepth = (k: (typeof ks)[number]) => { let d = 0; for (let p = kid.get(k.parent); p && d < 4; p = kid.get(p.parent)) d++; return d; };
	for (const k of ks) add("guest kernel", `${k.name} (${k.proc})`, k.start, k.end, Math.min(kdepth(k), 1), { ...k.attrs, "process.executable.name": k.proc });
	const g = (typeof t.guest === "object" && t.guest ? t.guest : {}) as GuestSpans;
	if (D !== undefined) {
		for (const x of g.spans ?? []) {
			const asgi = x[0].startsWith("asgi");
			const name = asgi ? `asgi ${t.method} ${pathOnly(t.path)}` : x[0];
			add(x[0].startsWith("pg") ? "postgres" : "uvicorn / python", name, x[1] / 1e6 + D, asgi ? (M.body ?? M.head) : x[2] / 1e6 + D, asgi ? 0 : x[0].startsWith("pg") ? 0 : 1, x[3]);
		}
	}
	return {
		v: 1, traceId: t.traceId, at: w ? w.start : t.d0, method: t.method, path: pathOnly(t.path), status: t.status, ...(t.error ? { error: t.error.slice(0, 120) } : {}),
		totalMs: w ? w.end - w.start : undefined, doMs: doEnd - t.p0, colo: w?.colo, kernel: ks.length > 0, reused,
		clock: { pyHalfMs: pyHalfMs, workerErrMs: werr }, spans,
	};
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const fmt = (ms: number) => ms >= 100 ? ms.toFixed(0) : ms >= 10 ? ms.toFixed(1) : ms.toFixed(2);

/** An SVG waterfall of one trace: a row per lane and depth, time on x (ms from the first span). */
export function svg(t: PubTrace, width = 1000): string {
	if (!t.spans.length) return "<p>no spans</p>";
	const rows: { lane: string; d: number }[] = [];
	for (const lane of LANES) for (const d of [...new Set(t.spans.filter((s) => s.lane === lane).map((s) => s.d))].sort()) rows.push({ lane, d });
	const ri = (s: PubSpan) => rows.findIndex((r) => r.lane === s.lane && r.d === s.d);
	const t0 = Math.min(...t.spans.map((s) => s.s)), t1 = Math.max(...t.spans.map((s) => s.e)), span = Math.max(t1 - t0, 0.001);
	const L = 118, R = 12, H = 20, top = 8, axis = 26, W = width - L - R;
	const x = (v: number) => L + ((v - t0) / span) * W;
	const height = top + rows.length * H + axis;
	const out: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px;font:11px system-ui,sans-serif">`];
	let band = 0;
	for (const lane of LANES) {
		const idx = rows.map((r, i) => [r, i] as const).filter(([r]) => r.lane === lane).map(([, i]) => i);
		if (!idx.length) continue;
		const y0 = top + Math.min(...idx) * H, y1 = top + (Math.max(...idx) + 1) * H;
		if (band++ % 2 === 0) out.push(`<rect x="0" y="${y0}" width="${width}" height="${y1 - y0}" fill="#f1f5f9"/>`);
		out.push(`<text x="6" y="${y0 + 14}" fill="#334155">${esc(lane)}</text>`);
	}
	const ticks = 6;
	for (let i = 0; i <= ticks; i++) {
		const v = t0 + (span * i) / ticks, xx = x(v);
		out.push(`<line x1="${xx}" x2="${xx}" y1="${top}" y2="${height - axis + 4}" stroke="#e2e8f0"/><text x="${xx}" y="${height - 8}" text-anchor="middle" fill="#64748b">${fmt(v - t0)} ms</text>`);
	}
	for (const s of t.spans) {
		const i = ri(s), y = top + i * H + 3, xs = x(s.s), w = Math.max(x(s.e) - xs, 1.2), dur = s.e - s.s;
		const idle = s.name === "guest idle";
		const tip = `${s.lane}: ${s.name} — ${fmt(dur)} ms${s.a ? "\n" + Object.entries(s.a).map(([k, v]) => `${k}: ${v}`).join("\n") : ""}`;
		out.push(`<g><title>${esc(tip)}</title><rect x="${xs.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="${H - 6}" rx="2" fill="${idle ? "#cbd5e1" : COLOR[s.lane]}" opacity="${idle ? 0.9 : s.d ? 0.8 : 1}"/>`);
		const label = `${s.name} ${fmt(dur)} ms`;
		if (!idle && w > label.length * 5.6 + 6) out.push(`<text x="${(xs + 4).toFixed(1)}" y="${y + 11}" fill="#fff">${esc(label)}</text>`);
		else if (!idle && s.d === 0) out.push(`<text x="${(xs + w + 3).toFixed(1)}" y="${y + 11}" fill="#0f172a">${esc(label)}</text>`);
		out.push(`</g>`);
	}
	out.push(`</svg>`);
	return out.join("");
}

const when = (ms: number) => new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit", month: "short", day: "numeric", hour12: true }) + " ET";
const STYLE = `body{font:14px/1.45 system-ui,sans-serif;margin:24px auto;max-width:1040px;padding:0 12px;color:#0f172a}a{color:#2563eb}summary{cursor:pointer;padding:6px 4px;border-bottom:1px solid #e2e8f0;display:flex;gap:12px;align-items:center}summary:hover{background:#f8fafc}code{background:#f1f5f9;padding:1px 4px;border-radius:3px}.m{color:#64748b;font-size:12px}.b{display:inline-block;height:8px;border-radius:2px;vertical-align:middle}table{border-collapse:collapse;font-size:12px}td,th{padding:2px 8px;border-bottom:1px solid #f1f5f9;text-align:left}`;
const NOTE = `<p class="m">Lanes on the Durable Object's clock: the Worker is aligned NTP-style (error ≤ half the Worker↔DO round trip outside the DO), the guest kernel (kotel, from kwtel records) maps exactly, Python's CLOCK_MONOTONIC is bracketed. In production workerd's clock stands still while the DO computes, so DO/guest widths are guest-clock time, not wall time; the Worker's are wall time. No headers, cookies, client addresses or query strings are stored. <a href="https://github.com/ivarvong/unkernel-worker/blob/main/docs/fastapi/otel/README.md">How this works</a>.</p>`;

function summary(t: PubTrace, base: string, maxMs: number): string {
	const tot = t.totalMs ?? t.doMs;
	const bar = (ms: number, c: string) => `<span class="b" style="width:${Math.max(2, (ms / maxMs) * 160).toFixed(0)}px;background:${c}"></span>`;
	return `<summary><span class="m" style="width:150px">${esc(when(t.at))}</span><code>${esc(t.method)} ${esc(t.path)}</code><span>${t.status ?? "?"}</span><span style="width:70px;text-align:right">${fmt(tot)} ms</span>${bar(tot, COLOR.Worker!)}${bar(t.doMs, COLOR["DO host"]!)}<span class="m">${t.kernel ? "kernel lane" : ""} ${t.colo ? esc(t.colo) : ""}</span><a href="${base}/${t.traceId}" onclick="event.stopPropagation()">permalink</a></summary>`;
}

export function listPage(vm: string, traces: PubTrace[], base: string, live: boolean): string {
	const maxMs = Math.max(1, ...traces.map((t) => t.totalMs ?? t.doMs));
	const items = traces.map((t, i) => `<details${i === 0 ? " open" : ""}>${summary(t, base, maxMs)}<div style="padding:8px 0 16px">${svg(t)}</div></details>`).join("\n");
	return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">${live ? `<meta http-equiv=refresh content=10>` : ""}<title>${esc(vm)}: live request traces</title><style>${STYLE}</style>
<h1>Live request traces: <code>${esc(vm)}</code></h1>
<p>The ${traces.length} most recent public requests to <a href="/vm/${esc(vm)}/http/">/vm/${esc(vm)}/http/</a> (FastAPI + Postgres in a WebAssembly Linux kernel in a Cloudflare Durable Object), each traced end to end. Click a row for its waterfall. ${live ? `Refreshing every 10 s (<a href="${base}">stop</a>).` : `<a href="${base}?live=1">Auto-refresh</a>.`} Legend: <span class="b" style="width:12px;background:${COLOR.Worker}"></span> Worker total <span class="b" style="width:12px;background:${COLOR["DO host"]}"></span> DO time.</p>
${NOTE}
${items || "<p>No traces yet: send a request to the app.</p>"}`;
}

export function tracePage(vm: string, t: PubTrace, base: string): string {
	const t0 = Math.min(...t.spans.map((s) => s.s));
	const rows = t.spans.slice().sort((a, b) => LANES.indexOf(a.lane as never) - LANES.indexOf(b.lane as never) || a.s - b.s)
		.map((s) => `<tr><td>${esc(s.lane)}</td><td>${esc(s.name)}</td><td>${fmt(s.s - t0)}</td><td>${fmt(s.e - s.s)}</td><td class="m">${s.a ? esc(Object.entries(s.a).map(([k, v]) => `${k}=${v}`).join(" ")) : ""}</td></tr>`).join("");
	return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>trace ${t.traceId}</title><style>${STYLE}</style>
<p><a href="${base}">← recent traces</a></p>
<h1><code>${esc(t.method)} ${esc(t.path)}</code> → ${t.status ?? "?"}</h1>
<p>${esc(when(t.at))} · Worker total ${t.totalMs !== undefined ? fmt(t.totalMs) + " ms" : "?"} · DO ${fmt(t.doMs)} ms · bridge ${t.reused ? "keep-alive" : "new connection"} · ${t.kernel ? "guest kernel lane (kotel)" : "no guest kernel lane"}${t.colo ? ` · Worker colo ${esc(t.colo)}` : ""} · trace id <code>${t.traceId}</code></p>
${svg(t)}
<p class="m">Clock: Worker alignment error ≤ ${t.clock.workerErrMs !== undefined ? fmt(t.clock.workerErrMs) : "?"} ms; Python clock ± ${t.clock.pyHalfMs !== undefined ? fmt(t.clock.pyHalfMs) : "?"} ms.</p>
${NOTE}
<table><tr><th>lane</th><th>span</th><th>start ms</th><th>duration ms</th><th>attributes</th></tr>${rows}</table>`;
}
