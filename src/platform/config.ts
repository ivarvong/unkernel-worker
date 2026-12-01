// SPDX-License-Identifier: MIT
// Pipeline config for unkernel CI (`.unkernel-ci.json` at the repo root, or a built-in one below), and the job
// generators that turn it into the job list ci.ts runs. Documented in src/platform/README.md.
//
// A config says three things:
//   cache   what goes into the repo's golden disk (Alpine packages, install commands, a compile-cache warm-up), and
//           which files key it: the golden is rebuilt when their content (or the cache section itself) changes;
//   jobs    an explicit list, and/or generators that expand from the checkout at the run's sha: an npm script's
//           `&&` chain, files matching a glob (any runner, `node --test`, vitest per file), vitest --shard i/N, or
//           slices of a JSON list (weighted by measured per-item times);
//   per-job memory, swap, timeout, mode (run: one invocation; job: save-and-resume), env and secrets.
import mplWeights from "./mpl-weights.json" with { type: "json" };
import { SWAP_FILE, swapLine } from "../swap.ts";

export interface JobOpts {
	/** Guest RAM in MiB (ci.ts steps it up 16 at a time on a guest OOM kill, to 128). */
	memoryMiB?: number;
	/** At least this much swap ("512M", "2G"): every boot already has /data/swapfile (swap.ts, 1 GiB by default) with zswap; "" keeps the default. */
	swap?: string;
	/** Wall seconds for one attempt. */
	timeoutSec?: number;
	/** "run": one /run/ invocation (300 s CPU, moved to the job API when it hits that); "job": save-and-resume from the start. */
	mode?: "run" | "job";
	maxHops?: number;
	env?: Record<string, string>;
	/** Estimated guest seconds; jobs run heaviest first, and over `autoJobModeAbove` they start in mode "job". */
	weight?: number;
}

export interface ExplicitJob extends JobOpts { name: string; run: string }
interface GenBase extends JobOpts { name?: string; exclude?: string[]; prefix?: string }
/** One job per `&&` part of an npm script (an `npm run x` part expands to x's own parts). Name template: {stem} {cmd} {i}. */
export interface ScriptGen extends GenBase { generate: "script"; script: string }
/** One job per file matching the glob(s). `run` is a template ({file} {stem} {dir}); name defaults to "{file}". */
export interface FilesGen extends GenBase { generate: "files"; glob: string | string[]; run: string }
/** `node --test <file>` per file. */
export interface NodeTestGen extends GenBase { generate: "node-test"; glob: string | string[]; args?: string }
/** vitest: one job per file (glob), or with `shards`, `vitest run --shard i/N`. `weights` is a JSON file of {file: ms}. */
export interface VitestGen extends GenBase { generate: "vitest"; glob?: string | string[]; shards?: number; args?: string; weights?: string }
/** Slices [start, end) of a JSON array in the repo, each under `budget` (sum of per-item weights), run with {start} {end}. */
export interface SlicesGen extends GenBase { generate: "slices"; list: string; run: string; budget: number; weights?: Record<string, number>; defaultItem?: number; guestPerUnit?: number; guestStart?: number; prepare?: string }
export type JobEntry = ExplicitJob | ScriptGen | FilesGen | NodeTestGen | VitestGen | SlicesGen;

export interface CacheConfig {
	/** Files whose content keys the golden disk (missing files count as empty). */
	key: string[];
	/** Alpine packages (the community repository is added). */
	apk: string[];
	/** Commands run in the checkout, one VM invocation each (e.g. "npm ci --ignore-scripts"). */
	install: string[];
	/** Commands run with NODE_COMPILE_CACHE=/data/w/cc, one invocation each; the cache is copied to tmpfs per job. */
	warm?: string[];
	/** git fetch --filter for the checkout (e.g. "blob:none"). */
	filter?: string;
	/** Guest MiB for the build steps (default 128) and swap for them (default "512M"). */
	memoryMiB?: number;
	swap?: string;
}

