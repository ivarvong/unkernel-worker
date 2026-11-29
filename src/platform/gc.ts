// SPDX-License-Identifier: MIT
// Garbage collection for the CI platform: VM pools (each VM object's SQLite disk), golden disks and logs in R2.
// Policy (gcPlan): delete what is older than maxAgeDays and not in use, but always keep
//   - the current pool of every repo (the one its latest run used) and any pool a running CI run holds;
//   - every golden that is current or candidate, or that a queued/running run uses; goldens the platform did not
//     build ("foreign": not named plat-*) are only reported, never deleted;
//   - logs of runs younger than logDays.
// A plan is always computed first; deleting needs GC_EXECUTE=1 on the Worker AND {execute: true} in the request.
// VM disks are deleted through VM.diskWipe() (index.ts), which only the platform's own VM Worker has so far.

export interface PoolRec { pool: string; repo: string; kind: string; vm_prefix: string; shards: number; golden: string | null; created: number; last_used: number; vms: string[] }
export interface GcOpts { maxAgeDays?: number; logDays?: number; now?: number }
export interface GcItem { kind: "pool" | "builder" | "golden" | "logs" | "foreign-pool"; name: string; action: "delete" | "keep"; why: string; bytes: number | null; bytesNote?: string; ageDays: number | null; vms?: string[]; repo?: string }

const DAY = 86400_000;
const age = (t: number | null | undefined, now: number) => (t ? Math.round(((now - t) / DAY) * 10) / 10 : null);

export async function gcPlan(state: { pools: PoolRec[]; current: Record<string, string>; goldens: Array<Record<string, unknown>>; activeGoldens: unknown[]; runs: Array<Record<string, unknown>>; busyPools: unknown[] },
	bucket: R2Bucket | undefined, sizeOf: (vm: string) => Promise<number | null>, opts: GcOpts = {}): Promise<{ items: GcItem[]; totals: Record<string, { count: number; bytes: number }> }> {
	const now = opts.now ?? Date.now(), maxAge = (opts.maxAgeDays ?? 3) * DAY, logAge = (opts.logDays ?? 30) * DAY;
	const items: GcItem[] = [];
	const currentPools = new Set(Object.values(state.current));
	for (const p of state.pools) {
		let bytes = 0, known = 0;
		for (const vm of p.vms) { const b = await sizeOf(vm); if (b !== null) { bytes += b; known++; } }
		const keep = currentPools.has(p.pool) ? "the current pool of " + p.repo : state.busyPools.includes(p.pool) ? "a CI run holds it" : now - p.last_used < maxAge ? `used ${age(p.last_used, now)} d ago (< ${opts.maxAgeDays ?? 3} d)` : null;
		items.push({ kind: p.kind === "builder" ? "builder" : "pool", name: p.pool, repo: p.repo, vms: p.vms, action: keep ? "keep" : "delete", why: keep ?? `unused for ${age(p.last_used, now)} d`, bytes: known ? bytes : null, bytesNote: known < p.vms.length ? `${known}/${p.vms.length} VMs measured` : undefined, ageDays: age(p.last_used, now) });
	}
	if (bucket) {
		// Goldens: every golden/<name>/ prefix in the bucket, sized from its objects.
		const names = new Map<string, { bytes: number; uploaded: number }>();
		let cursor: string | undefined;
		do {
			const l = await bucket.list({ prefix: "golden/", cursor, limit: 1000 });
			for (const o of l.objects) {
				const n = o.key.split("/")[1]!;
				const e = names.get(n) ?? { bytes: 0, uploaded: 0 };
				e.bytes += o.size; e.uploaded = Math.max(e.uploaded, o.uploaded.getTime());
				names.set(n, e);
			}
			cursor = l.truncated ? l.cursor : undefined;
		} while (cursor);
		const known = new Map(state.goldens.map((g) => [g.name as string, g]));
		for (const [n, e] of names) {
			const g = known.get(n);
			let why: string | null = null;
			if (!n.startsWith("plat-")) why = "foreign (not built by the platform): report only";
			else if (!g) why = "plat- golden the registry does not know: report only";
			else if (g.state === "current" || g.state === "candidate") why = `${g.state} for ${g.repo}`;
			else if (state.activeGoldens.includes(n)) why = "a queued or running run uses it";
			else if (now - ((g.retired as number | null) ?? (g.finished as number | null) ?? e.uploaded) < maxAge) why = `${g.state} ${age((g.retired as number | null) ?? (g.finished as number | null) ?? e.uploaded, now)} d ago (< ${opts.maxAgeDays ?? 3} d)`;
			items.push({ kind: "golden", name: n, repo: g?.repo as string | undefined, action: why ? "keep" : "delete", why: why ?? `${g!.state}, ${age((g!.retired as number | null) ?? e.uploaded, now)} d old`, bytes: e.bytes, ageDays: age(e.uploaded, now) });
		}
		// Logs: logs/<run>/ prefixes, by the run's finish time.
		const runs = new Map(state.runs.map((r) => [r.id as string, r]));
		const byRun = new Map<string, { bytes: number; count: number }>();
		cursor = undefined;
		do {
			const l = await bucket.list({ prefix: "logs/", cursor, limit: 1000 });
			for (const o of l.objects) { const r = o.key.split("/")[1]!; const e = byRun.get(r) ?? { bytes: 0, count: 0 }; e.bytes += o.size; e.count++; byRun.set(r, e); }
			cursor = l.truncated ? l.cursor : undefined;
		} while (cursor);
		for (const [r, e] of byRun) {
			const run = runs.get(r);
			const t = (run?.finished as number | null) ?? (run?.created as number | null) ?? null;
			const keep = run && (run.state === "running" || !t || now - t < logAge);
			items.push({ kind: "logs", name: `logs/${r}/`, action: keep ? "keep" : "delete", why: keep ? `run ${run?.state} ${age(t, now)} d ago (< ${opts.logDays ?? 30} d)` : run ? `run finished ${age(t, now)} d ago` : "no such run in the registry", bytes: e.bytes, ageDays: age(t, now), bytesNote: `${e.count} objects` });
		}
	}
	return { items, totals: totals(items) };
}

