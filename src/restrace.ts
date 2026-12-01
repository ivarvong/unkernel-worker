// SPDX-License-Identifier: MIT
// Resource traces: CPU, memory, swap and I/O over time for one /run/ (and a traced web exec), off unless asked
// (`restrace` in the request). The guest half is tools/restrace/restrace.c, a static sampler started as root in the
// background: every `periodMs` of GUEST time it writes one line, "\x1eRS " + JSON, to /dev/console. The host half
// (this file) takes those lines out of the console stream and stamps each with
//   ht   host ms since the trace began (Date.now: inside a Durable Object it only advances at I/O, so it is the time
//        the line reached the host, which is what a client would see), and
//   host counters read at that moment (guest instructions, idle wall, block and store reads, R2 chunks, rows
//        written, isolate wasm MiB),
// so every sample is on both clocks: `gt` (guest CLOCK_MONOTONIC ms, virtual) and `ht`. Samples stay in memory
// (at most MAX_SAMPLES; later lines are counted in `dropped`) and go to GOLDEN as restrace/<key>.ndjson.
import { RESTRACE_BIN_B64 } from "./restrace-bin.ts";

/** At most this many samples per trace (about 1 h at 1 s; one sample is ~1.5 KB). */
export const MAX_SAMPLES = 3600;
const MARK = "\x1eRS ";
export const GUEST_PATH = "/run/restrace";

export type Host = Record<string, number>;
export interface ResSample { seq: number; gt: number; ht: number; host: Host; [k: string]: unknown }
/** inline: the samples also go in the reply (`restrace.ndjson`), for a caller without access to the bucket. */
export interface ResOpts { periodMs: number; topN: number; key: string | null; inline: boolean }

/** A request's `restrace` field (true, or {periodMs?, topN?, key?}) as options, or null for off. */
export function resOpts(v: unknown): ResOpts | null {
	if (v === true) return { periodMs: 1000, topN: 6, key: null, inline: false };
	if (!v || typeof v !== "object") return null;
	const o = v as { periodMs?: unknown; topN?: unknown; key?: unknown; inline?: unknown };
	const n = (x: unknown, lo: number, hi: number, d: number) => typeof x === "number" && Number.isFinite(x) ? Math.max(lo, Math.min(hi, Math.round(x))) : d;
	return { periodMs: n(o.periodMs, 100, 60000, 1000), topN: n(o.topN, 1, 20, 6), key: typeof o.key === "string" && o.key ? o.key.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120) : null, inline: o.inline === true };
}

export class ResTrace {
	readonly samples: ResSample[] = [];
	dropped = 0;
	bad = 0;
	readonly t0 = Date.now();
	#buf = "";
	constructor(private readonly host: () => Host) {}

	/** Console text in; the same text without sampler lines out (for the caller's console tail). */
	feed(text: string): string {
		this.#buf += text;
		let keep = "";
		for (;;) {
			const i = this.#buf.indexOf(MARK);
			if (i < 0) {
				// Keep a possible partial marker at the end for the next chunk.
				const tail = this.#buf.lastIndexOf("\x1e");
				const cut = tail >= 0 && this.#buf.length - tail < MARK.length ? tail : this.#buf.length;
				keep += this.#buf.slice(0, cut);
				this.#buf = this.#buf.slice(cut);
				return keep;
			}
			const e = this.#buf.indexOf("\n", i);
			if (e < 0) { keep += this.#buf.slice(0, i); this.#buf = this.#buf.slice(i); return keep; }
			keep += this.#buf.slice(0, i);
			this.#line(this.#buf.slice(i + MARK.length, e).replace(/\r$/, ""));
			this.#buf = this.#buf.slice(e + 1);
		}
	}

	#line(json: string): void {
		let s: ResSample;
		try { s = JSON.parse(json) as ResSample; } catch { this.bad++; return; }
		if (this.samples.length >= MAX_SAMPLES) { this.dropped++; return; }
		s.ht = Date.now() - this.t0;
		try { s.host = this.host(); } catch (e) { s.host = {}; s.hostError = String(e).slice(0, 120); }
		this.samples.push(s);
	}

	/** Phase boundaries on the host clock (a /run/ command's start and end), for the chart. */
	readonly marks: { mark: string; ht: number }[] = [];
	mark(label: string): void { if (this.marks.length < 1000) this.marks.push({ mark: label.slice(0, 80), ht: Date.now() - this.t0 }); }

	ndjson(): string { return [...this.marks, ...this.samples].map((s) => JSON.stringify(s)).join("\n") + "\n"; }

