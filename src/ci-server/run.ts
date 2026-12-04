// SPDX-License-Identifier: MIT
// CI server run coordinator (one Durable Object per run). POST /ci/runs {repo, sha, workflow?, jobs?, salt?, config?}
// starts a run; the alarm drives it: ingest the commit (codeload tarball -> CheckoutCache packs in R2 + a file index),
// discover jobs from the repo's workflows (discover.ts), look every task up in JobMemo, fan the misses out over 64 MiB
// VMs, fill the memo with passes, and keep per-task state, logs and an event list in this object's storage. Nothing
// here knows any repository: the plan is the repo's own workflows plus an optional .unkernel/ci.json (or the request's
// `config`).
import { DurableObject } from "cloudflare:workers";
import { plan, parseConfig, PY_SPLIT_PATH, type Install, type JobPlan, type Placement, type RepoView, type Task } from "./discover.ts";
import { summarize } from "../bench-api.ts";
import knodeB64 from "../knode/knode-bin.gen.ts";
import { cacheKey, materialize, type InstallScript } from "./materialize.ts";
import { depPacks, type PackRow } from "./dep-packs.ts";
import { binOnKnode, binsOf, GUEST_PLATFORM, type Bin } from "./bins.ts";
import { CACHE_VERSION } from "./cache-version.ts";
import { CODE_EXT, importGraph, type EdgeCache } from "./deps-graph.ts";
import { TarWriter } from "./materialize.ts";
import { PY_SPLIT } from "./py-split.ts";
import { sparseCheckoutCmd } from "./sparse.ts";
import { guestProgress } from "./guest-progress.ts";
import { pyCacheKey, pyMaterialize } from "./py-materialize.ts";
import { memoIndexPath, mergeMemoIndex, readMemoIndex, type IndexPut } from "./memo-index.ts";

/** The python runtime pack (tools/ci-runtime/pack.py): R2 ci/runtime/python3.json names the tar at deps/<depKey>.tar
 * (DepCache) and the sha256 of its data/py/bin/python3, which must be a bundled native slot's (src/native-tools.ts). */
export type PyRuntime = { depKey: string; python3: string };
const PY_RUNTIME_KEY = "ci/runtime/python3.json";
async function pyRuntime(r2: R2Bucket): Promise<PyRuntime | string> {
	const o = await r2.get(PY_RUNTIME_KEY);
	if (!o) return `no python runtime pack (R2 ${PY_RUNTIME_KEY}; tools/ci-runtime/pack.py)`;
	const v = await o.json<Record<string, unknown>>().catch(() => null);
	const ok = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
	return v !== null && ok(v.depKey) && ok(v.python3) ? { depKey: v.depKey, python3: v.python3 } : `${PY_RUNTIME_KEY}: not {depKey, python3} (64 hex each)`;
}

export type RunRequest = { repo: string; owner: string; name: string; sha: string; workflow: string | null; jobs: readonly string[] | null; salt: string; config: unknown; maxVMs: number; patch: readonly Patch[] };
/** An append to one repo file after checkout (a test edit or an injected failure), applied in every VM. */
export type Patch = { path: string; append: string };
type TaskState = "pending" | "cached" | "running" | "passed" | "failed" | "not-run" | "skipped";
/** keyScope "graph": the memo key covers the entry's import graph plus every non-code file (deps-graph.ts); "tree": every
 * file but other tasks' entries. nodeModules: whether a knode run gets the job's node_modules overlay. */
type TaskRow = { id: string; job: string; step: string; name: string; placement: Placement; state: TaskState; rc: number | null; ms: number | null; cached: boolean; vm: string | null; reason: string | null; key: string; keyScope: "graph" | "tree"; keyFiles: number; nodeModules: boolean;
	/** The job's earlier build tasks (discover.ts `produces`) this task's VM runs first, in order: GitHub runs a job's steps in one workspace. */
	producers: readonly string[] };
/** How a job's dependency install is delivered: a host-materialized tree (DepCache) or the command in the guest. */
type DepRow = { depKey: string; hit: boolean; ms: number; bytes: number; files: number; tarballs: number; peakBufferedBytes: number; scripts: readonly InstallScript[]; error: string | null; packs: PackRow | null };

type InstallRow = { job: string; cmd: string; cwd: string; lockfile: string | null; pip: readonly string[] | null; lockSha256: string | null; state: TaskState; rc: number | null; ms: number | null; vm: string | null; deps: DepRow | null };
type RunState = "queued" | "ingesting" | "running" | "passed" | "failed" | "unsupported" | "error";
type ShardRow = { vm: string; placement: Placement; tasks: number; startMs: number; endMs: number | null; setupOk: boolean | null; setupMs: number | null; reroutes: number; vmResets: number; loaderResets: number; recycles: number; replays: number; saveErrors: number; checkout: "full" | "sparse"; error: string | null };
type Run = {
	runId: string; req: RunRequest; state: RunState; error: string | null; createdAt: number; startedAt: number | null; finishedAt: number | null;
	versions: { start: string | null; end: string | null }; ingest: { ms: number; files: number; packed: boolean; bytes: number } | null;
	jobs: readonly (JobPlan & { state: RunState | "not-run" })[]; tasks: TaskRow[]; installs: InstallRow[]; shards: ShardRow[]; planErrors: readonly string[];
	knodeSha256: string; memo: MemoStats;
	/** The python runtime pack and split shim a python task ran with (null: the run has no python task). */
	python: { depKey: string; python3: string; splitSha256: string } | null;
	/** Where the run was submitted (the Worker's request.cf.colo) and where this object ran (its cdn-cgi/trace colo). */
	colo: { submit: string | null; run: string | null };
	/** Phase wall times (ms) before the shards: ingest, host deps, plan (placement, graphs, keys), memo lookups. */
	phases: { ingestMs: number; depsMs: number; planMs: number; memoMs: number } | null;
};
/** Memo counters. hits = cacheHits (Workers Caching served it) + r2Hits (JobMemo read R2 on a cache miss). */
type MemoStats = { lookups: number; hits: number; cacheHits: number; r2Hits: number; fills: number; fillErrors: number; index: MemoIndexRow };
/** The memo index (memo-index.ts) this run read and merged. "read": one R2 get answered every lookup; "fallback": the
 * read threw, so the keys went to JobMemo one by one. */
type MemoIndexRow = { mode: "read" | "fallback"; found: boolean; keys: number; bytes: number; hits: number; error: string | null; put: IndexPut | null };
/** One memo lookup: where a pass came from, or a miss. */
export type MemoHit = { key: string; source: "cache" | "r2" | "index" | "miss"; rc: number | null; ms: number | null };
export type MemoFetcher = { fetch(r: Request): Promise<Response> };
/** Look one key up in JobMemo. A 200 is a stored pass, from the cache (cf-cache-status HIT) or from R2 (a miss there). */
export async function memoLookup(memo: MemoFetcher, key: string): Promise<MemoHit> {
	const res = await memo.fetch(new Request(`https://ci-memo/memo/${key}`));
	if (!res.ok) { await res.body?.cancel(); return { key, source: "miss", rc: null, ms: null }; }
	const v = await res.json<{ rc?: number; ms?: number }>().catch(() => null);
	const source = (res.headers.get("cf-cache-status") ?? "").toUpperCase() === "HIT" ? "cache" : "r2";
	return v?.rc === 0 ? { key, source, rc: 0, ms: typeof v.ms === "number" ? v.ms : null } : { key, source: "miss", rc: null, ms: null };
}
/** The ingest index: every file's sha256, the texts discovery reads, the JS/TS sources the import graph reads (at most
 * CODE_MAX bytes in all; a file past it is left out, so a graph that reaches it is inexact), and the sparse checkout. */
type Index = { sha: string; mtime: number; files: Record<string, string>; texts: Record<string, string>; code: Record<string, string>; bytes: number; skel: Skel | null };
/** The knode shards' checkout as one tar (deps/<key>.tar, served by DepCache at the gateway's /ukdeps/<key>): files
 * under w/ with their bytes, except data files over SPARSE_MIN that knode reads from CheckoutCache, which are listed in
 * .uksparse ("<size>\t<path>") and created as holes of that size with the tree's mtime (.ukref). */
