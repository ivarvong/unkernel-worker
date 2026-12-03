// SPDX-License-Identifier: MIT
// CI server run coordinator (one Durable Object per run). POST /ci/runs {repo, sha, workflow?, jobs?, salt?, config?}
// starts a run; the alarm drives it: ingest the commit (codeload tarball -> CheckoutCache packs in R2 + a file index),
// discover jobs from the repo's workflows (discover.ts), look every task up in JobMemo, fan the misses out over 64 MiB
// VMs, fill the memo with passes, and keep per-task state, logs and an event list in this object's storage. Nothing
// here knows any repository: the plan is the repo's own workflows plus an optional .unkernel/ci.json (or the request's
// `config`).
import { DurableObject } from "cloudflare:workers";
import { plan, parseConfig, type Install, type JobPlan, type Placement, type RepoView, type Task } from "./discover.ts";
import { summarize } from "../bench-api.ts";
import knodeB64 from "../knode/knode-bin.gen.ts";

export type RunRequest = { repo: string; owner: string; name: string; sha: string; workflow: string | null; jobs: readonly string[] | null; salt: string; config: unknown; maxVMs: number; patch: readonly Patch[] };
/** An append to one repo file after checkout (a test edit or an injected failure), applied in every VM. */
export type Patch = { path: string; append: string };
type TaskState = "pending" | "cached" | "running" | "passed" | "failed" | "not-run";
type TaskRow = { id: string; job: string; step: string; name: string; placement: Placement; state: TaskState; rc: number | null; ms: number | null; cached: boolean; vm: string | null; reason: string | null; key: string };
type InstallRow = { job: string; cmd: string; cwd: string; lockfile: string | null; lockSha256: string | null; state: TaskState; rc: number | null; ms: number | null; vm: string | null };
type RunState = "queued" | "ingesting" | "running" | "passed" | "failed" | "unsupported" | "error";
type ShardRow = { vm: string; placement: Placement; tasks: number; startMs: number; endMs: number | null; setupOk: boolean | null; setupMs: number | null; reroutes: number; vmResets: number; loaderResets: number; recycles: number; replays: number; error: string | null };
type Run = {
	runId: string; req: RunRequest; state: RunState; error: string | null; createdAt: number; startedAt: number | null; finishedAt: number | null;
	versions: { start: string | null; end: string | null }; ingest: { ms: number; files: number; packed: boolean; bytes: number } | null;
	jobs: readonly (JobPlan & { state: RunState | "not-run" })[]; tasks: TaskRow[]; installs: InstallRow[]; shards: ShardRow[]; planErrors: readonly string[];
	knodeSha256: string; memo: { lookups: number; hits: number; fills: number; fillErrors: number };
};
type Index = { sha: string; mtime: number; files: Record<string, string>; texts: Record<string, string>; bytes: number };
type Env = { GOLDEN?: R2Bucket; VERSION?: { id?: string } };
type Exports = { JobMemo?: { fetch(r: Request): Promise<Response> } };
export type JobVm = {
	start(vm: string, spec: { cmds: string[]; memoryMiB: 64; timeoutSec: number; outMax: number }): Promise<{ status: number; body: Record<string, unknown> }>;
	status(vm: string, id: string): Promise<{ status: number; body: Record<string, unknown> }>;
	cancel(vm: string, id: string): Promise<unknown>;
};
export type RunVm = (vm: string, cmds: string[], timeoutSec: number, opts: { input: Uint8Array; outMax: number }, busyFail: boolean) => Promise<Record<string, unknown>>;

/** Limits. Ingest: the tarball is streamed; at most MAX_BYTES unpacked and MAX_FILES files, else the run errors. */
const MAX_BYTES = 512 << 20, MAX_FILES = 50000, PACK_MAX = 4 << 20, TEXT_MAX = 1 << 20;
/** A shard's whole run in the VM (s), under the 15-minute alarm wall limit. */
const SHARD_TIMEOUT_S = 780;
/** Output kept per task (B): the tail of its log. The reply's outMax is a little more, so the RC line always survives. */
const LOG_TAIL = 15000, OUT_MAX = 16000;
/** isolateBusy: re-route a shard to a fresh VM name at most this often, then wait (the /run 180 s wait). */
const REROUTES = 8;
/** Concurrent memo lookups / fills. */
const MEMO_PAR = 24;
/** A guest shard (/job) may run this long before it is cancelled; under the 15-min alarm. Its output tail (B). */
const GUEST_MAX_MS = 11 * 60_000, GUEST_OUT_MAX = 262144;
const SSE_MAX_MS = 14 * 60_000;
const ROOT = "/home/user/w";