export interface PipelineConfig {
	version: 1;
	/** The branch the cron watches. */
	branch?: string;
	/** Checkout directory in the guest (default /data/w/<repo>). */
	workdir?: string;
	shards?: number;
	regions?: string[];
	cache: CacheConfig;
	/** Shell run before every job, in the checkout, after the checkout/swap/cache prelude (may export). */
	setup?: string[];
	defaults?: JobOpts;
	/** Weight (guest s) above which a job starts in mode "job". */
	autoJobModeAbove?: number;
	jobs: JobEntry[];
	/** By job name: merged into the generated job; `cmdPrefix` is prepended; `skip` drops it. */
	overrides?: Record<string, JobOpts & { cmdPrefix?: string; skip?: boolean }>;
	/** On failure (or always), these paths (relative to the checkout) are tarred and kept with the job. */
	artifacts?: { paths: string[]; when?: "failure" | "always"; maxMiB?: number };
	/** Names of per-repo secrets (PUT /ci/secrets/<repo>/<NAME>) exported into each job's environment. */
	secrets?: string[];
	/** Per run (all attempts): total busy minutes over every shard and job-API hops (default 360 and 400). */
	budget?: { busyMinutes?: number; hops?: number };
	/** The GitHub Actions workflow (file name) and job compared against (shadow comparison). */
	actions?: { workflow?: string; job?: string };
	/** Storage and memory knobs for every shard and job (store.ts DiskConfig: layout, dirtyBytes, overlay, ...). */
	disk?: Record<string, unknown>;
}

/** A job as ci.ts runs it, plus what the platform keeps beside it. */
export interface GenJob { name: string; cmd: string; memoryMiB: number; mode?: "run" | "job"; timeoutSec?: number; maxHops?: number; swap: string; env: Record<string, string>; weight: number; source: string }

export const DEFAULT_REGIONS = ["wnam", "enam", "weur", "eeur", "apac", "oc"];
const SWAP_DEFAULT = "512M";

// ---------------------------------------------------------------- example configs
// Configs for repos that carry no .unkernel-ci.json, written for three real projects: a TypeScript library with
// pixel-comparison tests (mpl), a language toolchain (tape) and a vitest project (ply). They are examples of the
// format: none is used unless the BUILTIN_CONFIGS var maps a repo to one ({"owner/name": "mpl"}; builtinFor()).

const MPL_SLICE_PREP = `mkdir -p test/scratch && sed -e "s#'\\.\\./#'../../#g" -e "s#from '\\./#from '../#" -e 's/^for (const name of names) {/for (const name of names.slice(Number(process.env["S"] ?? 0), Number(process.env["E"] ?? names.length))) {/' test/compare.ts > test/scratch/compare_slice.ts`;

