// SPDX-License-Identifier: MIT
// CI on unkernel VMs: one `CI` Durable Object per run fans a test suite out over N shard VMs
// (the `VM` objects behind POST /run/<vm>), at most one job per VM at a time, and keeps every
// job's state, wall time and output tail in its SQLite storage.
//
//   POST /ci/run              {repo, sha, golden, shards, jobs:[{name, cmd, memoryMiB, mode?, timeoutSec?, maxHops?}], pool?, workdir?,
//                             regions?, setup?, readonlyData?, escalate?, force?}
//   GET  /ci/<runId>          JSON summary
//   GET  /ci/<runId>/html     results page (?v=<view key> works instead of the header: see viewKey)
//   POST /ci/golden/<name>    {vm, replace?}: copy that VM's data disk to R2 as golden <name> (golden.ts exportGolden)
//   POST /ci/<runId>/cancel
//   POST /ci/drain            {on: true|false}: before a deploy, stop handing out jobs and make every
//                             job-API job checkpoint and wait; GET /ci/drain says when it is safe
//                             (no /run/ job and no job-API hop still running). Then deploy, then {on: false}.
// All need `Authorization: Bearer <RUN_TOKEN>`. RUN_TOKEN is never accepted in the query string (it
// would land in request logs, browser history and Referer headers); the start reply's `html` link carries
// a key that only reads that one run.
//
// Each shard VM (`<vmPrefix>-<pool>-<k>`, default prefix `ci`) first gets the golden disk, then
// runs jobs. Shards are a persistent pool: a VM that already holds the golden disk (pooled on it,
// store.ts) is reset to it by rolling back its pool journal, so a run writes only the blocks its
// jobs dirtied instead of importing ~64k rows per shard; a VM that does not is imported from R2
// (importGolden), at most SEED_CONCURRENCY at once. With `resetBetweenJobs` (default on) every
// job starts on the golden disk, not on what the shard's previous job left.
//
// Order: queued jobs go longest first, by the duration each job took when it last passed in this
// pool (the `hist` table of the pool object), so the long ones never start last; jobs with no
// history keep the spec's order, ahead of the known ones. With `adaptive` (default on) a job whose
// last pass needed more than one invocation's CPU goes straight to the job API.
// A job runs as one vm.exec on a freshly booted kernel (VM.selftest, the /run/ path), or,
// with mode "job", through the job API (POST /job/<vm>, save-and-resume for jobs over 300 s CPU).
// Outcomes: pass, fail (the command exited nonzero), limit (the 300 s CPU limit, or a guest OOM
// kill at the largest guest), infra (the platform failed: isolate reset, storage timeout, boot
// error, guest stall), retried up to 2 more times before it is final.
import { DurableObject } from "cloudflare:workers";

interface JobSpec { name: string; cmd: string; memoryMiB?: number; mode?: "run" | "job"; timeoutSec?: number; maxHops?: number; budgetMs?: number }
export interface RunSpec {
	repo: string; sha: string; golden: string; shards: number; jobs: JobSpec[]; pool?: string; workdir?: string; escalate?: boolean; regions?: string[]; setup?: string; readonlyData?: boolean;
	/** Shard VM names: `<vmPrefix>-<pool>-<k>` (default "ci"). */
	vmPrefix?: string;
	/** Reset each shard to the golden disk before each job, not only before the run (default true). */
	resetBetweenJobs?: boolean;
	/** Order and route jobs by their history in this pool (default true). */
	adaptive?: boolean;
	/** CPU estimate per job-API hop before it checkpoints (default JOB_BUDGET_MS; a job's own budgetMs wins). */
	jobBudgetMs?: number;
	/** CI platform (src/platform): keep each attempt's whole output (up to ~950 KB) for logs(). */
	fullLogs?: boolean;
	/** Shard disk layout (store.ts: c64, c128, c256, c1024 or log); default: the VM Worker's DISK_LAYOUT. */
	diskLayout?: string;
	/** Storage and memory knobs for every shard and job (store.ts DiskConfig; a job's memoryMiB still wins). */
	disk?: Record<string, unknown>;
}

/** Infrastructure failures of one job retried before it is reported as infra. */
const INFRA_RETRIES = 2;
/**
 * Isolate memory resets retried before they count as infra failures. A VM that finished a run
 * recycles its isolate by exhausting its memory (index.ts selftest, job.ts), and that resets every
 * other VM object placed in the same isolate: with 32 shards most such resets hit an innocent job.
 */
const RESET_RETRIES = 8;
/**
 * A /run/ job whose object was reset under it by the platform, not by the job: a deploy of the VM
 * Worker ("Durable Object reset because its code was updated", which also comes once on fresh objects
 * and isolates) or a lost connection to it. Requeued without counting as an infra failure (/run/ is
 * replay-safe: index.ts rolls the disk back to where the dead run started), up to RESET_RETRIES.
 */
const PLATFORM_RESET = /code was updated|Network connection lost|object to be reset|Durable Object is overloaded/;

/** Guest OOM kill (rc 137): retried with this much more guest memory, up to MEM_MAX (workerd refuses a WebAssembly.Memory over 128 MiB). */
const MEM_STEP = 16, MEM_MAX = 128;
const TICK_MS = 10_000;
/**
 * A job-API job tells the run when it ends (job.ts notify); the run polls it only this rarely, as a
 * fallback. Polling every tick killed hops: a jobStatus call into a VM whose hop computes stayed open
 * ~303 s, was charged the hop's CPU and hit the 300 s limit (exceededCpu on the jsrpc, the hop's alarm
 * reset with it; run r-mx1huwd3-4s1p, speed-s1-2, 07:06:35, 07:12:02, 07:17:42 UTC).
 */
const POLL_FALLBACK_MS = 15 * 60_000;
/**
 * Hop budget for job-API jobs. job.ts's default (240 s) leaves 60 s under the 300 s CPU limit, and the
 * hop's own clock can miss it: hops were reset with exceededCpu at 302 s of alarm CPU (run
 * r-mx1izbg7-uqnk, 07:39:59-07:45:05 UTC), the host loop not getting a turn in time to checkpoint.
 * 180 s costs one checkpoint (~3-10 s) per 180 s instead of per 240 s.
 */
const JOB_BUDGET_MS = 180_000;
/** Isolate memory resets in a row after which a shard is not used again in this run. */
const SHARD_FAILS = 4;
/** Golden-disk imports in flight per run (a pool reset is not counted: it writes only the dirtied blocks). */
const SEED_CONCURRENCY = 5;
/** Most shards per run. */
const MAX_SHARDS = 128;
/** A job whose last pass used more guest CPU than this goes to the job API (one invocation has 300 s). */
const JOB_API_CPU_MS = 230_000;
/** Prices (CF docs, 2026-11-28): SQLite rows written, DO duration (128 MB billed per active object). */
const USD_PER_ROW = 1.0 / 1e6, USD_PER_GBS = 12.5 / 1e6, GB_PER_DO = 0.125;
const TAIL = 2000;
/** CI platform full logs: bytes of an attempt's output kept (VM exec output is capped at 1 MiB, index.ts EXEC_MAX). */
const FULL_LOG = 950_000;
/** A child process killed by SIGKILL, as node (`signal: 'SIGKILL'`) or a test runner's worker pool (vitest: `exited unexpectedly with signal SIGKILL`) reports it: the guest OOM killer. */
const CHILD_KILLED = /signal: 'SIGKILL'|with signal SIGKILL/;

type VMStub = {
	selftest(cmds: string[], memoryMiB: number, timeoutSec: number, probeMiB: number, opts?: { outMax?: number; env?: Record<string, string> }): Promise<Record<string, unknown>>;
	diskImport(name: string): Promise<Record<string, unknown>>;
	diskPrepare(name: string, noImport?: boolean, opts?: { layout?: string; disk?: Record<string, unknown> }): Promise<Record<string, unknown>>;
	diskDigest(): Promise<Record<string, unknown>>;
	acct(): Promise<Record<string, unknown>>;
	diskExport(name: string, replace?: boolean): Promise<Record<string, unknown>>;
	goldenRechunk(name: string, layout: string): Promise<Record<string, unknown>>;
	goldenDigest(name: string): Promise<Record<string, unknown>>;
	jobStart(vm: string, spec: { cmds: string[]; memoryMiB?: number; timeoutSec?: number; maxHops?: number; budgetMs?: number; notify?: { run: string; idx: number }; outMax?: number; disk?: Record<string, unknown> }): Promise<{ status: number; body: Record<string, unknown> }>;
	jobStatus(id?: string): Promise<{ status: number; body: Record<string, unknown> }>;
	jobDrain(on: boolean): Promise<{ status: number; body: Record<string, unknown> }>;
};
type NS = { idFromName(n: string): DurableObjectId; get(id: DurableObjectId, o?: { locationHint?: string }): unknown };
interface CIEnv { RUN_TOKEN?: string; VM?: unknown }