type Skel = { key: string; real: number; realBytes: number; sparse: number; sparseBytes: number; paths: readonly string[] };
type Env = { GOLDEN?: R2Bucket; VERSION?: { id?: string } };
type Exports = { JobMemo?: MemoFetcher; MemoLookup?: { lookup(keys: readonly string[]): Promise<MemoHit[]> } };
export type JobVm = {
	start(vm: string, spec: { cmds: string[]; memoryMiB: 64; timeoutSec: number; outMax: number }): Promise<{ status: number; body: Record<string, unknown> }>;
	status(vm: string, id: string): Promise<{ status: number; body: Record<string, unknown> }>;
	cancel(vm: string, id: string): Promise<unknown>;
};
export type RunVm = (vm: string, cmds: string[], timeoutSec: number, opts: { input: Uint8Array; outMax: number }, busyFail: boolean) => Promise<Record<string, unknown>>;

/** Limits. Ingest: the tarball is streamed; at most MAX_BYTES unpacked and MAX_FILES files, else the run errors. */
const MAX_BYTES = 512 << 20, MAX_FILES = 50000, PACK_MAX = 4 << 20, TEXT_MAX = 1 << 20, CODE_MAX = 16 << 20;
/** A sparse checkout's placeholder threshold (B): a non-code file larger than this (and packed) is a hole on the VM. */
const SPARSE_MIN = 16 << 10;
/** A shard's whole run in the VM (s), under the 15-minute alarm wall limit. */
const SHARD_TIMEOUT_S = 780;
/** Output kept per task (B): the tail of its log. The reply's outMax is a little more, so the RC line always survives. */
const LOG_TAIL = 15000, OUT_MAX = 16000;
/** isolateBusy: re-route a shard to a fresh VM name at most this often, then wait (the /run 180 s wait). */
const REROUTES = 8;
/** Memo lookups per MemoLookup batch (one RPC, its own invocation), and batches in flight at once: at most 160 keys. */
const MEMO_BATCH = 10, MEMO_BATCHES = 16;
/** A guest shard (/job) may run this long before it is cancelled; under the 15-min alarm. Its output tail (B). */
const GUEST_MAX_MS = 11 * 60_000, GUEST_OUT_MAX = 262144;
const SSE_MAX_MS = 14 * 60_000;
const ROOT = "/home/user/w";
/** A knode failure that real node would not have: workerd forbids code generation from strings in a dynamic worker, and
 * knode lacks some node builtins (prettier imports `v8`). Either reruns the task in the guest (real node). */
const NODE_BUILTINS = "assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring readline repl sea sqlite stream string_decoder sys test timers tls trace_events tty url util v8 vm wasi worker_threads zlib";
const KNODE_TO_GUEST = new RegExp(`Code generation from strings disallowed|Cannot find module '(node:)?(${NODE_BUILTINS.split(" ").join("|")})(/[a-z/_]+)?'`);
/** R2 multipart part size for a materialized tree (R2: >= 5 MiB, equal parts but the last). */
const DEP_PART = 8 << 20;
/** An install the host materializes: npm ci/install with an npm lockfile in the step's own directory. */
const hostInstall = (i: Install): boolean => i.lockfile !== null && /^npm (ci|install|i)( |$)/.test(i.cmd) && /(^|\/)(package-lock|npm-shrinkwrap)\.json$/.test(i.lockfile) && (i.cwd === "." ? !i.lockfile.includes("/") : i.lockfile.slice(0, i.lockfile.lastIndexOf("/")) === i.cwd);
/** Install scripts in npm's order, each in its package directory; a failure fails the install. */
const scriptCmds = (ss: readonly InstallScript[]): string[] => ss.flatMap((x) => (["preinstall", "install", "postinstall"] as const).flatMap((k) => (x.scripts[k] === undefined ? [] : [`( cd ${q(x.path)} && ${x.scripts[k]} )`])));

/** One file's bytes from a commit's CheckoutCache packs in R2 (manifest -> pack range). */
type CkManifest = { files: Record<string, [string, number, number]> };
/** The last 2 commits' manifests (a run reads one per task entry). */
const ckManifests = new Map<string, Promise<CkManifest>>();
/** The CheckoutCache id of a commit's packs (checkout/<id>/): versioned by CACHE_VERSION (64 hex; a bare 40-hex id is a
 * tree uploaded by tools/prod-bench.mjs). */
const ckIdOf = (sha: string): Promise<string> => sha256(`${CACHE_VERSION}\0checkout\0${sha}`);
async function checkoutFile(r2: R2Bucket, id: string, path: string): Promise<Uint8Array> {
	let mp = ckManifests.get(id);
	if (!mp) {
		mp = r2.get(`checkout/${id}/manifest`).then((m) => { if (!m) throw new Error(`checkout/${id}/manifest missing`); return m.json<CkManifest>(); });
		mp.catch(() => ckManifests.delete(id));
		if (ckManifests.size >= 2) ckManifests.delete(ckManifests.keys().next().value!);
		ckManifests.set(id, mp);
	}
	const e = (await mp).files[path];
	if (!e) throw new Error(`${path}: not in the checkout packs (over 4 MiB?)`);
	const o = await r2.get(`checkout/${id}/${e[0]}`, { range: { offset: e[1], length: e[2] } });
	if (!o) throw new Error(`checkout/${id}/${e[0]} missing`);
	return new Uint8Array(await o.arrayBuffer());
}

/** A lockfile's node_modules tree for the guest platform, in R2 at deps/<depKey>.tar (+ .json report). A hit is one R2
 * head. A miss materializes it (materialize.ts: fetch, verify, untar on the host) streaming into an R2 multipart upload
 * (DEP_PART parts, so this isolate holds one part plus the materializer's 16 MiB budget); any error aborts the upload, so
 * a partial tree is never stored under the key. */
async function depsFor(r2: R2Bucket, lock: Uint8Array): Promise<DepRow> {
	const depKey = await sha256(`${CACHE_VERSION}\0deps\0${await cacheKey(lock, GUEST_PLATFORM)}`);
	return treeFor(r2, depKey, async (w) => {
		const rep = await materialize(new TextDecoder().decode(lock), GUEST_PLATFORM, w);
		return { meta: { ...rep, platform: GUEST_PLATFORM }, bytes: rep.bytesOut, files: rep.files, tarballs: rep.tarballs, peakBufferedBytes: rep.peakBufferedBytes, scripts: rep.installScripts };
	}, (m) => ({ bytes: Number(m.bytesOut), files: Number(m.files), tarballs: Number(m.tarballs), peakBufferedBytes: Number(m.peakBufferedBytes), scripts: (m.installScripts ?? []) as InstallScript[] }));
}
/** A python job's `pip install` requirements as a pure-Python site tree (py-materialize.ts), in R2 at deps/<depKey>.tar
 * (+ .json report). The key is the requirement list, not the resolution: the first resolution is kept, as a lockfile
 * would keep it, until CACHE_VERSION changes. */
