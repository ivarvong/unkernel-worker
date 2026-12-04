// SPDX-License-Identifier: MIT
// Benchmark API (tools/prod-bench.mjs): GET /bench/info (what this deployment runs) and POST /bench/run (one /run/<vm>
// job, answered with a structured summary plus the full reply). GET /checkout/<tree>/<key> is served by CheckoutCache.
// All behind RUN_TOKEN (the caller checks it). Reset counting reads the full reply, not a field, so a reset that some
// layer swallowed into a log line or an error string still counts.

export type Features = { knode: boolean; wasmExec: boolean; nativeExec: boolean; nativeFn: boolean; checkoutCache: boolean; jobMemo: boolean };
export type BenchInfo = { version: string | null; features: Features; memoryDefaultMiB: number; memoryAllowedMiB: readonly [64] };
export type BenchJob = { vm: string; cmds: string[]; memoryMiB: 64; timeoutSec: number };
export type BenchSummary = {
	vm: string; wallMs: number; guestMs: number; rc: number | null; codes: (number | null)[];
	resets: number; resetMarks: Record<ResetMark, number>; recycles: number; replays: number; failed: string | null;
	memPeak: { wasmMiB: number | null; knodeViewBytes: number; knodeBufPeak: number };
	cacheHits: { checkoutPackHits: number; checkoutPackMisses: number; checkoutFilesMarked: number; checkoutPackBytes: number; knodeContentHits: number };
	knodeAttempts: number; knodeSessions: number;
};
/** Strings in a reply that mean an isolate was reset or killed (workerd's own wording). */
const RESET_MARKS = ["exceeded its memory", "exceeded its CPU", "was reset", "Worker exceeded memory limit", "Durable Object reset"] as const;
type ResetMark = (typeof RESET_MARKS)[number];

export function benchInfo(env: Record<string, unknown>, ctx: unknown, memoryDefaultMiB: number): BenchInfo {
	const ex = (ctx as { exports?: Record<string, unknown> } | undefined)?.exports ?? {};
	const version = (env.VERSION as { id?: string } | undefined)?.id ?? null;
	return {
		version,
		features: {
			knode: env.KNODE === "1" && env.LOADER !== undefined,
			wasmExec: env.LOADER !== undefined && env.GOLDEN !== undefined && env.WASM_EXEC === "1",
			nativeExec: env.NATIVE_EXEC === "1",
			nativeFn: env.NATIVE_FN === "1",
			checkoutCache: ex.CheckoutCache !== undefined && env.GOLDEN !== undefined,
			jobMemo: ex.JobMemo !== undefined,
		},
		memoryDefaultMiB,
		memoryAllowedMiB: [64],
	};
}

/** A /bench/run body: 64 MiB guests only (the benchmark's rule), 1..64 commands, a VM name the /run route accepts. */
export function parseBenchJob(v: unknown): BenchJob | string {
	const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
	const vm = o.vm, cmds = o.cmds, mem = o.memoryMiB ?? 64, to = o.timeoutSec ?? 600;
	return typeof vm !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(vm) ? "vm: [A-Za-z0-9_-]{1,64}"
		: !Array.isArray(cmds) || !cmds.length || cmds.length > 64 || !cmds.every((c) => typeof c === "string") ? "cmds: string[1..64]"
		: mem !== 64 ? "memoryMiB: 64 only"
		: typeof to !== "number" || !Number.isInteger(to) || to < 1 || to > 3600 ? "timeoutSec: 1..3600"
		: { vm, cmds: cmds as string[], memoryMiB: 64, timeoutSec: to };
}

type Reply = { results?: { code?: number | null; ms?: number }[]; knode?: KStat[]; isolate?: { wasmMiB?: number }; recycles?: number; replays?: number; failed?: string; error?: string };
type KStat = { attempts?: number; fsBytes?: number; bufPeak?: number; cacheHits?: number; ck?: { marked?: number; packHits?: number; packMisses?: number; packBytes?: number } };
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const count = (s: string, needle: string) => s.split(needle).length - 1;

export function summarize(vm: string, reply: Reply, text: string, wallMs: number): BenchSummary {
	const rs = reply.results ?? [], kn = reply.knode ?? [];
	const marks = Object.fromEntries(RESET_MARKS.map((m) => [m, count(text, m)])) as Record<ResetMark, number>;
	const recycles = reply.recycles ?? 0, replays = reply.replays ?? 0;
	const codes = rs.map((r) => (typeof r.code === "number" ? r.code : null));
	return {
		vm, wallMs, guestMs: sum(rs.map((r) => r.ms ?? 0)), rc: codes.length ? codes[codes.length - 1]! : null, codes,
		resets: sum(Object.values(marks)) + recycles + replays, resetMarks: marks, recycles, replays, failed: reply.failed ?? reply.error ?? null,
		memPeak: { wasmMiB: reply.isolate?.wasmMiB ?? null, knodeViewBytes: Math.max(0, ...kn.map((k) => k.fsBytes ?? 0)), knodeBufPeak: Math.max(0, ...kn.map((k) => k.bufPeak ?? 0)) },
		cacheHits: {
			checkoutPackHits: sum(kn.map((k) => k.ck?.packHits ?? 0)), checkoutPackMisses: sum(kn.map((k) => k.ck?.packMisses ?? 0)),
			checkoutFilesMarked: sum(kn.map((k) => k.ck?.marked ?? 0)), checkoutPackBytes: sum(kn.map((k) => k.ck?.packBytes ?? 0)),
			knodeContentHits: sum(kn.map((k) => k.cacheHits ?? 0)),
		},
		knodeAttempts: sum(kn.map((k) => k.attempts ?? 0)), knodeSessions: kn.length,
	};
}

/** POST /bench/run: forwards the job to /run/<vm> (dispatch), keeps the connection alive, answers { summary, reply }. */
export async function benchRun(req: Request, dispatch: (r: Request) => Promise<Response>, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
	let body: unknown;
	try { body = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
	const job = parseBenchJob(body);
	if (typeof job === "string") return new Response(job + "\n", { status: 400 });
	const url = new URL(req.url);
	const t0 = Date.now();
	const inner = await dispatch(new Request(`${url.origin}/run/${job.vm}`, { method: "POST", headers: req.headers, body: JSON.stringify({ cmds: job.cmds, memoryMiB: job.memoryMiB, timeoutSec: job.timeoutSec }) }));
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const w = writable.getWriter(), enc = new TextEncoder();
	const tick = setInterval(() => { void w.write(enc.encode("\n")).catch(() => {}); }, 20000);
	ctx.waitUntil((async () => {
		const text = (await inner.text()).trim();
		clearInterval(tick);
		let reply: Reply;
		try { reply = JSON.parse(text) as Reply; } catch { reply = { error: `HTTP ${inner.status}: ${text.slice(0, 300)}` }; }
		const out = { summary: summarize(job.vm, reply, text, Date.now() - t0), reply };
		try { await w.write(enc.encode(JSON.stringify(out) + "\n")); await w.close(); } catch { /* client gone */ }
	})());
	return new Response(readable, { headers: { "content-type": "application/json" } });
}