export const EXAMPLES: Record<string, PipelineConfig> = {
	// mpl: `npm test` = check (typecheck, strict, lint) && test:oracle (a chain of node test files, the first of which,
	// compare.ts, is 477 pixel cases: sliced by measured time). Weights are measured guest seconds per case (mpl-weights.json).
	mpl: {
		version: 1,
		shards: 32,
		cache: {
			key: ["package-lock.json"],
			apk: ["git", "nodejs", "npm"],
			install: ["npm ci --ignore-scripts --no-audit --no-fund --maxsockets=1"],
			warm: ["node test/rc-svg.test.ts", `${MPL_SLICE_PREP} && mkdir -p fixtures/out && sudo mount -t tmpfs -o mode=1777 tmpfs fixtures/out && S=0 E=1 node test/scratch/compare_slice.ts`],
			filter: "blob:none",
		},
		setup: ["mkdir -p fixtures/out && sudo mount -t tmpfs -o mode=1777 tmpfs fixtures/out"],
		defaults: { memoryMiB: 96, swap: SWAP_DEFAULT, timeoutSec: 420, weight: 60 },
		autoJobModeAbove: 275,
		jobs: [
			{ name: "check:typecheck", run: "tsc -p .", weight: 200 },
			{ name: "check:strict", run: "node scripts/check_strict.ts" },
			{ name: "check:lint", run: "oxlint src test tools scripts bench examples --ignore-pattern 'tools/live/lib/**'" },
			{ generate: "script", script: "test:oracle", name: "test:{stem}", exclude: ["node test/compare.ts"] },
			{
				generate: "slices", list: "fixtures/ref/_index.json", name: "compare[{start}:{end}]", run: "S={start} E={end} node test/scratch/compare_slice.ts",
				budget: 900, weights: mplWeights as Record<string, number>, defaultItem: 120, guestPerUnit: 0.19, guestStart: 30, prepare: MPL_SLICE_PREP,
			},
		],
		overrides: {
			// More than one 300 s invocation (earlier runs): straight to the job API.
			...Object.fromEntries(["libm-equiv", "lean-core", "png-mem", "png-palette", "conic", "hidpi", "glyphcache", "examples", "annotate"].map((n) => [`test:${n}`, { mode: "job" as const, weight: 600 }])),
			// V8 needs ~1 GB of heap here (natively it aborts at 768 MB): 128 MiB, a 2 GiB swapfile, and its own heap flag.
			"test:issue14": { mode: "job", memoryMiB: 128, swap: "2048M", env: { NODE_OPTIONS: "--max-old-space-size=1100" }, weight: 700 },
		},
		artifacts: { paths: ["fixtures/out"], when: "failure", maxMiB: 16 },
		actions: { workflow: "ci.yml", job: "test" },
	},
	// tape: `npm test` = node proof/all.ts --quick; each part on its own with --only (the names are the part names).
	tape: {
		version: 1,
		shards: 16,
		cache: {
			key: ["package-lock.json", "service/package-lock.json", "mcp/package-lock.json"],
			apk: ["git", "nodejs-current", "npm"],
			install: ["npm ci --ignore-scripts --no-audit --no-fund --maxsockets=1", "cd service && npm ci --ignore-scripts --no-audit --no-fund --maxsockets=1", "cd mcp && npm ci --ignore-scripts --no-audit --no-fund --maxsockets=1"],
			warm: ["node proof/all.ts --only test/definition.ts --no-lock --jobs 1"],
		},
		// The guest /tmp is a ~48 MB RAM tmpfs: temp files go to the data disk (generality's tape/ply runs).
		setup: ["mkdir -p /data/w/tmp"],
		defaults: { memoryMiB: 96, swap: SWAP_DEFAULT, timeoutSec: 600, weight: 30, env: { TMPDIR: "/data/w/tmp" } },
		autoJobModeAbove: 200,
		jobs: [
			{ name: "format", run: "node proof/all.ts --only 'format:' --no-lock --jobs 1 --keep-going" },
			{ name: "types", run: "node proof/all.ts --only 'types:' --no-lock --jobs 1 --keep-going", weight: 300 },
			{ name: "lint", run: "node proof/all.ts --only 'lint:' --no-lock --jobs 1", weight: 100 },
			{ generate: "files", glob: "test/*.ts", exclude: ["test/harness.ts", "test/fail-exit.ts"], run: "node proof/all.ts --only {file} --no-lock --jobs 1", name: "{file}" },
		],
		actions: { workflow: "check.yml", job: "all" },
	},
	// ply: vitest, one job per test file (per-file times from test/durations.json order them), then the fuzz pins.
	ply: {
		version: 1,
		shards: 16,
		cache: {
			key: ["package-lock.json"],
			apk: ["git", "git-daemon", "nodejs", "npm"],
			install: ["npm ci --ignore-scripts --no-audit --no-fund --maxsockets=1", "./node_modules/.bin/tsc -p tsconfig.json"],
			warm: ["./node_modules/.bin/vitest run test/pure.test.js"],
		},
		// The guest /tmp is a ~48 MB RAM tmpfs (ply's git tests hit ENOSPC there): temp files go to the data disk.
		setup: ["mkdir -p /data/w/tmp", "git config --global user.name ply && git config --global user.email ply@example.com", "./node_modules/.bin/tsc -p tsconfig.json"],
		defaults: { memoryMiB: 96, swap: SWAP_DEFAULT, timeoutSec: 600, weight: 30, env: { TMPDIR: "/data/w/tmp", GIT_AUTHOR_NAME: "ply", GIT_AUTHOR_EMAIL: "ply@example.com", GIT_COMMITTER_NAME: "ply", GIT_COMMITTER_EMAIL: "ply@example.com" } },
		autoJobModeAbove: 200,
		jobs: [
			{ generate: "vitest", glob: "test/**/*.test.js", weights: "test/durations.json", name: "{file}" },
			{ name: "test:fuzz-pinned", run: "node test/fuzz/pinned.mjs" },
		],
		actions: { workflow: "ci.yml" },
	},
};

/** The example config `map` (the BUILTIN_CONFIGS var, JSON {"owner/name": "<EXAMPLES key>"}) assigns to `repo`, if any. */
export function builtinFor(repo: string, map: string | undefined): { key: string; config: PipelineConfig } | undefined {
	let m: Record<string, string> = {};
	try { if (map) m = JSON.parse(map) as Record<string, string>; } catch { return undefined; }
	const key = m[repo];
	const config = key === undefined ? undefined : EXAMPLES[key];
	return key !== undefined && config ? { key, config } : undefined;
}

// ---------------------------------------------------------------- validation

const MEM_MIN = 32, MEM_MAX = 128;

/** A config from JSON (the repo's file): the problems found, or the config. */
export function parseConfig(text: string): { config?: PipelineConfig; errors: string[] } {
	let c: unknown;
	try { c = JSON.parse(text); } catch (e) { return { errors: [`not JSON: ${(e as Error).message}`] }; }
	const errors = validate(c);
	return errors.length ? { errors } : { config: c as PipelineConfig, errors };
}