const b64bytes = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (d: Uint8Array | string): Promise<string> => hex(await crypto.subtle.digest("SHA-256", typeof d === "string" ? new TextEncoder().encode(d) : d));
const q = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
const pad = (n: number): string => String(n).padStart(8, "0");
async function pool<T>(xs: readonly T[], n: number, f: (x: T) => Promise<void>): Promise<void> {
	let i = 0;
	await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (i < xs.length) await f(xs[i++]!); }));
}

/** Validate a POST /ci/runs body. Only github.com repositories (the guest fetches the commit from codeload). */
export function parseRunRequest(v: unknown): RunRequest | string {
	const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
	const m = typeof o.repo === "string" ? /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/?$/.exec(o.repo) : null;
	if (!m) return "repo: https://github.com/<owner>/<name>(.git)";
	if (typeof o.sha !== "string" || !/^[0-9a-f]{40}$/.test(o.sha)) return "sha: 40 lowercase hex";
	if (o.workflow !== undefined && (typeof o.workflow !== "string" || !/^[A-Za-z0-9_./-]{1,200}\.ya?ml$/.test(o.workflow) || o.workflow.includes(".."))) return "workflow: a .yml/.yaml path in the repo";
	if (o.jobs !== undefined && (!Array.isArray(o.jobs) || o.jobs.length > 64 || !o.jobs.every((j) => typeof j === "string" && j.length <= 100))) return "jobs: string[] (<= 64)";
	if (o.salt !== undefined && (typeof o.salt !== "string" || o.salt.length > 100)) return "salt: string (<= 100)";
	const maxVMs = o.maxVMs === undefined ? 48 : o.maxVMs;
	if (typeof maxVMs !== "number" || !Number.isInteger(maxVMs) || maxVMs < 1 || maxVMs > 64) return "maxVMs: 1..64";
	if (o.config !== undefined) { const c = parseConfig(o.config); if (typeof c === "string") return c; }
	const patch = o.patch === undefined ? [] : o.patch;
	if (!Array.isArray(patch) || patch.length > 16 || !patch.every((x) => typeof x === "object" && x !== null && typeof (x as Patch).path === "string" && /^[A-Za-z0-9_./@+-]{1,300}$/.test((x as Patch).path) && !(x as Patch).path.includes("..") && typeof (x as Patch).append === "string" && (x as Patch).append.length <= 4096))
		return "patch: [{ path, append }] (<= 16, append <= 4096 chars)";
	return { repo: o.repo as string, owner: m[1]!, name: m[2]!, sha: o.sha, workflow: (o.workflow as string | undefined) ?? null, jobs: (o.jobs as string[] | undefined) ?? null, salt: (o.salt as string | undefined) ?? "", config: o.config ?? null, maxVMs, patch: (patch as Patch[]).map((x) => ({ path: x.path, append: x.append })) };
}

