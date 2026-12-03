#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// tools/prod-bench.mjs: one runner for the production benchmark of one unkernel Worker (src/bench-api.ts).
//
//   node tools/prod-bench.mjs --url https://unkernel-mpl.<acct>.workers.dev --suites warm,git,ci-cold,ci-warm,ci-neg \
//     --out <dir> --env-file <file with RUN_TOKEN=> --uk <uk.sh> [--mpl ~/code/personal/mpl] [--sha <mpl commit>]
//
// Suites: warm (a 64 MiB VM boots and answers twice), git (git clone in a 64 MiB guest), ci-cold / ci-warm / ci-neg
// (mpl CI with knode and the CheckoutCache view: a fresh memo salt, the same salt again, and the same salt with one
// test broken, which must exit 1), ci-rerun (CI again with the memo off: warm caches, every job runs). New suites go in
// SUITES. Every reply is checked for isolate resets by reading its full text (src/bench-api.ts summarize). Writes
// results.json and results.md (PROD vs NATIVE). Auth: RUN_TOKEN from --env-file, the Access token from `cloudflared
// access token` (never a browser login). Long values go through files and env, never argv (a node quirk on this Mac).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const URL0 = arg("url"); const OUT = arg("out"); const SUITES = (arg("suites", "warm,git,ci-cold,ci-warm,ci-neg")).split(",");
const ENVF = arg("env-file"); const UK = arg("uk"); const MPL = arg("mpl", join(homedir(), "code/personal/mpl")); const SHA = arg("sha", "8befb5cddc461d9d3a29b4b8270efe2d559f9d00");
if (!URL0 || !OUT || !ENVF) { console.error("usage: prod-bench.mjs --url <worker> --out <dir> --env-file <file> [--suites a,b]"); process.exit(2); }
mkdirSync(join(OUT, "tmp"), { recursive: true });
const TOKEN = readFileSync(ENVF, "utf8").match(/^RUN_TOKEN=(.*)$/m)?.[1]?.trim();
if (!TOKEN) throw new Error(`no RUN_TOKEN in ${ENVF}`);
const ACCESS = execFileSync("cloudflared", ["access", "token", `-app=${URL0}`], { encoding: "utf8" }).trim();
if (!ACCESS) throw new Error("no cloudflared Access token: run `cloudflared access login` once");
const H = (x = {}) => ({ authorization: `Bearer ${TOKEN}`, "cf-access-token": ACCESS, ...x });
const api = async (method, path, body, headers = {}) => {
	const r = await fetch(URL0 + path, { method, headers: H(headers), body, redirect: "manual" });
	if (r.status === 302) throw new Error("Access 302: the cloudflared token is missing or expired");
	return r;
};
const benchRun = async (vm, cmds, timeoutSec = 600) => {
	const t0 = Date.now();
	const r = await api("POST", "/bench/run", JSON.stringify({ vm, cmds, memoryMiB: 64, timeoutSec }), { "content-type": "application/json" });
	const text = (await r.text()).trim();
	try { const j = JSON.parse(text); return { ...j, clientMs: Date.now() - t0 }; } catch { return { summary: { vm, rc: null, resets: -1, failed: `HTTP ${r.status}: ${text.slice(0, 300)}` }, clientMs: Date.now() - t0 }; }
};
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(4, 12);
const log = (m) => { console.log(m); writeFileSync(join(OUT, "bench.log"), `${new Date().toISOString()} ${m}\n`, { flag: "a" }); };