async function pyDepsFor(r2: R2Bucket, reqs: readonly string[]): Promise<DepRow> {
	const depKey = await sha256(`${CACHE_VERSION}\0pydeps\0${await pyCacheKey(reqs)}`);
	return treeFor(r2, depKey, async (w) => {
		const rep = await pyMaterialize(reqs, w);
		return { meta: rep, bytes: rep.bytesOut, files: rep.files, tarballs: rep.packages.length, peakBufferedBytes: rep.bytesIn, scripts: [] };
	}, (m) => ({ bytes: Number(m.bytesOut), files: Number(m.files), tarballs: Array.isArray(m.packages) ? m.packages.length : 0, peakBufferedBytes: Number(m.bytesIn), scripts: [] }));
}
type TreeStats = { bytes: number; files: number; tarballs: number; peakBufferedBytes: number; scripts: readonly InstallScript[] };
/** deps/<depKey>.tar: a hit is one R2 get + head; a miss streams produce's tar into an R2 multipart upload. */
async function treeFor(r2: R2Bucket, depKey: string, produce: (w: WritableStreamDefaultWriter<Uint8Array>) => Promise<TreeStats & { meta: object }>, fromMeta: (m: Record<string, unknown>) => TreeStats): Promise<DepRow> {
	const t0 = Date.now(), key = `deps/${depKey}.tar`;
	const meta = await r2.get(`deps/${depKey}.json`);
	if (meta && await r2.head(key)) return { depKey, hit: true, ms: Date.now() - t0, ...fromMeta(await meta.json<Record<string, unknown>>()), error: null, packs: null };
	const up = await r2.createMultipartUpload(key, { httpMetadata: { contentType: "application/x-tar" } });
	const parts: R2UploadedPart[] = [];
	let buf = new Uint8Array(DEP_PART), n = 0;
	const flush = async () => { parts.push(await up.uploadPart(parts.length + 1, buf.subarray(0, n))); buf = new Uint8Array(DEP_PART); n = 0; };
	const sink = new WritableStream<Uint8Array>({
		async write(c) { for (let o = 0; o < c.length;) { const k = Math.min(c.length - o, DEP_PART - n); buf.set(c.subarray(o, o + k), n); n += k; o += k; if (n === DEP_PART) await flush(); } },
	});
	const w = sink.getWriter();
	try {
		const { meta: m, ...st } = await produce(w);
		await w.close();
		if (n || !parts.length) await flush();
		await up.complete(parts);
		const ms = Date.now() - t0;
		await r2.put(`deps/${depKey}.json`, JSON.stringify({ ...m, ms }));
		return { depKey, hit: false, ms, ...st, error: null, packs: null };
	} catch (e) {
		await up.abort().catch(() => {});
		return { depKey, hit: false, ms: Date.now() - t0, bytes: 0, files: 0, tarballs: 0, peakBufferedBytes: 0, scripts: [], error: String((e as Error).message ?? e).slice(0, 500), packs: null };
	}
}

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
	if (typeof maxVMs !== "number" || !Number.isInteger(maxVMs) || maxVMs < 1 || maxVMs > 128) return "maxVMs: 1..128";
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

/** An R2 multipart upload behind a stream writer (DEP_PART parts: this isolate holds one part). abort() on any error,
 * so a partial object is never stored under the key. */
function r2Multipart(r2: R2Bucket, key: string): { writer: WritableStreamDefaultWriter<Uint8Array>; complete(): Promise<void>; abort(): Promise<void> } {
	const upP = r2.createMultipartUpload(key, { httpMetadata: { contentType: "application/x-tar" } });
	const parts: R2UploadedPart[] = [];
	let buf = new Uint8Array(DEP_PART), n = 0;
	const flush = async () => { parts.push(await (await upP).uploadPart(parts.length + 1, buf.subarray(0, n))); buf = new Uint8Array(DEP_PART); n = 0; };
	const writer = new WritableStream<Uint8Array>({
		async write(c) { for (let o = 0; o < c.length;) { const k = Math.min(c.length - o, DEP_PART - n); buf.set(c.subarray(o, o + k), n); n += k; o += k; if (n === DEP_PART) await flush(); } },
	}).getWriter();
	return {
		writer,
		async complete() { await writer.close(); if (n || !parts.length) await flush(); await (await upP).complete(parts); },
		async abort() { await writer.abort().catch(() => {}); await (await upP).abort().catch(() => {}); },
	};
}

/** Ingest a commit: stream codeload's tarball, index every regular file (sha256), keep the texts discovery reads, and
 * store CheckoutCache packs (<= 4 MiB, path order) + manifest under checkout/<sha>/ (the commit pins the tree). */
async function ingest(r2: R2Bucket, req: RunRequest, ckId: string): Promise<{ index: Index; packed: boolean }> {
	const ik = `ci/index/${ckId}.json`;
	const have = await r2.get(ik);
	if (have) return { index: await have.json<Index>(), packed: false };
	const res = await fetch(`https://codeload.github.com/${req.owner}/${req.name}/tar.gz/${req.sha}`);
	if (!res.ok || !res.body) throw new Error(`codeload: HTTP ${res.status}`);
	const rd = new Bytes(res.body.pipeThrough(new DecompressionStream("gzip")));
	const index: Index = { sha: req.sha, mtime: 0, files: {}, texts: {}, code: {}, bytes: 0, skel: null };
	let codeBytes = 0;
	const skelKey = await sha256(`${CACHE_VERSION}\0skel\0${ckId}`);
	const skelUp = r2Multipart(r2, `deps/${skelKey}.tar`);
	let tw: TarWriter | null = null;
	const skel = { real: 0, realBytes: 0, sparse: 0, sparseBytes: 0, paths: [] as string[], list: [] as string[], dirs: new Set<string>() };
	const skelDirs = async (path: string) => { const ps = path.split("/"); for (let k = 1; k < ps.length; k++) { const d = ps.slice(0, k).join("/"); if (!skel.dirs.has(d)) { skel.dirs.add(d); await tw!.dir(`w/${d}`); } } };
	const man: Record<string, [string, number, number]> = {};
	let pack: Uint8Array[] = [], packN = 0, packs = 0, longName: string | null = null, paxPath: string | null = null, nfiles = 0;
	const flush = async () => { if (!packN) return; const a = new Uint8Array(packN); let o = 0; for (const p of pack) { a.set(p, o); o += p.length; } await r2.put(`checkout/${ckId}/p${packs}`, a); packs++; pack = []; packN = 0; };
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
		const path = raw.split("/").slice(1).join("/");
		if (!path) continue;
		index.mtime ||= mtime;
		tw ??= new TarWriter(skelUp.writer, index.mtime);
		if (type === "2") { await skelDirs(path); await tw.symlink(`w/${path}`, cstr(h, 157, 100)); continue; }
		if (type === "g" || (type !== "0" && type !== "\0")) continue;
		if (++nfiles > MAX_FILES || (index.bytes += size) > MAX_BYTES) throw new Error(`repository over ${MAX_FILES} files or ${MAX_BYTES >> 20} MiB`);
		index.files[path] = await sha256(data);
		if (keepText(path) && size <= TEXT_MAX) index.texts[path] = new TextDecoder().decode(data);
		if (CODE_EXT.test(path) && size <= TEXT_MAX && codeBytes + size <= CODE_MAX) { index.code[path] = new TextDecoder().decode(data); codeBytes += size; }
		await skelDirs(path);
		if (size > SPARSE_MIN && size <= PACK_MAX && !CODE_EXT.test(path) && !/[\t\n\\]/.test(path)) { skel.sparse++; skel.sparseBytes += size; skel.paths.push(path); skel.list.push(`${size}\t${path}\n`); }
		else { skel.real++; skel.realBytes += size; await tw.file(`w/${path}`, octal(h, 100, 8) & 0o7777 || 0o644, size, [data]); }
		if (size > PACK_MAX) continue;
		if (packN + size > PACK_MAX && packN) await flush();
		man[path] = [`p${packs}`, packN, size]; pack.push(data.slice()); packN += size;
	}
	await flush();
	try {
		tw ??= new TarWriter(skelUp.writer, index.mtime);
		const list = new TextEncoder().encode(skel.list.join(""));
		await tw.file(".uksparse", 0o644, list.length, [list]);
		await tw.file(".ukref", 0o644, 0, []);
		await tw.end();
		await skelUp.complete();
		index.skel = { key: skelKey, real: skel.real, realBytes: skel.realBytes, sparse: skel.sparse, sparseBytes: skel.sparseBytes, paths: skel.paths };
	} catch (e) { await skelUp.abort(); console.log(`ingest: sparse checkout not stored: ${String((e as Error).message ?? e).slice(0, 300)}`); }
	await r2.put(`checkout/${ckId}/manifest`, JSON.stringify({ tree: ckId, mtime: index.mtime, files: man }));
	await r2.put(ik, JSON.stringify(index));
	return { index, packed: true };
}

const repoView = (ix: Index): RepoView => { const ps = Object.keys(ix.files); return { has: (p) => p in ix.files, text: (p) => ix.texts[p] ?? null, list: () => ps }; };