export function validate(c0: unknown): string[] {
	const e: string[] = [];
	const c = c0 as Partial<PipelineConfig>;
	if (!c || typeof c !== "object") return ["config must be an object"];
	if (c.version !== 1) e.push("version must be 1");
	if (!c.cache || !Array.isArray(c.cache.key) || !Array.isArray(c.cache.apk) || !Array.isArray(c.cache.install)) e.push("cache needs key[], apk[] and install[]");
	if (!Array.isArray(c.jobs) || !c.jobs.length) e.push("jobs must be a non-empty list");
	if (c.workdir !== undefined && !/^\/data\/[A-Za-z0-9._/-]+$/.test(c.workdir)) e.push("workdir must be under /data");
	if (c.shards !== undefined && !(Number.isInteger(c.shards) && c.shards >= 1 && c.shards <= 64)) e.push("shards: 1..64");
	const opts = (o: JobOpts | undefined, where: string) => {
		if (!o) return;
		if (o.memoryMiB !== undefined && !(o.memoryMiB >= MEM_MIN && o.memoryMiB <= MEM_MAX)) e.push(`${where}: memoryMiB ${MEM_MIN}..${MEM_MAX}`);
		if (o.swap !== undefined && o.swap !== "" && !/^\d{1,5}[MG]$/.test(o.swap)) e.push(`${where}: swap like "512M" or "2G"`);
		if (o.mode !== undefined && o.mode !== "run" && o.mode !== "job") e.push(`${where}: mode run|job`);
		if (o.timeoutSec !== undefined && !(o.timeoutSec > 0 && o.timeoutSec <= 7200)) e.push(`${where}: timeoutSec 1..7200`);
		for (const k of Object.keys(o.env ?? {})) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) e.push(`${where}: env name ${k}`);
	};
	opts(c.defaults, "defaults");
	for (const [i, j] of (c.jobs ?? []).entries()) {
		opts(j, `jobs[${i}]`);
		if ("generate" in j) {
			if (!["script", "files", "node-test", "vitest", "slices"].includes(j.generate)) e.push(`jobs[${i}]: unknown generator ${j.generate}`);
		} else if (typeof (j as ExplicitJob).name !== "string" || typeof (j as ExplicitJob).run !== "string") e.push(`jobs[${i}]: needs name and run (or generate)`);
	}
	for (const [n, o] of Object.entries(c.overrides ?? {})) opts(o, `overrides[${n}]`);
	if (c.disk !== undefined && (typeof c.disk !== "object" || c.disk === null || Array.isArray(c.disk))) e.push("disk must be an object (store.ts DiskConfig)");
	for (const s of c.secrets ?? []) if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(s)) e.push(`secrets: ${s} is not an env name`);
	return e;
}

// ---------------------------------------------------------------- generators

/** What a generator may read from the repo at the run's sha. */
export interface RepoView { files(): Promise<string[]>; read(path: string): Promise<string | null> }