/** Streaming byte reader over a ReadableStream (the gunzipped tarball). */
class Bytes {
	#r: ReadableStreamDefaultReader<Uint8Array>; #buf: Uint8Array = new Uint8Array(0);
	constructor(s: ReadableStream<Uint8Array>) { this.#r = s.getReader(); }
	async read(n: number): Promise<Uint8Array | null> {
		const parts: Uint8Array[] = [this.#buf]; let have = this.#buf.length;
		while (have < n) { const { value, done } = await this.#r.read(); if (done) return null; parts.push(value); have += value.length; }
		const all = parts.length === 1 ? parts[0]! : (() => { const a = new Uint8Array(have); let o = 0; for (const p of parts) { a.set(p, o); o += p.length; } return a; })();
		this.#buf = all.subarray(n);
		return all.subarray(0, n);
	}
}
const cstr = (b: Uint8Array, off: number, len: number): string => { const s = b.subarray(off, off + len); const z = s.indexOf(0); return new TextDecoder().decode(z < 0 ? s : s.subarray(0, z)); };
const octal = (b: Uint8Array, off: number, len: number): number => parseInt(cstr(b, off, len).trim() || "0", 8);
const keepText = (p: string): boolean => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) || p === ".unkernel/ci.json" || (/(^|\/)package\.json$/.test(p) && !p.includes("node_modules/"));

/** Ingest a commit: stream codeload's tarball, index every regular file (sha256), keep the texts discovery reads, and
 * store CheckoutCache packs (<= 4 MiB, path order) + manifest under checkout/<sha>/ (the commit pins the tree). */
async function ingest(r2: R2Bucket, req: RunRequest): Promise<{ index: Index; packed: boolean }> {
	const ik = `ci/index/${req.sha}.json`;
	const have = await r2.get(ik);
	if (have) return { index: await have.json<Index>(), packed: false };
	const res = await fetch(`https://codeload.github.com/${req.owner}/${req.name}/tar.gz/${req.sha}`);
	if (!res.ok || !res.body) throw new Error(`codeload: HTTP ${res.status}`);
	const rd = new Bytes(res.body.pipeThrough(new DecompressionStream("gzip")));
	const index: Index = { sha: req.sha, mtime: 0, files: {}, texts: {}, bytes: 0 };
	const man: Record<string, [string, number, number]> = {};
	let pack: Uint8Array[] = [], packN = 0, packs = 0, longName: string | null = null, paxPath: string | null = null, nfiles = 0;
	const flush = async () => { if (!packN) return; const a = new Uint8Array(packN); let o = 0; for (const p of pack) { a.set(p, o); o += p.length; } await r2.put(`checkout/${req.sha}/p${packs}`, a); packs++; pack = []; packN = 0; };
	for (;;) {
		const h = await rd.read(512);
		if (!h || h.every((x) => x === 0)) break;
		const size = octal(h, 124, 12), type = String.fromCharCode(h[156]!), mtime = octal(h, 136, 12);
		const raw = longName ?? paxPath ?? ((h[345] ? cstr(h, 345, 155) + "/" : "") + cstr(h, 0, 100));
		const body = size ? await rd.read(Math.ceil(size / 512) * 512) : new Uint8Array(0);
		if (size && !body) throw new Error("tarball truncated");
		const data = body!.subarray(0, size);
		if (type === "L") { longName = cstr(data, 0, size); continue; }
		if (type === "x") { const m = /\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(data)); paxPath = m ? m[1]! : null; continue; }
		longName = null; paxPath = null;
		if (type === "g" || (type !== "0" && type !== "\0")) continue;
		const path = raw.split("/").slice(1).join("/");
		if (!path) continue;
		if (++nfiles > MAX_FILES || (index.bytes += size) > MAX_BYTES) throw new Error(`repository over ${MAX_FILES} files or ${MAX_BYTES >> 20} MiB`);
		index.mtime ||= mtime;
		index.files[path] = await sha256(data);
		if (keepText(path) && size <= TEXT_MAX) index.texts[path] = new TextDecoder().decode(data);
		if (size > PACK_MAX) continue;
		if (packN + size > PACK_MAX && packN) await flush();
		man[path] = [`p${packs}`, packN, size]; pack.push(data.slice()); packN += size;
	}
	await flush();
	await r2.put(`checkout/${req.sha}/manifest`, JSON.stringify({ tree: req.sha, mtime: index.mtime, files: man }));
	await r2.put(ik, JSON.stringify(index));
	return { index, packed: true };
}

const repoView = (ix: Index): RepoView => { const ps = Object.keys(ix.files); return { has: (p) => p in ix.files, text: (p) => ix.texts[p] ?? null, list: () => ps }; };

/** A task's input digest: every file's digest, minus other tasks' entry scripts (a test edit misses only its own task). */
async function inputDigest(ix: Index, own: string | null, entries: ReadonlySet<string>): Promise<string> {
	const lines: string[] = [];
	for (const p of Object.keys(ix.files).sort()) if (!(entries.has(p) && p !== own)) lines.push(`${p}\0${ix.files[p]}\n`);
	return sha256(lines.join(""));
}

const terminal = (s: RunState): boolean => s === "passed" || s === "failed" || s === "unsupported" || s === "error";

/** The run coordinator; src/index.ts subclasses it as CIRun with the /run VM driver (runVm). */
export class CIRunBase extends DurableObject<Env> {
	runVm: RunVm | null = null;
	jobVm: JobVm | null = null;