function vmNs(ctx: { exports?: unknown }, env: unknown): NS {
	const ns = (ctx.exports as { VM?: NS } | undefined)?.VM ?? (env as { VM?: NS }).VM;
	if (!ns) throw new Error("no VM namespace");
	return ns;
}
/**
 * The VM object for `vm`. A location hint only matters when the object is first created: shards
 * spread over regions do not share a machine, so they cannot share an isolate (one VM recycling its
 * isolate resets every VM in it, and CPU-bound neighbours starve each other's storage operations).
 */
const vmStub = (ns: NS, vm: string, hint?: string | null) => ns.get(ns.idFromName(`run-${vm}`), hint ? { locationHint: hint } : undefined) as VMStub;

/** VM.selftest with the Worker's own retry: a used isolate is recycled by a memory reset before anything runs. */
async function selftest(ns: NS, vm: string, hint: string | null, cmd: string, mem: number, timeoutSec: number, opts?: { outMax?: number; env?: Record<string, string>; disk?: Record<string, unknown> }): Promise<Record<string, unknown>> {
	let replays = 0;
	const t0 = Date.now();
	for (let attempt = 0; ; attempt++) {
		const t = Date.now();
		try {
			const r = await vmStub(ns, vm, hint).selftest([cmd], mem, timeoutSec, 0, opts);
			// The VM object was reset under the run (it stopped the kernel; index.ts STORAGE_RESET): replay, the disk is rolled back first.
			if (r.storageReset && replays < 3) { replays++; continue; }
			// Another kernel in this VM's isolate holds the memory (index.ts isolate.ts): wait a little, then again.
			if (r.isolateBusy && Date.now() - t0 < 180_000) { await new Promise((res) => setTimeout(res, 3000)); continue; }
			return { ...r, recycles: attempt, replays };
		}
		catch (e) {
			const msg = String((e as Error).message ?? e);
			if (((msg.includes("memory limit") && Date.now() - t < 5000) || msg.includes("recycle stale run")) && attempt < 3) continue;
			return { failed: msg, recycles: attempt, thrown: true };
		}
	}
}

type Verdict = { state: "pass" | "fail" | "limit" | "infra" | "busy" | "oom" | "reset"; rc: number | null; tail: string; note: string };

