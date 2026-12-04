// SPDX-License-Identifier: MIT
// CI job discovery from a repository's own GitHub Actions workflows (src/ci-server/run.ts runs the plan). Pure: the
// repository arrives as a file list (path -> content digest) plus the text of the few files discovery reads, so this
// module knows nothing about any particular repository.
//
// Supported subset: jobs.<id>.steps[].run, env (workflow, job, step), working-directory (step and defaults.run),
// strategy.matrix (cartesian product plus include/exclude), actions/checkout (the checkout), actions/setup-node (the
// image's node), and npm ci / npm install / pnpm install / yarn install (the job's dependency install). Everything else
// is reported as an unsupported step by name and makes its job "unsupported"; nothing is skipped silently.
//
// Fan-out: a step is one task, except a single-line `run:` that is a package.json script (npm run / npm test / pnpm /
// yarn) whose body is an `&&` chain: each link becomes its own task (recursively through nested scripts). A repo-side
// config (.unkernel/ci.json, or `config` in the request) may declare `split`s that replace one leaf command by a range
// of tasks. Placement: a leaf that is `node <file>` with no flags runs on knode (host V8); any other leaf runs in the
// guest with real node after the job's dependency install.
//
// Python: a job with actions/setup-python (python-version 3.12, 3.12.x, 3.x or none: the runtime pack's CPython 3.12) runs
// every task on placement "python": a 64 MiB VM with the wasm-native python3 (kwlibc, src/native-wasi.ts) and its stdlib
// on PATH (run.ts). A single-line `python[3] [-B] -m <module> [args]` step fans out into config.pythonShards tasks, each
// running the module through the split shim (py-split.ts) with only its share of the unittest suite (or pytest's
// collection). A step whose every line is `[python -m] pip install <named requirements>` is the job's install: the host
// materializes the pure-Python wheels (py-materialize.ts) and the VM gets them on PYTHONPATH (run.ts).
import { parse } from "yaml";
import { parseRequirement } from "./py-materialize.ts";

export type Placement = "knode" | "guest" | "python";
export type Task = {
	id: string; job: string; step: string; name: string;
	/** The shell command as the guest runs it (env assignments prefixed, `node` kept; run.ts swaps in knode). */
	cmd: string; cwd: string; env: Readonly<Record<string, string>>; placement: Placement;
	/** The script a knode task runs (repo path), or null: its input digest leaves out other tasks' entry scripts. */
	entry: string | null;
	/** Shell that must run first in the same VM (a split's prepare), or null. */
	prepare: string | null;
	/** A build step whose files the job's later tasks read (run.ts runs it first in their VMs): a link of a `pre<x>` hook or
	 * of a script named build/compile/prepare/bundle/dist (or `<name>:<x>`). GitHub runs a job's steps in one workspace. */
	produces: boolean;
};
export type StepStatus = "checkout" | "setup-node" | "setup-python" | "install" | "tasks" | "unsupported";
export type StepReport = { name: string; status: StepStatus; reason: string | null; tasks: readonly string[] };
/** pip: the PEP 508 requirements of a python job's `pip install` step (host-materialized), or null: an npm-family install. */
export type Install = { cmd: string; cwd: string; lockfile: string | null; pip: readonly string[] | null };
export type JobPlan = {
	id: string; name: string; workflow: string; matrix: Readonly<Record<string, string>> | null;
	steps: readonly StepReport[]; install: readonly Install[]; unsupported: readonly string[]; nodeVersion: string | null;
	/** actions/setup-python's python-version ("default" when it names none), or null: no setup-python, not a python job. */
	pythonVersion: string | null;
};
export type Plan = { jobs: readonly JobPlan[]; tasks: readonly Task[]; errors: readonly string[] };
export type Split = { command: string; prepare: string | null; run: string; entry: string | null; from: number; to: number; step: number };
/** skip: leaf commands (exact text) that are planned but not run (reported as "skipped", never silently passed).
 * sparseCheckout: knode shards get the checkout as small files plus size-only placeholders for large data files
 * (run.ts; a guest-side read of a placeholder sees zeros, so only for repos whose large files only knode reads). */