/** A task's input digest. With an exact import graph (deps-graph.ts): the graph's files plus every non-code file, so an
 * edit to a source file misses only the tasks that import it. Else every file's digest, minus other tasks' entry
 * scripts (a test edit misses only its own task). */
async function inputDigest(ix: Index, own: string | null, entries: ReadonlySet<string>, graph: ReadonlySet<string> | null): Promise<{ digest: string; files: number }> {
	const lines: string[] = [];
	for (const p of Object.keys(ix.files).sort()) if (graph === null ? !(entries.has(p) && p !== own) : graph.has(p) || !CODE_EXT.test(p)) lines.push(`${p}\0${ix.files[p]}\n`);
	return { digest: await sha256(lines.join("")), files: lines.length };
}

const terminal = (s: RunState): boolean => s === "passed" || s === "failed" || s === "unsupported" || s === "error";

/** The run coordinator; src/index.ts subclasses it as CIRun with the /run VM driver (runVm). */
export class CIRunBase extends DurableObject<Env> {
	runVm: RunVm | null = null;
	jobVm: JobVm | null = null;

	/** One guest shard as a /job: one shell script (setup, node, installs, prepares, tasks), polled every 5 s for at most
	 * GUEST_MAX_MS (then cancelled; its tasks fail with "timeout"). Per-task results are cut from the job's output by the
	 * UKTASK lines (guest-progress.ts) on every poll, so setup, installs and tasks show in the run's status and events as
	 * they finish, not only when the job ends (wave 12: a cold delaunator shard showed vm "", setupMs null and every step
	 * pending for 450-530 s). setupMs is the coordinator's view: shard start to the first poll that saw setup-ok (+<= 5 s).
	 * setup-ok must appear or every task is rc 96. */
	async #guestShard(r: Run, row: ShardRow, vm: string, setup: string, steps: { tag: string; cmd: string; done: (rc: number | null, ms: number | null, out: string, vm: string) => Promise<void> }[]): Promise<void> {
		row.vm = vm;
		await this.#put(r);
		await this.#event("shard", { vm, placement: "guest", via: "job", steps: steps.map((x) => x.tag) });
		const tags = steps.map((x) => x.tag), reported = new Set<number>();
		// Report what the output shows so far: setup-ok once, then each step once, in order, as its segment completes.
		const report = async (out: string, ended: boolean): Promise<void> => {
			const p = guestProgress(out, tags, ended);
			const setupNow = p.setupOk && row.setupOk !== true;
			if (setupNow) { row.setupOk = true; row.setupMs = Date.now() - row.startMs; await this.#event("setup", { vm, ok: true, ms: row.setupMs }); }
			const fresh = p.steps.flatMap((x, k) => (x === null || reported.has(k) ? [] : [[k, x] as const]));
			for (const [k, x] of fresh) { reported.add(k); await steps[k]!.done(x.rc, null, x.out, vm); }
			if (setupNow || fresh.length) await this.#put(r);
		};
		const jv = this.jobVm;
		let body: Record<string, unknown> = {}, err: string | null = null;
		if (!jv) err = "jobVm missing";
		else {
			const st = await jv.start(vm, { cmds: [[setup, ...steps.map((x) => x.cmd)].join("\n")], memoryMiB: 64, timeoutSec: GUEST_MAX_MS / 1000, outMax: GUEST_OUT_MAX });
			const id = typeof st.body.id === "string" ? st.body.id : null;
			if (id === null) err = `job start: HTTP ${st.status} ${JSON.stringify(st.body).slice(0, 300)}`;
			else await this.#event("guest-job", { vm, id });
			for (const t0 = Date.now(); id !== null && err === null;) {
				await new Promise((res) => setTimeout(res, 5000));
				body = (await jv.status(vm, id)).body;
				if (body.state !== "running") break;
				await report(typeof body.outTail === "string" ? body.outTail : "", false);
				if (Date.now() - t0 > GUEST_MAX_MS) { await jv.cancel(vm, id); err = `timeout: guest job still running after ${GUEST_MAX_MS / 1000} s (cancelled)`; }
			}
		}
		const out = typeof body.outTail === "string" ? body.outTail : "";
		const hops = Array.isArray(body.hopLog) ? body.hopLog.length : 0;
		row.recycles = hops; row.error = err ?? (typeof body.error === "string" ? body.error : body.state === "done" ? null : `job ${String(body.state)}`);
		row.vmResets = (JSON.stringify(body).match(/exceeded its CPU|exceeded its memory|was reset/g) ?? []).length;
		await report(out, true);
		if (row.setupOk !== true) row.setupOk = false;
		// The steps the output never completed: rc 96 without setup-ok, else no RC line (null).
		for (const [k, st] of steps.entries()) if (!reported.has(k)) await st.done(row.setupOk ? null : 96, null, row.setupOk ? "" : `setup failed (rc 96): ${row.error ?? ""} ${out.slice(-1500)}`, vm);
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

	async start(runId: string, req: RunRequest, submitColo: string | null = null): Promise<{ runId: string }> {
		const r: Run = { runId, req, state: "queued", error: null, createdAt: Date.now(), startedAt: null, finishedAt: null, versions: { start: this.env.VERSION?.id ?? null, end: null }, ingest: null, jobs: [], tasks: [], installs: [], shards: [], planErrors: [], knodeSha256: "", python: null, memo: { lookups: 0, hits: 0, cacheHits: 0, r2Hits: 0, fills: 0, fillErrors: 0, index: { mode: "read", found: false, keys: 0, bytes: 0, hits: 0, error: null, put: null } }, colo: { submit: submitColo, run: null }, phases: null };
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
			wallMs: r.startedAt === null ? null : now - r.startedAt, colo: r.colo ?? null, phases: r.phases ?? null, ingest: r.ingest, knodeSha256: r.knodeSha256, python: r.python ?? null, planErrors: r.planErrors,
			totals: {
				jobs: r.jobs.length, tasks: t.length, passed: t.filter((x) => x.state === "passed").length, cached: t.filter((x) => x.cached).length,
				failed: t.filter((x) => x.state === "failed").length, notRun: t.filter((x) => x.state === "not-run").length, ran: t.filter((x) => x.vm !== null).length,
				knode: t.filter((x) => x.placement === "knode").length, guest: t.filter((x) => x.placement === "guest").length, python: t.filter((x) => x.placement === "python").length,
				unsupportedSteps: r.jobs.reduce((a, j) => a + j.unsupported.length, 0), vms: r.shards.length, peakVMs: peak,
				reroutes: r.shards.reduce((a, s) => a + s.reroutes, 0), vmResets: r.shards.reduce((a, s) => a + s.vmResets, 0), loaderResets: r.shards.reduce((a, s) => a + s.loaderResets, 0),
				skipped: t.filter((x) => x.state === "skipped").length, saveErrors: r.shards.reduce((a, s) => a + (s.saveErrors ?? 0), 0),
				graphKeys: t.filter((x) => x.keyScope === "graph").length, noNodeModules: t.filter((x) => x.placement === "knode" && !x.nodeModules).length,
				recycles: r.shards.reduce((a, s) => a + s.recycles + s.replays, 0), setupFailures: r.shards.filter((s) => s.setupOk === false).length, memo: r.memo,
			},
			jobs: r.jobs.map((j) => ({ id: j.id, name: j.name, workflow: j.workflow, state: j.state, nodeVersion: j.nodeVersion, pythonVersion: j.pythonVersion ?? null, unsupported: j.unsupported, install: r.installs.filter((i) => i.job === j.id), steps: j.steps })),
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
		// This object's colo, next to the ingest (one small fetch, 5 s cap; "?" on failure).
		const coloP = fetch("https://www.cloudflare.com/cdn-cgi/trace", { signal: AbortSignal.timeout(5000) }).then((x) => x.text()).then((x) => /^colo=(.*)$/m.exec(x)?.[1]?.trim() ?? "?", () => "?");
		const ti = Date.now();
		const ckId = await ckIdOf(r.req.sha);
		const { index, packed } = await ingest(env.GOLDEN, r.req, ckId);
		r.ingest = { ms: Date.now() - ti, files: Object.keys(index.files).length, packed, bytes: index.bytes };
		await this.#event("ingested", r.ingest);
		const td = Date.now();
		// Config: the request's, else the repo's .unkernel/ci.json, else none.
		const rawCfg = r.req.config ?? (index.texts[".unkernel/ci.json"] ? JSON.parse(index.texts[".unkernel/ci.json"]) as unknown : {});
		const cfg = parseConfig(rawCfg);
		if (typeof cfg === "string") throw new Error(cfg);
		// A patched file's digest is sha256(its digest, the append): only the tasks that read it (by the entry rule) miss.
		for (const pt of r.req.patch) { if (!(pt.path in index.files)) throw new Error(`patch: ${pt.path} is not in the commit`); index.files[pt.path] = await sha256(`${index.files[pt.path]}\0${pt.append}`); }
		const p = plan(repoView(index), r.req.workflow, r.req.jobs, cfg);
		const knode = b64bytes(knodeB64);
		r.knodeSha256 = await sha256(knode);
		// Python tasks need the runtime pack; without it they cannot run, and the run fails (planErrors), never passes.
		const splitBytes = new TextEncoder().encode(PY_SPLIT);
		const pyrt = p.tasks.some((t) => t.placement === "python") ? await pyRuntime(env.GOLDEN) : null;
		r.planErrors = typeof pyrt === "string" ? [...p.errors, pyrt] : p.errors;
		const py = pyrt !== null && typeof pyrt !== "string" ? { ...pyrt, splitSha256: await sha256(splitBytes) } : null;
		r.python = py;
		const lockSha = async (i: Install): Promise<string | null> => (i.lockfile === null ? null : index.files[i.lockfile] ?? null);
		r.installs = [];
		for (const j of p.jobs) for (const i of j.install) r.installs.push({ job: j.id, cmd: i.cmd, cwd: i.cwd, lockfile: i.lockfile, pip: i.pip, lockSha256: await lockSha(i), state: j.unsupported.length ? "not-run" : "pending", rc: null, ms: null, vm: null, deps: null });
		// Host-side installs, once per lockfile (a hit is ~0 s; a miss materializes it here, before any VM starts).
		const depMemo = new Map<string, Promise<DepRow>>();
		const binMemo = new Map<string, Map<string, Bin>>();
		const pyDepMemo = new Map<string, Promise<DepRow>>();
		for (const ins of r.installs) {
			if (ins.state === "pending" && ins.pip !== null) {
				const pk = JSON.stringify([...ins.pip].sort());
				if (!pyDepMemo.has(pk)) pyDepMemo.set(pk, pyDepsFor(env.GOLDEN, ins.pip));
				ins.deps = await pyDepMemo.get(pk)!;
				await this.#event("deps", { job: ins.job, cwd: ins.cwd, pip: ins.pip, ...ins.deps });
				continue;
			}
			if (ins.state !== "pending" || ins.lockfile === null || !hostInstall(ins)) continue;
			const lf = ins.lockfile;
			if (!depMemo.has(lf)) depMemo.set(lf, checkoutFile(env.GOLDEN, ckId, lf).then((b) => { binMemo.set(lf, binsOf(new TextDecoder().decode(b))); return depsFor(env.GOLDEN!, b).then(async (d) => (d.error !== null ? d : { ...d, packs: await depPacks(env.GOLDEN!, d.depKey).catch((e2: unknown) => ({ ok: false as const, ms: 0, reason: String((e2 as Error).message ?? e2).slice(0, 300) })) })); }, (e) => ({ depKey: "", hit: false, ms: 0, bytes: 0, files: 0, tarballs: 0, peakBufferedBytes: 0, scripts: [], error: String((e as Error).message ?? e), packs: null })));
			ins.deps = await depMemo.get(lf)!;
			await this.#event("deps", { job: ins.job, cwd: ins.cwd, ...ins.deps, scripts: ins.deps.scripts.map((x) => x.path) });
		}
		const tp = Date.now();
		const unsup = new Set(p.jobs.filter((j) => j.unsupported.length).map((j) => j.id));
		const entries = new Set(p.tasks.flatMap((t) => (t.entry === null ? [] : [t.entry])));
		const byId = new Map<string, Task>(p.tasks.map((t) => [t.id, t]));
		// knode does not bridge node:test: a knode task whose entry script imports it runs in the guest instead.
		const NODE_TEST = /(from\s*|import\s*\(\s*|require\s*\(\s*)['"]node:test['"]/;
		const placeOf = new Map<string, Placement>();
		// A guest task that is one pure-JS bin of its directory's host tree runs on knode (host V8, not the 64 MiB guest).
		const cmdOf = new Map<string, string>();
		for (const t of p.tasks) {
			const ins = r.installs.find((i) => i.job === t.job && i.cwd === t.cwd && i.deps !== null && i.deps.error === null);
			const k = t.placement === "guest" && ins ? binOnKnode(t.cmd, binMemo.get(ins.lockfile!) ?? new Map()) : null;
			if (k !== null) { cmdOf.set(t.id, k); placeOf.set(t.id, "knode"); continue; }
			if (t.placement !== "knode" || t.entry === null || !(t.entry in index.files)) { placeOf.set(t.id, t.placement); continue; }
			// The indexed source when kept (no R2 read), else one range read.
			const src = index.code[t.entry] ?? await checkoutFile(env.GOLDEN, ckId, t.entry).then((b) => new TextDecoder().decode(b), () => "");
			placeOf.set(t.id, NODE_TEST.test(src) ? "guest" : "knode");
		}
		// Import graphs (deps-graph.ts) of the knode tasks' entry scripts: the memo key's scope and the node_modules overlay.
		const graphOf = new Map<string, ReturnType<typeof importGraph>>();
		const has = (q2: string) => q2 in index.files, code = (q2: string) => index.code[q2] ?? null;
		const edges: EdgeCache = new Map();
		for (const t of p.tasks) if (t.entry !== null && t.entry in index.files && !graphOf.has(t.entry)) graphOf.set(t.entry, importGraph(t.entry, has, code, edges));
		const skipped = new Set(cfg.skip);
		r.tasks = [];
		// Build tasks so far per job, with their keys: a later task of the job runs them first in its VM (a knode VM has no
		// real node, so a task after a guest-placed build runs in the guest), and its key includes theirs.
		const builds = new Map<string, { id: string; key: string; placement: Placement }[]>();
		for (const t0 of p.tasks) {
			const prods = builds.get(t0.job) ?? [];
			const place = placeOf.get(t0.id) ?? t0.placement;
			const t: Task = { ...t0, placement: place === "knode" && prods.some((x) => x.placement === "guest") ? "guest" : place, cmd: cmdOf.get(t0.id) ?? t0.cmd };
			byId.set(t.id, t);
			const deps = r.installs.filter((i) => i.job === t.job).map((i) => `${i.cmd}@${i.cwd}:${i.lockSha256}:${i.deps?.depKey ?? "guest"}`).join(",");
			const g = t.entry === null ? null : graphOf.get(t.entry) ?? null;
			const exact = g !== null && g.exact && t.placement === "knode";
			const dig = await inputDigest(index, t.entry, entries, exact ? new Set(g.files) : null);
			// A python task's key also has the runtime pack (python3 + stdlib + launcher) and the split shim it runs with.
			const key = await sha256(JSON.stringify([CACHE_VERSION, r.req.salt, r.req.repo, t.placement, t.cwd, t.cmd, t.env, t.prepare, cfg.setup, deps, r.knodeSha256, exact ? "graph" : "tree", dig.digest, ...(prods.length ? [prods.map((x) => x.key)] : []), ...(t.placement === "python" ? [["python", py?.depKey ?? null, py?.splitSha256 ?? null]] : [])]));
			if (t.produces) builds.set(t.job, [...prods, { id: t.id, key, placement: t.placement }]);
			const skip = skipped.has(t.name) || skipped.has(t.cmd);
			const noPy = t.placement === "python" && py === null;
			const state: TaskState = unsup.has(t.job) || noPy ? "not-run" : skip ? "skipped" : "pending";
			r.tasks.push({ id: t.id, job: t.job, step: t.step, name: t.name, placement: t.placement, state, rc: null, ms: null, cached: false, vm: null, reason: unsup.has(t.job) ? "job has unsupported steps" : noPy ? "no python runtime pack" : skip ? "skipped by config.skip" : null, key, keyScope: exact ? "graph" : "tree", keyFiles: dig.files, nodeModules: g === null || !g.closed || g.external, producers: prods.map((x) => x.id) });
		}
		r.jobs = p.jobs.map((j) => ({ ...j, state: "running" as const }));
		r.state = "running"; await this.#put(r);
		await this.#event("graph", { entries: graphOf.size, exact: [...graphOf.values()].filter((g) => g.exact).length, external: [...graphOf.values()].filter((g) => g.external).length, why: [...new Set([...graphOf.values()].flatMap((g) => (g.why === null ? [] : [g.why.replace(/^[^:]*: /, "")])))].slice(0, 20) });
		await this.#event("planned", { jobs: r.jobs.map((j) => j.id), tasks: r.tasks.length, skipped: r.tasks.filter((t) => t.state === "skipped").map((t) => t.id), unsupported: r.jobs.flatMap((j) => j.unsupported.map((u) => `${j.id}: ${u}`)) });

		// Memo lookups: one read of this (repo, salt)'s memo index (memo-index.ts) answers every key; a key it lacks runs.
		// If the read throws: batches of MEMO_BATCH keys through MemoLookup (one invocation each, MEMO_BATCHES in flight),
		// Workers Caching in front of JobMemo (never the Cache API), R2 behind it; straight to JobMemo if not exported.
		// A timer turn first: a Worker's clock stands still through CPU work, so without it the plan's CPU shows as memoMs.
		const tm = await new Promise<number>((res) => setTimeout(() => res(Date.now()), 0));
		const pending = r.tasks.filter((t) => t.state === "pending");
		const byKey = new Map(pending.map((t) => [t.key, t]));
		const idxPath = await memoIndexPath(r.req.repo, r.req.salt);
		const idx = await readMemoIndex(env.GOLDEN, idxPath).catch((e: unknown) => String((e as Error).message ?? e).slice(0, 300));
		const hits: MemoHit[] = [];
		// This run's passes, merged into the index once, at the end: fills as they finish, and (fallback) JobMemo hits.
		const passes = new Map<string, number | null>();
		if (typeof idx === "string") {
			r.memo.index = { ...r.memo.index, mode: "fallback", error: idx };
			const batches: string[][] = [];
			for (let i = 0; i < pending.length; i += MEMO_BATCH) batches.push(pending.slice(i, i + MEMO_BATCH).map((t) => t.key));
			const ml = ex.MemoLookup;
			await pool(batches, MEMO_BATCHES, async (b) => { hits.push(...(await (ml ? ml.lookup(b) : Promise.all(b.map((k) => memoLookup(memo, k)))))); });
		} else {
			r.memo.index = { ...r.memo.index, found: idx.found, keys: idx.keys.size, bytes: idx.bytes };
			for (const t of pending) { const ms = idx.keys.get(t.key); hits.push(ms === undefined ? { key: t.key, source: "miss", rc: null, ms: null } : { key: t.key, source: "index", rc: 0, ms }); }
		}
		for (const h of hits) {
			r.memo.lookups++;
			const t = byKey.get(h.key);
			if (h.source === "miss" || t === undefined) continue;
			r.memo.hits++;
			if (h.source === "index") r.memo.index.hits++; else { passes.set(h.key, h.ms); if (h.source === "cache") r.memo.cacheHits++; else r.memo.r2Hits++; }
			Object.assign(t, { state: "passed", rc: 0, ms: h.ms, cached: true });
		}
		r.colo = { ...r.colo, run: await coloP };
		r.phases = { ingestMs: td - ti, depsMs: tp - td, planMs: tm - tp, memoMs: Date.now() - tm };
		await this.#put(r);
		await this.#event("memo", { lookups: r.memo.lookups, hits: r.memo.hits, cacheHits: r.memo.cacheHits, r2Hits: r.memo.r2Hits, index: r.memo.index, colo: r.colo, phases: r.phases });

		// Shards: knode misses round-robin over at most maxVMs VMs (minus one per guest job); guest tasks of a job share
		// one VM, after the job's node install and dependency install.
		const todo = r.tasks.filter((t) => t.state === "pending");
		const guestJobs = [...new Set(todo.filter((t) => t.placement === "guest").map((t) => t.job))];
		const kn = todo.filter((t) => t.placement === "knode"), pyt = todo.filter((t) => t.placement === "python");
		// maxVMs less one per guest job (at least 2) is shared by knode and python tasks: half each when both have tasks.
		const free = Math.max(2, r.req.maxVMs - guestJobs.length);
		const nk = kn.length ? Math.max(1, Math.min(kn.length, pyt.length ? Math.floor(free / 2) : free)) : 0;
		const np = pyt.length ? Math.max(1, Math.min(pyt.length, free - nk)) : 0;
		const shards: { placement: Placement; job: string | null; tasks: TaskRow[] }[] = [];
		for (let i = 0; i < nk; i++) shards.push({ placement: "knode", job: null, tasks: kn.filter((_, k) => k % nk === i) });
		for (let i = 0; i < np; i++) shards.push({ placement: "python", job: null, tasks: pyt.filter((_, k) => k % np === i) });
		for (const j of guestJobs) shards.push({ placement: "guest", job: j, tasks: todo.filter((t) => t.placement === "guest" && t.job === j) });
		// A guest-run install (no host tree) runs only in its job's guest VM. A host tree is unpacked in every shard that
		// has a task of its job (knode reads node_modules from the guest's disk).
		const shardJobs = new Set(todo.map((t) => t.job));
		for (const ins of r.installs) if (ins.state === "pending" && !(ins.deps ? shardJobs.has(ins.job) : guestJobs.includes(ins.job))) ins.state = "not-run";
		const depCmd = (ins: InstallRow, scripts: boolean): string => [`wget -qO- http://192.0.2.80/ukdeps/${ins.deps!.depKey} | tar xf -`, ...(scripts ? scriptCmds(ins.deps!.scripts) : [])].join(" && ");

		// The checkout: codeload's tarball, or (config.sparseCheckout, knode shards) the sparse tar from the host, unless a
		// patch appends to a placeholder (its bytes would be zeros on the VM).
		const sk = index.skel;
		const sparse = cfg.sparseCheckout && sk !== null && !r.req.patch.some((pt) => sk.paths.includes(pt.path));
		const fullCheckout = `rm -rf ${ROOT}; mkdir -p ${ROOT} && cd ${ROOT} && wget -qO- https://codeload.github.com/${r.req.owner}/${r.req.name}/tar.gz/${r.req.sha} | tar xz --strip-components=1 || { echo checkout-failed; exit 98; }`;
		const checkoutCmd = !sparse ? fullCheckout : sparseCheckoutCmd(ROOT, sk.key);
		const setup = [
			`mkdir -p ~/.local/bin && cat > ~/.local/bin/knode.part && echo '${r.knodeSha256}  /home/user/.local/bin/knode.part' | sha256sum -c -s || { echo knode-sha-mismatch; exit 97; }`,
			`chmod 755 ~/.local/bin/knode.part && mv ~/.local/bin/knode.part ~/.local/bin/knode && sudo cp ~/.local/bin/knode /usr/local/bin/knode || exit 97`,
			checkoutCmd,
			...r.req.patch.map((pt) => `printf %s ${q(btoa(String.fromCharCode(...new TextEncoder().encode(pt.append))))} | base64 -d >> ${q(pt.path)} || exit 98`),
			cfg.setup === null ? "true" : `( ${cfg.setup} )`,
			"echo setup-ok",
		].join("; ");
		// Guest shards run as a /job (job.ts: hops that checkpoint before the 300 s CPU limit of one DO invocation), with no
		// knode: the first run on /run died on "Durable Object exceeded its CPU time limit" at 370 s (apk node + npm ci).
		const guestSetup = setup.replace(/^.*?exit 97; \}; chmod.*?\|\| exit 97; /, "").replace(checkoutCmd, fullCheckout);
		// Python shards (/run, one invocation): the split shim from stdin (sha256-checked), the runtime pack from DepCache
		// unpacked at / (the wasm-native launcher, python3, its stdlib), the launcher's binfmt for this boot, then the checkout.
		const pyBin = "/home/user/.ukpy", pySplitDir = PY_SPLIT_PATH.slice(0, PY_SPLIT_PATH.lastIndexOf("/"));
		const pySetup = py === null ? "echo no-python-runtime; exit 97" : [
			`mkdir -p ${pySplitDir} ${pyBin} && cat > ${PY_SPLIT_PATH}.part && echo '${py.splitSha256}  ${PY_SPLIT_PATH}.part' | sha256sum -c -s && mv ${PY_SPLIT_PATH}.part ${PY_SPLIT_PATH} || { echo uksplit-sha-mismatch; exit 97; }`,
			`cd / && wget -qO- http://192.0.2.80/ukdeps/${py.depKey} | sudo tar xf - && sudo sh /data/wasm/install.sh && ln -sf /data/py/bin/python3 ${pyBin}/python3 && ln -sf /data/py/bin/python3 ${pyBin}/python || { echo python-runtime-failed; exit 97; }`,
			fullCheckout,
			...r.req.patch.map((pt) => `printf %s ${q(btoa(String.fromCharCode(...new TextEncoder().encode(pt.append))))} | base64 -d >> ${q(pt.path)} || exit 98`),
			cfg.setup === null ? "true" : `( export PATH=${pyBin}:$PATH; ${cfg.setup} )`,
			"echo setup-ok",
		].join("; ");
		const wrap = (tag: string, cwd: string, envs: Readonly<Record<string, string>>, cmd: string, extraPath = "") => {
			const dir = cwd === "." ? ROOT : `${ROOT}/${cwd}`;
			const ev = Object.entries(envs).map(([k, v]) => `${k}=${q(v)}`).join(" ");
			return `cd ${q(dir)} && export CI=true PATH=${q(`${extraPath}${dir}/node_modules/.bin:${ROOT}/node_modules/.bin:${pyBin}`)}:$PATH ${ev}; { ${cmd}\n} > ~/o 2>&1; rc=$?; echo "UKTASK ${tag} RC=$rc"; tail -c ${LOG_TAIL} ~/o`;
		};
		const ckEnv = `KNODE_CHECKOUT=${ckId}@${ROOT}`;
		// A host tree with CheckoutCache packs is knode's overlay (KNODE_DEPS; 0 B of it on the VM's disk), else unpacked.
		// A python job's host-materialized pip tree: unpacked at PY_PIP/<depKey> (site/ on PYTHONPATH, bin/ on PATH).
		const pipDir = (k: string): string => `${pyBin}/pip/${k}`;
		const pipOf = (job: string): InstallRow[] => r.installs.filter((i) => i.job === job && i.pip !== null && i.deps !== null && i.deps.error === null);
		const pyEnvOf = (job: string, envs: Readonly<Record<string, string>>): Readonly<Record<string, string>> => { const ks = pipOf(job).map((i) => pipDir(i.deps!.depKey)); return ks.length ? { ...envs, PYTHONPATH: [...ks.map((d) => `${d}/site`), ...(envs.PYTHONPATH === undefined ? [] : [envs.PYTHONPATH])].join(":") } : envs; };
		const pyPathOf = (job: string): string => pipOf(job).map((i) => `${pipDir(i.deps!.depKey)}/bin:`).join("");
		const overlaid = (ins: InstallRow): boolean => ins.deps !== null && ins.deps.error === null && ins.deps.packs !== null && ins.deps.packs.ok;
		const depsEnv = (job: string): string => { const xs = r.installs.filter((i) => i.job === job && overlaid(i)).map((i) => `${i.deps!.depKey}@${i.cwd === "." ? ROOT : `${ROOT}/${i.cwd}`}`); return xs.length ? ` KNODE_DEPS=${xs.join(",")}` : ""; };
		// node_modules only for a task whose import graph has an external import (or is inexact): a Loader isolate with
		// no overlay holds no dependency manifest.
		const nmOf = new Map(r.tasks.map((t) => [t.id, t.nodeModules]));
		const knodeCmd = (t: Task) => t.cmd.replace(/^((?:[A-Za-z_][A-Za-z0-9_]*=[^\s'"]*\s+)*)node\s/, `$1${ckEnv}${nmOf.get(t.id) === false ? "" : depsEnv(t.job)} knode `);
		const rcOf = (out: string, tag: string): number | null => { const m = new RegExp(`UKTASK ${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} RC=(\\d+)`).exec(out); return m ? Number(m[1]) : null; };

		const fill = async (t: TaskRow): Promise<void> => {
			const val = btoa(JSON.stringify({ rc: 0, ms: t.ms, vm: t.vm, at: Date.now() }));
			const res = await memo.fetch(new Request(`https://ci-memo/memo/${t.key}`, { headers: { "x-memo-put": val } })).catch(() => null);
			await res?.body?.cancel();
			if (res?.ok) { r.memo.fills++; passes.set(t.key, t.ms); } else r.memo.fillErrors++;
		};
		type Shard = { placement: Placement; job: string | null; tasks: TaskRow[] };
		const runShard = async ({ s, i }: { s: Shard; i: number | string }): Promise<void> => {
			// knode tasks that hit a host-V8 limit knode cannot lift (no eval / new Function in the dynamic worker: ajv in
			// eslint) run again, at once, in a guest shard of their job (real node), next to the run's other shards.
			const toGuest: TaskRow[] = [];
			// A build that failed in this VM (rc), or went to the guest ("rerun"): its consumers here fail, or follow it.
			const buildRc = new Map<string, number | null | "rerun">();
			type Step = { tag: string; cmd: string; done: (rc: number | null, ms: number | null, out: string, vm: string) => Promise<void> };
			const steps: Step[] = [];
			const taskDone = (t: TaskRow) => async (rc: number | null, ms: number | null, out: string, vm: string) => {
				const pb = t.producers.find((id) => buildRc.has(id));
				const pbRc = pb === undefined ? undefined : buildRc.get(pb);
				const reason = rc === null ? "no RC line (the VM stopped before this task)" : pb !== undefined && pbRc !== "rerun" ? `build ${pb} failed in this VM (rc ${String(pbRc)})` : t.reason;
				Object.assign(t, { rc, ms, vm, state: rc === 0 && (pb === undefined || pbRc === "rerun") ? "passed" : "failed", reason });
				await this.ctx.storage.put(`log:${t.id}`, out);
				const rerun = s.placement === "knode" && ((rc !== 0 && KNODE_TO_GUEST.test(out)) || pbRc === "rerun");
				if (byId.get(t.id)!.produces && (rerun || rc !== 0)) buildRc.set(t.id, rerun ? "rerun" : rc);
				if (rerun) { toGuest.push(t); await this.#event("task", { id: t.id, state: "rerun-guest", rc, ms, vm, after: pb ?? null, tail: out.slice(-400) }); return; }
				// Memo fill at once (passes only; a failure always runs again; rc comes only from a setup-ok VM), so a warm
				// run does not wait for this run's slowest shard.
				if (t.state === "passed") await fill(t);
				await this.#event("task", { id: t.id, state: t.state, rc, ms, vm, tail: out.slice(-400) });
			};
			// Host trees for the jobs in a knode shard: the overlay when packed, else unpacked, no install scripts (they need
			// the guest's real node).
			if (s.placement === "knode") for (const ins of r.installs.filter((x) => x.deps && x.deps.error === null && s.tasks.some((t) => t.job === x.job))) {
				if (overlaid(ins)) { if (ins.state === "pending") Object.assign(ins, { rc: 0, ms: 0, state: "passed" }); continue; }
				const tag = `deps:${ins.job}:${ins.cwd}`;
				steps.push({ tag, cmd: wrap(tag, ins.cwd, {}, depCmd(ins, false)), done: async (rc, ms, out, vm) => { if (rc !== 0) { Object.assign(ins, { rc, ms, vm, state: "failed" }); await this.ctx.storage.put(`log:${ins.job}/${tag}`, out); } else if (ins.state === "pending") Object.assign(ins, { rc, ms, vm, state: "passed" }); } });
			}
			if (s.placement === "guest") {
				// npm in the guest: fewer parallel sockets and retries (prod cold2: npm ci got ECONNREFUSED from the registry).
				steps.push({ tag: "npmrc", cmd: `export npm_config_maxsockets=4 npm_config_fetch_retries=5 npm_config_fetch_retry_mintimeout=2000 npm_config_audit=false npm_config_fund=false; echo "UKTASK npmrc RC=0"`, done: async () => {} });
				// The guest image's `node` installs a node build on first use (unofficial-builds, musl arm64); apk has no npm.
				steps.push({ tag: "node", cmd: `{ node -v && npm -v; } > ~/o 2>&1; rc=$?; echo "UKTASK node RC=$rc"; tail -c 2000 ~/o`, done: async () => {} });
				for (const ins of r.installs.filter((x) => x.job === s.job)) {
					const tag = `install:${ins.cwd}`;
					const cmd = ins.deps === null ? ins.cmd : ins.deps.error === null ? depCmd(ins, true) : `echo "host install failed: ${ins.deps.error.replace(/[^A-Za-z0-9 .:/_@-]/g, "_").slice(0, 300)}"; exit 1`;
					steps.push({ tag, cmd: wrap(tag, ins.cwd, {}, cmd), done: async (rc, ms, out, vm) => { Object.assign(ins, { rc, ms, vm, state: rc === 0 ? "passed" : "failed" }); await this.ctx.storage.put(`log:${s.job}/${tag}`, out); await this.#event("install", { job: s.job, cwd: ins.cwd, rc, ms }); } });
				}
			}
			if (s.placement === "python") for (const ins of r.installs.filter((x) => x.pip !== null && x.deps !== null && s.tasks.some((t) => t.job === x.job))) {
				const tag = `pip:${ins.job}:${ins.cwd}`, d = ins.deps!;
				const cmd = d.error === null ? `mkdir -p ${pipDir(d.depKey)} && cd ${pipDir(d.depKey)} && wget -qO- http://192.0.2.80/ukdeps/${d.depKey} | tar xf -` : `echo "host pip materialize failed: ${d.error.replace(/[^A-Za-z0-9 .:/_@=<>,-]/g, "_").slice(0, 300)}"; exit 1`;
				steps.push({ tag, cmd: wrap(tag, ins.cwd, {}, cmd), done: async (rc, ms, out, vm) => { if (rc !== 0) { Object.assign(ins, { rc, ms, vm, state: "failed" }); await this.ctx.storage.put(`log:${ins.job}/${tag}`, out); } else if (ins.state === "pending") Object.assign(ins, { rc, ms, vm, state: "passed" }); } });
			}
			const preps = [...new Set(s.tasks.map((t) => byId.get(t.id)!).flatMap((t) => (t.prepare === null ? [] : [`${t.cwd}\0${t.prepare}`])))];
			preps.forEach((pp, k) => { const [cwd, cmd] = pp.split("\0") as [string, string]; steps.push({ tag: `prepare${k}`, cmd: wrap(`prepare${k}`, cwd, {}, cmd), done: async () => {} }); });
			// The job's build tasks this shard's tasks come after and does not run itself (another shard's, or a memo hit), in plan order.
			const inShard = new Set(s.tasks.map((t) => t.id)), needed = new Set(s.tasks.flatMap((t) => t.producers));
			for (const b of r.tasks.filter((x) => needed.has(x.id) && !inShard.has(x.id))) {
				const tk = byId.get(b.id)!, tag = `build:${b.id}`;
				steps.push({ tag, cmd: wrap(tag, tk.cwd, tk.env, s.placement === "knode" ? knodeCmd(tk) : tk.cmd), done: async (rc, ms, out, vm) => {
					if (rc !== 0) buildRc.set(b.id, s.placement === "knode" && KNODE_TO_GUEST.test(out) ? "rerun" : rc);
					await this.ctx.storage.put(`log:${b.id}@${vm}`, out);
					await this.#event("build", { id: b.id, vm, rc, ms, tail: rc === 0 ? "" : out.slice(-400) });
				} });
			}
			for (const t of s.tasks) { const tk = byId.get(t.id)!; steps.push({ tag: t.id, cmd: s.placement === "python" ? wrap(t.id, tk.cwd, pyEnvOf(tk.job, tk.env), tk.cmd, pyPathOf(tk.job)) : wrap(t.id, tk.cwd, tk.env, s.placement === "knode" ? knodeCmd(tk) : tk.cmd), done: taskDone(t) }); }
			const row: ShardRow = { vm: "", placement: s.placement, tasks: s.tasks.length, startMs: Date.now(), endMs: null, setupOk: null, setupMs: null, reroutes: 0, vmResets: 0, loaderResets: 0, recycles: 0, replays: 0, saveErrors: 0, checkout: s.placement === "knode" && sparse ? "sparse" : "full", error: null };
			r.shards.push(row);
			await this.#put(r);
			for (const t of s.tasks) t.state = "running";
			if (s.placement === "guest") { await this.#guestShard(r, row, `${r.runId}-${i}`, guestSetup, steps); return; }
			let reply: Record<string, unknown> = {}, vm = "";
			for (let n = 0; n <= REROUTES; n++) {
				vm = `${r.runId}-${i}${n ? `-r${n}` : ""}`; row.vm = vm;
				if (n === 0) await this.#event("shard", { vm, placement: s.placement, tasks: s.tasks.map((t) => t.id) });
				const [setupCmd, input] = s.placement === "python" ? [pySetup, splitBytes] : [setup, knode];
				try { reply = await runVm(vm, [setupCmd, ...steps.map((x) => x.cmd)], SHARD_TIMEOUT_S, { input, outMax: OUT_MAX }, n < REROUTES); }
				catch (e) { reply = { failed: String((e as Error).message ?? e) }; }
				if (!reply.isolateBusy) break;
				row.reroutes++;
			}
			const text = JSON.stringify(reply);
			const sm = summarize(vm, reply as Parameters<typeof summarize>[1], text, Date.now() - row.startMs);
			row.loaderResets = sm.resetMarks["Worker exceeded memory limit"];
			row.vmResets = sm.resets - row.loaderResets - sm.recycles - sm.replays;
			row.recycles = sm.recycles; row.replays = sm.replays; row.error = sm.failed;
			row.saveErrors = Math.max(0, ...[...text.matchAll(/"saveErrors":(\d+)/g)].map((m) => Number(m[1])));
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
			const jobs = [...new Set(toGuest.map((t) => t.job))];
			await Promise.all(jobs.map((j, k) => { const ts = toGuest.filter((t) => t.job === j); for (const t of ts) Object.assign(t, { placement: "guest", reason: "knode: code generation from strings is disallowed; ran in the guest" }); return runShard({ s: { placement: "guest", job: j, tasks: ts }, i: `${i}g${k}` }); }));
		};
		await pool(shards.map((s, i) => ({ s, i })), shards.length, runShard);

		// Job and run states: unsupported if any step is; else failed if an install or task failed; else passed.
		r.jobs = r.jobs.map((j) => {
			const ts = r.tasks.filter((t) => t.job === j.id), ins = r.installs.filter((x) => x.job === j.id);
			const state: RunState = j.unsupported.length ? "unsupported" : ts.some((t) => t.state !== "passed" && t.state !== "skipped") || ins.some((x) => x.state === "failed") ? "failed" : "passed";
			return { ...j, state };
		});
		r.state = r.planErrors.length || r.jobs.some((j) => j.state === "failed") ? "failed" : r.jobs.some((j) => j.state === "unsupported") ? "unsupported" : r.jobs.length ? "passed" : "failed";
		if (!r.jobs.length) r.error = "no jobs discovered";
		// A pass this run's index merge loses only runs again next time (memo-index.ts); it is counted, never fatal.
		r.memo.index.put = await mergeMemoIndex(env.GOLDEN, idxPath, passes);
		r.finishedAt = Date.now(); r.versions.end = this.env.VERSION?.id ?? null;
		await this.#put(r);
		await this.#event("finished", { state: r.state, wallMs: r.finishedAt - (r.startedAt ?? r.finishedAt) });
	}
}