export function totals(items: GcItem[]): Record<string, { count: number; bytes: number }> {
	const t: Record<string, { count: number; bytes: number }> = {};
	for (const i of items) { const k = `${i.action}:${i.kind}`; t[k] ??= { count: 0, bytes: 0 }; t[k].count++; t[k].bytes += i.bytes ?? 0; }
	return t;
}

/**
 * Pools that are not the platform's (e.g. the hand-run ones in the production VM namespace), with the same policy:
 * the newest pool per repo is kept, the rest older than maxAge are delete candidates. Inventory entries come from
 * the caller (object listing plus CI run records); sizes there are estimates the caller states.
 */
export function planForeign(inv: Array<{ pool: string; repo?: string; vms: string[]; lastUsed: number | null; bytes: number | null; bytesNote?: string; stored?: number }>, opts: GcOpts = {}): GcItem[] {
	const now = opts.now ?? Date.now(), maxAge = (opts.maxAgeDays ?? 3) * DAY;
	const newest = new Map<string, string>();
	for (const p of [...inv].sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0))) if (p.repo && !newest.has(p.repo)) newest.set(p.repo, p.pool);
	return inv.map((p) => {
		const cur = p.repo && newest.get(p.repo) === p.pool;
		const recent = p.lastUsed !== null && now - p.lastUsed < maxAge;
		// No record of when it was last used: never a delete candidate (it may be someone's work in progress).
		const why = cur ? `newest pool of ${p.repo}` : p.lastUsed === null ? "no run record: unknown age, kept" : recent ? `used ${age(p.lastUsed, now)} d ago` : null;
		return { kind: "foreign-pool" as const, name: p.pool, repo: p.repo, vms: p.vms, action: why ? "keep" as const : "delete" as const, why: why ?? `last run ${age(p.lastUsed, now)} d ago`, bytes: p.bytes, bytesNote: p.bytesNote, ageDays: age(p.lastUsed, now) };
	});
}

/** Carry out the deletes of a plan (pools via VM.diskWipe, goldens and logs from R2). */
export async function gcExecute(items: GcItem[], bucket: R2Bucket | undefined, wipe: (vm: string) => Promise<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
	const done: Array<Record<string, unknown>> = [];
	for (const i of items.filter((x) => x.action === "delete")) {
		try {
			if (i.kind === "pool" || i.kind === "builder") { for (const vm of i.vms ?? []) done.push({ vm, ...(await wipe(vm)) }); }
			else if ((i.kind === "golden" || i.kind === "logs") && bucket) {
				const prefix = i.kind === "golden" ? `golden/${i.name}/` : i.name;
				let cursor: string | undefined, n = 0;
				do { const l = await bucket.list({ prefix, cursor, limit: 1000 }); if (l.objects.length) await bucket.delete(l.objects.map((o) => o.key)); n += l.objects.length; cursor = l.truncated ? l.cursor : undefined; } while (cursor);
				done.push({ deleted: prefix, objects: n });
			}
		} catch (e) { done.push({ item: i.name, error: String((e as Error).message ?? e) }); }
	}
	return done;
}