/** pythonShards: tasks a python job's `python -m <module>` step fans out into (1..MAX_PY_SHARDS, default PY_SHARDS). */
export type CiConfig = { setup: string | null; split: readonly Split[]; skip: readonly string[]; sparseCheckout: boolean; pythonShards: number };
export type RepoView = { has(path: string): boolean; text(path: string): string | null; list(): readonly string[] };

const INSTALL = /^(npm (ci|install|i)|pnpm (install|i)|yarn( install)?)( .*)?$/;
const NODE_EXT = /\.(m?js|cjs|m?ts|cts)$/;
const MAX_DEPTH = 8;
const MAX_MATRIX = 64;
const MAX_TASKS = 2000;
export const PY_SHARDS = 16, MAX_PY_SHARDS = 64;
/** Where run.ts puts the split shim (py-split.ts) in a python VM. */
export const PY_SPLIT_PATH = "/home/user/.ukpy/uksplit.py";
/** setup-python versions the runtime pack (CPython 3.12.16) answers for. */
const PY_VERSION_OK = /^(3|3\.x|3\.12|3\.12\.x|3\.12\.\d+)$/;
/** `python[3] [-B] -m <module> [plain args]`: the step the split shim can fan out. */
const PY_MODULE = /^python3?\s+(-B\s+)?-m\s+([A-Za-z_][A-Za-z0-9_.]*)((?:\s+[^\s'"`|;&$()<>\\]+)*)\s*$/;
/** A runner that is not Linux. */
const NOT_LINUX = /windows|macos/i;
/** `[python[3] -m ]pip[3] install [flags] <requirements>` (one line). */
const PIP_INSTALL = /^(?:python3?\s+-m\s+)?pip3?\s+install\s+(.+)$/;
/** pip flags that do not change what gets installed. */
const PIP_NOOP_FLAGS = new Set(["-U", "--upgrade", "-q", "--quiet", "--no-cache-dir", "--disable-pip-version-check", "--progress-bar=off", "--no-input"]);
/** A `pip install` line's requirements, or null when it is not only named requirements (paths, -r, -e, URLs, an index):
 * then the step stays a task. pip itself (`pip install -U pip`) is the installer, not a dependency, and is dropped. */
export function pipRequirements(line: string): string[] | null {
	const m = PIP_INSTALL.exec(line.trim());
	if (!m) return null;
	const words = [...m[1]!.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((w) => w[1] ?? w[2] ?? w[3]!);
	const out: string[] = [];
	for (const w of words) {
		if (w.startsWith("-")) { if (PIP_NOOP_FLAGS.has(w)) continue; return null; }
		if (/[/\\:@]/.test(w) || w === "." || w.endsWith(".whl")) return null;
		try { if (parseRequirement(w).name !== "pip") out.push(w); } catch { return null; }
	}
	return out;
}

const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : null);
const strMap = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(rec(v)).flatMap(([k, x]) => { const s = str(x); return s === null ? [] : [[k, s]]; }));

/** .unkernel/ci.json (or the request's config): { setup?: string, split?: [{ command, run, prepare?, entry?, range: [from, to, step] }],
 * skip?: string[] (<= 64), sparseCheckout?: boolean, pythonShards?: 1..64 }. */
export function parseConfig(v: unknown): CiConfig | string {
	const o = rec(v);
	const setup = o.setup === undefined ? null : str(o.setup);
	if (o.setup !== undefined && setup === null) return "config.setup: string";
	const raw = o.split === undefined ? [] : o.split;
	if (!Array.isArray(raw) || raw.length > 64) return "config.split: at most 64 entries";
	const split: Split[] = [];
	for (const s of raw.map(rec)) {
		const r = Array.isArray(s.range) ? s.range : [];
		const [from, to, step] = [r[0], r[1], r[2]].map((x) => (typeof x === "number" && Number.isInteger(x) ? x : NaN));
		if (typeof s.command !== "string" || typeof s.run !== "string" || !(from! >= 0 && to! > from! && step! > 0) || Math.ceil((to! - from!) / step!) > 256)
			return "config.split[]: { command: string, run: string, range: [from, to, step] (<= 256 tasks), prepare?: string, entry?: string }";
		split.push({ command: s.command, run: s.run, prepare: str(s.prepare), entry: str(s.entry), from: from!, to: to!, step: step! });
	}
	const skip = o.skip === undefined ? [] : o.skip;
	if (!Array.isArray(skip) || skip.length > 64 || !skip.every((x) => typeof x === "string" && x.length <= 500)) return "config.skip: string[] (<= 64, each <= 500 chars)";
	if (o.sparseCheckout !== undefined && typeof o.sparseCheckout !== "boolean") return "config.sparseCheckout: boolean";
	const ps = o.pythonShards === undefined ? PY_SHARDS : o.pythonShards;
	if (typeof ps !== "number" || !Number.isInteger(ps) || ps < 1 || ps > MAX_PY_SHARDS) return `config.pythonShards: 1..${MAX_PY_SHARDS}`;
	return { setup, split, skip: skip as string[], sparseCheckout: o.sparseCheckout === true, pythonShards: ps };
}

/** Every workflow file in the repo, or the one asked for. */
export function workflowPaths(repo: RepoView, workflow: string | null): readonly string[] {
	return workflow !== null ? [workflow] : repo.list().filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)).sort();
}

