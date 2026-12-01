// SPDX-License-Identifier: MIT
// The CI platform's registry: one `Platform` Durable Object (name "platform") that owns everything above a single
// fan-out. ci.ts's `CI` objects still run each fan-out; this object
//   - polls the watched repos' branches (cron) and takes manual runs, and keeps every run against its sha;
//   - resolves the pipeline config at the sha (the repo's .unkernel-ci.json, else a built-in), generates the jobs,
//     and composes each job's guest command (config.ts composeCmd);
//   - keys the repo's golden disk by its lockfiles, builds a new one when they change (a fresh builder VM, the
//     config's steps, then diskExport to R2), runs against it as a candidate and promotes it to current only when a
//     run on it passes; the old one stays until then (and until GC);
//   - starts CI runs under the quotas (concurrent runs, shards per run) and the per-repo pool lock, follows them,
//     and reruns single jobs or the failed ones as a new attempt of the same run;
//   - stores full logs and artifacts the guest posts (R2, `logs/` in the golden bucket), with secrets redacted;
//   - fetches the GitHub Actions result for the same sha (shadow comparison).
import { DurableObject } from "cloudflare:workers";
import { builtinFor, DEFAULT_REGIONS, buildSteps, layerSpecs, LAYER_FLATTEN, type LayerStepName, cacheKey, composeCmd, ART_BEGIN, ART_END, generateJobs, globRe, parseConfig, validate, type GenJob, type PipelineConfig } from "./config.ts";
import { GitHub, type ActionsRun } from "./github.ts";
import { checkSpec, type RunSpec } from "../ci.ts";
import { layerGolden, layerId } from "../layer-id.ts";

export interface PlatformEnv {
	RUN_TOKEN?: string; GITHUB_TOKEN?: string; GOLDEN?: R2Bucket; VM?: unknown;
	/** "1": new goldens are built as a chain of layers (toolchain -> deps -> repo; layers.ts), else one golden per lockfile. */
	CI_LAYERS?: string;
	/** VM ids are `<VM_PREFIX>-<pool>-<k>` (default "ci"). */
	VM_PREFIX?: string;
	/** Pool names are `<POOL_PREFIX><repo>` (default "pl"). */
	POOL_PREFIX?: string;
	MAX_CONCURRENT_RUNS?: string; MAX_SHARDS?: string;
	/** JSON [{repo: "owner/name", branch?, autorun?}]; default none. */
	WATCH?: string;
	/** JSON {"owner/name": "<config.ts EXAMPLES key>"}: an example config for a repo without .unkernel-ci.json. */
	BUILTIN_CONFIGS?: string;
	/** GC deletes only with this set to "1" (and an explicit request); otherwise every GC is a dry run. */
	GC_EXECUTE?: string;
}

type NS = { idFromName(n: string): DurableObjectId; get(id: DurableObjectId, o?: { locationHint?: string }): unknown };
type CIStub = {
	lock(runId: string, force?: boolean): Promise<string | null>; unlock(runId: string): Promise<void>;
	start(runId: string, spec: Record<string, unknown>, secrets?: Record<string, string>): Promise<Record<string, unknown>>;
	logs(after?: number): Promise<Array<{ id: number; job: number; at: number; out: string }>>; dropLogs(upto: number): Promise<void>;
	cancel(): Promise<void>; summary(): Promise<Record<string, unknown>>;
};
type VMStub = {
	selftest(cmds: string[], memoryMiB: number, timeoutSec: number, probeMiB: number): Promise<Record<string, unknown>>;
	diskExport(name: string): Promise<Record<string, unknown>>;
	diskPrepare(name: string): Promise<Record<string, unknown>>;
	layerExport(x: { parent: string | null; base: string | null; step: string; inputs: Record<string, string> }): Promise<Record<string, unknown>>;
	diskInfo?(): Promise<Record<string, unknown>>;
};

const TICK_MS = 15_000;
const SUMMARY_EVERY_MS = 20_000;
const ACTIONS_EVERY_MS = 120_000;
const BUILD_TRIES = 4;
const DEFAULT_WATCH: Array<{ repo: string; branch?: string; autorun?: boolean }> = [];

export type RunState = "queued" | "building" | "ready" | "running" | "done" | "cancelled" | "error";
export interface JobView {
	name: string; state: string; attempts: number; wallMs: number | null; busyMs: number; mem: number; mode: string; rc: number | null; note: string;
	tail: string; ciRun: string; idx: number; shard: number | null; history: unknown[]; tries: Array<{ ciRun: string; idx: number; state: string; attempts: number; wallMs: number | null }>;
	logs: Array<{ key: string; bytes: number; at: number; n: number }>; artifacts: Array<{ key: string; bytes: number; at: number; n: number }>;
}

