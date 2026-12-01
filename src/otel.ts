// SPDX-License-Identifier: MIT
// End-to-end traces of /vm/<id>/http requests (docs/fastapi/otel/README.md). A request with a W3C `traceparent`
// header is traced: the Worker passes it on with its own span as the parent, the DO records its handler, the bridge
// (kwtty CONNECT, request write, response bytes), the guest's idle waits and sched_yield gates, the disk's SQLite
// syncs and, when the web kernel runs kotel (KOTEL=1, or POST /vm/<id>/web/telemetry), kotel's spans of the request
// in the guest (js/core/kotel.ts: from kwtel's socket, switch, syscall, file and fault records). The guest app (guest/fastapi/app.py) answers with its
// own spans in x-uk-spans (CLOCK_MONOTONIC ns). scripts/otel-collect.mjs turns a trace into OTLP JSON on one clock.
//
// Clocks. The DO's times are guestPeekMs(): its performance.now() (ms; workerd moves it only between turns, and in
// production not while the isolate computes), or the guest's clock where that has run ahead. The guest's clocks
// come from the same performance.now() through vclock (wasi.ts): kwtel's ts is (guestPeekMs() + monoOffset) * 1e6,
// so host ms = ts / 1e6 - monoOffset exactly, up to vclock's lead over performance.now() (leadMs, measured per
// trace). The guest's CLOCK_MONOTONIC is that clocksource less a per-boot constant, bracketed per request by the
// bridge marks (the collector intersects the brackets).
import { vclock, starve, yieldGate, guestPeekMs } from "../unkernel/js/core/wasi.ts";
import { syncHook } from "./store.ts";
import { UK } from "./headers.ts";
import type { KotelTrace } from "../unkernel/js/core/kotel.ts";

/** [name, DO performance.now() ms, guestPeekMs() ms, attrs?] */
export type Mark = [string, number, number, Record<string, string | number>?];

export interface WebTrace {
	traceId: string;
	/** The caller's span (the Worker's), the DO's server span, and the bridge span the guest's spans hang under. */
	parent: string; span: string; bridge: string;
	method: string; path: string; status?: number; error?: string;
	/** Worker Date.now() on arrival (UK.workerAt), DO Date.now() and performance.now() on arrival; performance.timeOrigin. */
	w0: number; d0: number; p0: number; timeOrigin: number;
	/** The web kernel's monoOffset (ms) at the end: guest clocks to host ms. */
	monoOffsetMs?: number;
	marks: Mark[];
	/** Guest idle waits: [start, end, ended by its timer (else a host wake)] (performance.now() ms). */
	idle: [number, number, boolean][];
	/** Disk syncs (storage.sync() of a save): [start, end, store rows so far, store bytes so far]. */
	syncs: [number, number, number, number][];
	/** Guest yields in the window, those held by yieldGate (a pending sync), and ms held. */
	yields: number; gatedYields: number; gateWaitMs: number;
	/** vclock's largest lead over performance.now() during the trace (ms). */
	leadMs: number;
	/** x-uk-spans from the guest app (JSON), as sent. */
	guest?: unknown;
	/** kotel's spans of the request in the guest (with KOTEL=1 or POST /vm/<id>/web/telemetry). */
	kotel?: { epochNote: string; spans: GuestSpan[] };
	/** The Worker's own times (Date.now()): arrival, response head, response end. */
	worker?: { start: number; head: number; end: number; pingMs?: number; colo?: string };
	/** A public request (the Worker's x-uk-public): kept, sanitized, in the public trace ring (src/trace-page.ts). */
	public?: boolean;
}

const active = new Set<WebTrace & { y0: number; g0: number; gw0: number; lead0: number }>();
let idleAt = -1, idleTimers = 0, hooked = false;

function hook(): void {
	if (hooked) return;
	hooked = true;
	const enter = vclock.enterIdle.bind(vclock), leave = vclock.leaveIdle.bind(vclock);
	vclock.enterIdle = () => {
		if (!vclock.idle) { idleAt = guestPeekMs(); idleTimers = starve.kinds.idleTimer; }
		enter();
	};
	vclock.leaveIdle = () => {
		const was = vclock.idle;
		leave();
		if (!was || !active.size) return;
		const t = guestPeekMs(), byTimer = starve.kinds.idleTimer > idleTimers;
		for (const tr of active) tr.idle.push([Math.max(idleAt, tr.p0), t, byTimer]);
	};
	syncHook.fn = (t0, t1, st) => { const g = guestPeekMs(); for (const tr of active) tr.syncs.push([t0, Math.max(t1, g), st.rows, st.bytes]); };
}

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
const TP = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** A trace for this request if it carries a traceparent (else null). */
export function beginTrace(req: Request, path: string): WebTrace | null {
	const m = TP.exec((req.headers.get("traceparent") ?? "").trim().toLowerCase());
	if (!m) return null;
	hook();
	// The DO's clock is guestPeekMs(): performance.now(), or the guest's clock where that has run ahead of it (in
	// production workerd's clock stands still while the isolate computes; the guest's moves with its reads).
	const p0 = guestPeekMs();
	const tr = {
		traceId: m[1]!, parent: m[2]!, span: hex(8), bridge: hex(8), method: req.method, path,
		w0: Number(req.headers.get(UK.workerAt)) || 0, d0: Date.now(), p0, timeOrigin: performance.timeOrigin ?? 0,
		marks: [["arrive", p0, guestPeekMs()]] as Mark[], idle: [], syncs: [],
		yields: 0, gatedYields: 0, gateWaitMs: 0, leadMs: 0,
		y0: starve.kinds.yield + starve.kinds.yieldGated, g0: yieldGate.waits, gw0: yieldGate.waitedMs, lead0: vclock.maxLeadMs,
	};
	// maxLeadMs is a running maximum: reset it so this trace sees its own (traces are taken one at a time).
	if (!active.size) vclock.maxLeadMs = 0;
	active.add(tr);
	return tr;
}