/** The cartesian product of strategy.matrix, then include/exclude; [null] if there is no matrix. */
export function expandMatrix(strategy: unknown): (Record<string, string> | null)[] | string {
	const m = rec(rec(strategy).matrix);
	if (!Object.keys(m).length) return [null];
	const axes = Object.entries(m).filter(([k]) => k !== "include" && k !== "exclude");
	if (axes.some(([, v]) => !Array.isArray(v))) return "strategy.matrix: only literal lists (no ${{ }} expressions)";
	let combos: Record<string, string>[] = [{}];
	for (const [k, vs] of axes) combos = combos.flatMap((c) => (vs as unknown[]).map((v) => ({ ...c, [k]: str(v) ?? JSON.stringify(v) })));
	if (!axes.length) combos = [];
	const ex = Array.isArray(m.exclude) ? m.exclude.map(strMap) : [];
	combos = combos.filter((c) => !ex.some((e) => Object.entries(e).every(([k, v]) => c[k] === v)));
	for (const inc of Array.isArray(m.include) ? m.include.map(strMap) : []) combos.push(inc);
	return combos.length > MAX_MATRIX ? `strategy.matrix: ${combos.length} combinations, at most ${MAX_MATRIX}` : combos;
}

/** ${{ matrix.k }} substituted; any other expression is left in place (the caller reports it). */
const subst = (s: string, matrix: Record<string, string> | null): string =>
	s.replace(/\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g, (all, k: string) => (matrix && k in matrix ? matrix[k]! : all));
const hasExpr = (s: string): boolean => s.includes("${{");

const join = (cwd: string, p: string): string => {
	const parts = (cwd === "." ? [] : cwd.split("/")).concat(p.split("/"));
	const out: string[] = [];
	for (const x of parts) { if (x === "" || x === ".") continue; if (x === "..") out.pop(); else out.push(x); }
	return out.join("/");
};