const now = () => Date.now();
/** One layer of a layered golden's plan (#layeredGoldenFor). */
interface LayerPlan { id: string; parent: string | null; base: string | null; step: LayerStepName; inputs: Record<string, string>; chain: number; state: "todo" | "building" | "done" }
const rid = (p: string) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export async function hmac(key: string, msg: string): Promise<string> {
	const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const s = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
	return [...s].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Replace every secret value (and its base64) in text with ***. */
export function redact(text: string, values: string[]): string {
	let t = text;
	for (const v of values) {
		if (v.length < 4) continue;
		for (const form of [v, btoa(v)]) t = t.split(form).join("***");
	}
	return t;
}

export class Platform extends DurableObject<PlatformEnv> {
	#sql = this.ctx.storage.sql;
	#inflight = new Map<string, Promise<void>>();
	#gh: GitHub;

	constructor(ctx: DurableObjectState, env: PlatformEnv) {
		super(ctx, env);
		this.#gh = new GitHub(env);
		const s = this.#sql;
		s.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
		s.exec(`CREATE TABLE IF NOT EXISTS repos (repo TEXT PRIMARY KEY, branch TEXT NOT NULL DEFAULT 'main', autorun INTEGER NOT NULL DEFAULT 0, last_sha TEXT, last_poll INTEGER, poll_error TEXT, polls INTEGER NOT NULL DEFAULT 0, seen TEXT NOT NULL DEFAULT '[]')`);
		s.exec(`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, sha TEXT NOT NULL, trigger TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL,
			started INTEGER, finished INTEGER, golden TEXT, cache_key TEXT, config TEXT, config_source TEXT, jobs TEXT, result TEXT, counts TEXT, wall_ms INTEGER, note TEXT,
			commit_msg TEXT, last_check INTEGER NOT NULL DEFAULT 0, view TEXT, want_shards INTEGER)`);
		s.exec(`CREATE INDEX IF NOT EXISTS runs_repo ON runs (repo, created)`);
		for (const col of ["only_jobs TEXT", "inline_config TEXT"]) { try { s.exec(`ALTER TABLE runs ADD COLUMN ${col}`); } catch { /* exists */ } }
		s.exec(`CREATE TABLE IF NOT EXISTS ci_runs (ci_run TEXT PRIMARY KEY, run TEXT NOT NULL, seq INTEGER NOT NULL, reason TEXT, jobs TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'running', pool TEXT, shards INTEGER)`);
		// After the CREATE: on a fresh store the ALTERs used to run first, fail on the missing table, and leave ci_runs without these columns.
		for (const col of ["busy_ms INTEGER", "hops INTEGER"]) { try { s.exec(`ALTER TABLE ci_runs ADD COLUMN ${col}`); } catch { /* exists */ } }
		s.exec(`CREATE TABLE IF NOT EXISTS actions (repo TEXT NOT NULL, sha TEXT NOT NULL, state TEXT NOT NULL, run TEXT, etag TEXT, checked INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY (repo, sha))`);
		s.exec(`CREATE TABLE IF NOT EXISTS goldens (name TEXT PRIMARY KEY, repo TEXT NOT NULL, cache_key TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, finished INTEGER,
			step INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, step_started INTEGER, log TEXT NOT NULL DEFAULT '[]', manifest TEXT, promoted INTEGER, retired INTEGER, error TEXT, sha TEXT, vm TEXT, config TEXT, run TEXT)`);
		for (const col of ["layers TEXT", "li INTEGER NOT NULL DEFAULT 0"]) { try { s.exec(`ALTER TABLE goldens ADD COLUMN ${col}`); } catch { /* exists */ } }
		// Repo layers built (layers.ts): the next commit's repo layer is built on the newest one with the same deps layer.
		s.exec(`CREATE TABLE IF NOT EXISTS layer_chain (id TEXT PRIMARY KEY, repo TEXT NOT NULL, deps TEXT NOT NULL, chain INTEGER NOT NULL, sha TEXT NOT NULL, created INTEGER NOT NULL)`);
		s.exec(`CREATE TABLE IF NOT EXISTS blobs (id INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL, ci_run TEXT NOT NULL, job INTEGER NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, key TEXT NOT NULL, bytes INTEGER NOT NULL, at INTEGER NOT NULL)`);
		s.exec(`CREATE INDEX IF NOT EXISTS blobs_ci ON blobs (ci_run, job)`);
		s.exec(`CREATE TABLE IF NOT EXISTS secrets (repo TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo, name))`);
		s.exec(`CREATE TABLE IF NOT EXISTS pools (pool TEXT PRIMARY KEY, repo TEXT NOT NULL, kind TEXT NOT NULL, vm_prefix TEXT NOT NULL, shards INTEGER NOT NULL, golden TEXT, created INTEGER NOT NULL, last_used INTEGER NOT NULL, vms TEXT)`);
		s.exec(`CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, msg TEXT NOT NULL)`);
	}

	// ------------------------------------------------------------------ small helpers
	#get(k: string): string | undefined { return this.#sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]?.v as string | undefined; }
	#set(k: string, v: string | number): void { this.#sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, String(v)); }
	#event(kind: string, msg: string): void {
		this.#sql.exec("INSERT INTO events (at, kind, msg) VALUES (?, ?, ?)", now(), kind, msg.slice(0, 500));
		this.#sql.exec("DELETE FROM events WHERE id < (SELECT max(id) - 500 FROM events)");
	}
	#ci(name: string): CIStub { const ns = (this.ctx as unknown as { exports: { CI: NS } }).exports.CI; return ns.get(ns.idFromName(name)) as unknown as CIStub; }
	/** The VM namespace: unkernel's, bound as VM (unkernel-ci), or this Worker's own export (dev-local: one Worker). */
	#vmNs(): NS { const ns = ((this.ctx as unknown as { exports?: { VM?: NS } }).exports?.VM ?? this.env.VM) as NS | undefined; if (!ns) throw new Error("no VM binding"); return ns; }
	#vm(vm: string): VMStub { const ns = this.#vmNs(); return ns.get(ns.idFromName(`run-${vm}`)) as unknown as VMStub; }
	#prefix(): string { return this.env.VM_PREFIX ?? "ci"; }
	#pool(repo: string): string { return ((this.env.POOL_PREFIX ?? "pl") + repo.split("/")[1]!.replace(/[^a-z0-9]/g, "")).slice(0, 16); }
	#maxConcurrent(): number { return Math.max(1, Number(this.env.MAX_CONCURRENT_RUNS) || 2); }
	#maxShards(): number { return Math.max(1, Math.min(Number(this.env.MAX_SHARDS) || 32, 64)); }
	#track(key: string, p: Promise<void>): void {
		const q = p.catch((e) => { this.#event("error", `${key}: ${(e as Error).stack ?? e}`); }).finally(() => { this.#inflight.delete(key); void this.#kick(); });
		this.#inflight.set(key, q);
		this.ctx.waitUntil(q);
	}
	async #kick(ms = 300): Promise<void> {
		const at = await this.ctx.storage.getAlarm();
		if (at === null || at > now() + ms + 200) await this.ctx.storage.setAlarm(now() + ms);
	}
	#secretValues(repo: string): string[] { return this.#sql.exec("SELECT value FROM secrets WHERE repo = ?", repo).toArray().map((r) => r.value as string); }

	// ------------------------------------------------------------------ repos and triggers
	#ensureRepos(): void {
		let watch = DEFAULT_WATCH as Array<{ repo: string; branch?: string; autorun?: boolean }>;
		try { if (this.env.WATCH) watch = JSON.parse(this.env.WATCH); } catch { /* keep default */ }
		for (const w of watch) this.#sql.exec("INSERT OR IGNORE INTO repos (repo, branch, autorun) VALUES (?, ?, ?)", w.repo, w.branch ?? "main", w.autorun ? 1 : 0);
	}

	/** autorun on/off, the branch, and `forget` (the next poll treats the head as new: it runs it if autorun is on). */
	async setRepo(repo: string, patch: { autorun?: boolean; branch?: string; forget?: boolean }): Promise<Record<string, unknown>> {
		this.#ensureRepos();
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "repo: owner/name" };
		this.#sql.exec("INSERT OR IGNORE INTO repos (repo) VALUES (?)", repo);
		if (patch.autorun !== undefined) this.#sql.exec("UPDATE repos SET autorun = ? WHERE repo = ?", patch.autorun ? 1 : 0, repo);
		if (patch.branch) this.#sql.exec("UPDATE repos SET branch = ? WHERE repo = ?", patch.branch, repo);
		if (patch.forget) this.#sql.exec("UPDATE repos SET last_sha = NULL WHERE repo = ?", repo);
		return this.#sql.exec("SELECT * FROM repos WHERE repo = ?", repo).one() as Record<string, unknown>;
	}

	/** The cron: poll every watched branch, enqueue new heads of autorun repos, refresh Actions, advance runs. */
	async cron(cronTime?: number): Promise<Record<string, unknown>> {
		this.#ensureRepos();
		this.#set("last_cron", now());
		const polled: Record<string, unknown> = {};
		for (const r of this.#sql.exec("SELECT repo, branch, autorun, last_sha, seen FROM repos").toArray()) {
			const repo = r.repo as string;
			try {
				const sha = await this.#gh.head(repo, r.branch as string);
				const seen = JSON.parse(r.seen as string) as string[];
				const fresh = sha !== r.last_sha;
				this.#sql.exec("UPDATE repos SET last_sha = ?, last_poll = ?, poll_error = NULL, polls = polls + 1, seen = ? WHERE repo = ?", sha, now(),
					JSON.stringify(fresh ? [sha, ...seen.filter((x) => x !== sha)].slice(0, 50) : seen), repo);
				let queued: string | null = null;
				if (fresh && r.autorun) {
					// One cron run per sha (manual runs, often subsets or trial configs, do not count).
					const exists = this.#sql.exec("SELECT id FROM runs WHERE repo = ? AND sha = ? AND trigger = 'cron' LIMIT 1", repo, sha).toArray()[0];
					if (!exists) queued = (await this.enqueue(repo, sha, "cron")).id as string;
				}
				if (fresh) this.#event("poll", `${repo} ${r.branch} -> ${sha.slice(0, 12)}${queued ? ` (queued ${queued})` : r.autorun ? "" : " (watch only)"}`);
				polled[repo] = { sha, fresh, queued };
			} catch (e) {
				const msg = String((e as Error).message ?? e).slice(0, 300);
				this.#sql.exec("UPDATE repos SET last_poll = ?, poll_error = ? WHERE repo = ?", now(), msg, repo);
				polled[repo] = { error: msg };
			}
		}
		this.#set("last_cron_result", JSON.stringify({ at: now(), scheduled: cronTime ?? null, polled }));
		await this.#kick(100);
		return polled;
	}

	/** A run of repo@sha (manual, cron or API). The sha may be a branch name: it is resolved now. */
	async enqueue(repo: string, sha: string, trigger: string, opts: { shards?: number; only?: string[]; config?: unknown } = {}): Promise<Record<string, unknown>> {
		this.#ensureRepos();
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "repo: owner/name" };
		if (!/^[0-9a-f]{40}$/.test(sha)) {
			try { sha = await this.#gh.head(repo, sha || "main"); } catch (e) { return { error: `cannot resolve ${sha}: ${(e as Error).message}` }; }
		}
		if (opts.config !== undefined) {
			const errors = validate(opts.config);
			if (errors.length) return { error: `config: ${errors.join("; ")}` };
		}
		const id = rid("p");
		this.#sql.exec("INSERT INTO runs (id, repo, sha, trigger, state, created, want_shards, only_jobs, inline_config) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)", id, repo, sha, trigger, now(), opts.shards ?? null,
			opts.only?.length ? JSON.stringify(opts.only) : null, opts.config !== undefined ? JSON.stringify(opts.config) : null);
		this.#sql.exec("INSERT OR IGNORE INTO actions (repo, sha, state) VALUES (?, ?, 'unknown')", repo, sha);
		this.#event("run", `${id} queued: ${repo}@${sha.slice(0, 12)} (${trigger})`);
		await this.#kick(100);
		return { id, repo, sha, state: "queued" };
	}

	async cancelRun(id: string): Promise<Record<string, unknown>> {
		const r = this.#sql.exec("SELECT state FROM runs WHERE id = ?", id).toArray()[0];
		if (!r) return { error: "no such run" };
		for (const c of this.#sql.exec("SELECT ci_run FROM ci_runs WHERE run = ? AND state = 'running'", id).toArray()) await this.#ci(c.ci_run as string).cancel();
		if (r.state !== "running") this.#sql.exec("UPDATE runs SET state = 'cancelled', finished = ? WHERE id = ?", now(), id);
		else this.#sql.exec("UPDATE runs SET note = 'cancel requested' WHERE id = ?", id);
		await this.#kick(100);
		return { cancelled: id };
	}

	// ------------------------------------------------------------------ the tick
	async alarm(): Promise<void> {
		try { await this.#tick(); } catch (e) { this.#event("error", `tick: ${(e as Error).stack ?? e}`); }
		const active = this.#sql.exec("SELECT count(*) AS c FROM runs WHERE state IN ('queued', 'building', 'ready', 'running')").one().c as number;
		const building = this.#sql.exec("SELECT count(*) AS c FROM goldens WHERE state IN ('building', 'exporting')").one().c as number;
		const pendingActions = this.#sql.exec("SELECT count(*) AS c FROM actions WHERE state NOT IN ('completed', 'gone')").one().c as number;
		if (active || building || this.#inflight.size) await this.ctx.storage.setAlarm(now() + TICK_MS);
		else if (pendingActions) await this.ctx.storage.setAlarm(now() + ACTIONS_EVERY_MS);
	}

	async #tick(): Promise<void> {
		this.#set("last_tick", now());
		for (const g of this.#sql.exec("SELECT name FROM goldens WHERE state IN ('building', 'exporting')").toArray()) await this.#advanceGolden(g.name as string);
		for (const r of this.#sql.exec("SELECT id FROM runs WHERE state IN ('queued', 'building', 'ready', 'running') ORDER BY created").toArray()) {
			const id = r.id as string;
			if (this.#inflight.has(`run:${id}`)) continue;
			try { await this.#advance(id); }
			catch (e) {
				const msg = String((e as Error).message ?? e).slice(0, 500);
				this.#sql.exec("UPDATE runs SET state = 'error', note = ?, finished = ? WHERE id = ?", msg, now(), id);
				this.#event("error", `${id}: ${msg}`);
			}
		}
		await this.#refreshActions();
	}

	/** The config at repo@sha: the repo's own .unkernel-ci.json, else the built-in one for its name. */
	async #config(repo: string, sha: string, inline?: string | null): Promise<{ config: PipelineConfig; source: string }> {
		if (inline) return { config: JSON.parse(inline) as PipelineConfig, source: "inline (POST /ci/run config)" };
		const own = await this.#gh.raw(repo, sha, ".unkernel-ci.json");
		if (own !== null) {
			const p = parseConfig(own);
			if (!p.config) throw new Error(`.unkernel-ci.json at ${sha.slice(0, 12)}: ${p.errors.join("; ")}`);
			return { config: p.config, source: ".unkernel-ci.json (repo)" };
		}
		const b = builtinFor(repo, this.env.BUILTIN_CONFIGS);
		if (!b) throw new Error(`${repo} has no .unkernel-ci.json and BUILTIN_CONFIGS maps no example config to it`);
		return { config: b.config, source: `example (${b.key})` };
	}

	#repoView(repo: string, sha: string) {
		let files: Promise<string[]> | undefined;
		const cache = new Map<string, Promise<string | null>>();
		return {
			files: () => (files ??= this.#gh.files(repo, sha)),
			read: (p: string) => { let v = cache.get(p); if (!v) { v = this.#gh.raw(repo, sha, p); cache.set(p, v); } return v; },
		};
	}

	/** Resolve config, golden and jobs for a run, without starting anything. Also used by GET /ci/plan. */
	async plan(repo: string, sha: string, inline?: string | null, only?: string[] | null): Promise<{ config: PipelineConfig; source: string; key: string; keyFiles: Record<string, number | null>; jobs: GenJob[] }> {
		const { config, source } = await this.#config(repo, sha, inline);
		const view = this.#repoView(repo, sha);
		const k = await cacheKey(config, view.read);
		let jobs = await generateJobs(config, view);
		// `only`: job names or globs (a subset of the run, e.g. to try a config or reproduce one job).
		if (only?.length) { const res = only.map((o) => globRe(o)); jobs = jobs.filter((j) => res.some((r) => r.test(j.name))); if (!jobs.length) throw new Error(`no job matches ${only.join(", ")}`); }
		return { config, source, key: k.hash, keyFiles: k.files, jobs };
	}

	async #advance(id: string): Promise<void> {
		const run = this.#sql.exec("SELECT * FROM runs WHERE id = ?", id).one() as Record<string, unknown>;
		const repo = run.repo as string, sha = run.sha as string;
		if (run.state === "queued") {
			const p = await this.plan(repo, sha, run.inline_config as string | null, run.only_jobs ? JSON.parse(run.only_jobs as string) as string[] : null);
			let commit = "";
			try { const c = await this.#gh.commit(repo, sha); commit = `${c.message} (${c.author}, ${c.at})`; } catch { /* optional */ }
			const golden = this.env.CI_LAYERS === "1" ? await this.#layeredGoldenFor(repo, p.key, p.config, sha, id) : this.#goldenFor(repo, p.key, p.config, sha, id);
			this.#sql.exec("UPDATE runs SET config = ?, config_source = ?, cache_key = ?, jobs = ?, golden = ?, state = ?, commit_msg = ? WHERE id = ?",
				JSON.stringify(p.config), p.source, p.key, JSON.stringify(p.jobs), golden.name, golden.ready ? "ready" : "building", commit, id);
			this.#event("run", `${id}: ${p.jobs.length} jobs from ${p.source}; golden ${golden.name} (${golden.ready ? "ready" : "building"}), cache key ${p.key}`);
			return;
		}
		if (run.state === "building") {
			const g = this.#sql.exec("SELECT state, error FROM goldens WHERE name = ?", run.golden as string).toArray()[0];
			if (!g) throw new Error(`golden ${run.golden} vanished`);
			if (g.state === "failed") throw new Error(`golden ${run.golden} failed to build: ${g.error}`);
			if (g.state === "candidate" || g.state === "current" || g.state === "retired") this.#sql.exec("UPDATE runs SET state = 'ready' WHERE id = ?", id);
			return;
		}
		if (run.state === "ready") {
			const running = this.#sql.exec("SELECT count(*) AS c FROM runs WHERE state = 'running'").one().c as number;
			if (running >= this.#maxConcurrent()) { this.#sql.exec("UPDATE runs SET note = ? WHERE id = ?", `waiting: ${running} runs running (quota ${this.#maxConcurrent()})`, id); return; }
			const jobs = JSON.parse(run.jobs as string) as GenJob[];
			const r = await this.#startCi(id, jobs, "run");
			if (r.waiting) { this.#sql.exec("UPDATE runs SET note = ? WHERE id = ?", r.waiting, id); return; }
			this.#sql.exec("UPDATE runs SET state = 'running', started = COALESCE(started, ?), note = NULL WHERE id = ?", now(), id);
			return;
		}
		if (run.state === "running") {
			if (now() - (run.last_check as number) < SUMMARY_EVERY_MS) return;
			this.#sql.exec("UPDATE runs SET last_check = ? WHERE id = ?", now(), id);
			const open = this.#sql.exec("SELECT ci_run FROM ci_runs WHERE run = ? AND state = 'running'", id).toArray();
			const config = JSON.parse(run.config as string) as PipelineConfig;
			for (const c of open) {
				const ciRun = c.ci_run as string;
				const s = await this.#ci(ciRun).summary();
				await this.#collectLogs(ciRun);
				// The run's budget (config.budget): total busy time and job-API hops over all its CI runs. Past it, the
				// queued jobs are cancelled; whatever the guests print, a run cannot retry or escalate without end.
				const spent = this.#spent(id, ciRun, s);
				const b = { busyMs: (config.budget?.busyMinutes ?? 360) * 60_000, hops: config.budget?.hops ?? 400 };
				if (s.state === "running" && (spent.busyMs > b.busyMs || spent.hops > b.hops)) {
					await this.#ci(ciRun).cancel();
					this.#sql.exec("UPDATE runs SET note = ? WHERE id = ?", `budget exceeded: busy ${Math.round(spent.busyMs / 60000)} min (max ${b.busyMs / 60000}), hops ${spent.hops} (max ${b.hops}); queued jobs cancelled`, id);
					this.#event("run", `${id}: budget exceeded (busy ${Math.round(spent.busyMs / 60000)} min, hops ${spent.hops}); CI run ${ciRun} cancelled`);
				}
				if (s.state !== "running") { await this.#collectLogs(ciRun); this.#sql.exec("UPDATE ci_runs SET state = ? WHERE ci_run = ?", String(s.state), ciRun); }
			}
			const v = await this.view(id);
			const still = this.#sql.exec("SELECT count(*) AS c FROM ci_runs WHERE run = ? AND state = 'running'", id).one().c as number;
			if (!still) await this.#finish(id, v);
		}
	}

	/** The golden for (repo, key): the current or candidate one, or a build started now. */
	#goldenFor(repo: string, key: string, config: PipelineConfig, sha: string, runId: string): { name: string; ready: boolean } {
		const g = this.#sql.exec("SELECT name, state FROM goldens WHERE repo = ? AND cache_key = ? AND state IN ('current', 'candidate', 'building', 'exporting') ORDER BY state = 'current' DESC, created DESC LIMIT 1", repo, key).toArray()[0];
		if (g) return { name: g.name as string, ready: g.state === "current" || g.state === "candidate" };
		const short = repo.split("/")[1]!.replace(/[^A-Za-z0-9-]/g, "").slice(0, 16);
		const name = `plat-${short}-${key}-${Date.now().toString(36)}`;
		const vm = `${this.#prefix()}-build-${short}-${Date.now().toString(36)}`;
		this.#sql.exec("INSERT INTO goldens (name, repo, cache_key, state, created, sha, vm, config, run) VALUES (?, ?, ?, 'building', ?, ?, ?, ?, ?)", name, repo, key, now(), sha, vm, JSON.stringify(config), runId);
		this.#sql.exec("INSERT OR REPLACE INTO pools (pool, repo, kind, vm_prefix, shards, golden, created, last_used, vms) VALUES (?, ?, 'builder', ?, 1, ?, ?, ?, ?)", vm, repo, this.#prefix(), name, now(), now(), JSON.stringify([vm]));
		this.#event("golden", `${name}: building on ${vm} for ${repo}@${sha.slice(0, 12)} (lockfile key ${key})`);
		return { name, ready: false };
	}

	/**
	 * CI_LAYERS=1: the golden is the repo layer at `sha` (alias L-<id>; layers.ts). Its chain: toolchain -> deps (keyed by
	 * the lockfile cache key) -> repo. The repo layer is built on the newest repo layer of this repo with the same deps
	 * layer (a fetch of the delta), unless that chain is LAYER_FLATTEN long: then on the deps layer (a fresh chain).
	 * A layer whose manifest is already in R2 is not rebuilt (#advanceLayered checks before building it).
	 */
	async #layeredGoldenFor(repo: string, key: string, config: PipelineConfig, sha: string, runId: string): Promise<{ name: string; ready: boolean }> {
		const workdir = config.workdir ?? `/data/w/${repo.split("/")[1]}`;
		const specs = layerSpecs(config, `https://github.com/${repo}`, sha, workdir, key);
		const plan: LayerPlan[] = [];
		let parent: string | null = null;
		for (const sp of specs) { const id = await layerId(parent, sp.step, sp.inputs); plan.push({ id, parent, base: parent, step: sp.step, inputs: sp.inputs, chain: 0, state: "todo" }); parent = id; }
		const deps = plan[1]!, top = plan[2]!;
		const name = layerGolden(top.id);
		const g = this.#sql.exec("SELECT name, state FROM goldens WHERE name = ? AND state IN ('current', 'candidate', 'building', 'exporting', 'retired')", name).toArray()[0];
		if (g) return { name, ready: g.state !== "building" && g.state !== "exporting" };
		const prev = this.#sql.exec("SELECT id, chain FROM layer_chain WHERE repo = ? AND deps = ? ORDER BY created DESC LIMIT 1", repo, deps.id).toArray()[0];
		if (prev && (prev.chain as number) < LAYER_FLATTEN && prev.id !== top.id) { top.base = prev.id as string; top.chain = (prev.chain as number) + 1; } else top.chain = 1;
		const short = repo.split("/")[1]!.replace(/[^A-Za-z0-9-]/g, "").slice(0, 16);
		const vm = `${this.#prefix()}-build-${short}-${Date.now().toString(36)}`;
		this.#sql.exec("DELETE FROM goldens WHERE name = ?", name);
		this.#sql.exec("INSERT INTO goldens (name, repo, cache_key, state, created, sha, vm, config, run, layers, li) VALUES (?, ?, ?, 'building', ?, ?, ?, ?, ?, ?, 0)", name, repo, key, now(), sha, vm, JSON.stringify(config), runId, JSON.stringify(plan));
		this.#event("golden", `${name}: layers for ${repo}@${sha.slice(0, 12)}: ${plan.map((l) => `${l.step} ${l.id.slice(0, 12)}${l.base && l.base !== l.parent ? ` on ${l.base.slice(0, 12)} (chain ${l.chain})` : ""}`).join(" -> ")}`);
		return { name, ready: false };
	}

	async #startCi(id: string, jobs: GenJob[], reason: string): Promise<{ ciRun?: string; waiting?: string }> {
		const run = this.#sql.exec("SELECT * FROM runs WHERE id = ?", id).one() as Record<string, unknown>;
		const config = JSON.parse(run.config as string) as PipelineConfig;
		const repo = run.repo as string, pool = this.#pool(repo);
		const ciRun = rid("r");
		const holder = await this.#ci(`pool-${pool}`).lock(ciRun);
		if (holder) return { waiting: `waiting for pool ${pool} (held by ${holder})` };
		try {
			const workdir = config.workdir ?? `/data/w/${repo.split("/")[1]}`;
			const ctx = { sha: run.sha as string, workdir, filter: config.cache.filter, setup: config.setup ?? [], artifacts: config.artifacts };
			const specJobs = jobs.map((j) => ({ name: j.name, cmd: composeCmd(j, ctx), memoryMiB: j.memoryMiB, ...(j.mode ? { mode: j.mode } : {}), ...(j.timeoutSec ? { timeoutSec: j.timeoutSec } : {}), ...(j.maxHops ? { maxHops: j.maxHops } : {}) }));
			// Only this Worker holds secrets: they go to the CI object as an RPC argument and from there to /run/ jobs as env.
			const names = config.secrets ?? [];
			const secrets = Object.fromEntries(this.#sql.exec("SELECT name, value FROM secrets WHERE repo = ?", repo).toArray().filter((r) => names.includes(r.name as string)).map((r) => [r.name as string, r.value as string]));
			const want = (run.want_shards as number | null) ?? config.shards ?? 8;
			const shards = Math.max(1, Math.min(want, this.#maxShards(), jobs.length));
			const spec = { repo: `https://github.com/${repo}`, sha: run.sha, golden: run.golden, shards, jobs: specJobs, pool, workdir, regions: config.regions ?? DEFAULT_REGIONS, setup: "", readonlyData: false, escalate: true, vmPrefix: this.#prefix(), fullLogs: true, ...(config.disk ? { disk: config.disk } : {}) };
			const bad = checkSpec(spec as unknown as RunSpec);
			if (bad) throw new Error(`run spec refused: ${bad}`);
			const seq = this.#sql.exec("SELECT count(*) AS c FROM ci_runs WHERE run = ?", id).one().c as number;
			this.#sql.exec("INSERT INTO ci_runs (ci_run, run, seq, reason, jobs, created, pool, shards) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ciRun, id, seq + 1, reason, JSON.stringify(jobs.map((j) => j.name)), now(), pool, shards);
			const r = await this.#ci(ciRun).start(ciRun, spec, secrets);
			if (r.error) throw new Error(String(r.error));
			const vms = Array.from({ length: shards }, (_, k) => `${this.#prefix()}-${pool}-${k}`);
			const prev = this.#sql.exec("SELECT shards FROM pools WHERE pool = ?", pool).toArray()[0];
			const all = Math.max(shards, (prev?.shards as number | undefined) ?? 0);
			this.#sql.exec("INSERT OR REPLACE INTO pools (pool, repo, kind, vm_prefix, shards, golden, created, last_used, vms) VALUES (?, ?, 'pool', ?, ?, ?, COALESCE((SELECT created FROM pools WHERE pool = ?), ?), ?, ?)",
				pool, repo, this.#prefix(), all, run.golden as string, pool, now(), now(), JSON.stringify(Array.from({ length: all }, (_, k) => `${this.#prefix()}-${pool}-${k}`)));
			this.#event("run", `${id}: CI run ${ciRun} (${reason}) started, ${jobs.length} jobs on ${shards} shards (${vms[0]}..)`);
			return { ciRun };
		} catch (e) {
			await this.#ci(`pool-${pool}`).unlock(ciRun);
			this.#sql.exec("DELETE FROM ci_runs WHERE ci_run = ?", ciRun);
			throw e;
		}
	}

	async #finish(id: string, v: Record<string, unknown>): Promise<void> {
		const jobs = v.jobs as JobView[];
		const counts: Record<string, number> = {};
		for (const j of jobs) counts[j.state] = (counts[j.state] ?? 0) + 1;
		const cancelled = (this.#sql.exec("SELECT note FROM runs WHERE id = ?", id).one().note as string | null) === "cancel requested" || jobs.some((j) => j.state === "cancelled");
		const result = cancelled ? "cancelled" : jobs.every((j) => j.state === "pass") ? "pass" : jobs.some((j) => j.state === "fail" || j.state === "limit") ? "fail" : "infra";
		const run = this.#sql.exec("SELECT started, golden, repo FROM runs WHERE id = ?", id).one();
		const firstStart = this.#sql.exec("SELECT min(created) AS t FROM ci_runs WHERE run = ? AND seq = 1", id).one().t as number | null;
		// The run's wall time is its first attempt's (reruns are shown per attempt, not added to the comparison).
		const wall = (v.ciRuns as Array<{ wallMs?: number | null }>)[0]?.wallMs ?? (v.testWallMs as number | null) ?? (firstStart ? now() - firstStart : null);
		this.#sql.exec("UPDATE runs SET state = ?, result = ?, counts = ?, finished = ?, wall_ms = ?, view = ? WHERE id = ?", cancelled ? "cancelled" : "done", result, JSON.stringify(counts), now(), wall, JSON.stringify(v), id);
		this.#event("run", `${id}: ${result} ${JSON.stringify(counts)} wall ${wall ? Math.round(wall / 1000) : "?"} s`);
		// The golden this run used becomes current when the run passes (the old current one is kept, retired, until GC).
		const g = this.#sql.exec("SELECT name, state FROM goldens WHERE name = ?", run.golden as string).toArray()[0];
		if (g && g.state === "candidate" && result === "pass") {
			this.#sql.exec("UPDATE goldens SET state = 'retired', retired = ? WHERE repo = ? AND state = 'current'", now(), run.repo as string);
			this.#sql.exec("UPDATE goldens SET state = 'current', promoted = ? WHERE name = ?", now(), g.name as string);
			this.#event("golden", `${g.name} promoted to current for ${run.repo} (run ${id} passed)`);
		}
	}

	// ------------------------------------------------------------------ reruns
	/** Rerun some jobs of a finished run as a new attempt of it: `jobs` by name, or `failed` (every job not passing). */
	async rerun(id: string, opts: { jobs?: string[]; failed?: boolean }): Promise<Record<string, unknown>> {
		const run = this.#sql.exec("SELECT * FROM runs WHERE id = ?", id).toArray()[0] as Record<string, unknown> | undefined;
		if (!run) return { error: "no such run" };
		if (run.state === "running" || run.state === "queued" || run.state === "building" || run.state === "ready") return { error: `run is ${run.state}` };
		if (!run.jobs) return { error: "run has no jobs (it never started)" };
		const all = JSON.parse(run.jobs as string) as GenJob[];
		let names: string[];
		if (opts.failed) {
			const v = (run.view ? JSON.parse(run.view as string) : await this.view(id)) as { jobs: JobView[] };
			names = v.jobs.filter((j) => j.state !== "pass").map((j) => j.name);
		} else names = opts.jobs ?? [];
		const pick = all.filter((j) => names.includes(j.name));
		if (!pick.length) return { error: "nothing to rerun" };
		const running = this.#sql.exec("SELECT count(*) AS c FROM runs WHERE state = 'running'").one().c as number;
		if (running >= this.#maxConcurrent()) return { error: `quota: ${running} runs running (max ${this.#maxConcurrent()})` };
		const r = await this.#startCi(id, pick, opts.failed ? "rerun failed" : `rerun ${pick.map((j) => j.name).join(", ").slice(0, 100)}`);
		if (r.waiting) return { error: r.waiting };
		this.#sql.exec("UPDATE runs SET state = 'running', result = NULL, finished = NULL, note = NULL, last_check = 0 WHERE id = ?", id);
		await this.#kick(100);
		return { id, ciRun: r.ciRun, jobs: pick.map((j) => j.name) };
	}

	// ------------------------------------------------------------------ the merged view of a run
	/** Every job of the run, merged over its CI runs (the latest attempt of each job decides its state). */
	async view(id: string): Promise<Record<string, unknown>> {
		const run = this.#sql.exec("SELECT * FROM runs WHERE id = ?", id).toArray()[0] as Record<string, unknown> | undefined;
		if (!run) return { error: "no such run" };
		const cis = this.#sql.exec("SELECT * FROM ci_runs WHERE run = ? ORDER BY seq", id).toArray();
		const secrets = this.#secretValues(run.repo as string);
		const byName = new Map<string, JobView>();
		const order = (JSON.parse((run.jobs as string | null) ?? "[]") as GenJob[]).map((j) => j.name);
		const ciViews: Array<Record<string, unknown>> = [];
		let firstStart: number | null = null, lastFinish: number | null = null, busyMs = 0;
		for (const c of cis) {
			const s = await this.#ci(c.ci_run as string).summary();
			if (s.error) { ciViews.push({ ciRun: c.ci_run, error: s.error }); continue; }
			const st = s.startedAt ? Date.parse(String(s.startedAt)) : null, fin = s.finishedAt ? Date.parse(String(s.finishedAt)) : null;
			if (st && (firstStart === null || st < firstStart)) firstStart = st;
			if (fin && (lastFinish === null || fin > lastFinish)) lastFinish = fin;
			busyMs += Number(s.busyMs ?? 0);
			ciViews.push({ ciRun: c.ci_run, seq: c.seq, reason: c.reason, state: s.state, counts: s.counts, wallMs: s.wallMs, busyMs: s.busyMs, shards: (s.shards as unknown[]).length, seedMs: s.seedMs, startedAt: s.startedAt, finishedAt: s.finishedAt });
			const blobs = this.#sql.exec("SELECT job, kind, n, key, bytes, at FROM blobs WHERE ci_run = ? ORDER BY job, kind, n", c.ci_run as string).toArray();
			for (const j of s.jobs as Array<Record<string, unknown>>) {
				const name = j.name as string, idx = j.idx as number;
				const mine = blobs.filter((b) => b.job === idx).map((b) => ({ key: b.key as string, bytes: b.bytes as number, at: b.at as number, n: b.n as number, kind: b.kind as string }));
				const prev = byName.get(name);
				const tries = [...(prev?.tries ?? []), { ciRun: c.ci_run as string, idx, state: j.state as string, attempts: j.attempts as number, wallMs: (j.wall_ms as number | null) ?? null }];
				byName.set(name, {
					name, state: j.state as string, attempts: (prev?.attempts ?? 0) + (j.attempts as number), wallMs: (j.wall_ms as number | null) ?? null, busyMs: (prev?.busyMs ?? 0) + (j.busy_ms as number),
					mem: j.mem as number, mode: j.mode as string, rc: (j.rc as number | null) ?? null, note: redact(String(j.note ?? ""), secrets), tail: redact(String(j.tail ?? ""), secrets),
					ciRun: c.ci_run as string, idx, shard: (j.shard as number | null) ?? null, history: [...(prev?.history ?? []), ...(j.history as unknown[]).map((h) => ({ ...(h as object), ciRun: c.ci_run }))], tries,
					logs: [...(prev?.logs ?? []), ...mine.filter((b) => b.kind === "log")], artifacts: [...(prev?.artifacts ?? []), ...mine.filter((b) => b.kind === "artifact")],
				});
			}
		}
		const jobs = [...byName.values()].sort((a, b) => (order.indexOf(a.name) - order.indexOf(b.name)));
		// Number each job's logs and artifacts across its attempts (1, 2, ...), oldest first.
		for (const j of jobs) { j.logs.forEach((l, i) => { l.n = i + 1; }); j.artifacts.forEach((l, i) => { l.n = i + 1; }); }
		const counts: Record<string, number> = {};
		for (const j of jobs) counts[j.state] = (counts[j.state] ?? 0) + 1;
		const actions = this.#actionsRow(run.repo as string, run.sha as string);
		return {
			id, repo: run.repo, sha: run.sha, trigger: run.trigger, state: run.state, result: run.result, note: run.note, commit: run.commit_msg, partial: !!(run.only_jobs || run.inline_config),
			created: run.created, started: run.started, finished: run.finished, golden: run.golden, cacheKey: run.cache_key, configSource: run.config_source,
			counts, testWallMs: firstStart ? (lastFinish ?? now()) - firstStart : null, busyMs, ciRuns: ciViews, actions, jobs,
		};
	}

	/** A run's summary without asking the CI objects (for lists). */
	#row(r: Record<string, unknown>): Record<string, unknown> {
		const cis = this.#sql.exec("SELECT ci_run, seq, reason, state FROM ci_runs WHERE run = ? ORDER BY seq", r.id as string).toArray();
		const total = r.jobs ? (JSON.parse(r.jobs as string) as unknown[]).length : null;
		return {
			id: r.id, repo: r.repo, sha: r.sha, trigger: r.trigger, state: r.state, result: r.result, note: r.note, commit: r.commit_msg, created: r.created, started: r.started, finished: r.finished, partial: !!(r.only_jobs || r.inline_config),
			wallMs: r.wall_ms ?? (r.started ? now() - (r.started as number) : null), counts: r.counts ? JSON.parse(r.counts as string) : null, jobs: total, golden: r.golden, cacheKey: r.cache_key,
			configSource: r.config_source, attempts: cis.length, ciRuns: cis.map((c) => c.ci_run), actions: this.#actionsRow(r.repo as string, r.sha as string),
		};
	}

	async listRuns(repo?: string, limit = 50): Promise<Record<string, unknown>[]> {
		const rows = repo ? this.#sql.exec("SELECT * FROM runs WHERE repo = ? ORDER BY created DESC LIMIT ?", repo, limit).toArray() : this.#sql.exec("SELECT * FROM runs ORDER BY created DESC LIMIT ?", limit).toArray();
		return rows.map((r) => this.#row(r as Record<string, unknown>));
	}

	async repos(): Promise<Record<string, unknown>[]> {
		this.#ensureRepos();
		return this.#sql.exec("SELECT * FROM repos ORDER BY repo").toArray().map((r) => ({
			...r, seen: JSON.parse(r.seen as string),
			goldens: this.#sql.exec("SELECT name, state, cache_key, created, promoted, step, error FROM goldens WHERE repo = ? ORDER BY created DESC LIMIT 5", r.repo as string).toArray(),
			pool: this.#pool(r.repo as string),
		}));
	}

	// ------------------------------------------------------------------ the shadow comparison
	#actionsRow(repo: string, sha: string): Record<string, unknown> | null {
		const a = this.#sql.exec("SELECT state, run, checked, error FROM actions WHERE repo = ? AND sha = ?", repo, sha).toArray()[0];
		if (!a) return null;
		return { state: a.state, checked: a.checked, error: a.error, ...(a.run ? { run: JSON.parse(a.run as string) as ActionsRun } : {}) };
	}

	async #refreshActions(): Promise<void> {
		if (this.#gh.rate.remaining !== null && this.#gh.rate.remaining < 5 && (this.#gh.rate.reset ?? 0) * 1000 > now()) return;
		const due = this.#sql.exec("SELECT a.repo, a.sha, a.state, a.etag, a.checked, (SELECT min(created) FROM runs r WHERE r.repo = a.repo AND r.sha = a.sha) AS first FROM actions a WHERE a.state NOT IN ('completed', 'gone') AND a.checked < ? ORDER BY a.checked LIMIT 3", now() - ACTIONS_EVERY_MS).toArray();
		for (const a of due) {
			const repo = a.repo as string, sha = a.sha as string;
			let wf: string | undefined, job: string | undefined;
			try { const b = builtinFor(repo, this.env.BUILTIN_CONFIGS)?.config; wf = b?.actions?.workflow; job = b?.actions?.job; } catch { /* none */ }
			const cfgRow = this.#sql.exec("SELECT config FROM runs WHERE repo = ? AND sha = ? AND config IS NOT NULL ORDER BY created DESC LIMIT 1", repo, sha).toArray()[0];
			if (cfgRow) { const c = JSON.parse(cfgRow.config as string) as PipelineConfig; wf = c.actions?.workflow ?? wf; job = c.actions?.job ?? job; }
			try {
				const r = await this.#gh.actions(repo, sha, wf, job, a.etag as string | null);
				if (r.notModified) { this.#sql.exec("UPDATE actions SET checked = ? WHERE repo = ? AND sha = ?", now(), repo, sha); continue; }
				const state = r.run ? (r.run.status === "completed" ? "completed" : "pending") : ((now() - ((a.first as number | null) ?? now())) > 7 * 86400_000 ? "gone" : "none");
				this.#sql.exec("UPDATE actions SET state = ?, run = ?, etag = ?, checked = ?, error = NULL WHERE repo = ? AND sha = ?", state, r.run ? JSON.stringify(r.run) : null, r.etag, now(), repo, sha);
			} catch (e) {
				this.#sql.exec("UPDATE actions SET checked = ?, error = ? WHERE repo = ? AND sha = ?", now(), String((e as Error).message ?? e).slice(0, 300), repo, sha);
			}
		}
	}

	/** Our verdict against Actions', per finished run (the agreement table). */
	async agreement(repo?: string): Promise<Record<string, unknown>> {
		const rows = (await this.listRuns(repo, 200)).filter((r) => r.state === "done" || r.state === "cancelled");
		const table = rows.map((r) => {
			const a = (r.actions as { run?: ActionsRun } | null)?.run;
			const theirs = a?.job?.conclusion ?? a?.conclusion ?? null;
			const theirsMs = a?.job?.durationMs ?? a?.durationMs ?? null;
			const ours = r.result as string;
			const verdict = (x: string | null) => x === "pass" || x === "success" ? "pass" : x === "fail" || x === "failure" ? "fail" : null;
			// A subset or trial-config run is not the suite Actions ran: shown, never counted.
			const agree = !r.partial && verdict(ours) && verdict(theirs) ? verdict(ours) === verdict(theirs) : null;
			return { id: r.id, repo: r.repo, sha: r.sha, partial: r.partial, ours, oursMs: r.wallMs, actions: theirs, actionsMs: theirsMs, actionsWorkflowMs: a?.durationMs ?? null, actionsJob: a?.job?.name ?? null, actionsUrl: a?.url ?? null, agree, ratio: r.wallMs && theirsMs ? Math.round(((r.wallMs as number) / theirsMs) * 10) / 10 : null };
		});
		const decided = table.filter((t) => t.agree !== null);
		return { runs: table.length, compared: decided.length, agree: decided.filter((t) => t.agree).length, disagree: decided.filter((t) => t.agree === false).length, table };
	}

	// ------------------------------------------------------------------ golden builds
	async #advanceGolden(name: string): Promise<void> {
		const key = `golden:${name}`;
		if (this.#inflight.has(key)) return;
		const g = this.#sql.exec("SELECT * FROM goldens WHERE name = ?", name).one() as Record<string, unknown>;
		if (g.layers) return this.#advanceLayered(name, g);
		const config = JSON.parse(g.config as string) as PipelineConfig;
		const repo = g.repo as string, workdir = config.workdir ?? `/data/w/${repo.split("/")[1]}`;
		const steps = buildSteps(config, `https://github.com/${repo}`, g.sha as string, workdir);
		const step = g.step as number;
		// A step this instance lost (the object restarted while it ran) is retried once its time is up.
		if (g.step_started && now() - (g.step_started as number) < ((steps[step]?.timeoutSec ?? 600) + 120) * 1000) return;
		const log = (entry: Record<string, unknown>) => {
			const l = JSON.parse((this.#sql.exec("SELECT log FROM goldens WHERE name = ?", name).one().log as string)) as unknown[];
			l.push({ at: new Date().toISOString(), ...entry });
			this.#sql.exec("UPDATE goldens SET log = ? WHERE name = ?", JSON.stringify(l.slice(-80)), name);
		};
		if (g.state === "building" && step >= steps.length) { this.#sql.exec("UPDATE goldens SET state = 'exporting' WHERE name = ?", name); }
		const st = this.#sql.exec("SELECT state FROM goldens WHERE name = ?", name).one().state as string;
		const started = now();
		this.#sql.exec("UPDATE goldens SET step_started = ? WHERE name = ?", started, name);
		if (st === "exporting") {
			this.#track(key, (async () => {
				let r: Record<string, unknown> = {};
				for (let attempt = 0; attempt < 4; attempt++) {
					try { r = await this.#vm(g.vm as string).diskExport(name); } catch (e) { r = { failed: String((e as Error).message ?? e) }; }
					if (!String(r.failed ?? "").includes("memory limit")) break;
				}
				if (r.failed) {
					const tries = (g.tries as number) + 1;
					log({ step: "export", ok: false, error: String(r.failed).slice(0, 300), tries });
					this.#sql.exec("UPDATE goldens SET tries = ?, step_started = NULL WHERE name = ?", tries, name);
					if (tries >= BUILD_TRIES) this.#sql.exec("UPDATE goldens SET state = 'failed', error = ?, finished = ? WHERE name = ?", `export: ${r.failed}`, now(), name);
					return;
				}
				log({ step: "export", ok: true, ms: now() - started, rows: r.rows, bytes: r.bytes, packed: r.packed, chunks: r.chunks });
				this.#sql.exec("UPDATE goldens SET state = 'candidate', manifest = ?, finished = ?, step_started = NULL, tries = 0 WHERE name = ?", JSON.stringify(r), now(), name);
				this.#event("golden", `${name}: exported (${r.rows} blocks, ${Math.round(Number(r.packed) / 1048576)} MiB packed); candidate`);
			})());
			return;
		}
		const s = steps[step]!;
		this.#track(key, (async () => {
			let r: Record<string, unknown> = {};
			const t0 = now();
			for (let attempt = 0, replays = 0; attempt < 4; attempt++) {
				const t = now();
				// A fresh stub each attempt: a stub whose object was reset keeps failing.
				try {
					r = await this.#vm(g.vm as string).selftest([s.cmd], s.memoryMiB, s.timeoutSec, 0);
					// The VM's object was reset under the step (index.ts STORAGE_RESET): replay it, the disk is rolled back first.
					if (r.storageReset && replays < 3) { replays++; attempt--; continue; }
					// Another kernel in its isolate holds the memory (isolate.ts): wait for it, up to 3 minutes.
					if (r.isolateBusy && now() - t0 < 180_000) { await new Promise((res) => setTimeout(res, 3000)); attempt--; continue; }
					break;
				}
				catch (e) {
					const msg = String((e as Error).message ?? e);
					r = { failed: msg };
					// A used isolate is recycled with a memory reset before anything runs (index.ts): just retry.
					if (!((msg.includes("memory limit") && now() - t < 5000) || msg.includes("recycle stale run"))) break;
				}
			}
			const res = (r.results as Array<Record<string, unknown>> | undefined)?.[0];
			const out = String(res?.out ?? "");
			const disk = (r.disk ?? {}) as Record<string, unknown>;
			const ok = !r.failed && !r.error && res?.state === "done" && out.includes(s.expect) && r.synced !== false && !disk.saveErrors;
			const tries = (g.tries as number) + 1;
			log({ step: s.name, ok, tries, ms: now() - started, rc: res?.code ?? null, failed: r.failed ?? r.error ?? null, out: out.slice(-600), synced: r.synced ?? null });
			if (ok) this.#sql.exec("UPDATE goldens SET step = step + 1, tries = 0, step_started = NULL WHERE name = ?", name);
			else if (tries >= BUILD_TRIES) {
				this.#sql.exec("UPDATE goldens SET state = 'failed', error = ?, finished = ?, step_started = NULL WHERE name = ?", `${s.name}: ${String(r.failed ?? r.error ?? out.slice(-300))}`.slice(0, 500), now(), name);
				this.#event("golden", `${name}: FAILED at ${s.name}`);
			} else this.#sql.exec("UPDATE goldens SET tries = ?, step_started = NULL WHERE name = ?", tries, name);
		})());
	}

	/**
	 * One tick of a layered golden (#layeredGoldenFor): layer `li` of the plan. Each layer gets its own builder VM
	 * (<vm>-<li>), prepared on the layer's base (L-<base>), runs the layer's steps (goldens.step counts within it),
	 * then exports it (VM.layerExport: only chunks that differ from the base). A layer already in R2 is skipped,
	 * and a missing base (GC'd) falls back to the logical parent. The run's golden is the top layer's alias.
	 */
	async #advanceLayered(name: string, g: Record<string, unknown>): Promise<void> {
		const key = `golden:${name}`, bucket = this.env.GOLDEN;
		if (!bucket) throw new Error("layers need the GOLDEN bucket");
		const plan = JSON.parse(g.layers as string) as LayerPlan[], li = g.li as number, l = plan[li];
		const config = JSON.parse(g.config as string) as PipelineConfig;
		const repo = g.repo as string, workdir = config.workdir ?? `/data/w/${repo.split("/")[1]}`;
		if (!l) return;
		const spec = layerSpecs(config, `https://github.com/${repo}`, g.sha as string, workdir, g.cache_key as string)[li]!;
		const step = g.step as number, vm = `${g.vm as string}-${li}`;
		if (g.step_started && now() - (g.step_started as number) < ((spec.steps[step]?.timeoutSec ?? 600) + 120) * 1000) return;
		const save = (patch: Partial<LayerPlan>, next: Record<string, unknown> = {}) => {
			plan[li] = { ...l, ...patch };
			const sets = Object.keys(next).map((k) => `, ${k} = ?`).join("");
			this.#sql.exec(`UPDATE goldens SET layers = ?, step_started = NULL${sets} WHERE name = ?`, JSON.stringify(plan), ...Object.values(next) as Array<string | number | null>, name);
		};
		const log = (entry: Record<string, unknown>) => {
			const lg = JSON.parse((this.#sql.exec("SELECT log FROM goldens WHERE name = ?", name).one().log as string)) as unknown[];
			lg.push({ at: new Date().toISOString(), layer: l.step, id: l.id.slice(0, 12), ...entry });
			this.#sql.exec("UPDATE goldens SET log = ? WHERE name = ?", JSON.stringify(lg.slice(-80)), name);
		};
		const finish = (r: Record<string, unknown>) => {
			if (li + 1 < plan.length) { save({ state: "done" }, { li: li + 1, step: 0, tries: 0 }); return; }
			save({ state: "done" }, { state: "candidate", manifest: JSON.stringify(r), finished: now(), tries: 0 });
			this.#sql.exec("INSERT OR REPLACE INTO layer_chain (id, repo, deps, chain, sha, created) VALUES (?, ?, ?, ?, ?, ?)", l.id, repo, plan[1]!.id, l.chain, g.sha as string, now());
			this.#event("golden", `${name}: layers ready (top ${l.id.slice(0, 12)}, chain ${l.chain})`);
		};
		this.#sql.exec("UPDATE goldens SET step_started = ? WHERE name = ?", now(), name);
		this.#track(key, (async () => {
			const t0 = now();
			if (l.state === "todo") {
				const have = await bucket.head(`layers/${l.id}/manifest.json`);
				if (have) { log({ step: "exists", ok: true, ms: now() - t0 }); finish({ id: l.id, existed: true }); return; }
				let base = l.base;
				if (base && base !== l.parent && !(await bucket.head(`layers/${base}/manifest.json`))) { base = l.parent; log({ step: "base-missing", fallback: base?.slice(0, 12) ?? null }); }
				if (base) {
					const r = await this.#vm(vm).diskPrepare(layerGolden(base));
					log({ step: "prepare", ok: !r.failed, ms: now() - t0, failed: r.failed ?? null, rows: r.rows ?? null });
					if (r.failed) { this.#failLayer(name, g, `prepare ${l.step}: ${String(r.failed)}`); return; }
				}
				save({ state: "building", base, chain: base === l.parent ? (li === 2 ? 1 : l.chain) : l.chain });
				return;
			}
			if (l.state === "building" && step < spec.steps.length) {
				const s = spec.steps[step]!;
				let r: Record<string, unknown> = {};
				for (let attempt = 0, replays = 0; attempt < 4; attempt++) {
					try {
						r = await this.#vm(vm).selftest([s.cmd], s.memoryMiB, s.timeoutSec, 0);
						if (r.storageReset && replays < 3) { replays++; attempt--; continue; }
						if (r.isolateBusy && now() - t0 < 180_000) { await new Promise((res) => setTimeout(res, 3000)); attempt--; continue; }
						break;
					} catch (e) {
						const msg = String((e as Error).message ?? e);
						r = { failed: msg };
						if (!(msg.includes("memory limit") || msg.includes("recycle stale run"))) break;
					}
				}
				const res = (r.results as Array<Record<string, unknown>> | undefined)?.[0], out = String(res?.out ?? "");
				const disk = (r.disk ?? {}) as Record<string, unknown>;
				const ok = !r.failed && !r.error && res?.state === "done" && out.includes(s.expect) && r.synced !== false && !disk.saveErrors;
				log({ step: s.name, ok, ms: now() - t0, rc: res?.code ?? null, failed: r.failed ?? r.error ?? null, out: out.slice(-400) });
				if (ok) { this.#sql.exec("UPDATE goldens SET step = step + 1, tries = 0, step_started = NULL WHERE name = ?", name); return; }
				const tries = (g.tries as number) + 1;
				if (tries >= BUILD_TRIES) this.#failLayer(name, g, `${l.step}/${s.name}: ${String(r.failed ?? r.error ?? out.slice(-300))}`);
				else this.#sql.exec("UPDATE goldens SET tries = ?, step_started = NULL WHERE name = ?", tries, name);
				return;
			}
			let r: Record<string, unknown> = {};
			try { r = await this.#vm(vm).layerExport({ parent: l.parent, base: l.base, step: l.step, inputs: l.inputs }); } catch (e) { r = { failed: String((e as Error).message ?? e) }; }
			log({ step: "export", ok: !r.failed, ms: now() - t0, failed: r.failed ?? null, existed: r.existed ?? null, raced: r.raced ?? null, diffChunks: r.diffChunks ?? null, mapEntries: r.mapEntries ?? null, newObjects: r.newObjects ?? null, newBytes: r.newBytes ?? null, depth: r.depth ?? null });
			if (r.failed || r.id !== l.id) {
				const tries = (g.tries as number) + 1;
				if (tries >= BUILD_TRIES) this.#failLayer(name, g, `export ${l.step}: ${String(r.failed ?? `id ${String(r.id)} != ${l.id}`)}`);
				else this.#sql.exec("UPDATE goldens SET tries = ?, step_started = NULL WHERE name = ?", tries, name);
				return;
			}
			finish(r);
		})());
	}
	#failLayer(name: string, g: Record<string, unknown>, error: string): void {
		this.#sql.exec("UPDATE goldens SET state = 'failed', error = ?, finished = ?, step_started = NULL WHERE name = ?", error.slice(0, 500), now(), name);
		this.#event("golden", `${name}: FAILED (${error.slice(0, 200)})`);
		void g;
	}

	async goldens(): Promise<Record<string, unknown>[]> {
		return this.#sql.exec("SELECT name, repo, cache_key, state, created, finished, step, tries, error, sha, vm, run, promoted, retired, manifest, log FROM goldens ORDER BY created DESC").toArray()
			.map((g) => ({ ...g, manifest: g.manifest ? JSON.parse(g.manifest as string) : null, log: JSON.parse(g.log as string) }));
	}

	/** Adopt an existing golden (built outside the platform) as the current one for repo + key. */
	async adoptGolden(name: string, repo: string, key: string): Promise<Record<string, unknown>> {
		const m = await this.env.GOLDEN?.get(`golden/${name}/manifest.json`);
		if (!m) return { error: `no golden ${name} in R2` };
		this.#sql.exec("INSERT OR REPLACE INTO goldens (name, repo, cache_key, state, created, finished, manifest, config) VALUES (?, ?, ?, 'candidate', ?, ?, ?, '{}')", name, repo, key, now(), now(), await m.text());
		return { adopted: name, state: "candidate" };
	}

	/** Busy time and job-API hops spent by run `id`: finished CI runs from their stored totals, `ciRun` from summary `s`. */
	#spent(id: string, ciRun: string, s: Record<string, unknown>): { busyMs: number; hops: number } {
		const jobs = (s.jobs ?? []) as Array<{ busy_ms: number; history: Array<{ hops?: number }> }>;
		let busyMs = jobs.reduce((t, j) => t + (j.busy_ms ?? 0), 0), hops = jobs.reduce((t, j) => t + j.history.reduce((h, x) => h + (Number(x.hops) || 0), 0), 0);
		for (const c of this.#sql.exec("SELECT busy_ms, hops FROM ci_runs WHERE run = ? AND ci_run != ?", id, ciRun).toArray()) { busyMs += Number(c.busy_ms ?? 0); hops += Number(c.hops ?? 0); }
		this.#sql.exec("UPDATE ci_runs SET busy_ms = ?, hops = ? WHERE ci_run = ?", jobs.reduce((t, j) => t + (j.busy_ms ?? 0), 0), jobs.reduce((t, j) => t + j.history.reduce((h, x) => h + (Number(x.hops) || 0), 0), 0), ciRun);
		return { busyMs, hops };
	}

	// ------------------------------------------------------------------ logs and artifacts (from the CI objects, never from the guest's network)
	/** Move the full logs a CI run kept (ci.ts logs()) to R2, splitting out an artifact tarball and redacting secrets. */
	async #collectLogs(ciRun: string): Promise<number> {
		if (!this.env.GOLDEN) return 0;
		const c = this.#sql.exec("SELECT run FROM ci_runs WHERE ci_run = ?", ciRun).one();
		const run = c.run as string;
		const repo = this.#sql.exec("SELECT repo FROM runs WHERE id = ?", run).one().repo as string;
		const secrets = this.#secretValues(repo);
		const stub = this.#ci(ciRun);
		let moved = 0;
		for (let round = 0; round < 8; round++) {
			const rows = await stub.logs(0);
			if (!rows.length) break;
			for (const r of rows) {
				let text = r.out, art: Uint8Array | null = null;
				// A job-API job's output starts with the job runner's `sh -x` echo of the wrapper: drop it.
				// The markers count only on a line of their own (the echoed wrapper contains them inside quotes).
				const lineAt = (m: string) => { const i = text.indexOf(`\n${m}\n`); return i >= 0 ? i + 1 : text.startsWith(`${m}\n`) ? 0 : -1; };
				if (text.startsWith("+ ")) {
					const cut = [text.indexOf("\n[ci] job ") + 1, lineAt(ART_BEGIN)].filter((x) => x > 0);
					text = cut.length ? text.slice(Math.min(...cut)) : `[ci] this attempt ended before the job printed anything (the job runner's trace of the wrapper is all there is)\n`;
				}
				const a = lineAt(ART_BEGIN), b = lineAt(ART_END);
				if (a >= 0 && b > a) {
					try { art = Uint8Array.from(atob(text.slice(a + ART_BEGIN.length, b).replace(/\s+/g, "")), (ch) => ch.charCodeAt(0)); } catch { art = null; }
					text = text.slice(0, a) + `[ci] artifact: ${art ? art.length + " bytes, stored beside this log" : "could not be decoded"}\n` + text.slice(b + ART_END.length).replace(/^\n/, "");
				}
				const store = async (kind: "log" | "artifact", data: Uint8Array) => {
					const n = (this.#sql.exec("SELECT count(*) AS c FROM blobs WHERE ci_run = ? AND job = ? AND kind = ?", ciRun, r.job, kind).one().c as number) + 1;
					const key = `logs/${run}/${ciRun}/${r.job}/${n}.${kind === "log" ? "log" : "tgz"}`;
					await this.env.GOLDEN!.put(key, data, { httpMetadata: { contentType: kind === "log" ? "text/plain; charset=utf-8" : "application/gzip" }, customMetadata: { run, ciRun, job: String(r.job), kind } });
					this.#sql.exec("INSERT INTO blobs (run, ci_run, job, kind, n, key, bytes, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", run, ciRun, r.job, kind, n, key, data.byteLength, r.at);
				};
				await store("log", new TextEncoder().encode(redact(text, secrets)));
				if (art) await store("artifact", art);
				moved++;
			}
			await stub.dropLogs(rows[rows.length - 1]!.id);
		}
		return moved;
	}

	async setSecret(repo: string, name: string, value: string | null): Promise<Record<string, unknown>> {
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) return { error: "repo owner/name, NAME [A-Z_][A-Z0-9_]*" };
		if (value === null) this.#sql.exec("DELETE FROM secrets WHERE repo = ? AND name = ?", repo, name);
		else this.#sql.exec("INSERT OR REPLACE INTO secrets (repo, name, value, at) VALUES (?, ?, ?, ?)", repo, name, value, now());
		return { repo, name, set: value !== null };
	}
	async listSecrets(repo: string): Promise<Record<string, unknown>[]> {
		return this.#sql.exec("SELECT name, at, length(value) AS len FROM secrets WHERE repo = ? ORDER BY name", repo).toArray();
	}

	async blobAllowed(key: string): Promise<boolean> { return this.#sql.exec("SELECT 1 FROM blobs WHERE key = ?", key).toArray().length > 0; }

	// ------------------------------------------------------------------ ops
	async health(): Promise<Record<string, unknown>> {
		this.#ensureRepos();
		const count = (q: string) => this.#sql.exec(q).one().c as number;
		const lastCron = Number(this.#get("last_cron") ?? 0), lastTick = Number(this.#get("last_tick") ?? 0);
		const repos = this.#sql.exec("SELECT repo, branch, autorun, last_sha, last_poll, poll_error FROM repos").toArray();
		const errors = this.#sql.exec("SELECT at, msg FROM events WHERE kind = 'error' ORDER BY id DESC LIMIT 5").toArray();
		let r2: unknown = "unbound";
		if (this.env.GOLDEN) { try { const l = await this.env.GOLDEN.list({ prefix: "golden/", limit: 1, delimiter: "/" }); r2 = { ok: true, sample: l.delimitedPrefixes[0] ?? null }; } catch (e) { r2 = { ok: false, error: String(e) }; } }
		let vm: unknown = "unbound";
		try { this.#vmNs().idFromName("health"); vm = { ok: true }; } catch (e) { vm = { ok: false, error: String((e as Error).message ?? e) }; }
		const staleCron = lastCron && now() - lastCron > 15 * 60_000;
		const pollErr = repos.some((r) => r.poll_error);
		return {
			ok: !staleCron && !pollErr && (r2 as { ok?: boolean }).ok !== false && (vm as { ok?: boolean }).ok !== false,
			now: new Date().toISOString(),
			lastCron: lastCron ? new Date(lastCron).toISOString() : null, lastCronResult: JSON.parse(this.#get("last_cron_result") ?? "null"), lastTick: lastTick ? new Date(lastTick).toISOString() : null,
			runs: { queued: count("SELECT count(*) AS c FROM runs WHERE state = 'queued'"), building: count("SELECT count(*) AS c FROM runs WHERE state = 'building'"), ready: count("SELECT count(*) AS c FROM runs WHERE state = 'ready'"), running: count("SELECT count(*) AS c FROM runs WHERE state = 'running'"), total: count("SELECT count(*) AS c FROM runs") },
			goldens: this.#sql.exec("SELECT repo, name, state FROM goldens WHERE state IN ('current', 'candidate', 'building', 'exporting')").toArray(),
			quotas: { maxConcurrentRuns: this.#maxConcurrent(), maxShardsPerRun: this.#maxShards() },
			github: { ...this.#gh.rate, token: !!this.env.GITHUB_TOKEN }, r2, vm, vmPrefix: this.#prefix(),
			repos, recentErrors: errors.map((e) => ({ at: new Date(e.at as number).toISOString(), msg: e.msg })),
		};
	}

	async events(limit = 100): Promise<Record<string, unknown>[]> {
		return this.#sql.exec("SELECT at, kind, msg FROM events ORDER BY id DESC LIMIT ?", limit).toArray().map((e) => ({ at: new Date(e.at as number).toISOString(), kind: e.kind, msg: e.msg }));
	}

	/** What GC sees: pools, goldens and log prefixes the platform knows, and which repo's pool is current. */
	async gcState(): Promise<Record<string, unknown>> {
		const pools = this.#sql.exec("SELECT * FROM pools").toArray().map((p) => ({ ...p, vms: JSON.parse((p.vms as string | null) ?? "[]") }));
		const current: Record<string, string> = {};
		for (const r of this.#sql.exec("SELECT repo, max(created) AS t FROM runs GROUP BY repo").toArray()) current[r.repo as string] = this.#pool(r.repo as string);
		const goldens = this.#sql.exec("SELECT name, repo, state, created, finished, retired FROM goldens").toArray();
		const active = this.#sql.exec("SELECT golden FROM runs WHERE state IN ('queued', 'building', 'ready', 'running')").toArray().map((r) => r.golden);
		const runs = this.#sql.exec("SELECT id, created, finished, state FROM runs").toArray();
		const busyPools = this.#sql.exec("SELECT DISTINCT pool FROM ci_runs WHERE state = 'running'").toArray().map((r) => r.pool);
		return { pools, current, goldens, activeGoldens: active, runs, busyPools };
	}
}
