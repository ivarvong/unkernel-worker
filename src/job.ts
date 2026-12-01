// SPDX-License-Identifier: MIT
// Jobs that outlive the CPU limit of one Durable Object invocation (300 s):
// POST /job/<vm> starts the commands detached in the guest; each hop runs
// in its own alarm invocation (a fresh isolate) until the estimated CPU of
// that invocation reaches budgetMs, then checkpoints the whole machine into
// this object's SQLite (snapshot rows + the sealed data disk) and sets the
// next alarm, which restores it and runs on. Output and exit code are files
// on /data (vsock exec and TCP do not survive a restore).
//
// Crash safety: while a job runs the data disk keeps an undo journal
// (store.ts). A checkpoint clears it in the same transaction that makes the
// new snapshot current, so a hop that dies before its checkpoint (CPU or
// memory reset, a deploy) is rolled back to the last checkpoint and replayed
// (MAX_RETRIES times; then the job is "lost"). The disk is never opened by
// two kernels: one kernel per object, /run/ refuses while a job runs.
import type { BaseDisk, CowDisk } from "../unkernel/js/core/block.ts";
import { createKernelOn, type KernelInstance, type Platform } from "../unkernel/js/core/instance.ts";
import { encodeSnapshotParts, streamedSnapshot, type KernelSnapshot } from "../unkernel/js/core/snapshot.ts";
import { starve, vclock, yieldGate } from "../unkernel/js/core/wasi.ts";
import { ioPulse, journalRows, rollbackJournal, storedGen, clearJournal, compactLog, guestPrelude, type DiskConfig } from "./store.ts";
const guestPreludeOf = (c: Record<string, unknown>) => guestPrelude(c as unknown as DiskConfig);
import { socketsBackend, type EgressPolicy, type LlmGatewayConfig } from "./net.ts";
import { swapLine } from "./swap.ts";

/** Snapshot rows: under the 2 MB SQLite row limit. */
const ROW = 1 << 20;
/** Throws when the disk is not durable (sync not confirmed, or a save failed): the hop must not end as done or checkpoint. */
function notSynced(synced: boolean, disk: { stats: { saveErrors: number } } | undefined, at: string): void {
	const saveErrors = disk?.stats.saveErrors ?? 0;
	if (synced === true && saveErrors === 0) return;
	throw new Error(`disk not synced at ${at}: synced=${synced}, saveErrors=${saveErrors}; rolled back to the last checkpoint and replayed`);
}

/** Snapshot rows per storage transaction (then storage.sync()). */
const ROWS_PER_TX = 8;
const MAX_RETRIES = 3;
/**
 * Hops that died for a reason that is not the job's (a deploy of this Worker: its version changed
 * under the hop; or the platform's reset of a fresh object or isolate, "Durable Object reset because
 * its code was updated", which comes in the first seconds) are replayed without counting toward
 * MAX_RETRIES, up to this many per job.
 */
const MAX_FREE_RESETS = 12;
/** A hop that died within this much wall time of its start (boot or restore, and the first seconds) is a platform reset (MAX_FREE_RESETS). */
const EARLY_DEATH_MS = 20000;
/** An object is settled under a version this long after its first hop under it (no fresh-object reset to come). */
const SETTLE_MS = 6 * 60 * 1000;
/** While the CI drains (jobDrain), a job between hops waits this long before it looks again. */
const DRAIN_WAIT_MS = 30000;
/** After a hop died, the next one checkpoints this early (then the full budget again): progress is saved sooner where hops keep dying. */
const RETRY_BUDGET_MS = 60000;
/** A hop also checkpoints after this much wall time (an alarm invocation may run 15 min). */
const HOP_WALL_MS = 10 * 60 * 1000;
/**
 * While a hop runs the alarm is kept this far ahead (re-armed every WATCHDOG_REARM_MS): it never
 * fires while the hop is alive, and fires soon after a hop that died (a reset) to pick the job up.
 */
const WATCHDOG_MS = 90 * 1000;
const WATCHDOG_REARM_MS = 20 * 1000;
/** The data disk's name in a snapshot's disk list (SqlStore.name). */
const DATA_DISK = "do-sqlite:kwdata";
const TAIL = 4096;