/** Leading VAR=value words of a shell command. */
function splitEnv(cmd: string): { env: string[]; rest: string } {
	const env: string[] = [];
	let rest = cmd.trim();
	for (let m = /^([A-Za-z_][A-Za-z0-9_]*=[^\s'"]*)\s+/.exec(rest); m; m = /^([A-Za-z_][A-Za-z0-9_]*=[^\s'"]*)\s+/.exec(rest)) { env.push(m[1]!); rest = rest.slice(m[0].length); }
	return { env, rest };
}

/** True if a command is a plain `a && b && c` chain we may split: no quotes, pipes, ;, ||, subshells or loops. */
const isPlainChain = (s: string): boolean => !/['"`|;$()<>\\\n]/.test(s.replace(/&&/g, ""));

type Leaf = { cmd: string; placement: Placement; entry: string | null; prepare: string | null; name: string; produces: boolean };
const BUILD_SCRIPT = /^(build|compile|prepare|bundle|dist)([:-].*)?$/;

/** The script name a package-manager command runs, or null. */
function scriptOf(cmd: string): { script: string; extra: string; npm: boolean } | null {
	const m = /^(?:npm (?:run(?:-script)?|run) ([A-Za-z0-9:._-]+)|npm (test|t)|pnpm (?:run )?([A-Za-z0-9:._-]+)|yarn (?:run )?([A-Za-z0-9:._-]+))(?:\s+--\s+(.*)|\s*)$/.exec(cmd.trim());
	if (!m) return null;
	const script = m[1] ?? (m[2] ? "test" : null) ?? m[3] ?? m[4] ?? null;
	return script === null ? null : { script, extra: m[5] ?? "", npm: m[3] === undefined };
}

/** Expand one command into leaves (tasks), following package.json scripts. */
function leaves(cmd: string, cwd: string, repo: RepoView, cfg: CiConfig, depth: number, produces: boolean): Leaf[] | string {
	const c = cmd.trim();
	if (depth > MAX_DEPTH) return `script nesting deeper than ${MAX_DEPTH}: ${c}`;
	const split = cfg.split.find((s) => s.command === c);
	if (split) {
		const out: Leaf[] = [];
		for (let a = split.from; a < split.to; a += split.step) {
			const b = Math.min(split.to, a + split.step);
			const run = split.run.replaceAll("{from}", String(a)).replaceAll("{to}", String(b));
			out.push({ cmd: run, placement: placementOf(run, cwd, repo, true), entry: split.entry ?? knodeEntry(c, cwd, repo, false), prepare: split.prepare, name: `${c} [${a}:${b}]`, produces });
		}
		return out;
	}
	const sc = scriptOf(c);
	if (sc) {
		const pkg = repo.text(join(cwd, "package.json"));
		let scripts: Record<string, unknown> = {};
		try { scripts = rec(rec(pkg === null ? {} : JSON.parse(pkg)).scripts); } catch { return `${join(cwd, "package.json")}: not JSON`; }
		const body = str(scripts[sc.script]);
		if (body === null) return `package.json has no script "${sc.script}"`;
		const full = sc.extra ? `${body} ${sc.extra}` : body;
		// npm (and yarn 1) run pre<name> and post<name> around a script; pnpm does not by default.
		const pre = sc.npm ? str(scripts[`pre${sc.script}`]) : null, post = sc.npm ? str(scripts[`post${sc.script}`]) : null;
		const chain = (x: string): string[] => (isPlainChain(x) ? x.split("&&") : [x]);
		const own = produces || BUILD_SCRIPT.test(sc.script);
		const links: [string, boolean][] = [...(pre === null ? [] : chain(pre).map((l): [string, boolean] => [l, true])), ...chain(full).map((l): [string, boolean] => [l, own]), ...(post === null ? [] : chain(post).map((l): [string, boolean] => [l, own]))];
		const out: Leaf[] = [];
		for (const [l, pr] of links) { const r = leaves(l, cwd, repo, cfg, depth + 1, pr); if (typeof r === "string") return r; out.push(...r); }
		return out;
	}
	return [{ cmd: c, placement: placementOf(c, cwd, repo, false), entry: knodeEntry(c, cwd, repo, false), prepare: null, name: c, produces }];
}

/** `node <file>` with no flags and a JS/TS file the repo has (or a prepare creates): knode. Anything else: guest. */
function knodeEntry(cmd: string, cwd: string, repo: RepoView, prepared: boolean): string | null {
	const { rest } = splitEnv(cmd);
	const m = /^node\s+([^\s-][^\s]*)(\s+[^\s]+)*\s*$/.exec(rest);
	if (!m || /['"`|;&$()<>\\]/.test(rest)) return null;
	const file = join(cwd, m[1]!);
	if (NODE_EXT.test(file)) return prepared || repo.has(file) ? file : null;
	// node's resolution of an entry without an extension: <x>.js, then <x>/index.js (knode resolves the same way).
	return [`${file}.js`, `${file}/index.js`].find((f) => repo.has(f)) ?? null;
}
const placementOf = (cmd: string, cwd: string, repo: RepoView, prepared: boolean): Placement => (knodeEntry(cmd, cwd, repo, prepared) === null ? "guest" : "knode");

/** A python job's leaves: a config split as for any job, a `python -m <module>` step as `shards` split-shim tasks, any
 * other command as it is; all on placement "python". */
function pythonLeaves(cmd: string, cfg: CiConfig): Leaf[] {
	const c = cmd.trim();
	const sp = cfg.split.find((s) => s.command === c);
	if (sp) {
		const out: Leaf[] = [];
		for (let a = sp.from; a < sp.to; a += sp.step) { const b = Math.min(sp.to, a + sp.step); out.push({ cmd: sp.run.replaceAll("{from}", String(a)).replaceAll("{to}", String(b)), placement: "python", entry: null, prepare: sp.prepare, name: `${c} [${a}:${b}]`, produces: false }); }
		return out;
	}
	const { env, rest } = splitEnv(c);
	const m = PY_MODULE.exec(rest);
	if (!m || cfg.pythonShards < 2) return [{ cmd: c, placement: "python", entry: null, prepare: null, name: c, produces: false }];
	const pre = env.length ? `${env.join(" ")} ` : "";
	return Array.from({ length: cfg.pythonShards }, (_, k): Leaf => ({
		cmd: `${pre}UK_SHARD=${k} UK_SHARDS=${cfg.pythonShards} python3 ${m[1] ?? ""}${PY_SPLIT_PATH} -m ${m[2]!}${m[3] ?? ""}`, placement: "python", entry: null, prepare: null, name: `${c} [${k + 1}/${cfg.pythonShards}]`, produces: false,
	}));
}

const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];

export function plan(repo: RepoView, workflow: string | null, only: readonly string[] | null, cfg: CiConfig): Plan {
	const jobs: JobPlan[] = [], tasks: Task[] = [], errors: string[] = [];
	for (const wf of workflowPaths(repo, workflow)) {
		const text = repo.text(wf);
		if (text === null) { errors.push(`${wf}: not in the repository`); continue; }
		let doc: Record<string, unknown>;
		try { doc = rec(parse(text)); } catch (e) { errors.push(`${wf}: YAML: ${String((e as Error).message).slice(0, 200)}`); continue; }
		const wfEnv = strMap(doc.env);
		const wfDir = str(rec(rec(doc.defaults).run)["working-directory"]);
		for (const [jid, jv] of Object.entries(rec(doc.jobs))) {
			const j = rec(jv);
			const mx = expandMatrix(j.strategy);
			// `jobs` names a job id, or one matrix combination's id (`build(3.12,ubuntu-latest)`).
			const ids = typeof mx === "string" ? [jid] : mx.map((m) => (m === null ? jid : `${jid}(${Object.values(m).join(",")})`));
			if (only !== null && !only.includes(jid) && !ids.some((x) => only.includes(x))) continue;
			if (typeof mx === "string") { jobs.push({ id: jid, name: jid, workflow: wf, matrix: null, steps: [], install: [], unsupported: [mx], nodeVersion: null, pythonVersion: null }); continue; }
			for (const matrix of mx) {
				const id = matrix === null ? jid : `${jid}(${Object.values(matrix).join(",")})`;
				if (only !== null && !only.includes(jid) && !only.includes(id)) continue;
				const unsupported: string[] = [];
				const runsOn = str(j["runs-on"]);
				if (runsOn !== null && NOT_LINUX.test(subst(runsOn, matrix))) unsupported.push(`runs-on: ${subst(runsOn, matrix)} (Linux runners only)`);
				if (j.uses !== undefined) unsupported.push(`job uses: ${str(j.uses)} (reusable workflows)`);
				if (j.services !== undefined) unsupported.push(`services: ${Object.keys(rec(j.services)).join(", ")}`);
				if (j.container !== undefined) unsupported.push("container:");
				const jobEnv = { ...wfEnv, ...strMap(j.env) };
				const jobDir = str(rec(rec(j.defaults).run)["working-directory"]) ?? wfDir;
				const steps: StepReport[] = [], install: Install[] = [];
				let nodeVersion: string | null = null, pythonVersion: string | null = null;
				const rawSteps = Array.isArray(j.steps) ? j.steps.map(rec) : [];
				rawSteps.forEach((s, i) => {
					const uses = str(s.uses), run = str(s.run);
					const sname = str(s.name) ?? (uses !== null ? uses : run !== null ? run.split("\n")[0]!.slice(0, 80) : `step ${i + 1}`);
					const bad = (reason: string) => { steps.push({ name: sname, status: "unsupported", reason, tasks: [] }); unsupported.push(`${sname}: ${reason}`); };
					if (s.if !== undefined) return bad(`if: ${str(s.if)} (conditions are not evaluated)`);
					if (uses !== null) {
						const a = uses.split("@")[0];
						if (a === "actions/checkout") { steps.push({ name: sname, status: "checkout", reason: null, tasks: [] }); return; }
						if (a === "actions/setup-node") { { const v = str(rec(s.with)["node-version"]); nodeVersion = v === null ? null : subst(v, matrix); } steps.push({ name: sname, status: "setup-node", reason: `node-version ${nodeVersion ?? "default"} -> the image's node (knode: host V8; guest: the image's node)`, tasks: [] }); return; }
						if (a === "actions/setup-python") {
							const v0 = str(rec(s.with)["python-version"]), v = v0 === null ? null : subst(v0, matrix);
							if (v !== null && !PY_VERSION_OK.test(v)) return bad(`python-version ${v} (the python runtime is CPython 3.12)`);
							pythonVersion = v ?? "default";
							steps.push({ name: sname, status: "setup-python", reason: `python-version ${pythonVersion} -> CPython 3.12.16 on kwlibc (wasm-native, the python runtime pack)`, tasks: [] });
							return;
						}
						return bad(`uses: ${uses} (only actions/checkout, actions/setup-node and actions/setup-python)`);
					}
					if (run === null) return bad("neither run: nor uses:");
					if (s.shell !== undefined && s.shell !== "bash" && s.shell !== "sh") return bad(`shell: ${str(s.shell)}`);
					const env = { ...jobEnv, ...strMap(s.env) };
					const cwd = join(".", subst(str(s["working-directory"]) ?? jobDir ?? ".", matrix)) || ".";
					const body = subst(run, matrix).trim();
					if (hasExpr(body) || Object.values(env).some(hasExpr)) return bad("${{ }} expression other than matrix.*");
					if (/\$GITHUB_(OUTPUT|ENV|PATH|STEP_SUMMARY)|\$\{GITHUB_(OUTPUT|ENV|PATH|STEP_SUMMARY)\}/.test(body)) return bad("writes $GITHUB_OUTPUT/ENV/PATH (step outputs are not supported)");
					const lines = body.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
					if (pythonVersion === null && lines.length === 1 && INSTALL.test(lines[0]!)) {
						const lock = LOCKFILES.map((f) => join(cwd, f)).find((f) => repo.has(f)) ?? null;
						install.push({ cmd: lines[0]!, cwd, lockfile: lock, pip: null });
						steps.push({ name: sname, status: "install", reason: lock === null ? "no lockfile" : `lockfile ${lock}`, tasks: [] });
						return;
					}
					const pips = pythonVersion === null || !lines.length ? [] : lines.map(pipRequirements);
					if (pips.length && pips.every((x) => x !== null)) {
						const reqs = pips.flat();
						install.push({ cmd: lines.join(" && "), cwd, lockfile: null, pip: reqs });
						steps.push({ name: sname, status: "install", reason: `pip: ${reqs.join(" ") || "(nothing besides pip)"} -> host-materialized pure-Python wheels`, tasks: [] });
						return;
					}
					const multi: Leaf = { cmd: `set -e\n${lines.join("\n")}`, placement: pythonVersion === null ? "guest" : "python", entry: null, prepare: null, name: sname, produces: false };
					const lv: Leaf[] | string = lines.length !== 1 ? [multi] : pythonVersion !== null ? pythonLeaves(lines[0]!, cfg) : leaves(lines[0]!, cwd, repo, cfg, 0, false);
					if (typeof lv === "string") return bad(lv);
					const tids: string[] = [];
					for (const l of lv) {
						if (tasks.length >= MAX_TASKS) { errors.push(`more than ${MAX_TASKS} tasks`); break; }
						const tid = `${id}/${i + 1}${lv.length > 1 ? `.${tids.length + 1}` : ""}`;
						tids.push(tid);
						tasks.push({ id: tid, job: id, step: sname, name: l.name, cmd: l.cmd, cwd, env, placement: l.placement, entry: l.entry, prepare: l.prepare, produces: l.produces });
					}
					steps.push({ name: sname, status: "tasks", reason: null, tasks: tids });
				});
				jobs.push({ id, name: subst(str(j.name) ?? jid, matrix), workflow: wf, matrix, steps, install, unsupported, nodeVersion, pythonVersion });
			}
		}
	}
	return { jobs, tasks, errors };
}
