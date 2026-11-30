// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Ivar Vong
// Forced telemetry in the Worker (js/core/telemetry.ts, kwtel-report.ts): flame graphs of a VM's guest over its last
// N seconds, from the kernel's samples and shadow call stacks, with no change to the guest's programs.
//
// Symbols come from the guest's own ELF files. For now the host reads them through its exec channel (kwvsock, the
// same one /run/ commands use): `tail -c +O FILE | head -c N | base64`, only the headers and the symbol and string
// tables, cached per path for the life of the isolate. That briefly runs a busybox pipeline in the guest; the next
// step is reading the files from the disk images on the host (the overlay's upper layer in /data's ext4, the lower
// in the distro's erofs), so the guest sees nothing at all.

import type { KernelInstance } from "../unkernel/js/core/instance.ts";
import { flameSvg, folded, foldedText, type Folded, type RangeReader, type TelDecoder } from "../unkernel/js/core/kwtel-report.ts";
import type { ElfSyms } from "../unkernel/js/core/profile.ts";

/** Parsed ELF symbol tables by guest path (null: not an ELF file, or unreadable). */
const elfCache = new Map<string, ElfSyms | null>();
/** Guest-time windows (ns) in which the host read symbols through exec, per decoder: their processes are left out. */
const readWindows = new WeakMap<TelDecoder, [number, number][]>();
const READER = new Set(["sh", "tail", "head", "base64"]);

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function b64(s: string): Uint8Array {
	const bin = atob(s.replace(/\s+/g, ""));
	const u = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
	return u;
}

/** Ranges of guest files through the host's exec channel. */
export function guestReader(vm: KernelInstance, timeoutMs = 20000): RangeReader {
	return async (path, off, len) => {
		if (!path.startsWith("/") || len <= 0) return undefined;
		const cmd = `tail -c +${off + 1} ${shq(path)} 2>/dev/null | head -c ${len} | base64`;
		const r = await Promise.race([
			vm.exec("/bin/sh", ["-c", cmd], { maxBuffer: Math.ceil(len * 1.4) + 4096 }),
			new Promise<undefined>((res) => setTimeout(() => res(undefined), timeoutMs)),
		]);
		if (!r || r.exitCode !== 0) return undefined;
		return b64(r.stdout);
	};
}

export interface ProfQuery {
	seconds?: number;
	comm?: string;
	pid?: number;
	modules?: boolean;
	title?: string;
}

export function profQuery(url: URL): ProfQuery {
	const n = (k: string) => { const v = Number(url.searchParams.get(k)); return Number.isFinite(v) && v > 0 ? v : undefined; };
	return {
		seconds: n("sec") ?? n("seconds"),
		comm: url.searchParams.get("comm") ?? undefined,
		pid: n("pid"),
		modules: url.searchParams.get("modules") === "1",
		title: url.searchParams.get("title") ?? undefined,
	};
}

export async function profFold(vm: KernelInstance, d: TelDecoder, q: ProfQuery, drain?: () => void): Promise<Folded> {
	const wins = readWindows.get(d) ?? (readWindows.set(d, []), readWindows.get(d)!);
	// Close the last window: everything the reads ran is in the decoder by now.
	const open = wins.at(-1);
	if (open && open[1] === Infinity) open[1] = d.lastTs;
	const w: [number, number] = [d.lastTs, Infinity];
	wins.push(w);
	if (wins.length > 64) wins.splice(0, wins.length - 64);
	const read = guestReader(vm);
	void drain;
	return folded(d, read, {
		skip: (s, comm) => READER.has(comm) && wins.some(([a, z]) => s.ts >= a && s.ts <= z),
		seconds: q.seconds,
		comms: q.comm ? new Set(q.comm.split(",")) : undefined,
		tgids: q.pid ? new Set([q.pid]) : undefined,
		modules: q.modules,
	}, elfCache);
}


/** Top leaf frames from folded stacks (for hop.telemetry in job status, no GET /kprof). */
export function foldedTopLeaves(folded: string, n = 12): { leaf: string; samples: number; pct: number }[] {
	const counts = new Map<string, number>();
	let total = 0;
	for (const line of folded.split("\n")) {
		const sp = line.lastIndexOf(" ");
		if (sp < 0) continue;
		const stack = line.slice(0, sp);
		const c = Number(line.slice(sp + 1));
		if (!stack || !Number.isFinite(c) || c <= 0) continue;
		const leaf = stack.slice(stack.lastIndexOf(";") + 1) || stack;
		counts.set(leaf, (counts.get(leaf) ?? 0) + c);
		total += c;
	}
	if (!total) return [];
	return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([leaf, samples]) => ({
		leaf, samples, pct: +((100 * samples) / total).toFixed(2),
	}));
}

/** The flame graph (SVG) or folded stacks of a VM's guest, as a Response. */
export async function profResponse(vm: KernelInstance, d: TelDecoder | undefined, kind: "svg" | "folded" | "json", q: ProfQuery): Promise<Response> {
	if (!d) return new Response("profiling is off for this vm (KPROF_PERIOD)\n", { status: 409 });
	const f = await profFold(vm, d, q);
	if (kind === "folded") return new Response(foldedText(f), { headers: { "content-type": "text/plain; charset=utf-8" } });
	const meta = { samples: f.samples, period: f.period, seconds: +((f.toTs - f.fromTs) / 1e9).toFixed(1), files: f.files, symbolizedFrames: f.symbolized, stacks: f.lines.size };
	if (kind === "json") return Response.json(meta);
	const title = q.title ?? `guest CPU${q.seconds ? `, last ${q.seconds} s` : ""}${q.comm ? ` (${q.comm})` : ""}`;
	const sub = `${f.samples} samples, 1 per ${f.period.toLocaleString("en-US")} user instructions; kernel kwtel + kwemu shadow call stacks`;
	return new Response(flameSvg(f.lines, title, sub), { headers: { "content-type": "image/svg+xml" } });
}

/** The symbol tables read so far for the decoder's files, as JSON (offline tools: tools-kp/spans.ts). */
export function symsJson(d: TelDecoder): string {
	const out: Record<string, unknown> = {};
	for (const p of d.files) {
		const e = elfCache.get(p) as (ElfSyms & { starts?: Float64Array }) | null | undefined;
		if (e) out[p] = { loads: e.loads, addrs: e.addrs, names: e.names, sizes: e.sizes, starts: e.starts ? Array.from(e.starts) : undefined };
	}
	return JSON.stringify(out);
}

/** /run/ with telemetry: folded stacks and SVG of the whole run, while its kernel is still up. */
export async function profRun(vm: KernelInstance, d: TelDecoder, title: string): Promise<{ folded: string; svg: string; meta: Record<string, unknown> }> {
	const f = await profFold(vm, d, {});
	const svg = flameSvg(f.lines, title, `${f.samples} samples, 1 per ${f.period.toLocaleString("en-US")} user instructions`);
	const folded = foldedText(f);
	return { folded, svg, meta: { samples: f.samples, stacks: f.lines.size, files: f.files, symbolizedFrames: f.symbolized, topLeaves: foldedTopLeaves(folded) } };
}