/** What a selftest() reply means for the job. */
function classify(r: Record<string, unknown>): Verdict {
	const failed = typeof r.failed === "string" ? r.failed : "";
	if (failed) {
		if (failed.startsWith("busy")) return { state: "busy", rc: null, tail: "", note: failed };
		if (failed.includes("CPU time limit")) return { state: "limit", rc: null, tail: "", note: "300 s CPU limit: " + failed };
		if (PLATFORM_RESET.test(failed)) return { state: "reset", rc: null, tail: "", note: "platform reset (a deploy, or a fresh object): " + failed.slice(0, 250) };
		return { state: "infra", rc: null, tail: "", note: failed.slice(0, 300) };
	}
	if (r.error) return { state: "infra", rc: null, tail: String(r.console ?? "").slice(-TAIL), note: "kernel: " + String(r.error).slice(0, 300) };
	const res = (r.results as Array<Record<string, unknown>> | undefined)?.[0];
	if (!res) return { state: "infra", rc: null, tail: "", note: "no result" };
	const out = String(res.out ?? "").slice(-TAIL);
	if (res.state === "timeout") return { state: "infra", rc: null, tail: out, note: "wall timeout (guest stalled or too slow)" };
	const rc = typeof res.code === "number" ? res.code : null;
	if (rc === 0) return { state: "pass", rc, tail: out, note: "" };
	if (rc === 137) return { state: "oom", rc, tail: out, note: "guest OOM kill (rc 137)" };
	if (CHILD_KILLED.test(out)) return { state: "oom", rc, tail: out, note: `a child process was OOM-killed (SIGKILL), exit ${rc}` };
	// The guest's disk failed under it (a storage reset mid-read), not the test.
	if (/\bI\/O error\b|Bus error|Read-only file system/.test(out) && !/^\s*(not ok|✖)/m.test(out)) {
		// The guest's own output is not proof (a test can print it): with no host-side save error it is retried once only.
		const host = r.synced === false || Number((r.disk as { saveErrors?: number } | undefined)?.saveErrors ?? 0) > 0;
		return { state: "infra", rc, tail: out, note: `guest disk error (exit ${rc})${host ? "" : ", guest-reported only"}` };
	}
	return { state: "fail", rc, tail: out, note: `exit ${rc}` };
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The last line of a job's output: the guest's clock before and after the command (#wrap), as epoch seconds
 * (busybox `date` has no %N) and /proc/uptime (10 ms resolution): `<prefix> <epoch0> <up0> <epoch1> <up1>`.
 */
const GUEST_STAMP = "@@ci-guest";
const STAMP_RE = new RegExp(`${GUEST_STAMP} (\\d+) ([\\d.]+) (\\d+) ([\\d.]+)\\s*$`);
/** guestT0: the guest's epoch ms at the command's start; guestMs: the command's duration on the guest's uptime clock; {} without a stamp. */
export function guestStamps(out: string): { guestT0?: number; guestMs?: number } {
	const m = STAMP_RE.exec(out);
	return m ? { guestT0: Number(m[1]) * 1000, guestMs: Math.round((Number(m[4]) - Number(m[2])) * 1000) } : {};
}
/** A job-API hop log (job.ts status().hopLog) without its clock samples and logs: the fields a trace needs. */
const HOP_KEYS = ["n", "kind", "end", "at", "wallMs", "bootMs", "restoreMs", "cpuEstMs", "idleWallMs", "trigger", "parkMs", "writeMs", "snapMs", "snapBytes", "memoryBytes", "rowsWritten", "rolledBackBlocks", "error", "disk"] as const;
/** A diagnostics object, kept whole when its JSON is small (the disk and golden-overlay read stats), else cut to a string. */
const capJson = (v: unknown, max = 1500): unknown => { const t = JSON.stringify(v) ?? ""; return t.length <= max ? v : t.slice(0, max); };
function compactHops(log: unknown): Array<Record<string, unknown>> {
	if (!Array.isArray(log)) return [];
	return log.map((h: Record<string, unknown>) => Object.fromEntries(HOP_KEYS.filter((k) => h[k] !== undefined).map((k) => [k, k === "error" ? String(h[k]).slice(0, 200) : k === "disk" ? capJson(h[k]) : h[k]])));
}

export class CI extends DurableObject {
	#sql = this.ctx.storage.sql;
	/** Work started by this instance (a restart loses it; tick() recovers). */
	#inflight = new Map<string, Promise<void>>();
	#ns(): NS { return vmNs(this.ctx as unknown as { exports?: unknown }, this.env); }

	constructor(ctx: DurableObjectState, env: unknown) {
		super(ctx, env as never);
		this.#sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
		this.#sql.exec(`CREATE TABLE IF NOT EXISTS jobs (idx INTEGER PRIMARY KEY, name TEXT, cmd TEXT, mem INTEGER, mode TEXT, timeout INTEGER,
			state TEXT, attempts INTEGER DEFAULT 0, infra INTEGER DEFAULT 0, resets INTEGER DEFAULT 0, shard INTEGER, started INTEGER, finished INTEGER, wall_ms INTEGER,
			busy_ms INTEGER DEFAULT 0, rc INTEGER, tail TEXT, note TEXT, history TEXT DEFAULT '[]', jobref TEXT, max_hops INTEGER, budget_ms INTEGER)`);
		try { this.#sql.exec("ALTER TABLE jobs ADD COLUMN budget_ms INTEGER"); } catch { /* there already */ }
		this.#sql.exec(`CREATE TABLE IF NOT EXISTS hist (name TEXT PRIMARY KEY, ms INTEGER, cpu_ms INTEGER, mode TEXT, runs INTEGER DEFAULT 1, at INTEGER)`);
		this.#sql.exec(`CREATE TABLE IF NOT EXISTS shards (idx INTEGER PRIMARY KEY, vm TEXT, state TEXT, job INTEGER, seed_ms INTEGER, seed TEXT,
			tries INTEGER DEFAULT 0, until INTEGER DEFAULT 0, hint TEXT, jobs_run INTEGER DEFAULT 0, busy_ms INTEGER DEFAULT 0, error TEXT)`);
		for (const [t, c] of [["jobs", "prio REAL DEFAULT 0"], ["jobs", "rows INTEGER DEFAULT 0"], ["jobs", "expect_ms INTEGER"], ["jobs", "until INTEGER DEFAULT 0"],
			["shards", "rows INTEGER DEFAULT 0"], ["shards", "resets INTEGER DEFAULT 0"], ["shards", "reset_ms INTEGER DEFAULT 0"], ["shards", "reused INTEGER"], ["shards", "fails INTEGER DEFAULT 0"]] as const) {
			if (!this.#sql.exec(`SELECT name FROM pragma_table_info('${t}') WHERE name = ?`, c.split(" ")[0]).toArray().length) this.#sql.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`);
		}
	}

	#get(k: string): string | undefined { return this.#sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]?.v as string | undefined; }
	#set(k: string, v: string | number): void { this.#sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, String(v)); }

	// ---- pool lock (used on the object named `pool-<pool>`) ----
	async lock(runId: string, force = false): Promise<string | null> {
		const cur = this.#get("holder");
		if (cur && cur !== runId && !force) return cur;
		this.#set("holder", runId);
		return null;
	}
	async unlock(runId: string): Promise<void> { if (this.#get("holder") === runId) this.#sql.exec("DELETE FROM kv WHERE k = 'holder'"); }

	// ---- job history (used on the pool object): the last passing attempt of each job ----
	async history(): Promise<Record<string, { ms: number; cpuMs: number | null; mode: string; runs: number }>> {
		const out: Record<string, { ms: number; cpuMs: number | null; mode: string; runs: number }> = {};
		for (const r of this.#sql.exec("SELECT name, ms, cpu_ms, mode, runs FROM hist").toArray()) out[r.name as string] = { ms: r.ms as number, cpuMs: r.cpu_ms as number | null, mode: r.mode as string, runs: r.runs as number };
		return out;
	}
	async record(rows: Array<{ name: string; ms: number; cpuMs: number | null; mode: string }>): Promise<void> {
		for (const r of rows) this.#sql.exec(`INSERT INTO hist (name, ms, cpu_ms, mode, runs, at) VALUES (?, ?, ?, ?, 1, ?)
			ON CONFLICT(name) DO UPDATE SET ms = excluded.ms, cpu_ms = excluded.cpu_ms, mode = excluded.mode, runs = runs + 1, at = excluded.at`, r.name, r.ms, r.cpuMs, r.mode, Date.now());
	}

	// ---- drain (used on the object named `ops`): the runs in progress and the drain switch ----
	async addRun(runId: string): Promise<void> { this.#sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, '1')", `run:${runId}`); }
	async removeRun(runId: string): Promise<void> { this.#sql.exec("DELETE FROM kv WHERE k = ?", `run:${runId}`); }
	async isDraining(): Promise<boolean> { return this.#get("drain") === "1"; }
	async setDrain(on: boolean): Promise<Record<string, unknown>> {
		if (on) this.#set("drain", "1"); else this.#sql.exec("DELETE FROM kv WHERE k = 'drain'");
		const runs = this.#sql.exec("SELECT k FROM kv WHERE k LIKE 'run:%'").toArray().map((r) => String(r.k).slice(4));
		const out: Record<string, unknown>[] = [];
		for (const id of runs) out.push(await (this.#ciNs().get(this.#ciNs().idFromName(id)) as unknown as CI).drainRun(on));
		return { draining: on, ...this.#safe(out), runs: out };
	}
	async drainStatus(): Promise<Record<string, unknown>> {
		const runs = this.#sql.exec("SELECT k FROM kv WHERE k LIKE 'run:%'").toArray().map((r) => String(r.k).slice(4));
		const out: Record<string, unknown>[] = [];
		for (const id of runs) out.push(await (this.#ciNs().get(this.#ciNs().idFromName(id)) as unknown as CI).drainRun(null));
		return { draining: this.#get("drain") === "1", ...this.#safe(out), runs: out };
	}
	#safe(runs: Record<string, unknown>[]): { safe: boolean; runJobs: number; liveHops: number } {
		let runJobs = 0, liveHops = 0;
		for (const r of runs) { runJobs += Number(r.runJobs ?? 0); liveHops += Number(r.liveHops ?? 0); }
		return { safe: runJobs === 0 && liveHops === 0, runJobs, liveHops };
	}

	/** On a run's object: pass drain on/off (or null: just look) to its job-API jobs; count what still runs. */
	async drainRun(on: boolean | null): Promise<Record<string, unknown>> {
		const id = this.#get("id");
		if (on === false) await this.#kick();
		const runJobs = [...this.#sql.exec("SELECT name FROM jobs WHERE state = 'running' AND mode = 'run'").toArray().map((r) => r.name),
			...this.#sql.exec("SELECT vm FROM shards WHERE state = 'seeding'").toArray().map((r) => `seed ${r.vm}`)];
		const hops: Record<string, unknown>[] = [];
		for (const j of this.#sql.exec("SELECT idx, name, shard, jobref FROM jobs WHERE state = 'running' AND mode = 'job'").toArray()) {
			const vm = this.#sql.exec("SELECT vm FROM shards WHERE idx = ?", j.shard).one().vm as string;
			const stub = vmStub(this.#ns(), vm, this.#hint(j.shard as number));
			try {
				const b = on === null ? (await stub.jobStatus(j.jobref as string)).body : (await stub.jobDrain(on)).body;
				const live = on === null ? !!(b.hop as { live?: boolean } | null)?.live : !!b.live;
				hops.push({ name: j.name, vm, live, phase: on === null ? (b.hop as { phase?: string } | null)?.phase ?? null : b.phase });
			} catch (e) { hops.push({ name: j.name, vm, live: true, error: String((e as Error).message ?? e).slice(0, 120) }); }
		}
		return { id, runJobs: runJobs.length, runJobNames: runJobs, liveHops: hops.filter((h) => h.live).length, hops };
	}

	// ---- a run (used on the object named after the run id) ----
	async start(runId: string, spec: RunSpec, secrets?: Record<string, string>): Promise<Record<string, unknown>> {
		if (this.#get("id")) return { error: "run exists", id: this.#get("id") };
		// CI platform: job secrets, kept apart from the spec (never in summary()), given to /run/ jobs as env, dropped at the end.
		if (secrets && Object.keys(secrets).length) this.#set("secrets", JSON.stringify(secrets));
		const pool = spec.pool ?? "p";
		this.#set("id", runId);
		this.#set("spec", JSON.stringify({ ...spec, jobs: undefined, pool }));
		this.#set("created", Date.now());
		this.#set("state", "running");
		// Longest first by history; jobs without one first, in the spec's order.
		let hist: Awaited<ReturnType<CI["history"]>> = {};
		if (spec.adaptive !== false) { try { hist = await (this.#ciNs().get(this.#ciNs().idFromName(`pool-${pool}`)) as unknown as CI).history(); } catch (e) { console.log(`[ci] history: ${e}`); } }
		this.#set("histJobs", Object.keys(hist).length);
		spec.jobs.forEach((j, i) => {
			const h = hist[j.name];
			let mode = j.mode ?? "run";
			// Up to the job API when the last pass needed more CPU than one invocation; never down: a job API job's
			// CPU estimate (wall minus guest idle) reads low, and a demoted job that then hits the 300 s limit on
			// /run/ pays for both (png-mem[noise-max]: 170 s estimated, > 300 s on /run/, r-mx1jqacp-aj01;
			// png-mem[clean-isolate]: 311 s lost that way in r-mx1kcky8-nxi6).
			if (h && spec.adaptive !== false && typeof h.cpuMs === "number" && h.cpuMs > JOB_API_CPU_MS) mode = "job";
			this.#sql.exec("INSERT INTO jobs (idx, name, cmd, mem, mode, timeout, state, max_hops, prio, expect_ms, budget_ms) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)",
				i, j.name, j.cmd, j.memoryMiB ?? 96, mode, j.timeoutSec ?? 420, j.maxHops ?? null, h ? h.ms : 1e12 - i, h ? h.ms : null, j.budgetMs ?? null);
		});
		const regions = spec.regions ?? [];
		const prefix = /^[a-z0-9]{1,16}$/.test(spec.vmPrefix ?? "") ? spec.vmPrefix! : "ci";
		for (let k = 0; k < spec.shards; k++) this.#sql.exec("INSERT INTO shards (idx, vm, state, hint) VALUES (?, ?, 'new', ?)", k, `${prefix}-${pool}-${k}`, regions.length ? regions[k % regions.length]! : null);
		await this.ctx.storage.setAlarm(Date.now() + 100);
		await this.#ops().addRun(runId);
		return { id: runId, jobs: spec.jobs.length, shards: spec.shards };
	}

	async cancel(): Promise<void> {
		this.#sql.exec("UPDATE jobs SET state = 'cancelled', note = 'run cancelled' WHERE state IN ('queued')");
		this.#set("state", "cancelled");
		this.#sql.exec("DELETE FROM kv WHERE k = 'secrets'");
		// #tick stops at a run that is not running, so it never released the pool: do it here.
		const pool = this.#spec().pool, id = this.#get("id");
		if (pool && id) await (this.#ciNs().get(this.#ciNs().idFromName(`pool-${pool}`)) as unknown as CI).unlock(id);
	}

	async alarm(): Promise<void> {
		try { await this.#tick(); } catch (e) { console.log(`[ci] tick: ${(e as Error).stack ?? e}`); }
		if (this.#get("state") === "running" || this.#inflight.size) await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
	}

	#hint(shard: number): string | null { return (this.#sql.exec("SELECT hint FROM shards WHERE idx = ?", shard).toArray()[0]?.hint as string | null) ?? null; }

	#spec(): RunSpec & { pool: string } { return JSON.parse(this.#get("spec") ?? "{}"); }
	#layoutOpt(): { layout?: string; disk?: Record<string, unknown> } { const sp = this.#spec(), l = sp.diskLayout; return { ...(typeof l === "string" ? { layout: l } : {}), ...(sp.disk ? { disk: sp.disk } : {}) }; }

	async #tick(): Promise<void> {
		const spec = this.#spec(), now = Date.now();
		// A restart forgets in-flight work: put it back.
		for (const s of this.#sql.exec("SELECT idx, state, job FROM shards WHERE state IN ('seeding', 'importing', 'busy')").toArray()) {
			const key = s.state !== "busy" ? `seed:${s.idx}` : `job:${s.job}`;
			if (this.#inflight.has(key)) continue;
			if (s.state !== "busy") this.#sql.exec("UPDATE shards SET state = 'new', until = ? WHERE idx = ?", now + 20000, s.idx);
			else {
				const j = this.#sql.exec("SELECT mode FROM jobs WHERE idx = ?", s.job).one();
				if (j.mode === "job") continue; // polled, nothing in memory to lose
				this.#requeue(s.job as number, s.idx as number, "infra", "orchestrator restarted while the job ran");
				// The VM may still be running it: wait before its next job (it answers busy until then).
				this.#sql.exec("UPDATE shards SET state = 'ready', job = NULL, until = ? WHERE idx = ?", now + 30000, s.idx);
			}
		}
		if (this.#get("state") !== "running") return;
		if (!this.#get("started")) this.#set("started", now);
		const draining = await this.#ops().isDraining();
		// Seed shards: a pooled shard is reset (any number at once: it writes only the dirtied blocks), the
		// rest are imported, at most SEED_CONCURRENCY at once (~20 imports at once caused storage resets).
		for (const s of this.#sql.exec("SELECT idx, vm, tries FROM shards WHERE state IN ('new', 'dirty') AND until <= ? ORDER BY idx", now).toArray()) {
			if (draining) break; // before a deploy: no imports or resets start
			if ((s.tries as number) >= 8) { this.#sql.exec("UPDATE shards SET state = 'dead' WHERE idx = ?", s.idx); continue; }
			this.#sql.exec("UPDATE shards SET state = 'seeding', tries = tries + 1 WHERE idx = ?", s.idx);
			this.#track(`seed:${s.idx}`, this.#seed(s.idx as number, s.vm as string, spec.golden, true));
		}
		const importing = this.#sql.exec("SELECT count(*) AS c FROM shards WHERE state = 'importing'").one().c as number;
		for (const s of this.#sql.exec("SELECT idx, vm FROM shards WHERE state = 'import' AND until <= ? ORDER BY idx LIMIT ?", now, Math.max(0, SEED_CONCURRENCY - importing)).toArray()) {
			this.#sql.exec("UPDATE shards SET state = 'importing' WHERE idx = ?", s.idx);
			this.#track(`seed:${s.idx}`, this.#seed(s.idx as number, s.vm as string, spec.golden, false));
		}
		// Poll job-API jobs.
		for (const j of this.#sql.exec("SELECT idx, shard, jobref FROM jobs WHERE state = 'running' AND mode = 'job'").toArray()) {
			if (!j.jobref && !this.#inflight.has(`start:${j.idx}`)) { this.#requeue(j.idx as number, j.shard as number, "infra", "orchestrator restarted while starting the job"); continue; }
			if (j.jobref && !this.#inflight.has(`poll:${j.idx}`) && now - Number(this.#get(`polled:${j.idx}`) ?? 0) >= POLL_FALLBACK_MS) {
				this.#set(`polled:${j.idx}`, now);
				this.#track(`poll:${j.idx}`, this.#poll(j.idx as number, j.shard as number, j.jobref as string));
			}
		}
		// Draining (before a deploy): hand out nothing; tell each job-API job to checkpoint and wait.
		if (draining) {
			for (const j of this.#sql.exec("SELECT idx, shard FROM jobs WHERE state = 'running' AND mode = 'job' AND jobref IS NOT NULL").toArray()) {
				const vm = this.#sql.exec("SELECT vm FROM shards WHERE idx = ?", j.shard).one().vm as string;
				try { await vmStub(this.#ns(), vm, this.#hint(j.shard as number)).jobDrain(true); } catch { /* next tick */ }
			}
			return;
		}
		// Hand queued jobs to idle shards, in order.
		const idle = this.#sql.exec("SELECT idx, vm FROM shards WHERE state = 'ready' AND until <= ? ORDER BY idx", now).toArray();
		for (const s of idle) {
			const j = this.#sql.exec("SELECT idx, cmd, mem, mode, timeout, max_hops, budget_ms FROM jobs WHERE state = 'queued' AND until <= ? ORDER BY prio DESC, idx LIMIT 1", now).toArray()[0];
			if (!j) break;
			this.#sql.exec("UPDATE jobs SET state = 'running', shard = ?, started = COALESCE(started, ?), attempts = attempts + 1 WHERE idx = ?", s.idx, now, j.idx);
			this.#sql.exec("UPDATE shards SET state = 'busy', job = ? WHERE idx = ?", j.idx, s.idx);
			if (j.mode === "job") this.#track(`start:${j.idx}`, this.#startJob(j.idx as number, s.idx as number, s.vm as string, j as Record<string, unknown>, spec));
			else this.#track(`job:${j.idx}`, this.#runJob(j.idx as number, s.idx as number, s.vm as string, j as Record<string, unknown>, spec));
		}
		// Done?
		const open = this.#sql.exec("SELECT count(*) AS c FROM jobs WHERE state IN ('queued', 'running')").one().c as number;
		const live = this.#sql.exec("SELECT count(*) AS c FROM shards WHERE state != 'dead'").one().c as number;
		if (open === 0 || live === 0) {
			if (live === 0) this.#sql.exec("UPDATE jobs SET state = 'infra', note = 'no shard could be seeded' WHERE state = 'queued'");
			this.#set("state", "done");
			this.#sql.exec("DELETE FROM kv WHERE k = 'secrets'");
			this.#set("finished", Date.now());
			await this.#ops().removeRun(this.#get("id")!);
			const pool = spec.pool;
			// History for the next run's order: each passing job's last attempt (its own wall time, not earlier failed tries).
			const rec: Array<{ name: string; ms: number; cpuMs: number | null; mode: string }> = [];
			for (const j of this.#sql.exec("SELECT name, mode, history FROM jobs WHERE state = 'pass'").toArray()) {
				const last = (JSON.parse(j.history as string) as Array<Record<string, unknown>>).at(-1);
				if (last && typeof last.ms === "number") rec.push({ name: j.name as string, ms: last.ms, cpuMs: typeof last.cpuMs === "number" ? last.cpuMs : null, mode: j.mode as string });
			}
			if (pool && rec.length) { try { await (this.#ciNs().get(this.#ciNs().idFromName(`pool-${pool}`)) as unknown as CI).record(rec); } catch (e) { console.log(`[ci] record: ${e}`); } }
			if (pool) await (this.#ciNs().get(this.#ciNs().idFromName(`pool-${pool}`)) as unknown as CI).unlock(this.#get("id")!);
		}
	}

	#ciNs(): NS { return (this.ctx as unknown as { exports: { CI: NS } }).exports.CI; }

	#ops(): CI { return this.#ciNs().get(this.#ciNs().idFromName("ops")) as unknown as CI; }

	#track(key: string, p: Promise<void>): void {
		// A finished job, start or seed hands its shard on at once; a poll does not kick (each poll
		// finishing used to kick a tick that polled again: several jobStatus RPCs a second per job,
		// each charged the running hop's CPU).
		const kick = !key.startsWith("poll:");
		const q = p.catch((e) => console.log(`[ci] ${key}: ${(e as Error).stack ?? e}`)).finally(() => { this.#inflight.delete(key); if (kick) void this.#kick(); });
		this.#inflight.set(key, q);
		this.ctx.waitUntil(q);
	}

	/** Run a tick soon (a job finished: hand its shard the next one without waiting for the alarm). */
	async #kick(): Promise<void> {
		const at = await this.ctx.storage.getAlarm();
		if (at === null || at > Date.now() + 500) await this.ctx.storage.setAlarm(Date.now() + 200);
	}

	async #seed(idx: number, vm: string, golden: string, noImport: boolean): Promise<void> {
		const t = Date.now();
		let r: Record<string, unknown>;
		try { r = await vmStub(this.#ns(), vm, this.#hint(idx)).diskPrepare(golden, noImport, this.#layoutOpt()); } catch (e) { r = { failed: String((e as Error).message ?? e) }; }
		const ms = Date.now() - t;
		this.#shardLog(idx, r.failed ? "prepare-failed" : r.needImport ? "prepare-probe" : r.reused ? "reset" : "import", t, t + ms, typeof r.rowsWritten === "number" ? r.rowsWritten : 0,
			r.failed ? String(r.failed).slice(0, 200) : JSON.stringify({ lazy: r.lazy ?? null, layout: r.layout ?? null, dirtyRows: r.dirtyRows ?? null, resetRows: r.resetRows ?? null }));
		this.#sql.exec("UPDATE shards SET rows = rows + ? WHERE idx = ?", typeof r.rowsWritten === "number" ? r.rowsWritten : 0, idx);
		if (r.needImport) { this.#sql.exec("UPDATE shards SET state = 'import', until = 0 WHERE idx = ?", idx); return; }
		if (!r.failed && r.reused) {
			// A reset: the first one of the run is its seed, the later ones come between jobs.
			this.#sql.exec("UPDATE shards SET state = 'ready', resets = resets + 1, reset_ms = reset_ms + ?, reused = COALESCE(reused, 1), seed_ms = COALESCE(seed_ms, ?), seed = COALESCE(seed, ?), error = NULL, tries = 0 WHERE idx = ?",
				ms, ms, JSON.stringify(r).slice(0, 600), idx);
			return;
		}
		if (!r.failed) this.#sql.exec("UPDATE shards SET reused = 0 WHERE idx = ?", idx);
		// A VM still busy (a job of an earlier run) is not a failed seed: wait for it without using a try.
		const busy = String(r.failed ?? "").startsWith("busy");
		if (r.failed) this.#sql.exec("UPDATE shards SET state = 'new', until = ?, error = ?, tries = tries - ? WHERE idx = ?", Date.now() + (busy ? 30000 : 5000 + Math.floor(Math.random() * 15000)), String(r.failed).slice(0, 300), busy ? 1 : 0, idx);
		else this.#sql.exec("UPDATE shards SET state = 'ready', seed_ms = ?, seed = ?, error = NULL, tries = 0 WHERE idx = ?", ms, JSON.stringify(r).slice(0, 600), idx);
	}

	/** Trace (docs/ci-trace): one row per shard prepare (import, pool reset, probe or failure), on the CI object's clock (Date.now() after the awaited RPC). */
	#shardLog(shard: number, kind: string, t0: number, t1: number, rows: number, note: string): void {
		this.#sql.exec("CREATE TABLE IF NOT EXISTS shardlog (id INTEGER PRIMARY KEY AUTOINCREMENT, shard INTEGER, kind TEXT, t0 INTEGER, t1 INTEGER, rows INTEGER, note TEXT)");
		this.#sql.exec("INSERT INTO shardlog (shard, kind, t0, t1, rows, note) VALUES (?, ?, ?, ?, ?, ?)", shard, kind, t0, t1, rows, note);
	}

	#wrap(cmd: string, spec: RunSpec, mode: "run" | "job"): string {
		const wd = spec.workdir ?? "/data/w/mpl";
		// The job's own output goes to a file; the reply carries its tail. A stale git lock from an
		// interrupted job would fail the next one. `setup` runs first (e.g. tmpfs mounts); with
		// readonlyData a /run/ job then gets /data read-only: a write to /data after about 60 s of CPU
		// in one invocation resets the object ("storage operation exceeded timeout"). A job-API job
		// keeps it writable (its output and exit code live on /data).
		const ro = spec.readonlyData && mode === "run" ? "sudo mount -o remount,ro /data && " : "";
		const setup = spec.setup ? `${spec.setup} && ` : "";
		// The guest's own clock around the command (trace: GUEST_STAMP, read back by guestStamps()).
		return `ct0="$(date +%s) $(cut -d' ' -f1 /proc/uptime)"; cd ${sh(wd)} && rm -f .git/index.lock && (${setup}${ro}${cmd}) > /tmp/ci.out 2>&1; rc=$?; ct1="$(date +%s) $(cut -d' ' -f1 /proc/uptime)"; tail -c ${spec.fullLogs ? FULL_LOG : TAIL} /tmp/ci.out; echo; echo "${GUEST_STAMP} $ct0 $ct1"; exit $rc`;
	}


	async #runJob(idx: number, shard: number, vm: string, j: Record<string, unknown>, spec: RunSpec): Promise<void> {
		const t = Date.now();
		const secrets = this.#get("secrets");
		const r = await selftest(this.#ns(), vm, this.#hint(shard), this.#wrap(j.cmd as string, spec, "run"), j.mem as number, j.timeout as number,
			{ ...(spec.fullLogs ? { outMax: FULL_LOG + 4096 } : {}), ...(secrets ? { env: JSON.parse(secrets) as Record<string, string> } : {}), ...(spec.disk ? { disk: { memoryMiB: j.mem as number, ...spec.disk } } : {}) });
		const ms = Date.now() - t;
		if (spec.fullLogs) this.#keepLog(idx, (r.results as Array<Record<string, unknown>> | undefined)?.[0]?.out);
		const v = classify(r);
		this.#sql.exec("UPDATE shards SET busy_ms = busy_ms + ?, jobs_run = jobs_run + 1 WHERE idx = ?", ms, shard);
		this.#sql.exec("UPDATE jobs SET rows = rows + ? WHERE idx = ?", typeof r.rowsWritten === "number" ? r.rowsWritten : 0, idx);
		const res0 = (r.results as Array<Record<string, unknown>> | undefined)?.[0];
		const img = r.baseImage as { source?: unknown; ms?: unknown } | undefined;
		// A /run/ job's guest CPU is close to its elapsed time (one invocation, the guest computes throughout).
		// Trace: t0/t1 on this object's clock (t1 right after the awaited RPC), cmdMs and bootMs on the VM's, guest* on the guest's.
		this.#finish(idx, shard, v, ms, j.mem as number, { mode: "run", t0: t, t1: t + ms, recycles: r.recycles, replays: r.replays, elapsedMs: r.elapsedMs, bootMs: r.bootMs, rows: r.rowsWritten, rowsRead: r.rowsRead, cpuMs: typeof r.elapsedMs === "number" ? r.elapsedMs : null,
			cmdMs: res0?.ms, imageSource: img?.source ?? null, imageMs: img?.ms ?? null, disk: capJson(r.disk ?? null), ...guestStamps(String(res0?.out ?? "")), insns: res0?.insns, mips: res0?.mips });
	}

	/** Record one attempt's outcome: final, or back in the queue. */
	#finish(idx: number, shard: number, v: Verdict, ms: number, mem: number, extra: Record<string, unknown> = {}): void {
		const job = this.#sql.exec("SELECT attempts, infra, resets, history FROM jobs WHERE idx = ?", idx).one();
		const hist = JSON.parse(job.history as string) as unknown[];
		hist.push({ shard, state: v.state, ms, mem, rc: v.rc, note: v.note.slice(0, 200), at: new Date().toISOString(), ...extra });
		this.#sql.exec("UPDATE jobs SET history = ?, busy_ms = busy_ms + ? WHERE idx = ?", JSON.stringify(hist), ms, idx);
		let until = 0;
		if (v.state === "busy") {
			// The VM is still running something (an earlier attempt): not this job's fault.
			this.#sql.exec("UPDATE jobs SET state = 'queued', attempts = attempts - 1 WHERE idx = ?", idx);
			until = Date.now() + 30000;
		} else if ((v.state === "reset" || (v.state === "infra" && v.note.includes("exceeded its memory limit"))) && (job.resets as number) < RESET_RETRIES) {
			this.#sql.exec("UPDATE jobs SET state = 'queued', resets = resets + 1, note = ? WHERE idx = ?", v.note, idx);
			until = Date.now() + 3000 + Math.floor(Math.random() * 15000);
		} else if (v.state === "infra" && (job.infra as number) < (v.note.endsWith("guest-reported only") ? 1 : INFRA_RETRIES)) {
			this.#sql.exec("UPDATE jobs SET state = 'queued', infra = infra + 1, note = ? WHERE idx = ?", v.note, idx);
			until = Date.now() + 5000;
		} else if (v.state === "limit" && v.note.startsWith("300 s CPU limit") && this.#spec().escalate !== false
			&& this.#sql.exec("SELECT mode FROM jobs WHERE idx = ?", idx).one().mode === "run") {
			// Over one invocation's CPU: again through the job API, which checkpoints and resumes.
			this.#sql.exec("UPDATE jobs SET state = 'queued', mode = 'job', note = ? WHERE idx = ?", "300 s CPU limit on /run/: moved to the job API", idx);
		} else if (v.state === "oom" && mem + MEM_STEP <= MEM_MAX) {
			this.#sql.exec("UPDATE jobs SET state = 'queued', mem = ?, note = ? WHERE idx = ?", mem + MEM_STEP, v.note, idx);
		} else {
			const state = v.state === "oom" ? "limit" : v.state === "reset" ? "infra" : v.state;
			this.#sql.exec("UPDATE jobs SET state = ?, rc = ?, tail = ?, note = ?, finished = ?, wall_ms = ? WHERE idx = ?",
				state, v.rc, v.tail, v.note, Date.now(), ms, idx);
		}
		// The shard's disk now holds what this attempt wrote: reset it before its next job ("busy": the
		// VM is still running an earlier attempt, nothing of ours ran). A job put back waits `until`.
		const dirty = this.#spec().resetBetweenJobs !== false && v.state !== "busy";
		// A shard whose attempts keep ending in isolate memory resets is sharing an isolate with another
		// VM that recycles it (each one's recycle kills the other's run: two pooled shards, both "oc", did
		// that 110 times in run r-mx1jqacp-aj01): back it off at random, and after SHARD_FAILS in a row
		// stop using it for this run, so it does not burn other jobs' retries.
		const memReset = v.state === "infra" && v.note.includes("exceeded its memory limit");
		this.#sql.exec("UPDATE shards SET fails = ? WHERE idx = ?", memReset ? (Number(this.#sql.exec("SELECT fails FROM shards WHERE idx = ?", shard).one().fails) || 0) + 1 : 0, shard);
		const fails = Number(this.#sql.exec("SELECT fails FROM shards WHERE idx = ?", shard).one().fails) || 0;
		const shardUntil = memReset ? Date.now() + 10000 + Math.floor(Math.random() * 30000) : dirty ? 0 : until;
		this.#sql.exec("UPDATE shards SET state = ?, job = NULL, until = ?, error = ? WHERE idx = ?",
			fails >= SHARD_FAILS ? "dead" : dirty ? "dirty" : "ready", shardUntil, fails >= SHARD_FAILS ? `quarantined: ${fails} isolate memory resets in a row` : null, shard);
		if (until) this.#sql.exec("UPDATE jobs SET until = ? WHERE idx = ? AND state = 'queued'", until, idx);
	}

	#requeue(idx: number, shard: number, state: "infra", note: string): void {
		this.#finish(idx, shard, { state, rc: null, tail: "", note }, 0, this.#sql.exec("SELECT mem FROM jobs WHERE idx = ?", idx).one().mem as number);
	}

	// ---- job API (save-and-resume across invocations, job.ts; see docs/design.md) ----
	async #startJob(idx: number, shard: number, vm: string, j: Record<string, unknown>, spec: RunSpec): Promise<void> {
		let r: { status: number; body: Record<string, unknown> };
		// The first fallback poll comes POLL_FALLBACK_MS after the start; the job's end normally arrives first (jobDone).
		this.#set(`polled:${idx}`, Date.now());
		this.#set(`jstart:${idx}`, Date.now());
		try { r = await vmStub(this.#ns(), vm, this.#hint(shard)).jobStart(vm, { cmds: [this.#wrap(j.cmd as string, spec, "job")], memoryMiB: j.mem as number, timeoutSec: Math.max(j.timeout as number, 7200), ...(j.max_hops ? { maxHops: j.max_hops as number } : {}), budgetMs: (j.budget_ms as number | null) ?? spec.jobBudgetMs ?? JOB_BUDGET_MS, notify: { run: this.#get("id")!, idx }, ...(spec.fullLogs ? { outMax: FULL_LOG + 4096 } : {}), ...(spec.disk ? { disk: { memoryMiB: j.mem as number, ...spec.disk } } : {}) }); }
		catch (e) { return this.#finish(idx, shard, { state: "infra", rc: null, tail: "", note: `job API: ${(e as Error).message ?? e}` }, 0, j.mem as number); }
		if (r.status === 202 && r.body?.id) {
			this.#sql.exec("UPDATE jobs SET jobref = ?, note = 'job API' WHERE idx = ?", String(r.body.id), idx);
			return;
		}
		if (r.status === 409) return this.#finish(idx, shard, { state: "busy", rc: null, tail: "", note: JSON.stringify(r.body).slice(0, 200) }, 0, j.mem as number);
		this.#finish(idx, shard, { state: "infra", rc: null, tail: "", note: `job API ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}` }, 0, j.mem as number);
	}

	async #poll(idx: number, shard: number, ref: string | null): Promise<void> {
		if (!ref) return;
		const vm = this.#sql.exec("SELECT vm FROM shards WHERE idx = ?", shard).one().vm as string;
		let r: { json: Record<string, unknown> | undefined };
		try { r = { json: (await vmStub(this.#ns(), vm, this.#hint(shard)).jobStatus(ref)).body }; } catch { return; }
		this.#onStatus(idx, shard, ref, r);
	}

	/** A job-API job's end, pushed by its VM (job.ts notify). Ignored unless that job is still running under that job id. */
	async jobDone(idx: number, status: Record<string, unknown>): Promise<void> {
		const j = this.#sql.exec("SELECT shard, jobref, state FROM jobs WHERE idx = ?", idx).toArray()[0];
		if (!j || j.state !== "running" || !j.jobref || j.jobref !== status.id) return;
		this.#set(`notified:${idx}`, Date.now());
		this.#onStatus(idx, j.shard as number, j.jobref as string, { json: status });
		await this.#kick();
	}

	#onStatus(idx: number, shard: number, ref: string, r: { json: Record<string, unknown> | undefined }): void {
		const st = r.json?.state as string | undefined;
		if (!st || st === "running") return;
		const job = this.#sql.exec("SELECT started, mem FROM jobs WHERE idx = ?", idx).one();
		const ms = Date.now() - ((r.json?.startedAt ? Date.parse(String(r.json.startedAt)) : 0) || (job.started as number));
		const tail = String(r.json?.outTail ?? "").slice(-TAIL), rc = typeof r.json?.rc === "number" ? r.json.rc as number : null;
		if (this.#spec().fullLogs) this.#keepLog(idx, r.json?.outTail);
		const jrows = typeof r.json?.rowsWritten === "number" ? r.json.rowsWritten as number : 0;
		this.#sql.exec("UPDATE jobs SET rows = rows + ? WHERE idx = ?", jrows, idx);
		const t0 = Number(this.#get(`jstart:${idx}`) ?? 0) || (job.started as number);
		// Trace: t0 (jobStart called) and t1 (status received) on this object's clock; hop `at`/wallMs on the VM object's clock.
		const extra = { mode: "job", t0, t1: Date.now(), hops: r.json?.hops, jobId: ref, rows: jrows, cpuMs: typeof r.json?.cpuEstMs === "number" ? r.json.cpuEstMs : null,
			jobStartedAt: r.json?.startedAt ?? null, jobFinishedAt: r.json?.finishedAt ?? null, hopLog: compactHops(r.json?.hopLog), ...guestStamps(tail) };
		this.#sql.exec("UPDATE jobs SET jobref = NULL WHERE idx = ?", idx);
		this.#sql.exec("UPDATE shards SET busy_ms = busy_ms + ?, jobs_run = jobs_run + 1 WHERE idx = ?", ms, shard);
		if (st === "done") this.#finish(idx, shard, rc === 0 ? { state: "pass", rc, tail, note: `job API, ${r.json?.hops} hops` } : rc === 137 || CHILD_KILLED.test(tail) ? { state: "oom", rc, tail, note: rc === 137 ? "guest OOM kill (rc 137)" : `a child process was OOM-killed (SIGKILL), exit ${rc}` } : { state: "fail", rc, tail, note: `exit ${rc}` }, ms, job.mem as number, extra);
		// The job's own wall or hop budget ran out: the test needs more than the spec gives it, not a platform failure (not retried).
		else if (st === "timeout" || /maxHops/.test(String(r.json?.error ?? ""))) this.#finish(idx, shard, { state: "limit", rc, tail, note: `job ${st}: ${String(r.json?.error ?? "").slice(0, 200)}` }, ms, job.mem as number, extra);
		else this.#finish(idx, shard, { state: "infra", rc, tail, note: `job ${st}: ${String(r.json?.error ?? "").slice(0, 200)}` }, ms, job.mem as number, extra);
	}

	// ---- CI platform (src/platform): full logs of each attempt, collected by the Platform object ----
	#keepLog(idx: number, out: unknown): void {
		if (typeof out !== "string") return;
		this.#sql.exec(`CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, job INTEGER, at INTEGER, out TEXT)`);
		this.#sql.exec("INSERT INTO logs (job, at, out) VALUES (?, ?, ?)", idx, Date.now(), out.slice(-(FULL_LOG + 4096)));
	}
	/** Logs kept since id `after`, oldest first (at most 8 or ~4 MB per call). */
	async logs(after = 0): Promise<Array<{ id: number; job: number; at: number; out: string }>> {
		this.#sql.exec(`CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, job INTEGER, at INTEGER, out TEXT)`);
		const rows: Array<{ id: number; job: number; at: number; out: string }> = [];
		let size = 0;
		for (const r of this.#sql.exec("SELECT id, job, at, out FROM logs WHERE id > ? ORDER BY id LIMIT 8", after).toArray()) {
			if (rows.length && size + (r.out as string).length > 4 << 20) break;
			rows.push({ id: r.id as number, job: r.job as number, at: r.at as number, out: r.out as string });
			size += (r.out as string).length;
		}
		return rows;
	}
	#shardLogRows(): Array<Record<string, unknown>> {
		try { return this.#sql.exec("SELECT shard, kind, t0, t1, rows, note FROM shardlog ORDER BY id").toArray(); } catch { return []; }
	}
	/** The Platform object stored logs up to id `upto`: drop them here. */
	async dropLogs(upto: number): Promise<void> { try { this.#sql.exec("DELETE FROM logs WHERE id <= ?", upto); } catch { /* none */ } }

	// ---- reports ----
	async summary(): Promise<Record<string, unknown>> {
		const id = this.#get("id");
		if (!id) return { error: "no such run" };
		const jobs = this.#sql.exec("SELECT idx, name, state, attempts, infra, resets, shard, mem, mode, wall_ms, busy_ms, rc, note, tail, history, started, finished, rows, expect_ms FROM jobs ORDER BY idx").toArray()
			.map((j) => ({ ...j, history: JSON.parse(j.history as string) as unknown[] }) as Record<string, unknown>);
		const shards = this.#sql.exec("SELECT idx, vm, hint, state, seed_ms, jobs_run, busy_ms, tries, error, rows, resets, reset_ms, reused FROM shards ORDER BY idx").toArray();
		const counts: Record<string, number> = {};
		for (const j of jobs) counts[j.state as string] = (counts[j.state as string] ?? 0) + 1;
		const started = Number(this.#get("started") ?? 0), finished = Number(this.#get("finished") ?? 0);
		const slowest = [...jobs].filter((j) => j.wall_ms).sort((a, b) => (b.wall_ms as number) - (a.wall_ms as number)).slice(0, 10).map((j) => ({ name: j.name, state: j.state, wall_ms: j.wall_ms }));
		const seeds = shards.map((s) => s.seed_ms as number).filter(Boolean);
		const jobRows = jobs.reduce((a, j) => a + (Number(j.rows) || 0), 0), shardRows = shards.reduce((a, s) => a + (Number(s.rows) || 0), 0);
		const busyMs = jobs.reduce((a, j) => a + (j.busy_ms as number), 0), resetMs = shards.reduce((a, s) => a + (Number(s.reset_ms) || 0), 0);
		const importMs = shards.reduce((a, s) => a + (s.reused === 0 ? Number(s.seed_ms) || 0 : 0), 0);
		const activeS = (busyMs + resetMs + importMs) / 1000, rowsTotal = jobRows + shardRows;
		return {
			id, state: this.#get("state"), spec: this.#spec(), counts,
			created: new Date(Number(this.#get("created"))).toISOString(),
			startedAt: started ? new Date(started).toISOString() : null, finishedAt: finished ? new Date(finished).toISOString() : null,
			wallMs: started ? (finished || Date.now()) - started : null,
			busyMs,
			rowsWritten: { jobs: jobRows, seedAndReset: shardRows, total: rowsTotal, note: "shard VMs' SQLite rows (cursor.rowsWritten); a hop that died counts to its last progress record; the CI objects' own rows are not counted" },
			cost: { rowsUsd: +(rowsTotal * USD_PER_ROW).toFixed(4), durationUsd: +(activeS * GB_PER_DO * USD_PER_GBS).toFixed(4), totalUsd: +(rowsTotal * USD_PER_ROW + activeS * GB_PER_DO * USD_PER_GBS).toFixed(4), activeShardS: Math.round(activeS) },
			pool: { reusedShards: shards.filter((s) => s.reused === 1).length, importedShards: shards.filter((s) => s.reused === 0).length, resets: shards.reduce((a, s) => a + (Number(s.resets) || 0), 0), histJobs: Number(this.#get("histJobs") ?? 0) },
			seedMs: seeds.length ? { min: Math.min(...seeds), max: Math.max(...seeds), mean: Math.round(seeds.reduce((a, b) => a + b, 0) / seeds.length) } : null,
			slowest, shards, jobs, shardLog: this.#shardLogRows(),
		};
	}
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

function page(s: Record<string, unknown>): string {
	const jobs = s.jobs as Array<Record<string, unknown>>;
	const color: Record<string, string> = { pass: "#1a7f37", fail: "#cf222e", infra: "#9a6700", limit: "#8250df", running: "#0969da", queued: "#57606a" };
	const rows = jobs.map((j) => `<tr><td>${esc(j.name)}</td><td style="color:${color[j.state as string] ?? "inherit"};font-weight:600">${esc(j.state)}</td>`
		+ `<td>${j.wall_ms ? ((j.wall_ms as number) / 1000).toFixed(1) : ""}</td><td>${esc(j.attempts)}</td><td>${esc(j.shard)}</td><td>${esc(j.mem)}</td><td>${esc(j.note)}</td>`
		+ `<td><details><summary>tail</summary><pre>${esc(j.tail)}</pre></details></td></tr>`).join("\n");
	const c = s.counts as Record<string, number>;
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CI ${esc(s.id)}</title>
<style>:root{--bg:#fff;--fg:#1f2328;--mute:#57606a;--line:#d0d7de}@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--mute:#8d96a0;--line:#30363d}}
body{background:var(--bg);color:var(--fg);font:14px/1.4 system-ui,sans-serif;margin:16px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
th{color:var(--mute);font-weight:500}pre{white-space:pre-wrap;max-width:70ch;font-size:12px}.wrap{overflow-x:auto}</style></head><body>
<h1>CI run ${esc(s.id)}</h1><p>${esc((s.spec as RunSpec).repo)} @ ${esc((s.spec as RunSpec).sha)} · golden ${esc((s.spec as RunSpec).golden)} · ${esc((s.spec as RunSpec).shards)} shards · <b>${esc(s.state)}</b></p>
<p>${Object.entries(c).map(([k, v]) => `${esc(k)}: ${v}`).join(" · ")} · wall ${s.wallMs ? ((s.wallMs as number) / 1000).toFixed(0) + " s" : "-"} · busy ${((s.busyMs as number) / 1000).toFixed(0)} s</p>
<div class="wrap"><table><thead><tr><th>job</th><th>state</th><th>wall s</th><th>tries</th><th>shard</th><th>MiB</th><th>note</th><th>output</th></tr></thead><tbody>
${rows}</tbody></table></div></body></html>`;
}