export function mark(tr: WebTrace | null, name: string, attrs?: Record<string, string | number>): void {
	if (tr) tr.marks.push(attrs ? [name, performance.now(), guestPeekMs(), attrs] : [name, performance.now(), guestPeekMs()]);
}

/** The traceparent the guest gets: the same trace, the bridge span as its parent. */
export const guestTraceparent = (tr: WebTrace) => `00-${tr.traceId}-${tr.bridge}-01`;

export const monoOffsetOf = (vm: unknown) => (vm as { kernel?: { wasi?: { monoOffset?: number } } }).kernel?.wasi?.monoOffset;

/** A kotel span on the DO's clock: [id, parent id, name, kind, start ms, end ms, process, attrs, error?]. */
export type GuestSpan = { id: string; parent: string; name: string; kind: number; start: number; end: number; proc: string; tgid: number; attrs: Record<string, string | number | boolean>; error?: string };

/**
 * kotel's spans of one request (js/core/kotel.ts), from the guest's clock (kwtel ns: (guestPeekMs() + monoOffset) * 1e6)
 * onto the DO's: ms = ns / 1e6 - monoOffset, exact but for vclock's lead. Its root's parent is the bridge span (the
 * traceparent the DO sent).
 */
export function kotelSpans(t: KotelTrace, vm: unknown, bridge: string): { epochNote: string; spans: GuestSpan[] } {
	const off = monoOffsetOf(vm) ?? 0;
	const k = (vm as { kernel?: { telemetry?: { kotel?: { comm?: Map<number, string> } } | null } }).kernel?.telemetry?.kotel;
	const proc = (tgid: number) => k?.comm?.get(tgid) ?? `pid ${tgid}`;
	return {
		epochNote: `ms = kwtel ns / 1e6 - monoOffset (${off.toFixed(3)} ms)`,
		spans: t.spans.map((s) => ({ id: s.id, parent: s.parent?.id ?? bridge, name: s.name, kind: s.kind, start: s.start / 1e6 - off, end: s.end / 1e6 - off, proc: proc(s.tgid), tgid: s.tgid, attrs: { ...s.attrs }, ...(s.error !== undefined ? { error: s.error } : {}) })),
	};
}

/**
 * The DO's response is through: mark it, and keep recording the guest until the Worker reports its end (finishTrace
 * from webTraceWorker) or for at most `lingerMs`, so the window also shows what the guest does after the response.
 */
export function endTrace(tr: WebTrace, vm: unknown, done: (tr: WebTrace) => void, lingerMs = 1000): void {
	if (!active.has(tr as never)) return;
	mark(tr, "end");
	const timer = setTimeout(() => finishTrace(tr), lingerMs);
	pending.set(tr, () => { clearTimeout(timer); close(tr, vm); done(tr); });
}
const pending = new Map<WebTrace, () => void>();

/** Stop recording a trace that endTrace() left open (once). */
export function finishTrace(tr: WebTrace): void {
	const f = pending.get(tr);
	if (!f) return;
	pending.delete(tr);
	f();
}

function close(tr: WebTrace, vm: unknown): void {
	const a = tr as WebTrace & { y0: number; g0: number; gw0: number; lead0: number };
	if (!active.has(a)) return;
	const t = guestPeekMs();
	if (vclock.idle) tr.idle.push([Math.max(idleAt, tr.p0), t, false]);
	mark(tr, "closed");
	tr.yields = starve.kinds.yield + starve.kinds.yieldGated - a.y0;
	tr.gatedYields = yieldGate.waits - a.g0;
	tr.gateWaitMs = yieldGate.waitedMs - a.gw0;
	tr.leadMs = vclock.maxLeadMs;
	if (active.size === 1 && a.lead0 > vclock.maxLeadMs) vclock.maxLeadMs = a.lead0;
	const off = monoOffsetOf(vm);
	if (off !== undefined) tr.monoOffsetMs = off;
	active.delete(a);
	const b = a as Partial<typeof a>;
	delete b.y0; delete b.g0; delete b.gw0; delete b.lead0;
}