	/** One guest shard as a /job: one shell script (setup, node, installs, prepares, tasks), polled every 5 s for at most
	 * GUEST_MAX_MS (then cancelled; its tasks fail with "timeout"). Per-task results are cut from the job's output by the
	 * UKTASK lines; setup-ok must appear or every task is rc 96. */
	async #guestShard(r: Run, row: ShardRow, vm: string, setup: string, steps: { tag: string; cmd: string; done: (rc: number | null, ms: number | null, out: string, vm: string) => Promise<void> }[]): Promise<void> {
		row.vm = vm;
		await this.#event("shard", { vm, placement: "guest", via: "job", steps: steps.map((x) => x.tag) });
		const jv = this.jobVm;
		let body: Record<string, unknown> = {}, err: string | null = null;
		if (!jv) err = "jobVm missing";
		else {
			const st = await jv.start(vm, { cmds: [[setup, ...steps.map((x) => x.cmd)].join("\n")], memoryMiB: 64, timeoutSec: GUEST_MAX_MS / 1000, outMax: GUEST_OUT_MAX });
			const id = typeof st.body.id === "string" ? st.body.id : null;
			if (id === null) err = `job start: HTTP ${st.status} ${JSON.stringify(st.body).slice(0, 300)}`;
			for (const t0 = Date.now(); id !== null && err === null;) {
				await new Promise((res) => setTimeout(res, 5000));
				body = (await jv.status(vm, id)).body;
				if (body.state !== "running") break;
				if (Date.now() - t0 > GUEST_MAX_MS) { await jv.cancel(vm, id); err = `timeout: guest job still running after ${GUEST_MAX_MS / 1000} s (cancelled)`; }
			}
		}
		const out = typeof body.outTail === "string" ? body.outTail : "";
		const hops = Array.isArray(body.hopLog) ? body.hopLog.length : 0;
		row.recycles = hops; row.setupOk = /(^|\n)setup-ok\n/.test(out); row.error = err ?? (typeof body.error === "string" ? body.error : body.state === "done" ? null : `job ${String(body.state)}`);
		row.vmResets = (JSON.stringify(body).match(/exceeded its CPU|exceeded its memory|was reset/g) ?? []).length;
		for (const st of steps) {
			// The job's output starts with the script's own text, which contains every "UKTASK <tag> RC=$rc" and "echo
			// setup-ok": match only real result lines (digits, at a line start), the last one for the tag.
			const marker = `\nUKTASK ${st.tag} RC=`;
			let at = -1;
			for (let k = out.lastIndexOf(marker); k >= 0; k = out.lastIndexOf(marker, k - 1)) if (/^\d/.test(out.slice(k + marker.length))) { at = k + 1; break; }
			const next = at < 0 ? -1 : out.indexOf("\nUKTASK ", at);
			const seg = at < 0 ? "" : out.slice(at, next < 0 ? undefined : next);
			const m = /^UKTASK \S+ RC=(\d+)/.exec(seg);
			await st.done(!row.setupOk ? 96 : m ? Number(m[1]) : null, null, row.setupOk ? seg : `setup failed (rc 96): ${row.error ?? ""} ${out.slice(-1500)}`, vm);
		}
		row.endMs = Date.now();
		await this.#put(r);
	}