/** Glob to RegExp: ** any depth, * within a segment, ? one char, {a,b} alternatives. */
export function globRe(g: string): RegExp {
	let s = "";
	for (let i = 0; i < g.length; i++) {
		const ch = g[i]!;
		if (ch === "*" && g[i + 1] === "*") { s += g[i + 2] === "/" ? "(?:.*/)?" : ".*"; i += g[i + 2] === "/" ? 2 : 1; }
		else if (ch === "*") s += "[^/]*";
		else if (ch === "?") s += "[^/]";
		else if (ch === "{") { const end = g.indexOf("}", i); s += "(?:" + g.slice(i + 1, end).split(",").map((x) => x.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|") + ")"; i = end; }
		else s += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${s}$`);
}
const globs = (g: string | string[] | undefined) => (Array.isArray(g) ? g : g ? [g] : []).map(globRe);

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const stemOf = (f: string) => (f.split("/").pop() ?? f).replace(/(\.(test|spec))?\.(m?[jt]s|tsx?|cjs)$/, "");
function tpl(t: string, v: Record<string, string | number>): string { return t.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? String(v[k]) : m)); }

/** The `&&` parts of npm script `name`, with `npm run x` parts expanded (depth-limited). */
function scriptParts(scripts: Record<string, string>, name: string, depth = 0): string[] {
	const s = scripts[name];
	if (s === undefined) throw new Error(`package.json has no script ${name}`);
	return s.split(/\s+&&\s+/).flatMap((p) => {
		const m = /^npm run ([\w:.-]+)$/.exec(p.trim());
		return m && depth < 4 ? scriptParts(scripts, m[1]!, depth + 1) : [p.trim()];
	});
}

async function expand(entry: JobEntry, repo: RepoView): Promise<Array<Omit<GenJob, "memoryMiB" | "swap" | "env" | "weight"> & JobOpts>> {
	if (!("generate" in entry)) return [{ ...entry, cmd: entry.run, source: "explicit" }];
	const { exclude = [], prefix = "" } = entry;
	const base = { memoryMiB: entry.memoryMiB, swap: entry.swap, timeoutSec: entry.timeoutSec, mode: entry.mode, maxHops: entry.maxHops, env: entry.env, weight: entry.weight };
	const strip = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
	const pick = async (g: string | string[] | undefined) => {
		const res = globs(g), ex = exclude.map((x) => (/[*?{]/.test(x) ? globRe(x) : null));
		return (await repo.files()).filter((f) => res.some((r) => r.test(f)) && !exclude.some((x, i) => (ex[i] ? ex[i]!.test(f) : x === f))).sort();
	};
	switch (entry.generate) {
		case "script": {
			const pkg = JSON.parse((await repo.read("package.json")) ?? "{}") as { scripts?: Record<string, string> };
			const parts = scriptParts(pkg.scripts ?? {}, entry.script).filter((p) => !exclude.includes(p) && !/^rm -rf /.test(p));
			return parts.map((p, i) => {
				const file = p.split(/\s+/).find((w) => /[\w-]+\/[\w./-]+\.\w+$/.test(w)) ?? `part${i}`;
				return { ...strip(base), name: tpl(entry.name ?? "{cmd}", { stem: stemOf(file), file, cmd: p, i }), cmd: prefix + p, source: `script ${entry.script}` };
			});
		}
		case "files":
			return (await pick(entry.glob)).map((f) => ({ ...strip(base), name: tpl(entry.name ?? "{file}", { file: f, stem: stemOf(f) }), cmd: prefix + tpl(entry.run, { file: shq(f), stem: stemOf(f), dir: f.split("/").slice(0, -1).join("/") || "." }), source: `files ${entry.glob}` }));
		case "node-test":
			return (await pick(entry.glob)).map((f) => ({ ...strip(base), name: tpl(entry.name ?? "{file}", { file: f, stem: stemOf(f) }), cmd: `${prefix}node --test ${entry.args ? entry.args + " " : ""}${shq(f)}`, source: `node-test ${entry.glob}` }));
		case "vitest": {
			const args = entry.args ? ` ${entry.args}` : "";
			if (entry.shards) return Array.from({ length: entry.shards }, (_, k) => ({ ...strip(base), name: tpl(entry.name && entry.name.includes("{i}") ? entry.name : "vitest {i}/{n}", { i: k + 1, n: entry.shards! }), cmd: `${prefix}vitest run --shard ${k + 1}/${entry.shards}${args}`, source: "vitest shards" }));
			let w: Record<string, number> = {};
			if (entry.weights) { try { w = JSON.parse((await repo.read(entry.weights)) ?? "{}"); } catch { w = {}; } }
			const wOf = (f: string) => { const v = w[f] ?? w[f.replace(/^test\//, "")] ?? (w as Record<string, unknown>)["./" + f]; const n = typeof v === "number" ? v : typeof v === "object" && v ? Number((v as { duration?: number; ms?: number }).duration ?? (v as { ms?: number }).ms) : NaN; return Number.isFinite(n) ? n : undefined; };
			return (await pick(entry.glob ?? "**/*.{test,spec}.{js,ts,mjs,mts}")).map((f) => {
				const ms = wOf(f);
				return { ...strip(base), ...(ms !== undefined && base.weight === undefined ? { weight: Math.round(20 + ms * 0.15) } : {}), name: tpl(entry.name ?? "{file}", { file: f, stem: stemOf(f) }), cmd: `${prefix}vitest run ${shq(f)}${args}`, source: "vitest files" };
			});
		}
		case "slices": {
			const list = JSON.parse((await repo.read(entry.list)) ?? "null") as unknown;
			if (!Array.isArray(list)) throw new Error(`${entry.list} is not a JSON array`);
			const names = list.map(String), wt = entry.weights ?? {}, d = entry.defaultItem ?? 1;
			const t = names.map((n) => wt[n] ?? d);
			const out: Array<[number, number, number]> = [];
			let a = 0, acc = 0;
			t.forEach((x, i) => { if (acc && acc + x > entry.budget) { out.push([a, i, acc]); a = i; acc = 0; } acc += x; });
			if (names.length) out.push([a, names.length, acc]);
			const per = entry.guestPerUnit ?? 1, st = entry.guestStart ?? 0;
			return out.map(([s, e, sum]) => ({ ...strip(base), weight: base.weight ?? Math.round(st + sum * per), name: tpl(entry.name ?? "{list}[{start}:{end}]", { start: s, end: e, list: entry.list }), cmd: (entry.prepare ? `${entry.prepare} && ` : "") + prefix + tpl(entry.run, { start: s, end: e }), source: `slices ${entry.list}` }));
		}
	}
}

/** Every job of `config` at the checkout `repo` shows, in run order (heaviest first). */
export async function generateJobs(config: PipelineConfig, repo: RepoView): Promise<GenJob[]> {
	const d = config.defaults ?? {};
	const jobs: GenJob[] = [];
	for (const entry of config.jobs) {
		for (const j of await expand(entry, repo)) {
			const o = config.overrides?.[j.name];
			if (o?.skip) continue;
			const env = { ...(d.env ?? {}), ...(j.env ?? {}), ...(o?.env ?? {}) };
			const g: GenJob = {
				name: j.name, cmd: (o?.cmdPrefix ?? "") + j.cmd, source: j.source,
				memoryMiB: o?.memoryMiB ?? j.memoryMiB ?? d.memoryMiB ?? 96,
				swap: o?.swap ?? j.swap ?? d.swap ?? "",
				env, weight: o?.weight ?? j.weight ?? d.weight ?? 60,
			};
			const mode = o?.mode ?? j.mode ?? d.mode;
			if (mode) g.mode = mode;
			else if (config.autoJobModeAbove && g.weight > config.autoJobModeAbove) g.mode = "job";
			const to = o?.timeoutSec ?? j.timeoutSec ?? d.timeoutSec;
			if (to) g.timeoutSec = to;
			const mh = o?.maxHops ?? j.maxHops ?? d.maxHops;
			if (mh) g.maxHops = mh;
			jobs.push(g);
		}
	}
	const seen = new Set<string>();
	for (const j of jobs) { if (seen.has(j.name)) throw new Error(`duplicate job name ${j.name}`); seen.add(j.name); }
	// Job-API jobs first (they take longest), then by weight; stable otherwise.
	return jobs.map((j, i) => ({ j, i })).sort((a, b) => (Number(b.j.mode === "job") - Number(a.j.mode === "job")) || (b.j.weight - a.j.weight) || (a.i - b.i)).map((x) => x.j);
}

// ---------------------------------------------------------------- the golden disk's key and build steps

/** The golden key: sha-256 over the cache section and the content of each key file (12 hex). */
export async function cacheKey(config: PipelineConfig, read: (p: string) => Promise<string | null>): Promise<{ hash: string; files: Record<string, number | null> }> {
	const enc = new TextEncoder(), parts: Uint8Array[] = [enc.encode(JSON.stringify(config.cache) + "\0")];
	const files: Record<string, number | null> = {};
	for (const f of config.cache.key) {
		const t = await read(f);
		files[f] = t === null ? null : t.length;
		parts.push(enc.encode(`${f}\0${t ?? ""}\0`));
	}
	const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
	let o = 0;
	for (const p of parts) { all.set(p, o); o += p.length; }
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
	return { hash: [...h].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12), files };
}

export interface BuildStep { name: string; cmd: string; expect: string; timeoutSec: number; memoryMiB: number }

/**
 * Every VM boot already has swap on (swap.ts: /data/swapfile, 1 GiB by default, zswap). A size here ("512M", "2G")
 * makes sure that swapfile is at least that big (it is replaced only if smaller), so a job never gets a second one.
 */
const swapOn = (size: string) => { const m = /^(\d+)([MG]?)$/i.exec(size.trim()); return m ? `${swapLine(Number(m[1]) * (m[2]!.toUpperCase() === "G" ? 1024 : 1))}; ` : ""; };

/** The golden build for `repoUrl` at `sha` (from the config). */
export function buildSteps(config: PipelineConfig, repoUrl: string, sha: string, workdir: string): BuildStep[] {
	const c = config.cache, mem = c.memoryMiB ?? 128, sw = swapOn(c.swap ?? SWAP_DEFAULT);
	const pre = `cd ${shq(workdir)} 2>/dev/null && rm -f .git/index.lock .git/shallow.lock; cd /; `;
	const steps: BuildStep[] = [
		{ name: "pkgs", timeoutSec: 290, memoryMiB: mem, expect: "PKGS_OK", cmd: `grep -q community /etc/apk/repositories || echo https://dl-cdn.alpinelinux.org/alpine/v3.24/community | sudo tee -a /etc/apk/repositories >/dev/null; for i in 1 2 3 4 5; do sudo apk update -q; sudo apk add -q ${c.apk.map(shq).join(" ")} 2>&1 | tail -3 && command -v git >/dev/null && break; echo "apk retry $i"; sleep 5; done; git --version; node --version; npm --version && echo PKGS_OK` },
		{ name: "npmrc", timeoutSec: 120, memoryMiB: mem, expect: "NPMRC_OK", cmd: "npm config set registry http://192.0.2.80/https/registry.npmjs.org/ && npm config set fund false && npm config set audit false && npm config set update-notifier false && git config --global user.name ci && git config --global user.email ci@example.com && git config --global advice.detachedHead false && echo NPMRC_OK" },
		{ name: "clone", timeoutSec: 290, memoryMiB: mem, expect: `HEAD=${sha}`, cmd: `sudo mkdir -p /data/w && sudo chown user /data/w && rm -rf ${shq(workdir)} && mkdir -p ${shq(workdir)} && cd ${shq(workdir)} && git init -q && git remote add origin ${shq(repoUrl)} && git fetch -q --depth 1 ${c.filter ? `--filter=${c.filter} ` : ""}origin ${sha} && git checkout -q FETCH_HEAD && echo HEAD=$(git rev-parse HEAD) && git ls-files | wc -l && [ -z "$(git status --porcelain)" ] && du -sh .` },
		...c.install.map((cmd, i) => ({ name: `install${i + 1}`, timeoutSec: 290, memoryMiB: mem, expect: "INSTALL_OK", cmd: `${sw}cd ${shq(workdir)} && export PATH="$PWD/node_modules/.bin:$PATH" && (${cmd}) > /tmp/step.log 2>&1; rc=$?; tail -c 1500 /tmp/step.log; npm cache clean --force 2>/dev/null; [ $rc = 0 ] && echo INSTALL_OK` })),
		...(c.warm ?? []).map((cmd, i) => ({ name: `warm${i + 1}`, timeoutSec: 290, memoryMiB: mem, expect: "WARM_OK", cmd: `${sw}cd ${shq(workdir)} && export PATH="$PWD/node_modules/.bin:$PATH" && mkdir -p /data/w/cc && export NODE_COMPILE_CACHE=/data/w/cc && (${cmd}) > /tmp/step.log 2>&1; rc=$?; tail -c 1000 /tmp/step.log; sync; du -sh /data/w/cc; [ $rc = 0 ] && echo WARM_OK` })),
		{ name: "prep", timeoutSec: 200, memoryMiB: mem, expect: "PREP_OK", cmd: `sudo swapoff ${SWAP_FILE} 2>/dev/null; sudo rm -f ${SWAP_FILE}; cd ${shq(workdir)} && git status --porcelain | head; sudo rm -rf /var/cache/apk/* ~/.npm/_cacache; du -sh ${shq(workdir)}; df -h /data | tail -1; sync; echo PREP_OK` },
	];
	return steps.map((s) => ({ ...s, cmd: pre + s.cmd }));
}

/** Repo layers chained on the previous commit's repo layer before the next one is built on the dependencies layer. */
export const LAYER_FLATTEN = 8;
export type LayerStepName = "toolchain" | "deps" | "repo";
/** One layer of the CI golden (layers.ts): its step name, the inputs in its id, and the build steps run on its parent. */
export interface LayerSpec { step: LayerStepName; inputs: Record<string, string>; steps: BuildStep[] }

/**
 * The CI golden as a chain of layers on the base image: toolchain (packages, npm and git config) -> dependencies
 * (a checkout at `sha`, the install commands and the compile-cache warm-up; keyed by `lockKey`, the cache key over
 * the cache section and the lockfiles, so another commit with the same lockfile reuses it) -> the repo at `sha`
 * (a fetch + checkout on whatever it is built on: the dependencies layer or the previous commit's repo layer).
 * Every layer ends with the prep step (swap off, caches dropped), so no swapfile is ever in a layer.
 */
export function layerSpecs(config: PipelineConfig, repoUrl: string, sha: string, workdir: string, lockKey: string): LayerSpec[] {
	const all = buildSteps(config, repoUrl, sha, workdir);
	const named = (re: RegExp) => all.filter((s) => re.test(s.name));
	const prep = named(/^prep$/), mem = config.cache.memoryMiB ?? 128;
	const fetch = `cd ${shq(workdir)} 2>/dev/null && rm -f .git/index.lock .git/shallow.lock; cd ${shq(workdir)} && git fetch -q --depth 1 ${config.cache.filter ? `--filter=${config.cache.filter} ` : ""}origin ${sha} && git checkout -q -f FETCH_HEAD && echo HEAD=$(git rev-parse HEAD) && git status --porcelain | head -3 && du -sh .git`;
	const cmds = (ss: BuildStep[]) => ss.map((s) => s.cmd.split(sha).join("<sha>")).join("\n");
	const tool = named(/^(pkgs|npmrc)$/), deps = named(/^(clone|install\d+|warm\d+)$/);
	return [
		{ step: "toolchain", inputs: { cmds: cmds(tool) }, steps: [...tool, ...prep] },
		{ step: "deps", inputs: { lock: lockKey, repo: repoUrl, cmds: cmds(deps) }, steps: [...deps, ...prep] },
		{ step: "repo", inputs: { repo: repoUrl, sha }, steps: [{ name: "checkout", timeoutSec: 290, memoryMiB: mem, expect: `HEAD=${sha}`, cmd: fetch }, ...prep] },
	];
}

// ---------------------------------------------------------------- one job's command in the guest

export interface ComposeCtx { sha: string; workdir: string; filter?: string; setup: string[]; artifacts?: PipelineConfig["artifacts"] }

/** Markers around an artifact tarball (base64) at the start of a job's full log; registry.ts splits them out. */
export const ART_BEGIN = "::unkernel-ci-artifact begin::", ART_END = "::unkernel-ci-artifact end::";
/** Bytes of base64 artifact and of log in one attempt's output (together under ci.ts FULL_LOG). */
export const ART_MAX_B64 = 300_000, LOG_MAX = 620_000;

/**
 * The command ci.ts runs for a job (its #wrap adds `cd <workdir> && (...) > /tmp/ci.out 2>&1` and, with fullLogs,
 * returns all of /tmp/ci.out in the VM's reply): check out the sha if the shard's disk has another one, turn on
 * swap, copy the warm compile cache to tmpfs, export env, run the setup and the job into /tmp/ci.job; then print,
 * on failure, the artifact tarball (base64 between markers) and then the job's log, so the reply's last lines are
 * the job's. Nothing leaves the guest over the network: the log comes back in the RPC reply to unkernel-ci, which
 * alone holds R2. Secrets arrive as the exec's environment (VM.selftest opts.env), never in this string.
 */
export function composeCmd(j: GenJob, x: ComposeCtx): string {
	const L: string[] = [];
	L.push("__ci_job() {");
	L.push(`  echo "[ci] job ${j.name.replace(/["$`\\]/g, "_")} at $(date -u +%FT%TZ)"`);
	L.push(`  export PATH="$PWD/node_modules/.bin:$PATH" CI=true UNKERNEL_CI=1`);
	L.push(`  if [ "$(git rev-parse HEAD 2>/dev/null)" != ${x.sha} ]; then echo "[ci] checkout ${x.sha}"; git fetch -q --depth 1 ${x.filter ? `--filter=${x.filter} ` : ""}origin ${x.sha} && git checkout -q -f FETCH_HEAD || { echo "[ci] checkout failed"; return 98; }; fi`);
	L.push(`  echo "[ci] HEAD $(git rev-parse HEAD)"`);
	if (j.swap) L.push(`  ${swapOn(j.swap).trim()} free -m | tail -2`);
	L.push(`  if [ -d /data/w/cc ]; then rm -rf /tmp/cc; cp -r /data/w/cc /tmp/cc && export NODE_COMPILE_CACHE=/tmp/cc; fi`);
	for (const [k, v] of Object.entries(j.env)) L.push(`  export ${k}=${shq(v)}`);
	for (const s of x.setup) L.push(`  { ${s}; } || { echo "[ci] setup failed: ${s.slice(0, 60).replace(/["$`\\]/g, "_")}"; return 96; }`);
	L.push(`  echo "[ci] run: ${j.cmd.slice(0, 200).replace(/["$`\\]/g, "_")}"`);
	L.push(`  ${j.cmd}`);
	L.push("}");
	L.push(`__ci_t0=$(date +%s); ( __ci_job ) > /tmp/ci.job 2>&1 < /dev/null; __rc=$?; echo "[ci] exit $__rc after $(( $(date +%s) - __ci_t0 )) s" >> /tmp/ci.job`);
	const a = x.artifacts;
	if (a?.paths.length) {
		const cond = a.when === "always" ? "true" : '[ "$__rc" != 0 ]';
		L.push(`if ${cond}; then tar czf /tmp/ci.art.tgz ${a.paths.map(shq).join(" ")} 2>/dev/null; if [ -s /tmp/ci.art.tgz ]; then base64 /tmp/ci.art.tgz > /tmp/ci.art.b64; if [ $(wc -c < /tmp/ci.art.b64) -le ${ART_MAX_B64} ]; then echo "${ART_BEGIN}"; cat /tmp/ci.art.b64; echo "${ART_END}"; else echo "[ci] artifact of $(wc -c < /tmp/ci.art.tgz) bytes is over the ${Math.round(ART_MAX_B64 * 0.75 / 1024)} KiB limit: not kept"; fi; fi; fi`);
	}
	L.push(`__ci_n=$(wc -c < /tmp/ci.job); if [ "$__ci_n" -gt ${LOG_MAX} ]; then echo "[ci] log is $__ci_n bytes: its first $((__ci_n - ${LOG_MAX})) bytes are not kept"; fi; tail -c ${LOG_MAX} /tmp/ci.job`);
	L.push("exit $__rc");
	return L.join("\n");
}