/** Compare two strings without an early exit on the first difference. */
function same(a: string, b: string): boolean {
	const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
	let d = x.length ^ y.length;
	for (let i = 0; i < x.length; i++) d |= x[i]! ^ (y[i % (y.length || 1)] ?? 0);
	return d === 0;
}

const GOLDEN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Location hints a shard may ask for. */
const HINTS = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"]);
/** Most jobs in one run, and the longest command, setup or name accepted. */
const MAX_JOBS = 1000, MAX_CMD = 16 << 10;

/** Why a run spec is refused, or "" (it also clamps each job's memory, timeout and hops in place). */
export function checkSpec(spec: RunSpec): string {
	if (typeof spec.golden !== "string" || !GOLDEN_NAME.test(spec.golden)) return "golden: [A-Za-z0-9._-]{1,64}";
	if (spec.jobs.length < 1 || spec.jobs.length > MAX_JOBS) return `jobs: 1 to ${MAX_JOBS}`;
	for (const k of ["repo", "sha", "workdir", "setup"] as const) if (spec[k] !== undefined && (typeof spec[k] !== "string" || spec[k]!.length > MAX_CMD)) return `${k}: a string up to ${MAX_CMD}`;
	if (spec.vmPrefix !== undefined && !(typeof spec.vmPrefix === "string" && /^[a-z0-9]{1,16}$/.test(spec.vmPrefix))) return "vmPrefix: [a-z0-9]{1,16}";
	if (spec.regions !== undefined && !(Array.isArray(spec.regions) && spec.regions.length <= 16 && spec.regions.every((r) => HINTS.has(r)))) return `regions: up to 16 of ${[...HINTS].join(" ")}`;
	const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d);
	for (const j of spec.jobs) {
		if (j.name.length > 200 || j.cmd.length > MAX_CMD) return `job ${j.name.slice(0, 40)}: name up to 200, cmd up to ${MAX_CMD}`;
		if (j.mode !== undefined && j.mode !== "run" && j.mode !== "job") return "mode: run or job";
		// These reach VM.selftest/jobStart over RPC unclamped (only the HTTP /run/ route clamped them).
		j.memoryMiB = num(j.memoryMiB, 48, MEM_MAX, 96);
		j.timeoutSec = num(j.timeoutSec, 30, 3600, 420);
		if (j.maxHops !== undefined) j.maxHops = num(j.maxHops, 1, 50, 50);
		if (j.budgetMs !== undefined) j.budgetMs = num(j.budgetMs, 5000, 270000, 240000);
	}
	return "";
}