	/** Totals for a reply: samples, peaks and sums (kB, pages, ticks), and the sampler's own CPU. */
	summary(): Record<string, unknown> {
		const ss = this.samples, first = ss[0], last = ss[ss.length - 1];
		if (!first || !last) return { samples: 0, dropped: this.dropped, bad: this.bad };
		const get = (s: ResSample, group: "mem" | "vm" | "cpu", k: string): number => ((s[group] ?? {}) as Record<string, number | undefined>)[k] ?? 0;
		const mem = (k: string) => (s: ResSample) => get(s, "mem", k), vm = (k: string) => (s: ResSample) => get(s, "vm", k), cpu = (...ks: string[]) => (s: ResSample) => ks.reduce((a, k) => a + get(s, "cpu", k), 0);
		const peak = (f: (s: ResSample) => number) => ss.reduce((a, s) => Math.max(a, f(s)), 0);
		const sum = (f: (s: ResSample) => number) => ss.reduce((a, s) => a + f(s), 0);
		const swapUsed = (s: ResSample) => get(s, "mem", "SwapTotal") - get(s, "mem", "SwapFree");
		const ticks = sum(cpu("user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"));
		// CPU shares weighted by each sample's GUEST interval, not by tick counts: in production a CPU-bound guest's tick
		// accounting falls behind (10-15 ticks in a 1.4 s interval, measured), so summed ticks under-count busy time.
		const pct = (f: (s: ResSample) => number) => {
			let num = 0, den = 0;
			for (let i = 1; i < ss.length; i++) { const s = ss[i], p = ss[i - 1], t = s && p ? cpu("user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal")(s) : 0; if (!s || !p || t <= 0) continue; const w = s.gt - p.gt; num += w * f(s) / t; den += w; }
			return den ? +(100 * num / den).toFixed(1) : 0;
		};
		return {
			samples: ss.length, dropped: this.dropped, bad: this.bad,
			guestMs: last.gt - first.gt, hostMs: last.ht - first.ht,
			memTotalKB: get(first, "mem", "MemTotal"),
			peakAnonKB: peak(mem("AnonPages")), peakCachedKB: peak(mem("Cached")), peakSwapUsedKB: peak(swapUsed),
			peakZswapKB: peak(mem("Zswap")), minAvailKB: ss.reduce((a, s) => Math.min(a, get(s, "mem", "MemAvailable")), Infinity),
			pswpin: sum(vm("pswpin")), pswpout: sum(vm("pswpout")), zswpin: sum(vm("zswpin")), zswpout: sum(vm("zswpout")),
			pgmajfault: sum(vm("pgmajfault")), pgpgin: sum(vm("pgpgin")), pgpgout: sum(vm("pgpgout")), oomKill: sum(vm("oom_kill")),
			cpuTicks: ticks, userPct: pct(cpu("user", "nice")), sysPct: pct(cpu("system", "irq", "softirq")), idlePct: pct(cpu("idle")), iowaitPct: pct(cpu("iowait")),
			selfCpuMs: Math.round((Number(last.self) - Number(first.self)) / 1000),
			psi: "psi" in first,
		};
	}
}

/** Write the sampler into the guest and start it as root, detached. Returns the shell's exit and output. */
export async function startSampler(vm: { exec(file: string, args: readonly string[], opts?: object): Promise<{ exitCode: number | null; stdout: string; stderr: string }> }, o: ResOpts): Promise<{ ok: boolean; ms: number; out: string }> {
	const t = Date.now();
	const bin = Uint8Array.from(atob(RESTRACE_BIN_B64), (c) => c.charCodeAt(0));
	const script = `cat > ${GUEST_PATH} && chmod 755 ${GUEST_PATH} && { setsid ${GUEST_PATH} ${o.periodMs} ${o.topN} </dev/null >/dev/null 2>&1 & } ; echo started`;
	const r = await vm.exec("/bin/sh", ["-c", `if command -v sudo >/dev/null; then exec sudo sh -c "$0"; else exec sh -c "$0"; fi`, script], { input: bin });
	return { ok: r.exitCode === 0, ms: Date.now() - t, out: (r.stdout + r.stderr).trim().slice(-300) };
}

/** Stop the sampler (it writes one last sample on SIGTERM). */
export async function stopSampler(vm: { exec(file: string, args: readonly string[], opts?: object): Promise<{ exitCode: number | null; stdout: string; stderr: string }> }): Promise<void> {
	await vm.exec("/bin/sh", ["-c", `if command -v sudo >/dev/null; then exec sudo sh -c "$0"; else exec sh -c "$0"; fi`, `kill $(pidof restrace) 2>/dev/null; sleep 0.3; true`]);
}