export interface JobDeps {
	ctx: { storage: DurableObjectStorage };
	platform: Platform;
	/** The distro image (alpine.erofs), with a stable identity. */
	distro(): Promise<BaseDisk>;
	/** The data disk, journaled; "refuse" a store of another identity (a restore). */
	dataDisk(log: (m: string) => void, opts: { journal: boolean; onMismatch: "clear" | "refuse"; disk?: Record<string, unknown> }): Promise<CowDisk>;
	/** The effective disk config for a job's `disk` (store.ts DiskConfig), recorded with the job. */
	diskConfig?(over?: unknown): Record<string, unknown> & { memoryMiB: number };
	/** The open data disk's store counters (rows, syncs, memory), for the hop record. */
	diskStats?(): Record<string, unknown>;
	/** Kernels started in this isolate so far, and count one more. */
	kernels(): number;
	addKernel(): void;
	/** A kernel was booted or restored (index.ts trackFree), and how many of this isolate's kernels have been freed. */
	onKernel?(vm: KernelInstance): void;
	/** Isolate memory (isolate.ts): reserve before a boot or restore (never refused), release at the hop's end; and the isolate's state for the hop log. */
	admit?(vm: string, mib: number): Promise<{ token: symbol; isolate: Record<string, unknown>; evicted: string[] }>;
	release?(token: symbol): void;
	kernelsFreed?(): number;
	/** This Worker's version id (version metadata binding), so a hop that died across a deploy is told apart. */
	version?(): string | undefined;
	/** A /run/ is in progress in this instance. */
	runBusy(): boolean;
	/** What the guest may reach (net.ts). */
	egress(): EgressPolicy;
	/** The LLM gateway, or null when it is off (net.ts). */
	llm(): LlmGatewayConfig | null;
	/** SQLite rows this instance has written so far (index.ts countRows). */
	rowsWritten?(): number;
	/** A job with `notify` ended: hand its status to the CI run (an outgoing call; it never holds an incoming event open on this VM). */
	notify?(to: { run: string; idx: number }, status: Record<string, unknown>): Promise<void>;
	/** Store this hop's telemetry log in GOLDEN (index.ts #storeTelemetry). */
	storeTelemetry?(vm: KernelInstance, key: string): Promise<Record<string, unknown>>;
}

export interface JobSpec {
	cmds: string[]; memoryMiB?: number; budgetMs?: number; timeoutSec?: number; maxHops?: number;
	/** Tell this CI run when the job ends (JobDeps.notify), so it need not poll the VM while hops run. */
	notify?: { run: string; idx: number };
	/** Bytes of the output's end kept in outTail (default TAIL; the CI platform asks for its full logs). */
	outMax?: number;
	/** Storage and memory knobs (store.ts DiskConfig); recorded with the job as `config`, its memoryMiB wins. */
	disk?: Record<string, unknown>;
	/** Swapfile MiB (swap.ts), turned on at the job's start; 0 for none. index.ts fills in the default (DiskConfig.swapMiB wins). */
	swap?: number;
	/** Test only: in hop `crashHop`, at this CPU estimate, exhaust memory once (a reset, as a real memory limit is). */
	crashAtMs?: number; crashHop?: number;
	/** kprof: sample period (user instructions) and GOLDEN object key. Honored on job start without KPROF_LOCAL; GET /kprof stays local-only. */
	telemetry?: { period?: number; key?: string };
}

interface Hop { n: number; kind: string; phase: string; startedAt: number; version?: string }
interface Job {
	id: string; vm: string; cmds: string[]; memoryMiB: number; budgetMs: number; timeoutSec: number; maxHops: number; outMax?: number; swap?: number;
	/** The job's disk config as given (`disk`), and as it ran (`config`). */
	disk?: Record<string, unknown>; config?: Record<string, unknown>;
	state: "running" | "done" | "failed" | "lost" | "timeout" | "cancelled";
	rc: number | null; startedAt: number; finishedAt: number | null; error?: string;
	notify?: { run: string; idx: number };
	/** Hops begun (start, resumes, replays). */
	hops: number;
	checkpoints: number;
	/** Snapshot slot that holds the last checkpoint, and the data disk's generation sealed with it. */
	slot: number | null; snapGen?: number; snapBytes?: number;
	/** The disk's generation when the job started (rollback target before the first checkpoint). */
	baseGen?: number;
	/** The hop in progress (durable, so the next invocation can tell that it died). */
	hop: Hop | null;
	/** Hops that died since the last checkpoint. */
	retries: number;
	outTail: string;
	cpuEstMs: number;
	/** SQLite rows written by the job's hops (to their last progress record, for a hop that died). */
	rowsWritten?: number;
	cancel?: boolean;
	/** Hops that died of a deploy or a platform reset (not counted in retries; MAX_FREE_RESETS). */
	freeResets?: number;
	crash?: { atMs: number; hop: number; done?: boolean };
	/** kprof: period and GOLDEN key, persisted so every hop arms the same log prefix. */
	telemetry?: { period: number; key: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try { return await Promise.race([p, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); })]); }
	finally { clearTimeout(timer); }
}

/** Single-quote for sh. */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function b64(s: string): string {
	const bytes = new TextEncoder().encode(s);
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin);
}

export class JobRunner {
	#d: JobDeps;
	/** The hop running in this instance (its kernel is the object's only one). */
	#active: { id: string; vm?: KernelInstance; started: number; idle0: number; phase: string } | null = null;
	#log: string[] = [];

	constructor(d: JobDeps) { this.#d = d; }

	get #sql(): SqlStorage {
		const sql = this.#d.ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, d TEXT NOT NULL, at INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS jobhops (job TEXT NOT NULL, n INTEGER NOT NULL, d TEXT NOT NULL, PRIMARY KEY (job, n))");
		sql.exec("CREATE TABLE IF NOT EXISTS jobsnap (slot INTEGER NOT NULL, i INTEGER NOT NULL, d BLOB NOT NULL, PRIMARY KEY (slot, i))");
		// Drain (CI before a deploy): a row of its own, so the hop's writes of the job row never undo it.
		sql.exec("CREATE TABLE IF NOT EXISTS jobctl (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
		return sql;
	}

	#get(id?: string): Job | undefined {
		const r = id ? this.#sql.exec("SELECT d FROM jobs WHERE id = ?", id).toArray()[0]
			: this.#sql.exec("SELECT d FROM jobs ORDER BY at DESC LIMIT 1").toArray()[0];
		return r ? JSON.parse(r.d as string) as Job : undefined;
	}

