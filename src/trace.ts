// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Ivar Vong
// Request traces (opt-in: `trace: true` in the body or `x-trace: 1`). A Trace streams one NDJSON mark per span edge
// to the caller as it happens ({"event":"mark",...}), so the caller's arrival time of each mark is a clock that
// advances during CPU-bound phases (the Worker's Date.now() inside a Durable Object advances only at I/O). Each span
// also keeps the Worker time and says which clock its own start/end came from:
//   "worker-io"  Date.now() taken right after an awaited I/O (R2, storage, binding, fetch): valid;
//   "worker-cpu" Date.now() after CPU-bound work (guest execution, decode): can read 0, use the mark's arrival time;
//   "guest"      the guest's /proc/uptime (virtual; stepped on restore), as an offset inside its parent span.
// The reply ends with the spans as OTLP/JSON (resourceSpans), so standard tools load it; tools/trace-waterfall.mjs
// re-times the spans from the marks' client arrival times.

export type Clock = "worker-io" | "worker-cpu" | "guest";
export type Attr = string | number | boolean;
export type Attrs = Record<string, Attr>;

export interface Span {
	id: string;
	parent: string | null;
	name: string;
	start: number;
	end: number | null;
	startClock: Clock;
	endClock: Clock | null;
	attrs: Attrs;
}

export type Mark =
	| { event: "mark"; ph: "B"; id: string; parent: string | null; name: string; at: number; clock: Clock; attrs: Attrs }
	| { event: "mark"; ph: "E"; id: string; at: number; clock: Clock; attrs: Attrs }
	| { event: "mark"; ph: "I"; id: string; parent: string | null; name: string; at: number; clock: Clock; attrs: Attrs }
	/** A step: a span from the previous step under the same parent (or the parent's start) to this mark. */
	| { event: "mark"; ph: "S"; id: string; parent: string; name: string; at: number; clock: Clock; attrs: Attrs };

const hex = (n: number): string => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

export class Trace {
	readonly traceId = hex(16);
	readonly spans: Span[] = [];
	#emit: (m: Mark) => void;
	constructor(emit: (m: Mark) => void) { this.#emit = emit; }

	begin(name: string, parent: string | null, attrs: Attrs = {}, clock: Clock = "worker-io"): string {
		const id = hex(8), at = Date.now();
		this.spans.push({ id, parent, name, start: at, end: null, startClock: clock, endClock: null, attrs: { ...attrs } });
		this.#emit({ event: "mark", ph: "B", id, parent, name, at, clock, attrs });
		return id;
	}

	end(id: string, attrs: Attrs = {}, clock: Clock = "worker-io"): void {
		const s = this.spans.find((x) => x.id === id);
		if (!s || s.end !== null) return;
		const at = Date.now();
		Object.assign(s, { end: at, endClock: clock, attrs: { ...s.attrs, ...attrs } });
		this.#emit({ event: "mark", ph: "E", id, at, clock, attrs });
	}

	/** A zero-length event (one streamed chunk, a counter snapshot). */
	point(name: string, parent: string | null, attrs: Attrs = {}, clock: Clock = "worker-io"): void {
		const id = hex(8), at = Date.now();
		this.spans.push({ id, parent, name, start: at, end: at, startClock: clock, endClock: clock, attrs: { ...attrs } });
		this.#emit({ event: "mark", ph: "I", id, parent, name, at, clock, attrs });
	}

	/** A span measured on another clock (the guest's), placed by its own start/end in ms. */
	child(name: string, parent: string | null, startMs: number, endMs: number, attrs: Attrs, clock: Clock): void {
		this.spans.push({ id: hex(8), parent, name, start: startMs, end: endMs, startClock: clock, endClock: clock, attrs });
	}

	/** Consecutive steps under one parent: each call closes a span that began at the previous step (or the parent's start). */
	steps(parent: string): (name: string, clock?: Clock, attrs?: Attrs) => void {
		let prev = this.spans.find((x) => x.id === parent)?.start ?? Date.now();
		let prevClock: Clock = "worker-io";
		return (name, clock = "worker-io", attrs = {}) => {
			const id = hex(8), at = Date.now();
			this.spans.push({ id, parent, name, start: prev, end: at, startClock: prevClock, endClock: clock, attrs: { ...attrs } });
			this.#emit({ event: "mark", ph: "S", id, parent, name, at, clock, attrs });
			prev = at; prevClock = clock;
		};
	}

	/** Sequential phases under one parent: each call ends the previous phase and starts the next. */
	phases(parent: string | null): { next(name: string, clock?: Clock, attrs?: Attrs): void; done(clock?: Clock): void } {
		let cur: string | null = null;
		return {
			next: (name, clock = "worker-io", attrs = {}) => { if (cur) this.end(cur, {}, clock); cur = this.begin(name, parent, attrs, clock); },
			done: (clock = "worker-io") => { if (cur) this.end(cur, {}, clock); cur = null; },
		};
	}

	otlp(service: string): unknown {
		const ns = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);
		const attr = (a: Attrs) => Object.entries(a).map(([key, v]) => ({ key, value: typeof v === "number" ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { boolValue: v } : { stringValue: v } }));
		return {
			resourceSpans: [{
				resource: { attributes: attr({ "service.name": service }) },
				scopeSpans: [{
					scope: { name: "unkernel-trace" },
					spans: this.spans.map((s) => ({
						traceId: this.traceId, spanId: s.id, ...(s.parent ? { parentSpanId: s.parent } : {}), name: s.name, kind: 1,
						startTimeUnixNano: ns(s.start), endTimeUnixNano: ns(s.end ?? s.start),
						attributes: attr({ ...s.attrs, "clock.start": s.startClock, "clock.end": s.endClock ?? "open" }),
					})),
				}],
			}],
		};
	}
}

/** A guest-clock stamp line: `@T <uptime seconds> <label>` (hygiene and traced commands print these). */
export const GUEST_STAMP = "@T";
export const stampCmd = (label: string): string => `read _u _ </proc/uptime; echo "${GUEST_STAMP} $_u ${label}"`;

/** Parse stamps out of a command's output: [label, ms][] in guest uptime ms. */
export function guestStamps(out: string): { label: string; ms: number }[] {
	const r: { label: string; ms: number }[] = [];
	for (const l of out.split("\n")) {
		const m = /^@T (\d+(?:\.\d+)?) (\S+)$/.exec(l.trim());
		if (m) r.push({ label: m[2]!, ms: Number(m[1]) * 1000 });
	}
	return r;
}

/** The type of one OpenAI SSE chunk line, for the gateway's chunk spans. */
export function chunkKind(line: string): "reasoning" | "text" | "tool_call" | "usage" | "other" {
	if (line.includes('"tool_calls"')) return "tool_call";
	if (/"reasoning(_content)?":"[^"]/.test(line)) return "reasoning";
	if (/"content":"[^"]/.test(line)) return "text";
	if (line.includes('"usage"')) return "usage";
	return "other";
}