	#ex(): Exports { return ((this.ctx as unknown as { exports?: Exports }).exports ?? {}); }
	async #get(): Promise<Run | null> { return (await this.ctx.storage.get<Run>("run")) ?? null; }
	async #put(r: Run): Promise<void> { await this.ctx.storage.put("run", r); }
	#evChain: Promise<unknown> = Promise.resolve();
	/** Append an event. Serialized: concurrent shards read and bump the same counter (prod run 1 lost 48 of 49 shard events). */
	#event(type: string, data: Record<string, unknown>): Promise<void> {
		const t = Date.now();
		const p = this.#evChain.then(async () => {
			const n = (await this.ctx.storage.get<number>("evn")) ?? 0;
			await this.ctx.storage.put({ evn: n + 1, [`ev:${pad(n)}`]: { type, t, ...data } });
		});
		this.#evChain = p.catch(() => {});
		return p;
	}

	async start(runId: string, req: RunRequest): Promise<{ runId: string }> {
		const r: Run = { runId, req, state: "queued", error: null, createdAt: Date.now(), startedAt: null, finishedAt: null, versions: { start: this.env.VERSION?.id ?? null, end: null }, ingest: null, jobs: [], tasks: [], installs: [], shards: [], planErrors: [], knodeSha256: "", memo: { lookups: 0, hits: 0, fills: 0, fillErrors: 0 } };
		await this.#put(r);
		await this.#event("queued", { repo: req.repo, sha: req.sha });
		await this.ctx.storage.setAlarm(Date.now());
		return { runId };
	}

	async status(): Promise<Record<string, unknown> | null> {
		const r = await this.#get();
		if (!r) return null;
		const t = r.tasks;
		const now = r.finishedAt ?? Date.now();
		let cur = 0, peak = 0;
		for (const [, d] of r.shards.flatMap((s) => [[s.startMs, 1], [s.endMs ?? now, -1]] as [number, number][]).sort((a, b) => a[0] - b[0] || a[1] - b[1])) { cur += d; peak = Math.max(peak, cur); }
		return {
			runId: r.runId, repo: r.req.repo, sha: r.req.sha, workflow: r.req.workflow, state: r.state, error: r.error, versions: r.versions,
			wallMs: r.startedAt === null ? null : now - r.startedAt, ingest: r.ingest, knodeSha256: r.knodeSha256, planErrors: r.planErrors,
			totals: {
				jobs: r.jobs.length, tasks: t.length, passed: t.filter((x) => x.state === "passed").length, cached: t.filter((x) => x.cached).length,
				failed: t.filter((x) => x.state === "failed").length, notRun: t.filter((x) => x.state === "not-run").length, ran: t.filter((x) => x.vm !== null).length,
				knode: t.filter((x) => x.placement === "knode").length, guest: t.filter((x) => x.placement === "guest").length,
				unsupportedSteps: r.jobs.reduce((a, j) => a + j.unsupported.length, 0), vms: r.shards.length, peakVMs: peak,
				reroutes: r.shards.reduce((a, s) => a + s.reroutes, 0), vmResets: r.shards.reduce((a, s) => a + s.vmResets, 0), loaderResets: r.shards.reduce((a, s) => a + s.loaderResets, 0),
				recycles: r.shards.reduce((a, s) => a + s.recycles + s.replays, 0), setupFailures: r.shards.filter((s) => s.setupOk === false).length, memo: r.memo,
			},
			jobs: r.jobs.map((j) => ({ id: j.id, name: j.name, workflow: j.workflow, state: j.state, nodeVersion: j.nodeVersion, unsupported: j.unsupported, install: r.installs.filter((i) => i.job === j.id), steps: j.steps })),
			tasks: t.map(({ key: _k, ...x }) => x), shards: r.shards,
		};
	}

	async log(job: string): Promise<string | null> {
		const r = await this.#get();
		if (!r) return null;
		const ids = [...r.installs.filter((i) => i.job === job).map((i) => `${job}/install:${i.cwd}`), ...r.tasks.filter((t) => t.job === job || t.id === job).map((t) => t.id)];
		if (!ids.length) return null;
		const logs = await this.ctx.storage.get<string>(ids.map((i) => `log:${i}`));
		return ids.map((i) => `===== ${i}\n${logs.get(`log:${i}`) ?? "(no log: not run, or cached)"}\n`).join("");
	}

	async fetch(req: Request): Promise<Response> {
		// GET .../events: server-sent events from this run's event list, polled from storage every second.
		if (!new URL(req.url).pathname.endsWith("/events")) return new Response("not found\n", { status: 404 });
		const st = this.ctx.storage, get = () => this.#get(), enc = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			async start(c) {
				let seq = 0; const t0 = Date.now(); let lastPing = t0;
				while (Date.now() - t0 < SSE_MAX_MS) {
					const evs = await st.list<Record<string, unknown>>({ prefix: "ev:", start: `ev:${pad(seq)}`, limit: 200 });
					for (const [k, v] of evs) { const n = Number(k.slice(3)); c.enqueue(enc.encode(`id: ${n}\nevent: ${String(v.type)}\ndata: ${JSON.stringify(v)}\n\n`)); seq = n + 1; }
					const r = await get();
					if (!evs.size && (!r || terminal(r.state))) break;
					if (Date.now() - lastPing > 15000) { c.enqueue(enc.encode(": ping\n\n")); lastPing = Date.now(); }
					await new Promise((res) => setTimeout(res, 1000));
				}
				c.close();
			},
		});
		return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
	}

	async alarm(): Promise<void> {
		const r = await this.#get();
		if (!r || terminal(r.state)) return;
		try { await this.#drive(r); }
		catch (e) { r.state = "error"; r.error = String((e as Error).stack ?? e).slice(0, 2000); r.finishedAt = Date.now(); r.versions.end = this.env.VERSION?.id ?? null; await this.#put(r); await this.#event("error", { error: r.error }); }
	}

	async #drive(r: Run): Promise<void> {
		const env = this.env, ex = this.#ex();
		if (!env.GOLDEN || !ex.JobMemo || !this.runVm) throw new Error("CIRun needs GOLDEN, ctx.exports.JobMemo and runVm");
		const memo = ex.JobMemo, runVm = this.runVm;
		r.startedAt ??= Date.now(); r.state = "ingesting"; await this.#put(r);
		const ti = Date.now();
		const { index, packed } = await ingest(env.GOLDEN, r.req);
		r.ingest = { ms: Date.now() - ti, files: Object.keys(index.files).length, packed, bytes: index.bytes };
		await this.#event("ingested", r.ingest);
		// Config: the request's, else the repo's .unkernel/ci.json, else none.
		const rawCfg = r.req.config ?? (index.texts[".unkernel/ci.json"] ? JSON.parse(index.texts[".unkernel/ci.json"]) as unknown : {});
		const cfg = parseConfig(rawCfg);
		if (typeof cfg === "string") throw new Error(cfg);
		// A patched file's digest is sha256(its digest, the append): only the tasks that read it (by the entry rule) miss.
		for (const pt of r.req.patch) { if (!(pt.path in index.files)) throw new Error(`patch: ${pt.path} is not in the commit`); index.files[pt.path] = await sha256(`${index.files[pt.path]}\0${pt.append}`); }
		const p = plan(repoView(index), r.req.workflow, r.req.jobs, cfg);
		const knode = b64bytes(knodeB64);
		r.knodeSha256 = await sha256(knode);
		r.planErrors = p.errors;
		const lockSha = async (i: Install): Promise<string | null> => (i.lockfile === null ? null : index.files[i.lockfile] ?? null);
		r.installs = [];
		for (const j of p.jobs) for (const i of j.install) r.installs.push({ job: j.id, cmd: i.cmd, cwd: i.cwd, lockfile: i.lockfile, lockSha256: await lockSha(i), state: j.unsupported.length ? "not-run" : "pending", rc: null, ms: null, vm: null });
		const unsup = new Set(p.jobs.filter((j) => j.unsupported.length).map((j) => j.id));
		const entries = new Set(p.tasks.flatMap((t) => (t.entry === null ? [] : [t.entry])));
		const byId = new Map<string, Task>(p.tasks.map((t) => [t.id, t]));
		r.tasks = [];
		for (const t of p.tasks) {
			const deps = r.installs.filter((i) => i.job === t.job).map((i) => `${i.cmd}@${i.cwd}:${i.lockSha256}`).join(",");
			const key = await sha256(JSON.stringify(["ci-server/v1", r.req.salt, r.req.repo, t.placement, t.cwd, t.cmd, t.env, t.prepare, cfg.setup, deps, r.knodeSha256, await inputDigest(index, t.entry, entries)]));
			r.tasks.push({ id: t.id, job: t.job, step: t.step, name: t.name, placement: t.placement, state: unsup.has(t.job) ? "not-run" : "pending", rc: null, ms: null, cached: false, vm: null, reason: unsup.has(t.job) ? "job has unsupported steps" : null, key });
		}
		r.jobs = p.jobs.map((j) => ({ ...j, state: "running" as const }));
		r.state = "running"; await this.#put(r);
		await this.#event("planned", { jobs: r.jobs.map((j) => j.id), tasks: r.tasks.length, unsupported: r.jobs.flatMap((j) => j.unsupported.map((u) => `${j.id}: ${u}`)) });

		// Memo lookups: a HIT is served by Workers Caching in front of JobMemo (never the Cache API).
		const pending = r.tasks.filter((t) => t.state === "pending");
		await pool(pending, MEMO_PAR, async (t) => {
			r.memo.lookups++;
			const res = await memo.fetch(new Request(`https://ci-memo/memo/${t.key}`));
			const hit = (res.headers.get("cf-cache-status") ?? "").toUpperCase() === "HIT" && res.ok;
			if (!hit) { await res.body?.cancel(); return; }
			const v = await res.json<{ rc?: number; ms?: number }>().catch(() => null);
			if (v?.rc !== 0) return;
			r.memo.hits++; Object.assign(t, { state: "passed", rc: 0, ms: v.ms ?? null, cached: true });
		});
		await this.#put(r);
		await this.#event("memo", { lookups: r.memo.lookups, hits: r.memo.hits });

		// Shards: knode misses round-robin over at most maxVMs VMs (minus one per guest job); guest tasks of a job share
		// one VM, after the job's node install and dependency install.
		const todo = r.tasks.filter((t) => t.state === "pending");
		const guestJobs = [...new Set(todo.filter((t) => t.placement === "guest").map((t) => t.job))];
		const kn = todo.filter((t) => t.placement === "knode");
		const nk = Math.max(1, Math.min(kn.length, r.req.maxVMs - guestJobs.length));
		const shards: { placement: Placement; job: string | null; tasks: TaskRow[] }[] = [];
		for (let i = 0; i < nk && kn.length; i++) shards.push({ placement: "knode", job: null, tasks: kn.filter((_, k) => k % nk === i) });
		for (const j of guestJobs) shards.push({ placement: "guest", job: j, tasks: todo.filter((t) => t.placement === "guest" && t.job === j) });
		// The dependency install runs only in a job's guest VM; a job with only knode tasks never installs (knode reads the
		// checkout, not node_modules), which the status says.
		for (const ins of r.installs) if (ins.state === "pending" && !guestJobs.includes(ins.job)) ins.state = "not-run";

		const setup = [
			`mkdir -p ~/.local/bin && cat > ~/.local/bin/knode.part && echo '${r.knodeSha256}  /home/user/.local/bin/knode.part' | sha256sum -c -s || { echo knode-sha-mismatch; exit 97; }`,
			`chmod 755 ~/.local/bin/knode.part && mv ~/.local/bin/knode.part ~/.local/bin/knode && sudo cp ~/.local/bin/knode /usr/local/bin/knode || exit 97`,
			`rm -rf ${ROOT}; mkdir -p ${ROOT} && cd ${ROOT} && wget -qO- https://codeload.github.com/${r.req.owner}/${r.req.name}/tar.gz/${r.req.sha} | tar xz --strip-components=1 || { echo checkout-failed; exit 98; }`,
			...r.req.patch.map((pt) => `printf %s ${q(btoa(String.fromCharCode(...new TextEncoder().encode(pt.append))))} | base64 -d >> ${q(pt.path)} || exit 98`),
			cfg.setup === null ? "true" : `( ${cfg.setup} )`,
			"echo setup-ok",
		].join("; ");
		// Guest shards run as a /job (job.ts: hops that checkpoint before the 300 s CPU limit of one DO invocation), with no
		// knode: the first run on /run died on "Durable Object exceeded its CPU time limit" at 370 s (apk node + npm ci).
		const guestSetup = setup.replace(/^.*?exit 97; \}; chmod.*?\|\| exit 97; /, "");
		const wrap = (tag: string, cwd: string, envs: Readonly<Record<string, string>>, cmd: string) => {
			const dir = cwd === "." ? ROOT : `${ROOT}/${cwd}`;
			const ev = Object.entries(envs).map(([k, v]) => `${k}=${q(v)}`).join(" ");
			return `cd ${q(dir)} && export CI=true PATH=${q(`${dir}/node_modules/.bin:${ROOT}/node_modules/.bin`)}:$PATH ${ev}; { ${cmd}\n} > ~/o 2>&1; rc=$?; echo "UKTASK ${tag} RC=$rc"; tail -c ${LOG_TAIL} ~/o`;
		};
		const ckEnv = `KNODE_CHECKOUT=${r.req.sha}@${ROOT}`;
		const knodeCmd = (t: Task) => t.cmd.replace(/^((?:[A-Za-z_][A-Za-z0-9_]*=[^\s'"]*\s+)*)node\s/, `$1${ckEnv} knode `);
		const rcOf = (out: string, tag: string): number | null => { const m = new RegExp(`UKTASK ${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} RC=(\\d+)`).exec(out); return m ? Number(m[1]) : null; };

		const fill = async (t: TaskRow): Promise<void> => {
			const val = btoa(JSON.stringify({ rc: 0, ms: t.ms, vm: t.vm, at: Date.now() }));
			const res = await memo.fetch(new Request(`https://ci-memo/memo/${t.key}`, { headers: { "x-memo-put": val } })).catch(() => null);
			await res?.body?.cancel();
			if (res?.ok) r.memo.fills++; else r.memo.fillErrors++;
		};
		await pool(shards.map((s, i) => ({ s, i })), shards.length, async ({ s, i }) => {
			type Step = { tag: string; cmd: string; done: (rc: number | null, ms: number | null, out: string, vm: string) => Promise<void> };
			const steps: Step[] = [];
			const taskDone = (t: TaskRow) => async (rc: number | null, ms: number | null, out: string, vm: string) => {
				Object.assign(t, { rc, ms, vm, state: rc === 0 ? "passed" : "failed", reason: rc === null ? "no RC line (the VM stopped before this task)" : null });
				await this.ctx.storage.put(`log:${t.id}`, out);
				// Memo fill at once (passes only; a failure always runs again; rc comes only from a setup-ok VM), so a warm
				// run does not wait for this run's slowest shard.
				if (t.state === "passed") await fill(t);
				await this.#event("task", { id: t.id, state: t.state, rc, ms, vm, tail: out.slice(-400) });
			};
			if (s.placement === "guest") {
				// npm in the guest: fewer parallel sockets and retries (prod cold2: npm ci got ECONNREFUSED from the registry).
				steps.push({ tag: "npmrc", cmd: `export npm_config_maxsockets=4 npm_config_fetch_retries=5 npm_config_fetch_retry_mintimeout=2000 npm_config_audit=false npm_config_fund=false; echo "UKTASK npmrc RC=0"`, done: async () => {} });
				// The guest image's `node` installs a node build on first use (unofficial-builds, musl arm64); apk has no npm.
				steps.push({ tag: "node", cmd: `{ node -v && npm -v; } > ~/o 2>&1; rc=$?; echo "UKTASK node RC=$rc"; tail -c 2000 ~/o`, done: async () => {} });
				for (const ins of r.installs.filter((x) => x.job === s.job)) {
					const tag = `install:${ins.cwd}`;
					steps.push({ tag, cmd: wrap(tag, ins.cwd, {}, ins.cmd), done: async (rc, ms, out, vm) => { Object.assign(ins, { rc, ms, vm, state: rc === 0 ? "passed" : "failed" }); await this.ctx.storage.put(`log:${s.job}/${tag}`, out); await this.#event("install", { job: s.job, cwd: ins.cwd, rc, ms }); } });
				}
			}
			const preps = [...new Set(s.tasks.map((t) => byId.get(t.id)!).flatMap((t) => (t.prepare === null ? [] : [`${t.cwd}\0${t.prepare}`])))];
			preps.forEach((pp, k) => { const [cwd, cmd] = pp.split("\0") as [string, string]; steps.push({ tag: `prepare${k}`, cmd: wrap(`prepare${k}`, cwd, {}, cmd), done: async () => {} }); });
			for (const t of s.tasks) { const tk = byId.get(t.id)!; steps.push({ tag: t.id, cmd: wrap(t.id, tk.cwd, tk.env, s.placement === "knode" ? knodeCmd(tk) : tk.cmd), done: taskDone(t) }); }
			const row: ShardRow = { vm: "", placement: s.placement, tasks: s.tasks.length, startMs: Date.now(), endMs: null, setupOk: null, setupMs: null, reroutes: 0, vmResets: 0, loaderResets: 0, recycles: 0, replays: 0, error: null };
			r.shards.push(row);
			await this.#put(r);
			for (const t of s.tasks) t.state = "running";
			if (s.placement === "guest") { await this.#guestShard(r, row, `${r.runId}-${i}`, guestSetup, steps); return; }
			let reply: Record<string, unknown> = {}, vm = "";
			for (let n = 0; n <= REROUTES; n++) {
				vm = `${r.runId}-${i}${n ? `-r${n}` : ""}`; row.vm = vm;
				if (n === 0) await this.#event("shard", { vm, placement: s.placement, tasks: s.tasks.map((t) => t.id) });
				try { reply = await runVm(vm, [setup, ...steps.map((x) => x.cmd)], SHARD_TIMEOUT_S, { input: knode, outMax: OUT_MAX }, n < REROUTES); }
				catch (e) { reply = { failed: String((e as Error).message ?? e) }; }
				if (!reply.isolateBusy) break;
				row.reroutes++;
			}
			const text = JSON.stringify(reply);
			const sm = summarize(vm, reply as Parameters<typeof summarize>[1], text, Date.now() - row.startMs);
			row.loaderResets = sm.resetMarks["Worker exceeded memory limit"];
			row.vmResets = sm.resets - row.loaderResets - sm.recycles - sm.replays;
			row.recycles = sm.recycles; row.replays = sm.replays; row.error = sm.failed;
			const rs = (Array.isArray(reply.results) ? reply.results : []) as { out?: string; ms?: number }[];
			row.setupOk = (rs[0]?.out ?? "").includes("setup-ok"); row.setupMs = rs[0]?.ms ?? null;
			for (let k = 0; k < steps.length; k++) {
				const st = steps[k]!, res = rs[k + 1];
				const out = res?.out ?? "";
				// Fail closed: a task counts only if this VM's setup printed setup-ok (knode's sha256 matched, checkout done).
				const rc = row.setupOk ? rcOf(out, st.tag) : null;
				await st.done(rc === null && !row.setupOk ? 96 : rc, res?.ms ?? null, row.setupOk ? out : `setup failed (rc 96): ${(rs[0]?.out ?? sm.failed ?? "").slice(-1500)}`, vm);
			}
			row.endMs = Date.now();
			await this.#put(r);
		});

		// Job and run states: unsupported if any step is; else failed if an install or task failed; else passed.
		r.jobs = r.jobs.map((j) => {
			const ts = r.tasks.filter((t) => t.job === j.id), ins = r.installs.filter((x) => x.job === j.id);
			const state: RunState = j.unsupported.length ? "unsupported" : ts.some((t) => t.state !== "passed") || ins.some((x) => x.state === "failed") ? "failed" : "passed";
			return { ...j, state };
		});
		r.state = r.planErrors.length || r.jobs.some((j) => j.state === "failed") ? "failed" : r.jobs.some((j) => j.state === "unsupported") ? "unsupported" : r.jobs.length ? "passed" : "failed";
		if (!r.jobs.length) r.error = "no jobs discovered";
		r.finishedAt = Date.now(); r.versions.end = this.env.VERSION?.id ?? null;
		await this.#put(r);
		await this.#event("finished", { state: r.state, wallMs: r.finishedAt - (r.startedAt ?? r.finishedAt) });
	}
}