/** Upload the mpl tree's files as CheckoutCache packs (<= 4 MiB each, in path order) plus a manifest; skip if present. */
async function uploadCheckout() {
	const tree = execFileSync("git", ["-C", MPL, "rev-parse", `${SHA}^{tree}`], { encoding: "utf8" }).trim();
	const mtime = Number(execFileSync("git", ["-C", MPL, "log", "-1", "--format=%ct", SHA], { encoding: "utf8" }).trim());
	const have = await api("GET", `/checkout/${tree}/manifest`);
	if (have.ok) { const m = await have.json(); log(`checkout ${tree}: manifest present (${Object.keys(m.files).length} files, x-ck ${have.headers.get("x-ck")})`); return { tree, uploaded: 0, files: Object.keys(m.files).length }; }
	const ls = execFileSync("git", ["-C", MPL, "ls-tree", "-r", "-l", SHA], { encoding: "utf8", maxBuffer: 64 << 20 }).trim().split("\n");
	const ents = ls.map((l) => { const [meta, p] = l.split("\t"); const [mode, type, oid, size] = meta.split(/\s+/); return { mode, type, oid, size: Number(size), p }; }).filter((e) => e.type === "blob" && (e.mode === "100644" || e.mode === "100755") && e.size <= (4 << 20));
	const files = {}; const packs = []; let cur = [], curN = 0;
	for (const e of ents) {
		const data = execFileSync("git", ["-C", MPL, "cat-file", "blob", e.oid], { maxBuffer: 16 << 20 });
		if (curN + data.length > (4 << 20) && curN) { packs.push(Buffer.concat(cur)); cur = []; curN = 0; }
		files[e.p] = [`p${packs.length}`, curN, data.length]; cur.push(data); curN += data.length;
	}
	if (curN) packs.push(Buffer.concat(cur));
	for (let i = 0; i < packs.length; i++) { const r = await api("PUT", `/checkout/${tree}/p${i}`, packs[i]); if (!r.ok) throw new Error(`PUT p${i}: ${r.status} ${await r.text()}`); }
	const r = await api("PUT", `/checkout/${tree}/manifest`, JSON.stringify({ tree, mtime, files }));
	if (!r.ok) throw new Error(`PUT manifest: ${r.status}`);
	log(`checkout ${tree}: uploaded ${packs.length} packs, ${Object.keys(files).length} files, ${packs.reduce((a, b) => a + b.length, 0)} B, mtime ${mtime}`);
	return { tree, uploaded: packs.length, files: Object.keys(files).length };
}

/** mpl CI (tools/ci-knode/ci.py) on this Worker; ci.py reads uk.sh and pkg.json from CI_WORK (= --out). */
function ci(label, env) {
	const t0 = Date.now();
	if (!UK) throw new Error("ci suites need --uk <curl wrapper> (uk.sh METHOD PATH [file]; RUN_TOKEN + Access headers)");
	const pkg = join(OUT, "pkg.json");
	if (!existsSync(pkg)) writeFileSync(pkg, execFileSync("git", ["-C", MPL, "show", `${SHA}:package.json`]));
	const p = spawnSync("python3", [join(HERE, "ci-knode/ci.py"), label, SHA], { env: { ...process.env, CI_WORK: OUT, UK, PKG_JSON: pkg, ...env }, encoding: "utf8", timeout: 900_000 });
	writeFileSync(join(OUT, `${label}.out`), (p.stdout ?? "") + (p.stderr ?? ""));
	const f = join(OUT, `${label}.json`);
	const j = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
	const jobs = j?.jobs ?? [];
	const full = j ? JSON.stringify(j.shards) : "";
	const count = (ms) => ms.reduce((a, m) => a + full.split(m).length - 1, 0);
	// VM DO resets vs Loader isolate resets ("Worker exceeded memory limit" is the knode Loader isolate, r4-r7).
	const vmResets = count(["exceeded its memory", "exceeded its CPU", "was reset", "Durable Object reset"]), loaderResets = count(["Worker exceeded memory limit"]);
	const marks = vmResets + loaderResets;
	const recycles = (j?.shards ?? []).reduce((a, s) => a + (s.recycles ?? 0) + (s.replays ?? 0), 0);
	const kn = (j?.shards ?? []).flatMap((s) => s.r?.knode ?? []);
	return {
		label, rc: p.status, wallS: +(((j?.wallTotal ?? (Date.now() - t0) / 1000)).toFixed(1)), runWallS: j ? +j.wall.toFixed(1) : null,
		jobs: jobs.length, pass: jobs.filter((x) => x.rc === 0).length, fail: jobs.filter((x) => x.rc !== 0).map((x) => `${x.name} rc=${x.rc}`),
		memoHits: j?.memoHits ?? 0, memoMiss: j?.memoMiss ?? null, memoFills: j?.memoFills ?? null, resets: marks + recycles, resetMarks: marks, vmResets, loaderResets, recycles,
		reroutes: (j?.shards ?? []).reduce((a, s) => a + (s.reroutes?.length ?? 0), 0), peakVMs: peakOf(j?.shards ?? []),
		knodeViewMaxB: Math.max(0, ...kn.map((k) => k.fsBytes ?? 0)), knodeAttemptsMax: Math.max(0, ...kn.map((k) => k.attempts ?? 0)),
		ck: { marked: kn.reduce((a, k) => a + (k.ck?.marked ?? 0), 0), packHits: kn.reduce((a, k) => a + (k.ck?.packHits ?? 0), 0), packMisses: kn.reduce((a, k) => a + (k.ck?.packMisses ?? 0), 0), errors: [...new Set(kn.map((k) => k.ck?.error).filter(Boolean))] },
	};
}