/** The key in a run's html link: HMAC-SHA256(RUN_TOKEN, "view:" + runId), so a leaked link shows one run and never the token. */
async function viewKey(token: string, runId: string): Promise<string> {
	const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`view:${runId}`)));
	return Array.from(mac.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The /ci/ routes (index.ts hands every /ci/ request here). */
export async function ciFetch(req: Request, env: CIEnv, ctx: ExecutionContext): Promise<Response> {
	const url = new URL(req.url);
	if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
	const parts = url.pathname.split("/").filter(Boolean); // ["ci", ...]
	let ok = same(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`);
	// A run's view key reads that run (GET /ci/<runId>[/html]) and nothing else.
	const view = url.searchParams.get("v");
	if (!ok && view && req.method === "GET" && parts[1] && /^r-[a-z0-9-]{1,40}$/.test(parts[1]) && parts.length <= 3 && (parts.length === 2 || parts[2] === "html"))
		ok = same(view, await viewKey(env.RUN_TOKEN, parts[1]));
	if (!ok) return new Response("unauthorized\n", { status: 401 });
	const ex = { CI: (ctx as unknown as { exports: { CI: NS } }).exports.CI, VM: vmNs(ctx as unknown as { exports?: unknown }, env) };
	const ci = (name: string) => ex.CI.get(ex.CI.idFromName(name)) as unknown as CI;
	if (parts[1] === "run" && parts.length === 2 && req.method === "POST") {
		let spec: RunSpec & { force?: boolean };
		try { spec = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
		if (!spec.golden || !Array.isArray(spec.jobs) || !spec.jobs.every((j) => typeof j?.name === "string" && typeof j?.cmd === "string")) return Response.json({ error: "need golden and jobs:[{name, cmd}]" }, { status: 400 });
		const bad = checkSpec(spec);
		if (bad) return Response.json({ error: bad }, { status: 400 });
		spec.shards = Math.max(1, Math.min(Number(spec.shards) || 4, MAX_SHARDS));
		const pool = spec.pool ?? "p";
		if (!/^[a-z0-9]{1,16}$/.test(pool)) return Response.json({ error: "pool: [a-z0-9]{1,16}" }, { status: 400 });
		const runId = `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
		const holder = await ci(`pool-${pool}`).lock(runId, !!spec.force);
		if (holder) return Response.json({ error: "pool busy", running: holder }, { status: 409 });
		const r = await ci(runId).start(runId, { ...spec, pool });
		return Response.json({ ...r, url: `/ci/${runId}`, html: `/ci/${runId}/html?v=${await viewKey(env.RUN_TOKEN, runId)}` }, { status: 202 });
	}
	if (parts[1] === "drain" && parts.length === 2) {
		const ops = ci("ops");
		if (req.method === "GET") return Response.json(await ops.drainStatus());
		if (req.method === "POST") {
			let b: { on?: boolean };
			try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
			if (typeof b.on !== "boolean") return Response.json({ error: "on: boolean" }, { status: 400 });
			return Response.json(await ops.setDrain(b.on));
		}
		return new Response("method not allowed\n", { status: 405 });
	}
	if (parts[1] === "golden" && parts.length === 3 && req.method === "POST") {
		let b: { vm?: string; replace?: boolean };
		try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
		if (!b.vm || !/^[A-Za-z0-9_-]{1,64}$/.test(b.vm) || !GOLDEN_NAME.test(parts[2]!)) return Response.json({ error: "need vm and a golden name" }, { status: 400 });
		// A CI shard's disk has run a pull request's code: it must never become the golden that later runs start from.
		if (b.vm.startsWith("ci-")) return Response.json({ error: "a CI shard's disk cannot be exported as a golden disk" }, { status: 403 });
		try { return Response.json(await vmStub(ex.VM, b.vm).diskExport(parts[2]!, !!b.replace)); }
		catch (e) { return Response.json({ failed: String((e as Error).message ?? e) }, { status: 500 }); }
	}
	// POST /ci/golden/<name>/rechunk {vm, layout}: make that golden's chunk layout (a utility VM does the work);
	// POST /ci/golden/<name>/digest {vm}: its logical digest from the export's own objects (the reset proof's reference).
	if (parts[1] === "golden" && parts.length === 4 && req.method === "POST" && (parts[3] === "rechunk" || parts[3] === "digest") && GOLDEN_NAME.test(parts[2]!)) {
		let b: { vm?: string; layout?: string };
		try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
		if (!b.vm || !/^[A-Za-z0-9_-]{1,64}$/.test(b.vm)) return Response.json({ error: "need vm" }, { status: 400 });
		const stub = vmStub(ex.VM, b.vm);
		try { return Response.json(parts[3] === "rechunk" ? await stub.goldenRechunk(parts[2]!, String(b.layout ?? "c64")) : await stub.goldenDigest(parts[2]!)); }
		catch (e) { return Response.json({ failed: String((e as Error).message ?? e) }, { status: 500 }); }
	}
	// GET /ci/vm/<vm>/digest | /acct: a shard's data disk digest (store rows) or its rows-written counters.
	if (parts[1] === "vm" && parts.length === 4 && req.method === "GET" && /^[A-Za-z0-9_-]{1,64}$/.test(parts[2]!) && (parts[3] === "digest" || parts[3] === "acct" || parts[3] === "info" || parts[3] === "bench")) {
		const stub = vmStub(ex.VM, parts[2]!) as VMStub & { diskInfo(): Promise<Record<string, unknown>>; storeBench(): Promise<Record<string, unknown>> };
		try { return Response.json(parts[3] === "digest" ? await stub.diskDigest() : parts[3] === "info" ? await stub.diskInfo() : parts[3] === "bench" ? await stub.storeBench() : await stub.acct()); }
		catch (e) { return Response.json({ failed: String((e as Error).message ?? e) }, { status: 500 }); }
	}
	// POST /ci/vm/<vm>/wipe: delete everything that VM stores (VM.diskWipe; refused while it runs something).
	if (parts[1] === "vm" && parts.length === 4 && req.method === "POST" && parts[3] === "wipe" && /^[A-Za-z0-9_-]{1,64}$/.test(parts[2]!)) {
		try { return Response.json(await (vmStub(ex.VM, parts[2]!) as VMStub & { diskWipe(): Promise<Record<string, unknown>> }).diskWipe()); }
		catch (e) { return Response.json({ failed: String((e as Error).message ?? e) }, { status: 500 }); }
	}
	// POST /ci/vm/<vm>/prepare {golden}: make that VM's disk the golden (a pool reset, or an import), e.g. to build a new golden from it.
	if (parts[1] === "vm" && parts.length === 4 && req.method === "POST" && parts[3] === "prepare" && /^[A-Za-z0-9_-]{1,64}$/.test(parts[2]!)) {
		let b: { golden?: string; layout?: string; disk?: Record<string, unknown> };
		try { b = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
		if (!b.golden || !/^[A-Za-z0-9._-]{1,64}$/.test(b.golden)) return Response.json({ error: "need golden" }, { status: 400 });
		try { return Response.json(await vmStub(ex.VM, parts[2]!).diskPrepare(b.golden, false, { ...(b.layout ? { layout: b.layout } : {}), ...(b.disk && typeof b.disk === "object" ? { disk: b.disk } : {}) })); }
		catch (e) { return Response.json({ failed: String((e as Error).message ?? e) }, { status: 500 }); }
	}
	if (parts[1] && /^r-[a-z0-9-]{1,40}$/.test(parts[1])) {
		const stub = ci(parts[1]);
		if (parts[2] === "cancel" && req.method === "POST") { await stub.cancel(); return Response.json({ cancelled: parts[1] }); }
		const s = await stub.summary();
		if (s.error) return Response.json(s, { status: 404 });
		if (parts[2] === "html") return new Response(page(s), { headers: {
			"content-type": "text/html; charset=utf-8",
			// Job output is the pull request's: no script, no subresources, no framing, no Referer.
			"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			"referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "cache-control": "private, no-store",
		} });
		if (parts.length === 2) return Response.json(s);
	}
	return new Response("not found\n", { status: 404 });
}