	#put(j: Job): void {
		this.#sql.exec("INSERT OR REPLACE INTO jobs (id, d, at) VALUES (?, ?, ?)", j.id, JSON.stringify(j), j.startedAt);
	}

	/** Hold the guest's next yields until this object's writes so far are durable (wasi.ts yieldGate). */
	#durable(): void {
		yieldGate.hold(this.#d.ctx.storage.sync());
	}

	#hopLog(j: Job, h: Record<string, unknown>): void {
		this.#sql.exec("INSERT OR REPLACE INTO jobhops (job, n, d) VALUES (?, ?, ?)", j.id, Number(h.n), JSON.stringify(h));
	}

	/**
	 * The platform resets a fresh object, and every object after a deploy, with "Durable Object reset
	 * because its code was updated", once or twice in its first minutes, mostly during its first long
	 * event (stress run r-mx1lfscn-tvlh: all 17 hop deaths were this, 30 s to 5 min after the object
	 * started under the version). jobctl 'seen' = "<version> <ms>": when a hop first ran here under it.
	 */
	#settledAt(ver: string, now: number): boolean {
		const v = this.#sql.exec("SELECT v FROM jobctl WHERE k = 'seen'").toArray()[0]?.v as string | undefined;
		const [sv, at] = (v ?? "").split(" ");
		return sv === ver && now - Number(at) >= SETTLE_MS;
	}

	/** Draining: the running hop checkpoints now and no new hop starts until it is lifted. */
	#draining(): boolean { return this.#sql.exec("SELECT v FROM jobctl WHERE k = 'drain'").toArray().length > 0; }

	/** The running job, if any (a durable state: no kernel need be up between hops). */
	running(): Job | undefined {
		const j = this.#get();
		return j?.state === "running" ? j : undefined;
	}

	async start(vm: string, spec: JobSpec): Promise<{ status: number; body: Record<string, unknown> }> {
		const cur = this.running();
		if (cur) return { status: 409, body: { error: "busy", running: cur.id } };
		if (this.#d.runBusy() || this.#active) return { status: 409, body: { error: "busy", running: "a /run/ is in progress" } };
		const clamp = (v: unknown, lo: number, hi: number, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
		const id = `j-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
		const sql = this.#sql;
		// Old jobs: keep the last 20.
		sql.exec("DELETE FROM jobhops WHERE job NOT IN (SELECT id FROM jobs ORDER BY at DESC LIMIT 19)");
		sql.exec("DELETE FROM jobs WHERE id NOT IN (SELECT id FROM jobs ORDER BY at DESC LIMIT 19)");
		sql.exec("DELETE FROM jobsnap");
		sql.exec("DELETE FROM jobctl WHERE k = 'drain'"); // a drain left over from before (the CI starts no job while it drains)
		const j: Job = {
			id, vm, cmds: spec.cmds, memoryMiB: clamp(spec.disk && typeof spec.disk.memoryMiB === "number" ? spec.disk.memoryMiB : spec.memoryMiB, 64, 128, 96),
			...(spec.disk && typeof spec.disk === "object" ? { disk: spec.disk, config: this.#d.diskConfig?.({ memoryMiB: spec.memoryMiB, swapMiB: spec.swap, ...spec.disk }) } : {}), budgetMs: clamp(spec.budgetMs, 5000, 270000, 240000),
			timeoutSec: clamp(spec.timeoutSec, 60, 86400, 7200), maxHops: clamp(spec.maxHops, 1, 500, 50), outMax: clamp(spec.outMax, TAIL, 960000, TAIL), swap: clamp(spec.swap, 0, 8192, 0),
			state: "running", rc: null, startedAt: Date.now(), finishedAt: null, hops: 0, checkpoints: 0, slot: null,
			baseGen: storedGen(sql), hop: null, retries: 0, outTail: "", cpuEstMs: 0,
			...(spec.notify && typeof spec.notify.run === "string" && typeof spec.notify.idx === "number" ? { notify: { run: spec.notify.run, idx: spec.notify.idx } } : {}),
			...(typeof spec.crashAtMs === "number" ? { crash: { atMs: spec.crashAtMs, hop: typeof spec.crashHop === "number" ? spec.crashHop : 1 } } : {}),
			...(spec.telemetry && typeof spec.telemetry === "object" ? { telemetry: { period: Math.max(1000, Number(spec.telemetry.period) || 100000), key: String(spec.telemetry.key ?? "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120) || `job-${id}` } } : {}),
		};
		this.#d.ctx.storage.transactionSync(() => {
			clearJournal(sql);
			this.#put(j);
		});
		await this.#d.ctx.storage.setAlarm(Date.now() + 100);
		await this.#d.ctx.storage.sync();
		return { status: 202, body: { id, vm, state: j.state, url: `/job/${vm}/${id}` } };
	}

	status(id?: string): { status: number; body: Record<string, unknown> } {
		const j = this.#get(id);
		if (!j) return { status: 404, body: { error: "no such job" } };
		const hopLog = this.#sql.exec("SELECT d FROM jobhops WHERE job = ? ORDER BY n", j.id).toArray().map((r) => JSON.parse(r.d as string));
		const a = this.#active?.id === j.id ? this.#active : null;
		const { cancel: _c, hop, slot: _s, baseGen: _b, ...rest } = j;
		return { status: 200, body: {
			...rest, startedAt: new Date(j.startedAt).toISOString(), finishedAt: j.finishedAt ? new Date(j.finishedAt).toISOString() : null,
			hopLog, draining: this.#draining(), hop: hop ? { ...hop, live: !!a, phase: a?.phase ?? hop.phase, cpuEstMs: a ? this.#cpuEst(a) : undefined, wallMs: Date.now() - hop.startedAt } : null,
		} };
	}

	async cancel(id: string): Promise<{ status: number; body: Record<string, unknown> }> {
		const j = this.#get(id);
		if (!j) return { status: 404, body: { error: "no such job" } };
		if (j.state !== "running") return { status: 409, body: { error: `job is ${j.state}` } };
		if (this.#active?.id === id) {
			j.cancel = true;
			this.#put(j);
			return { status: 202, body: { id, state: "cancelling" } };
		}
		await this.#end(j, "cancelled", "cancelled by request");
		return { status: 200, body: { id, state: j.state } };
	}

	/**
	 * Drain (the CI, before a deploy): with `on`, the running hop checkpoints at its next poll (within
	 * about 5 s, then the snapshot) and no new hop starts; off, the job goes on. `live` says whether a
	 * hop is still running in this instance (a deploy now would cut it short).
	 */
	async drain(on: boolean): Promise<{ status: number; body: Record<string, unknown> }> {
		if (on) this.#sql.exec("INSERT OR REPLACE INTO jobctl (k, v) VALUES ('drain', '1')");
		else this.#sql.exec("DELETE FROM jobctl WHERE k = 'drain'");
		const j = this.running();
		if (!j) { await this.#d.ctx.storage.sync(); return { status: 200, body: { job: null, drain: on, live: false } }; }
		if (!on && this.#active?.id !== j.id) await this.#d.ctx.storage.setAlarm(Date.now() + 100);
		await this.#d.ctx.storage.sync();
		return { status: 200, body: { job: j.id, drain: on, live: this.#active?.id === j.id, phase: this.#active?.phase ?? null, checkpoints: j.checkpoints } };
	}

	#cpuEst(a: { started: number; idle0: number }): number {
		return Math.max(0, Date.now() - a.started - (vclock.idleNow() - a.idle0));
	}

	/** End the job: roll the disk back to the last checkpoint if a hop was cut short, drop the snapshot. */
	async #end(j: Job, state: Job["state"], error?: string): Promise<void> {
		const sql = this.#sql;
		if (journalRows(sql) > 0) await rollbackJournal(this.#d.ctx.storage, j.checkpoints ? j.snapGen : j.baseGen);
		j.state = state;
		if (error) j.error = error;
		j.finishedAt = Date.now();
		j.hop = null;
		this.#d.ctx.storage.transactionSync(() => {
			sql.exec("DELETE FROM jobsnap");
			clearJournal(sql);
			this.#put(j);
		});
		await this.#d.ctx.storage.sync();
		if (j.notify && this.#d.notify) {
			try { await this.#d.notify(j.notify, this.status(j.id).body); } catch (e) { console.log(`[job] ${j.vm} ${j.id} notify: ${(e as Error).message ?? e}`); }
		}
	}

	/**
	 * The alarm: run the next hop of the running job. False if there is no
	 * running job (the alarm is someone else's: the terminal's idle stop).
	 */
	async alarm(): Promise<boolean> {
		const j = this.running();
		if (!j) return false;
		if (this.#active) {
			// The watchdog, while this instance's hop runs: re-arm it.
			await this.#d.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
			return true;
		}
		const now = Date.now();
		if (j.hop) {
			// The hop recorded as running is not running here: it died (or recycled the isolate on purpose).
			if (j.hop.phase === "recycle") {
				this.#hopLog(j, { n: j.hop.n, kind: j.hop.kind, end: "recycled", at: j.hop.startedAt, wallMs: now - j.hop.startedAt });
			} else {
				const ver = this.#d.version?.(), wall = now - j.hop.startedAt;
				const deploy = !!(j.hop.version && ver && j.hop.version !== ver);
				// The platform resets a fresh object (and every object after a deploy) once, during its
				// first long event ("Durable Object reset because its code was updated"): a death before
				// any hop of this object survived SETTLE_MS under this version is that, not the job.
				const unsettled = !!ver && !this.#settledAt(ver, now);
				const early = wall < EARLY_DEATH_MS || unsettled;
				const free = (deploy || early) && (j.freeResets ?? 0) < MAX_FREE_RESETS;
				if (free) j.freeResets = (j.freeResets ?? 0) + 1;
				else j.retries++;
				this.#hopLog(j, { n: j.hop.n, kind: j.hop.kind, end: deploy ? "died-deploy" : early ? "died-early" : "died", phase: j.hop.phase, at: j.hop.startedAt, wallMs: wall, unsettled,
					versionThen: j.hop.version, versionNow: ver, counted: !free,
					note: deploy ? "this Worker was deployed while the hop ran; replayed from the last checkpoint, not counted as a failure"
						: early ? "the invocation was reset in its first seconds, or before this object had survived a long event under this version (the platform's one reset of a fresh object); replayed, not counted"
						: "the invocation ended before this hop's checkpoint (CPU/memory reset); the disk is rolled back to the last checkpoint" });
			}
			j.hop = null;
			this.#put(j);
			if (j.retries > MAX_RETRIES) {
				await this.#end(j, "lost", `lost hop: ${j.retries} hops in a row died before their checkpoint; the disk was rolled back to checkpoint ${j.checkpoints} (${j.checkpoints ? "the job's state from then" : "the state before the job"}), the job was not resumed`);
				return true;
			}
		}
		if (now > j.startedAt + j.timeoutSec * 1000) { await this.#end(j, "timeout", `wall time limit of ${j.timeoutSec} s`); return true; }
		if (this.#draining()) {
			// Draining for a deploy: the job is at a checkpoint (or not started); look again later.
			await this.#d.ctx.storage.setAlarm(Date.now() + DRAIN_WAIT_MS);
			return true;
		}
		if (j.hops >= j.maxHops) { await this.#end(j, "failed", `maxHops (${j.maxHops}) reached`); return true; }
		const n = j.hops;
		const kind = n === 0 ? "start" : j.retries ? "retry" : "resume";
		// The isolate may have run kernels before: each was disposed (Kernel.dispose), so its memory
		// is free. (Hops used to recycle a used isolate by exhausting its memory on purpose, which
		// reset every other object in it.)
		await this.#hop(j, n, kind);
		return true;
	}

	async #hop(j: Job, n: number, kind: string): Promise<void> {
		const ctx = this.#d.ctx, sql = this.#sql;
		const t0 = Date.now();
		vclock.reset();
		const a = (this.#active = { id: j.id, started: t0, idle0: vclock.idleNow(), phase: "booting" as string });
		const rows0 = this.#d.rowsWritten?.() ?? 0, rowsNow = () => (this.#d.rowsWritten?.() ?? 0) - rows0;
		j.rowsWritten ??= 0;
		this.#log = [];
		const log = (m: string) => { if (this.#log.length < 60) this.#log.push(m.slice(0, 200)); };
		const budget = j.retries > 0 ? Math.min(j.budgetMs, RETRY_BUDGET_MS) : j.budgetMs;
		const hop: Record<string, unknown> = { n, kind, at: t0, budgetMs: budget, isolateKernelsBefore: this.#d.kernels(), isolateKernelsFreed: this.#d.kernelsFreed?.() };
		j.hops = n + 1;
		j.hop = { n, kind, phase: "booting", startedAt: t0, version: this.#d.version?.() };
		{
			const ver = j.hop.version, seen = sql.exec("SELECT v FROM jobctl WHERE k = 'seen'").toArray()[0]?.v as string | undefined;
			if (ver && seen?.split(" ")[0] !== ver) sql.exec("INSERT OR REPLACE INTO jobctl (k, v) VALUES ('seen', ?)", `${ver} ${t0}`);
		}
		this.#put(j);
		await ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
		await ctx.storage.sync();
		let vm: KernelInstance | undefined;
		// Starvation diagnostics (wasi.ts starve): a host timer every 100 ms counts host turns; the
		// guest's suspension points report when thousands of them pass without one.
		const stage = (what: string) => console.log(`[hop] ${j.vm} ${j.id} hop ${n} ${what} t=${Date.now() - t0} turns=${starve.turns}`);
		starve.onStarve = (x) => {
			let st: Record<string, unknown> = {};
			try { st = vm ? vm.stats() as unknown as Record<string, unknown> : {}; } catch {}
			console.log(`[starve] ${j.vm} ${j.id} hop ${n} phase=${a.phase} t=${Date.now() - t0} since=${x.since} kinds=${JSON.stringify(x.kinds)} gate=${!!yieldGate.pending} yields=${st.yields} idles=${st.idles} block=${JSON.stringify(st.block)?.slice(0, 160)}`);
		};
		starve.onReads = (reads, real) => {
			if (reads % 50000 !== 0) return;
			let st: Record<string, unknown> = {};
			try { st = vm ? vm.stats() as unknown as Record<string, unknown> : {}; } catch {}
			console.log(`[reads] ${j.vm} ${j.id} hop ${n} phase=${a.phase} reads=${reads} turns=${starve.turns} perf=${Math.round(real - performance.timeOrigin % 1)} date=${Date.now() - t0} guest=${Math.round(vclock.last)} kinds=${JSON.stringify(starve.kinds)} gate=${!!yieldGate.pending} yields=${st.yields} idles=${st.idles} switches=${st.switches} block=${JSON.stringify(st.block)?.slice(0, 120)}`);
		};
		// Keep workerd's clock moving under a CPU-bound guest (store.ts ioPulse).
		let admitted: symbol | undefined;
		// The hop's data disk: its save errors decide whether the hop's end (done or checkpoint) may stand.
		let disk: { stats: { saveErrors: number } } | undefined;
		const unpulse = ioPulse(ctx.storage, { onPulse: (p) => { hop.ioPulses = p; } });
		try {
			// The disk must be the checkpoint's: put back what a hop that died had written.
			const want = j.checkpoints ? j.snapGen : j.baseGen;
			const undo = journalRows(sql), gen = storedGen(sql);
			if (undo > 0 || gen !== want) {
				hop.rolledBackBlocks = await rollbackJournal(ctx.storage, want);
				hop.genBefore = gen ?? null;
			}
			this.#d.addKernel();
			stage(`rolled back ${hop.rolledBackBlocks ?? 0}`);
			const tb = Date.now();
			const adm = await this.#d.admit?.(j.vm, j.memoryMiB);
			if (adm) { admitted = adm.token; hop.isolate = adm.isolate; if (adm.evicted.length) hop.evicted = adm.evicted; }
			if (!j.checkpoints) {
				const data = await this.#d.dataDisk(log, { journal: true, onMismatch: "clear", disk: j.disk });
				disk = data;
				vm = await createKernelOn(this.#d.platform, {
					jit: false, memoryMiB: j.memoryMiB, distro: await this.#d.distro(), net: socketsBackend(log, this.#d.egress(), this.#d.llm()),
					disks: [data], onOutput: () => {}, log,
					...(j.telemetry ? { telemetry: { period: j.telemetry.period, keepLog: true, maxSamples: 200000 } } : {}),
				}) as KernelInstance;
				hop.bootMs = Date.now() - tb;
				stage("booted");
				hop.spawn = await this.#spawn(vm, j);
			} else {
				const slot = j.slot!;
				const snap = streamedSnapshot(() => (function* () {
					for (const r of sql.exec("SELECT d FROM jobsnap WHERE slot = ? ORDER BY i", slot)) yield new Uint8Array(r.d as ArrayBuffer);
				})());
				const data = await this.#d.dataDisk(log, { journal: true, onMismatch: "refuse", disk: j.disk });
				disk = data;
				vm = await createKernelOn(this.#d.platform, {
					jit: false, restore: snap, distro: await this.#d.distro(), net: socketsBackend(log, this.#d.egress(), this.#d.llm()),
					disks: [data], onOutput: () => {}, log,
					...(j.telemetry ? { telemetry: { period: j.telemetry.period, keepLog: true, maxSamples: 200000 } } : {}),
				}) as KernelInstance;
				hop.restoreMs = Date.now() - tb;
				stage("restored");
			}
			a.vm = vm;
			this.#d.onKernel?.(vm);
			a.phase = "running";
			j.hop!.phase = "running";
			this.#put(j);
			const exited = vm.exited.then((r) => r);
			let ended: unknown = null;
			void exited.then((r) => { ended = r; });
			let why: "done" | "budget" | "wall" | "timeout" | "cancel" | "exited" | "drain" = "budget";
			let lastPoll = 0, lastArm = Date.now(), lastSample = 0, lastTick = Date.now(), lastLog = 0;
			// The clock probe: what Date.now(), performance.now() and the guest's clock reads did.
			const p0 = performance.now(), samples: number[][] = [];
			hop.samplesFormat = "[wallMs (Date.now), perfMs (performance.now), guestClockReads, realMoves, idleWallMs, guestLeadMs]";
			const deadline = j.startedAt + j.timeoutSec * 1000;
			for (;;) {
				await sleep(1000);
				if (ended) { why = "exited"; break; }
				// Writes made while the guest computes are held like the disk's saves (store.ts): the guest
				// waits at its next yield until they are durable. Unheld, a CPU-bound guest starved their
				// confirmation and the hop died with "storage operation exceeded timeout" (exceededWallTime).
				if (Date.now() - lastArm >= WATCHDOG_REARM_MS) { lastArm = Date.now(); await ctx.storage.setAlarm(lastArm + WATCHDOG_MS); this.#durable(); }
				const cpu = this.#cpuEst(a);
				{
					// Host turns: the gap since the last one, the kernel's yields and the disk's saves (in the log, which outlives a reset).
					const now = Date.now(), st = vm.stats() as unknown as { yields?: number; idles?: number; block?: unknown };
					if (now - lastTick > 3000 || now - lastLog >= 5000) {
						lastLog = now;
						console.log(`[job] ${j.vm} ${j.id} hop ${n} t=${now - t0} gap=${now - lastTick} cpu=${cpu} yields=${st.yields} idles=${st.idles} reads=${vclock.reads} block=${JSON.stringify(st.block)?.slice(0, 200)}`);
					}
					lastTick = now;
				}
				if (Date.now() - lastSample >= 10000 && samples.length < 80) {
					lastSample = Date.now();
					samples.push([lastSample - t0, Math.round(performance.now() - p0), vclock.reads, vclock.realMoves, vclock.idleNow() - a.idle0, Math.round(vclock.last - performance.now())]);
				}
				if (Date.now() - lastPoll >= 5000) {
					lastPoll = Date.now();
					const r = await within(vm.exec("/bin/sh", ["-c", `cat /data/job/${j.id}/rc 2>/dev/null; echo; tail -c ${j.outMax ?? TAIL} /data/job/${j.id}/out 2>/dev/null`], { maxBuffer: 1 << 20 }), 30000);
					if (r) {
						const nl = r.stdout.indexOf("\n");
						const rc = r.stdout.slice(0, nl).trim();
						const cur = this.#get(j.id);
						if (cur?.cancel) j.cancel = true;
						j.outTail = r.stdout.slice(nl + 1);
						this.#put({ ...j, cpuEstMs: j.cpuEstMs + cpu, rowsWritten: j.rowsWritten! + rowsNow() });
						this.#durable();
						if (rc !== "" && /^-?\d+$/.test(rc)) { j.rc = Number(rc); why = "done"; break; }
					}
				}
				if (j.cancel) { why = "cancel"; break; }
				if (this.#draining()) { why = "drain"; break; }
				if (j.crash && !j.crash.done && j.crash.hop === n && this.#cpuEst(a) >= j.crash.atMs) {
					j.crash.done = true;
					this.#put(j);
					await ctx.storage.sync();
					const hog: Uint8Array[] = [];
					for (;;) hog.push(new Uint8Array(16 << 20).fill(1));
				}
				if (Date.now() > deadline) { why = "timeout"; break; }
				if (this.#cpuEst(a) >= budget) { why = "budget"; break; }
				if (Date.now() - t0 >= HOP_WALL_MS) { why = "wall"; break; }
			}
			const cpu = this.#cpuEst(a);
			Object.assign(hop, {
				wallMs: Date.now() - t0, cpuEstMs: cpu, idleWallMs: vclock.idleNow() - a.idle0, idleWaits: vclock.idleWaits,
				clockReads: vclock.reads, realMoves: vclock.realMoves, maxLeadMs: Math.round(vclock.maxLeadMs), trigger: why,
				perfMs: Math.round(performance.now() - p0), samples,
			});
			j.cpuEstMs += cpu;
			hop.rowsWritten = rowsNow();
			try { hop.disk = this.#d.diskStats?.(); } catch { /* diagnostics only */ }
			if (why === "done") {
				a.phase = "finishing";
				await within(vm.exec("/bin/sync"), 60000);
				// A save that failed (the isolate reset under it, a storage error) lost writes the guest saw succeed: the
				// job is not done. The hop errors, so the next one rolls the disk back to the checkpoint and replays.
				notSynced(await vm.sync(), disk, "job end");
				const r = await within(vm.exec("/bin/sh", ["-c", `tail -c ${j.outMax ?? TAIL} /data/job/${j.id}/out`], { maxBuffer: 1 << 20 }), 30000);
				if (r) j.outTail = r.stdout;
				await this.#storeHopTel(vm, j, n, hop);
				vm.dispose({ code: 0, reason: "job done" });
				Object.assign(hop, { end: "done", rc: j.rc, totalWallS: Math.round((Date.now() - j.startedAt) / 1000) });
				this.#hopLog(j, hop);
				// The disk now holds the job's final state: no rollback.
				clearJournal(sql);
				j.rowsWritten! += rowsNow();
				await this.#end(j, "done");
				// The log's overwritten blocks (store.ts compactLog): the job's journal is closed now.
				const cm = typeof j.config?.compactMiB === "number" ? j.config.compactMiB : 64;
				try { hop.compact = cm ? await compactLog(ctx.storage, { minDeadBytes: cm << 20 }) : null; } catch (e) { console.log(`[job] compact: ${e}`); }
				return;
			}
			if (why === "exited" || why === "cancel" || why === "timeout") {
				try { vm.dispose({ code: 1, reason: why }); } catch {}
				Object.assign(hop, { end: why, exit: ended });
				j.rowsWritten! += rowsNow();
				this.#hopLog(j, hop);
				await this.#end(j, why === "exited" ? "failed" : why === "cancel" ? "cancelled" : "timeout",
					why === "exited" ? `the kernel ended: ${JSON.stringify(ended)}` : why === "timeout" ? `wall time limit of ${j.timeoutSec} s` : "cancelled by request");
				return;
			}
			a.phase = "snapshotting";
			j.hop!.phase = "snapshotting";
			this.#put(j);
			await this.#storeHopTel(vm, j, n, hop);
			// Never checkpoint a machine whose disk lost writes: its memory would say they happened.
			notSynced(await vm.sync(), disk, "checkpoint");
			await ctx.storage.setAlarm(Date.now() + WATCHDOG_MS + 120000);
			const s = await this.#checkpoint(vm, j, hop);
			Object.assign(hop, s, { end: "checkpoint", cpuEstAtEndMs: this.#cpuEst(a), rowsWritten: rowsNow() });
			j.rowsWritten! += rowsNow();
			this.#put(j);
			this.#hopLog(j, hop);
			await ctx.storage.setAlarm(Date.now() + 500);
			await ctx.storage.sync();
		} catch (e) {
			// Not a reset (that never gets here): a boot, restore or snapshot error. Retry from the checkpoint.
			hop.end = "error";
			hop.error = String((e as Error).stack ?? e).slice(0, 1200);
			hop.logs = this.#log.slice(-20);
			try { vm?.dispose({ code: 1, reason: "hop error" }); } catch {}
			j.retries++;
			j.hop = null;
			this.#put(j);
			this.#hopLog(j, hop);
			if (j.retries > MAX_RETRIES) await this.#end(j, "failed", `hop ${n}: ${hop.error}`);
			else { await ctx.storage.setAlarm(Date.now() + 2000); await ctx.storage.sync(); }
		} finally {
			unpulse();
			starve.onStarve = null;
			// (Not starve.onReads = null: that is every kernel's in this isolate; unpulse() removed this hop's own.)
			if (admitted) this.#d.release?.(admitted);
			// Every way out (checkpoint, done, error): free the kernel (its memory) for the next hop in this isolate.
			try { vm?.dispose({ code: 0, reason: "hop ended" }); } catch {}
			this.#active = null;
		}
	}

	/** LOCAL kprof: write this hop's log/flame into GOLDEN at kprof/<key>-h<n>.*. */
	async #storeHopTel(vm: KernelInstance, j: Job, n: number, hop: Record<string, unknown>): Promise<void> {
		if (!j.telemetry || !this.#d.storeTelemetry) return;
		try {
			hop.telemetry = await this.#d.storeTelemetry(vm, `${j.telemetry.key}-h${n}`);
		} catch (e) {
			hop.telemetryError = String((e as Error).stack ?? e).slice(0, 400);
		}
	}

	/** Write the job's script and start it detached; its output and exit code go to /data/job/<id>/. */
	async #spawn(vm: KernelInstance, j: Job): Promise<string> {
		const dir = `/data/job/${j.id}`;
		const lines = ["cd /data || exit 1"];
		// Swap on in the job's own script, so it runs once per fresh start: a restored kernel already has it.
		if (j.swap) lines.push(`${swapLine(j.swap)} >/dev/null 2>&1 || echo "[job] swap not enabled"`);
		// The job's zswap knobs (store.ts guestPrelude: pool %, compressor), after swap.ts's defaults.
		if (j.config) lines.push(guestPreludeOf(j.config));
		for (const c of j.cmds) lines.push(`printf '+ %s\\n' ${q(c)}`, c, "__rc=$?; [ $__rc -eq 0 ] || exit $__rc");
		const script = lines.join("\n") + "\n";
		const sh = `sudo install -d -o user /data/job ${dir} && printf %s ${b64(script)} | base64 -d > ${dir}/run.sh && ` +
			`setsid sh -c 'sh ${dir}/run.sh > ${dir}/out 2>&1; echo $? > ${dir}/rc.tmp; mv ${dir}/rc.tmp ${dir}/rc' </dev/null >/dev/null 2>&1 & echo spawned $!`;
		const r = await vm.exec("/bin/sh", ["-c", sh]);
		if (r.exitCode !== 0) throw new Error(`spawn failed (${r.exitCode}): ${(r.stdout + r.stderr).slice(-500)}`);
		return r.stdout.trim();
	}

	/**
	 * Snapshot the machine into the other slot (rows written in several
	 * transactions straight from the live memory), then, in one transaction,
	 * make it current and clear the disk's undo journal.
	 */
	async #checkpoint(vm: KernelInstance, j: Job, hop: Record<string, unknown>): Promise<Record<string, unknown>> {
		const ctx = this.#d.ctx, sql = this.#sql;
		const slot = j.slot === 0 ? 1 : 0;
		const out: Record<string, unknown> = {};
		let lastErr = "";
		for (let attempt = 0; attempt < 6; attempt++) {
			const t0 = Date.now();
			try {
				await vm.snapshot({
					liveMemory: true,
					commitTimeoutMs: 180000,
					commit: async (s: KernelSnapshot) => {
						out.parkMs = Date.now() - t0;
						out.memoryBytes = s.memory.byteLength;
						out.freeBytes = s.freeBytes;
						sql.exec("DELETE FROM jobsnap WHERE slot = ?", slot);
						let rows = 0, bytes = 0;
						// Each part is a view of one reused buffer: SQLite copies it in at exec().
						// Writes up to an await are one implicit transaction; sync every ROWS_PER_TX rows.
						for (const p of encodeSnapshotParts(s, ROW)) {
							sql.exec("INSERT INTO jobsnap (slot, i, d) VALUES (?, ?, ?)", slot, rows++, p);
							bytes += p.length;
							if (rows % ROWS_PER_TX === 0) await ctx.storage.sync();
						}
						await ctx.storage.sync();
						const d = s.disks.find((x) => x.name === DATA_DISK);
						if (!d) throw new Error(`the snapshot has no ${DATA_DISK} disk (${s.disks.map((x) => x.name).join(", ")})`);
						const gen = d.gen;
						j.slot = slot;
						j.snapGen = gen;
						j.snapBytes = bytes;
						j.checkpoints++;
						j.retries = 0;
						j.hop = null;
						ctx.storage.transactionSync(() => {
							clearJournal(sql);
							sql.exec("DELETE FROM jobsnap WHERE slot = ?", 1 - slot);
							this.#put(j);
						});
						await ctx.storage.sync();
						Object.assign(out, { snapBytes: bytes, snapRows: rows, snapGen: gen, writeMs: Date.now() - t0 - (out.parkMs as number) });
					},
					hold: () => "stop",
				});
				out.snapMs = Date.now() - t0;
				out.snapAttempts = attempt + 1;
				return out;
			} catch (e) {
				lastErr = String((e as Error).message ?? e).slice(0, 300);
				const errs = (hop.snapErrors ??= []) as string[];
				errs.push(lastErr);
				if (/kernel has ended|not running/.test(lastErr)) break;
				await sleep(1500);
			}
		}
		throw new Error(`checkpoint failed: ${lastErr}`);
	}
}