/** Most shards (VMs) running at once, from each shard's start/end (s since the run began). */
const peakOf = (shards) => { let cur = 0, peak = 0; for (const [, d] of shards.flatMap((x) => [[x.start, 1], [x.end, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1])) { cur += d; peak = Math.max(peak, cur); } return peak; };

/** The negative control passes only if the broken test fails, the run exits 1, and every other failure also failed in
 * an earlier CI suite of this run (so a run where everything fails does not count as a passing control). */
const negOk = (c) => {
	const base = results.filter((r) => r.suite?.startsWith("ci-") && r.suite !== "ci-neg");
	const known = new Set(base.flatMap((r) => r.fail.map((f) => f.split(" ")[0])));
	const others = c.fail.filter((f) => !f.startsWith("test:pie.test "));
	return c.rc === 1 && c.fail.some((f) => f.startsWith("test:pie.test ")) && base.length > 0 && c.pass > 0 && others.every((f) => known.has(f.split(" ")[0]));
};
const SALT = `pb-${stamp}`;
let CK = "";
const SUITE_FNS = {
	async warm() {
		const vm = `pb-warm-${stamp}`;
		const a = await benchRun(vm, ["uname -r; free -m | head -2"]); const b = await benchRun(vm, ["echo ok"]);
		return { suite: "warm", rc: b.summary.rc, prodS: +(b.summary.wallMs / 1000).toFixed(2), firstS: +(a.summary.wallMs / 1000).toFixed(2), resets: a.summary.resets + b.summary.resets, summary: [a.summary, b.summary], nativeS: null, native: "n/a (VM boot has no native counterpart)" };
	},
	async git() {
		const vm = `pb-git-${stamp}`;
		// git comes from apk (the image has none); the clone is its own command, so its ms is the clone alone.
		const r = await benchRun(vm, ["command -v git >/dev/null || { sudo sed -i 's#^https://#http://#' /etc/apk/repositories; sudo apk add -q git >/dev/null 2>&1; }; git --version", "cd ~ && rm -rf g && git clone -q --depth 1 https://github.com/ivarvong/mpl g && git -C g log --oneline -1"]);
		const t0 = Date.now(); const nd = join(OUT, "tmp", `g-${stamp}`);
		const n = spawnSync("git", ["clone", "-q", "--depth", "1", "https://github.com/ivarvong/mpl", nd]); const nativeS = +((Date.now() - t0) / 1000).toFixed(2);
		spawnSync("rm", ["-rf", nd]);
		const out = r.reply?.results?.at(-1)?.out ?? "";
		return { suite: "git", rc: r.summary.rc, prodS: +(((r.reply?.results?.at(-1)?.ms ?? r.summary.wallMs)) / 1000).toFixed(2), resets: r.summary.resets, out: out.slice(-200), summary: r.summary, nativeS: n.status === 0 ? nativeS : null, native: "git clone --depth 1 on this Mac" };
	},
	async "ci-cold"() { const c = ci(`pb-cold-${stamp}`, { MEMO_SALT: SALT, KNODE_CHECKOUT: CK, FB: "0" }); return { suite: "ci-cold", ...c, prodS: c.wallS, nativeS: 154, native: "GHA mpl CI 154 s" }; },
	// ci-warm: the same salt as ci-cold with a 1-file edit (a comment appended to one test): that test's job and the
	// checks that read every entry script must miss, every other job must hit.
	async "ci-warm"() { const c = ci(`pb-warm-${stamp}`, { MEMO_SALT: SALT, KNODE_CHECKOUT: CK, FB: "0", EDIT_FILE: "test/grid.test.ts", EDIT_APPEND: "\n// prod-bench warm edit\n" }); return { suite: "ci-warm", ...c, prodS: c.wallS, nativeS: 154, native: "GHA mpl CI 154 s" }; },
	async "ci-rerun"() { const c = ci(`pb-rerun-${stamp}`, { MEMO: "0", KNODE_CHECKOUT: CK, FB: "0" }); return { suite: "ci-rerun", ...c, prodS: c.wallS, nativeS: 154, native: "GHA mpl CI 154 s" }; },
	async "ci-neg"() {
		// One oracle test gets a throw appended: its job must fail (rc=1) and the run must exit 1.
		const c = ci(`pb-neg-${stamp}`, { MEMO_SALT: SALT, KNODE_CHECKOUT: CK, FB: "0", EDIT_FILE: "test/pie.test.ts", EDIT_APPEND: "\nthrow new Error('prod-bench negative control');\n" });
		return { suite: "ci-neg", ...c, prodS: c.wallS, nativeS: null, native: "must exit 1", negOk: negOk(c) };
	},
};

const info = await (await api("GET", "/bench/info")).json();
log(`info ${JSON.stringify(info)}`);
if (SUITES.some((s) => s.startsWith("ci-"))) { const u = await uploadCheckout(); CK = `${u.tree}@/home/user/mpl`; }
const results = [];
for (const s of SUITES) {
	const fn = SUITE_FNS[s]; if (!fn) { log(`unknown suite ${s}`); continue; }
	// The Worker version before and after each suite: a suite that spans a rollout ran on mixed code (b1, 2026-12-03).
	const v0 = (await (await api("GET", "/bench/info")).json()).version;
	log(`suite ${s} start (version ${v0})`); const r = await fn(); r.versions = [v0, (await (await api("GET", "/bench/info")).json()).version]; results.push(r);
	log(`suite ${s}: rc=${r.rc} prod ${r.prodS}s resets ${r.resets}${r.fail ? ` fail ${JSON.stringify(r.fail)}` : ""}`);
	writeFileSync(join(OUT, "results.json"), JSON.stringify({ url: URL0, info, sha: SHA, checkout: CK, results }, null, 1));
}
const md = ["| suite | rc | PROD s | NATIVE s | native is | resets (VM/Loader/recycles) | reroutes | peak VMs | jobs pass/total | memo hits/runs | knode view max | ck files marked / pack hits / misses |", "|---|---|---|---|---|---|---|---|---|---|---|---|",
	...results.map((r) => `| ${r.suite} | ${r.rc} | ${r.prodS} | ${r.nativeS ?? "—"} | ${r.native} | ${r.resets}${r.vmResets !== undefined ? ` (${r.vmResets}/${r.loaderResets}/${r.recycles})` : ""} | ${r.reroutes ?? "—"} | ${r.peakVMs ?? "—"} | ${r.jobs !== undefined ? `${r.pass}/${r.jobs}` : "—"} | ${r.memoHits ?? "—"}${r.memoMiss !== undefined && r.memoMiss !== null ? `/${r.memoMiss}` : ""} | ${r.knodeViewMaxB !== undefined ? (r.knodeViewMaxB / 1e6).toFixed(1) + " MB" : "—"} | ${r.ck ? `${r.ck.marked} / ${r.ck.packHits} / ${r.ck.packMisses}` : "—"} |`)];
writeFileSync(join(OUT, "results.md"), `# prod-bench ${URL0} (${info.version}, ${new Date().toISOString()})\n\n${md.join("\n")}\n`);
console.log(md.join("\n"));
const allZero = results.every((r) => r.resets === 0), neg = results.find((r) => r.suite === "ci-neg");
console.log(`resets all zero: ${allZero}; negative control ok: ${neg ? neg.negOk : "not run"}`);
process.exit(allZero && (!neg || neg.negOk) ? 0 : 1);
