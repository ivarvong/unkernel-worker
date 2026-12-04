// SPDX-License-Identifier: MIT
// End-to-end stages against a running local `cf dev` (started by ../e2e.sh). One line per stage:
//   PASS|FAIL  <stage>  <seconds>  <detail>
// Env: E2E_BASE (http://127.0.0.1:<port>), E2E_RUN_TOKEN, E2E_VM_TOKEN (never printed), E2E_ONLY (comma list of
// stage names), E2E_FULL=1 (the slow variants), E2E_LOG (a file: full replies for failing stages), E2E_HEADERS (a JSON
// object of headers added to every request and the terminal WebSocket, e.g. an access proxy's token; never printed).
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";

const BASE = process.env.E2E_BASE ?? "http://127.0.0.1:8871";
const RUN = process.env.E2E_RUN_TOKEN ?? "", VMT = process.env.E2E_VM_TOKEN ?? "";
const FULL = process.env.E2E_FULL === "1";
const ONLY = (process.env.E2E_ONLY ?? "").split(",").filter(Boolean);
const LOG = process.env.E2E_LOG;
const tag = `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const auth = { authorization: `Bearer ${RUN}` };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const EXTRA = JSON.parse(process.env.E2E_HEADERS || "{}");
if (Object.keys(EXTRA).length) {
	const f = globalThis.fetch;
	globalThis.fetch = (u, o = {}) => f(u, { ...o, headers: { ...EXTRA, ...Object.fromEntries(new Headers(o.headers)) } });
}

/** A failing stage's details: to E2E_LOG (local runs, printed by e2e.sh at the end), else straight to stdout (--url). */
function log(name, what) {
	const text = `--- ${name}\n${typeof what === "string" ? what : JSON.stringify(what, null, 1)}\n`;
	if (LOG) appendFileSync(LOG, text); else process.stdout.write(text.length > 20000 ? `${text.slice(0, 10000)}\n[... ${text.length - 20000} bytes ...]\n${text.slice(-10000)}` : text);
}
function must(cond, msg, ctx) { if (!cond) { const e = new Error(msg); e.ctx = ctx; throw e; } }

/** POST /run/<vm>: the reply is newlines (keep-alive) and then one JSON document. */
async function run(vm, cmds, extra = {}) {
	const r = await fetch(`${BASE}/run/${vm}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ cmds, ...extra }) });
	const t = (await r.text()).trim();
	must(r.ok, `/run/ ${r.status}: ${t.slice(0, 200)}`);
	const j = JSON.parse(t);
	must(!j.failed, `/run/ failed: ${String(j.failed).slice(0, 300)}`, j);
	return j;
}
const res = (j, i) => j.results?.[i] ?? {};
const brief = (j) => ({ isolate: j.isolate, isolateAtReset: j.isolateAtReset, evicted: j.evicted, error: j.error, replays: j.replays, storageReset: j.storageReset, recycles: j.recycles, elapsedMs: j.elapsedMs, swap: j.swap, disk: j.disk, logs: j.logs, results: (j.results ?? []).map((r) => ({ cmd: r.cmd.slice(0, 80), code: r.code, state: r.state, ms: r.ms, out: String(r.out ?? "").slice(-600) })), console: String(j.console ?? "").slice(-1200) });

/** Swap check and hog: a tmpfs filled with `mb` MB of random data in 8 MB chunks, each md5'd while still in RAM, then all re-read. */
const SWAP_SHOW = "cat /proc/swaps; cat /sys/module/zswap/parameters/enabled";
const hog = (mb) => `sudo mkdir -p /mnt/hog && sudo mount -t tmpfs -o size=${mb + 64}m,mode=1777 tmpfs /mnt/hog && cd /mnt/hog && rm -f /tmp/sums && for i in $(seq 1 ${Math.ceil(mb / 8)}); do dd if=/dev/urandom of=c$i bs=1M count=8 2>/dev/null && md5sum c$i >> /tmp/sums || exit 1; done && md5sum -c -s /tmp/sums && echo HOG_OK $(du -sm /mnt/hog | cut -f1)MB $(grep -E '^(pswpout|zswpout) ' /proc/vmstat | tr '\\n' ' '); cd /; sudo umount /mnt/hog`;
/** The platform's read-only view key for a run (registry.ts hmac): HMAC-SHA256(RUN_TOKEN, "view:" + id), 16 bytes hex. */
async function viewKey(scope, kind = "view") {
	const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(RUN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${kind}:${scope}`)))].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** After a hog: memory, swap traffic and any OOM kill, for the failure details. */
const MEMDIAG = "echo '--- diag'; free -m; cat /proc/swaps; grep -E '^(pswpin|pswpout|zswpout|zswpwb|oom_kill|allocstall_normal|pgscan_direct|pgsteal_direct) ' /proc/vmstat; sysctl vm.swappiness vm.min_free_kbytes vm.watermark_scale_factor 2>/dev/null; dmesg | grep -iE -A3 'invoked oom|out of memory|killed process|page allocation failure' | tail -30";
const swapOk = (out) => /\/data\/swapfile\s+file/.test(out) && /\bY\b/.test(out);

async function job(vm, spec, maxMs = 180000) {
	const r = await fetch(`${BASE}/job/${vm}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(spec) });
	const s = await r.json().catch(() => ({}));
	must(r.ok && s.url, `job start ${r.status}`, s);
	const t0 = Date.now();
	for (;;) {
		await wait(1000);
		const j = await (await fetch(`${BASE}${s.url}`, { headers: auth })).json();
		if (j.state !== "running") return j;
		must(Date.now() - t0 < maxMs, `job still running after ${maxMs / 1000} s (hops ${j.hops})`, j);
	}
}

/** The terminal: wait for a prompt, send each command, collect the screen; resolve when `until` matches. */
function term(vm, cmds, until, maxMs) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/vm/${vm}?t=${encodeURIComponent(VMT)}`, Object.keys(EXTRA).length ? { headers: EXTRA } : undefined);
		ws.binaryType = "arraybuffer";
		const dec = new TextDecoder();
		let out = "", sent = 0, i = 0;
		// oxlint-disable-next-line no-control-regex -- strips ANSI escape sequences (ESC is the point)
		const clean = () => out.replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\r/g, "");
		const done = (err) => { clearInterval(iv); clearTimeout(to); try { ws.close(); } catch {} if (err) reject(Object.assign(new Error(err), { ctx: clean().slice(-3000) })); else resolve(clean()); };
		ws.onmessage = (e) => { if (typeof e.data !== "string") out += dec.decode(e.data, { stream: true }); };
		ws.onerror = () => done("websocket error");
		ws.onclose = (e) => done(`websocket closed ${e.code} ${e.reason}`);
		const iv = setInterval(() => {
			const tail = clean().slice(sent);
			if (i < cmds.length && /[#$⇒] /.test(tail)) { sent = clean().length; ws.send(new TextEncoder().encode(cmds[i++] + "\n")); }
			else if (i === cmds.length && until.test(clean().slice(sent))) done();
		}, 100);
		const to = setTimeout(() => done(`no match for ${until} in ${maxMs / 1000} s`), maxMs);
	});
}

/** The CI stage's run: POST /ci/run, then poll until it ends. Started at once, awaited in the "ci" stage. */
async function ciStart() {
	const t0 = Date.now();
	// A tiny public repo, an inline config, 3 jobs on 2 shards; the golden is built in this run's local state.
	const repo = "jonschlinkert/is-number", sha = "98e8ff1da1a89f93d1397a24d7413ed15421c139";
	const config = {
		version: 1, shards: 2,
		cache: { key: ["package.json"], apk: ["git", "nodejs", "npm"], install: [], memoryMiB: 96, swap: "" },
		defaults: { memoryMiB: 64, swap: "", timeoutSec: 120 },
		jobs: [
			{ name: "files", run: "test -f package.json && test -f index.js && git ls-files | wc -l" },
			{ name: "load", run: "node -e \"const n=require('./'); if(!n(5)||n('x')) process.exit(1); console.log('is-number ok')\"" },
			{ name: "swap", run: "grep -q \"^/data/swapfile \" /proc/swaps && echo swap-on" },
		],
	};
	const r = await fetch(`${BASE}/ci/run`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ repo, sha, config, shards: 2 }) });
	const s = await r.json().catch(() => ({}));
	must(r.ok && s.id, `POST /ci/run ${r.status}`, s);
	let v;
	for (;;) {
		await wait(2000);
		v = await (await fetch(`${BASE}/ci/runs/${s.id}`, { headers: auth })).json();
		if (["done", "cancelled", "error"].includes(v.state)) break;
		must(Date.now() - t0 < 290000, `run ${s.id} still ${v.state} after 290 s`, v);
	}
	return { s, v, ms: Date.now() - t0 };
}

const stages = [
	["auth", async () => {
		const page = await fetch(`${BASE}/`);
		must(page.status === 200, `GET / ${page.status}`);
		const codes = {};
		for (const [m, p] of [["GET", "/vm/x"], ["POST", "/run/x"], ["GET", "/job/x"], ["GET", "/ci/x"]]) codes[`${m} ${p}`] = (await fetch(`${BASE}${p}`, { method: m })).status;
		must(Object.values(codes).every((c) => c === 401), `want 401s: ${JSON.stringify(codes)}`);
		const h = await (await fetch(`${BASE}/ci/health`)).text();
		must(h.trim() === '{"ok":true}', `/ci/health: ${h.slice(0, 200)}`);
		return `page 200, 4x401, health ${h.trim()}`;
	}],
	["run+sync", async () => {
		const j = await run(`${tag}-s2`, ["uname -a", "echo base | sudo tee /data/base.txt >/dev/null; sync; cat /data/base.txt"], { timeoutSec: 120 });
		const saves = j.disk?.saves ?? j.disk?.store?.saves ?? 0;
		must(res(j, 0).code === 0 && /^Linux unkernel .* aarch64/.test(res(j, 0).out), "uname", brief(j));
		must(j.synced === true && saves >= 1 && res(j, 1).out === "base", `synced ${j.synced} saves ${saves} out ${res(j, 1).out}`, brief(j));
		return `uname ok, synced:true saves ${saves}, boot ${j.bootMs} ms`;
	}],
	["net", async () => {
		const j = await run(`${tag}-s3`, ["sudo apk add -q jq && echo '{\"a\":3}' | jq .a", "wget -T 10 -qO- http://example.com >/dev/null 2>&1; echo rc=$?", "wget -T 10 -qO- https://example.com >/dev/null 2>&1; echo rc=$?"], { timeoutSec: 180 });
		must(res(j, 0).code === 0 && res(j, 0).out.trim().endsWith("3"), "apk add jq", brief(j));
		must(res(j, 1).out.trim() !== "rc=0" && res(j, 2).out.trim() !== "rc=0", "example.com was reachable", brief(j));
		return `apk add jq ok (${res(j, 0).ms} ms); example.com http ${res(j, 1).out.trim()} https ${res(j, 2).out.trim()}`;
	}],
	["node", async () => {
		const cmds = ["sudo apk add -q nodejs && /usr/bin/node -e 'console.log(1+1)'"];
		if (FULL) cmds.push("node -e 'console.log(1+1)' 2>&1 | tail -1; node -v"); // the stock shim (downloads node, ~45 s)
		const j = await run(`${tag}-s4`, cmds, { timeoutSec: 240 });
		must(res(j, 0).code === 0 && /^2$/m.test(res(j, 0).out), "apk nodejs", brief(j));
		if (FULL) must(res(j, 1).code === 0 && /^2$/m.test(res(j, 1).out), "node shim", brief(j));
		return `apk nodejs: 2 (${res(j, 0).ms} ms)${FULL ? `; shim ${res(j, 1).out.trim().split("\n").pop()}` : ""}`;
	}],
	["reset", async () => {
		// The platform's reset of a new object (simulated: save 2 throws it): the kernel stops, the run is replayed on a
		// rolled-back disk, and the reply says replays 1. The file must not exist when the (replayed) run starts.
		const j = await run(`${tag}-r`, ["test ! -e /data/once || { echo SEEN-BEFORE; exit 1; }; sudo dd if=/dev/urandom of=/data/once bs=1M count=24 2>/dev/null && sync && sudo md5sum /data/once | cut -c1-8 && echo WROTE"], { timeoutSec: 120, failSaveAt: 2 });
		// At least the forced one; a real platform reset on a brand-new object (prod) can add more.
		must(j.replays >= 1 && res(j, 0).code === 0 && /WROTE/.test(res(j, 0).out) && j.synced === true, `replays ${j.replays} code ${res(j, 0).code}`, brief(j));
		return `simulated reset on save 2 -> replays ${j.replays}, rc 0, synced:true, saves ${j.disk?.saves}`;
	}],
	["reset/data", async () => {
		// A run that dies after its overwrite of /data/keep was saved (save 12 throws the reset; at save 3 nothing of it was) is replayed on the disk as it was before
		// it: the replay must read the previous run's /data/keep, not the first attempt's overwrite of it.
		const sum = "sudo md5sum /data/keep | cut -c1-32";
		const a = await run(`${tag}-rd`, [`sudo dd if=/dev/urandom of=/data/keep bs=1M count=8 2>/dev/null && sync && ${sum}`], { timeoutSec: 120 });
		const j = await run(`${tag}-rd`, [`echo BEFORE $(${sum}); test ! -e /data/once || { echo SEEN-BEFORE; exit 1; }; sudo dd if=/dev/urandom of=/data/keep bs=1M count=8 conv=notrunc 2>/dev/null && sync && sudo dd if=/dev/urandom of=/data/once bs=1M count=24 2>/dev/null && sync && echo WROTE`], { timeoutSec: 120, failSaveAt: 12 });
		const want = res(a, 0).out.trim(), got = res(j, 0).out.match(/^BEFORE (\S+)/m)?.[1];
		must(/^[0-9a-f]{32}$/.test(want) && got === want && j.replays >= 1 && j.rolledBackBlocks > 0 && /WROTE/.test(res(j, 0).out), `keep ${want} replay read ${got}, replays ${j.replays}, rolled back ${j.rolledBackBlocks}`, brief(j));
		return `replays ${j.replays}, rolled back ${j.rolledBackBlocks}, replay read the pre-run file`;
	}],
	["clock", async () => {
		// Guest time against host wall time, at 64 and 96 MiB: a CPU loop, then (64 MiB) a swap-heavy hog. The guest's
		// monotonic clock must neither crawl (timers starve) nor run away (kwtel stepping it); within 0.75-1.33x.
		const up = "cut -d' ' -f1 /proc/uptime";
		const loop = `a=$(${up}); i=0; while [ $i -lt 60000 ]; do i=$((i+1)); done; b=$(${up}); echo $a $b`;
		const parts = [];
		for (const [mib, cmd] of [[96, loop], [64, loop], [64, `a=$(${up}); ( ${hog(96)} ) >/dev/null 2>&1; b=$(${up}); echo $a $b`]]) {
			const j = await run(`${tag}-clk${parts.length}`, [cmd], { memoryMiB: mib, timeoutSec: 240 });
			const [a, b] = res(j, 0).out.trim().split(/\s+/).map(Number);
			const ratio = (b - a) / (res(j, 0).ms / 1000);
			must(Number.isFinite(ratio) && ratio > 0.75 && ratio < 1.33, `${mib} MiB: guest ${(b - a).toFixed(1)} s in ${(res(j, 0).ms / 1000).toFixed(1)} s wall`, brief(j));
			parts.push(`${mib} MiB${parts.length === 2 ? " swap" : ""}: guest ${(b - a).toFixed(1)} s / wall ${(res(j, 0).ms / 1000).toFixed(1)} s = ${ratio.toFixed(2)}`);
		}
		return parts.join("; ");
	}],
	["swap/run", async () => {
		// Swap is on by default: no setup line. 64 MiB guest (52 usable), a 128 MB hog.
		const j = await run(`${tag}-s5`, [SWAP_SHOW, hog(128), MEMDIAG], { memoryMiB: 64, timeoutSec: 240 });
		must(swapOk(res(j, 0).out), "swap not on by default", brief(j));
		must(res(j, 1).code === 0 && /^HOG_OK \d+MB/m.test(res(j, 1).out), "hog", brief(j));
		return `swapfile on, ${res(j, 1).out.trim().split("\n").pop()} (${res(j, 1).ms} ms); ${j.memoryMiB} MiB, isolate ${j.isolate?.id} ${JSON.stringify(j.isolate?.live)}`;
	}],
	["job", async () => {
		const j = await job(`${tag}-s6`, { cmds: ["i=0; while [ $i -lt 120000 ]; do i=$((i+1)); done; echo counted $i"], memoryMiB: 64, budgetMs: 5000, timeoutSec: 300 });
		const restores = (j.hopLog ?? []).filter((h) => h.kind === "resume").length;
		must(j.state === "done" && j.rc === 0 && /counted 120000/.test(j.outTail ?? ""), `state ${j.state} rc ${j.rc}`, { ...j, hopLog: undefined });
		must(restores >= 2, `only ${restores} restores (hops ${j.hops})`, { ...j, hopLog: undefined });
		return `rc 0, counted 120000, ${j.hops} hops, ${restores} restores`;
	}],
	["swap/job", async () => {
		// The job API: swap on by default in a fresh boot, and still on (once) after restores.
		const cmds = [`${SWAP_SHOW}; ( ${hog(128)} ) || echo "HOG_FAIL rc=$?"; ${MEMDIAG}; i=0; while [ $i -lt 60000 ]; do i=$((i+1)); done; grep -c swapfile /proc/swaps`];
		const j = await job(`${tag}-s6s`, { cmds, memoryMiB: 64, budgetMs: 5000, timeoutSec: 300 });
		const out = j.outTail ?? "", restores = (j.hopLog ?? []).filter((h) => h.kind === "resume").length;
		must(j.state === "done" && j.rc === 0 && swapOk(out) && /^HOG_OK \d+MB/m.test(out) && /^1$/m.test(out), `state ${j.state} rc ${j.rc} hops ${j.hops} retries ${j.retries}${/HOG_FAIL/.test(out) ? " (hog failed)" : ""}${swapOk(out) ? "" : " (swap not on)"}`, { ...j, outTail: j.outTail, hopLog: (j.hopLog ?? []).map((h) => ({ n: h.n, kind: h.kind, end: h.end, error: h.error, trigger: h.trigger, isolate: h.isolate, evicted: h.evicted, rolledBackBlocks: h.rolledBackBlocks, logs: h.logs, cpuEstMs: h.cpuEstMs, wallMs: h.wallMs })) });
		return `swapfile on, ${out.match(/^HOG_OK \d+MB.*/m)?.[0]}, ${restores} restores, one swap entry after`;
	}],
	["http", async () => {
		// Inbound HTTP: /run/ puts a static page, a POST echo CGI and /data/web/start.sh (busybox httpd on :80) on the
		// disk; the first request through /vm/<id>/http/ boots the long-lived web kernel, which runs start.sh.
		const vm = `${tag}-h`;
		const prep = [
			"sudo apk add -q busybox-extras",
			"sudo mkdir -p /data/www/cgi-bin /data/web && echo '<h1>hello from the guest</h1>' | sudo tee /data/www/index.html >/dev/null",
			`printf '%s\\n' '#!/bin/sh' 'echo Content-Type: text/plain' 'echo' 'echo method=$REQUEST_METHOD' 'head -c \${CONTENT_LENGTH:-0}' | sudo tee /data/www/cgi-bin/echo >/dev/null && sudo chmod 755 /data/www/cgi-bin/echo`,
			"printf '%s\\n' '#!/bin/sh' 'echo Content-Type: text/plain' 'echo' 'env' | sudo tee /data/www/cgi-bin/env >/dev/null && sudo chmod 755 /data/www/cgi-bin/env",
			"echo 'busybox-extras httpd -p 80 -h /data/www' | sudo tee /data/web/start.sh >/dev/null && echo prepped",
		];
		const j = await run(vm, prep, { timeoutSec: 120, swap: 0 });
		must(res(j, 4).out === "prepped", "prep", brief(j));
		const u = `${BASE}/vm/${vm}/http`;
		const none = await fetch(`${u}/`);
		must(none.status === 401, `no token: ${none.status}`);
		const badKey = await fetch(`${u}/?v=00`, { redirect: "manual" });
		must(badKey.status === 401, `bad view key: ${badKey.status}`);
		const t1 = Date.now();
		const g = await fetch(`${u}/`, { headers: auth });
		const gb = await g.text();
		must(g.status === 200 && gb.includes("hello from the guest"), `GET ${g.status} ${gb.slice(0, 200)}`);
		const boot = Date.now() - t1;
		const t2 = Date.now();
		const p = await fetch(`${u}/cgi-bin/echo`, { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: "ping-12345" });
		const pb = await p.text();
		must(p.status === 200 && /method=POST/.test(pb) && pb.includes("ping-12345"), `POST ${p.status} ${pb.slice(0, 200)}`);
		const post = Date.now() - t2;
		// What the guest got: the path without the /vm/<id>/http prefix, X-Forwarded-*, and neither our bearer nor cookie.
		const e = await fetch(`${u}/cgi-bin/env?q=1`, { headers: { ...auth, cookie: "ukv=secret; keep=1" } });
		const eb = await e.text();
		const want = { REQUEST_URI: "/cgi-bin/env?q=1", HTTP_X_FORWARDED_PREFIX: `/vm/${vm}/http`, HTTP_X_FORWARDED_HOST: new URL(BASE).host, HTTP_X_FORWARDED_PROTO: new URL(BASE).protocol.replace(":", ""), HTTP_COOKIE: "keep=1" };
		const env = Object.fromEntries(eb.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
		const bad = Object.entries(want).filter(([k, v]) => env[k] !== v).map(([k]) => `${k}=${env[k]}`);
		must(e.status === 200 && !bad.length, `guest saw: ${bad.join(" ")}`, eb);
		must(!/Bearer|ukv=/.test(eb), "our token or cookie reached the guest", eb);
		// The view key once in the URL: a redirect that sets the cookie and drops the key; then the cookie alone.
		const key = await viewKey(vm, "http");
		const r = await fetch(`${u}/?v=${key}`, { redirect: "manual" });
		const ck = (r.headers.get("set-cookie") ?? "").split(";")[0];
		must(r.status === 303 && !/v=/.test(r.headers.get("location") ?? "") && ck.startsWith("ukv="), `view key redirect ${r.status}`);
		const c = await fetch(`${u}/`, { headers: { cookie: ck } });
		must(c.status === 200 && (await c.text()).includes("hello"), `cookie GET ${c.status}`);
		return `401 without token, GET 200 (first, with boot: ${boot} ms), POST echo 200 (${post} ms), prefix stripped + X-Forwarded-* ok, no token in the guest, view-key cookie 200`;
	}],
	["base-image", async () => {
		// The base image (src/base-image.ts): memory, then R2 (base/sha256/<hex>), then upstream; sha256 checked before use.
		// Local only (E2E_HOOKS: opts.baseImage { upstream, dropMemory }; PUT /dev/r2/ writes the simulated bucket).
		if (!BASE.startsWith("http://127.0.0.1:")) return { skip: "local only (E2E_HOOKS, /dev/r2/)" };
		const vm = `${tag}-img`, DEAD = "https://upstream.invalid/alpine.erofs";
		const boot = (hooks) => run(vm, ["true"], { timeoutSec: 60, baseImage: hooks });
		const ok = (j, src, what) => must(j.baseImage?.source === src && j.baseImage.verified === true && res(j, 0).code === 0, `${what}: want source ${src}, got ${JSON.stringify(j.baseImage)}`, brief(j));
		const corrupt = async (sha) => {
			const junk = new Uint8Array(4046848).fill(0x5a); // the pinned size, other bytes: only the sha256 check catches it
			const r = await fetch(`${BASE}/dev/r2/base/sha256/${sha}`, { method: "PUT", headers: auth, body: junk });
			must(r.ok, `/dev/r2 put ${r.status}`);
		};
		const seed = await boot({ dropMemory: true }); // cold bucket: upstream, then stored in R2; else R2
		must(["upstream", "r2"].includes(seed.baseImage?.source) && (seed.baseImage.source === "r2" || seed.baseImage.r2Put === "stored"), `seed ${JSON.stringify(seed.baseImage)}`, brief(seed));
		const sha = seed.baseImage.sha256;
		const r2 = await boot({ dropMemory: true, upstream: DEAD }); // (i) upstream unreachable: R2 serves the boot
		ok(r2, "r2", "upstream unreachable");
		const mem = await boot({ upstream: DEAD }); // (iii) the next boot in this isolate: memory
		ok(mem, "memory", "second boot");
		await corrupt(sha); // (ii) a bad R2 object is refused, deleted, and replaced from upstream
		const fix = await boot({ dropMemory: true });
		ok(fix, "upstream", "corrupt R2");
		must(fix.baseImage.r2 === "bad" && fix.baseImage.r2Put === "stored", `corrupt R2: r2 ${fix.baseImage.r2} put ${fix.baseImage.r2Put}`, brief(fix));
		const again = await boot({ dropMemory: true, upstream: DEAD });
		ok(again, "r2", "repaired R2");
		await corrupt(sha); // bad R2 and no upstream: the boot is refused with a clear error, never booted from bad bytes
		const rf = await fetch(`${BASE}/run/${vm}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ cmds: ["true"], timeoutSec: 60, baseImage: { dropMemory: true, upstream: DEAD } }) });
		const refused = JSON.parse((await rf.text()).trim() || "{}");
		const msg = String(refused.error ?? refused.failed ?? "");
		must(!refused.results?.length && /alpine\.erofs: not in R2 \(bad\)/.test(msg), `bad R2 + dead upstream should refuse: ${msg.slice(0, 200)}`, brief(refused));
		await boot({ dropMemory: true }); // leave the bucket and memory good for later stages
		const f = (j) => `${j.baseImage.source} ${j.baseImage.ms} ms boot ${j.bootMs} ms`;
		return `seed ${f(seed)}; dead upstream: ${f(r2)}; second: ${f(mem)}; corrupt R2 -> ${f(fix)} (r2 ${fix.baseImage.r2}, put ${fix.baseImage.r2Put}); repaired ${f(again)}; corrupt+dead refused: ${msg.slice(0, 80)}`;
	}],
	["isolate", async () => {
		// Isolate memory budget (isolate.ts): a web kernel (96 MiB) idle for > 10 s, then a 96 MiB /run/ in the same
		// isolate (locally every object shares one): the web kernel is stopped, or the run shrunk, never both over 110 MiB.
		const vm = `${tag}-iso`;
		const w = await fetch(`${BASE}/vm/${vm}/http/`, { headers: auth });
		await w.arrayBuffer();
		await wait(11000);
		const j = await run(`${vm}b`, ["free -m | sed -n 2p"], { memoryMiB: 96, timeoutSec: 60, budgetMiB: 110 });
		const iso = j.isolate ?? {};
		must(iso.id && (iso.kernels === 1 || iso.wasmMiB <= 110) && (j.evicted ?? []).some((e) => e.startsWith("web:")), `isolate ${JSON.stringify(iso)} evicted ${JSON.stringify(j.evicted)}`, brief(j));
		return `isolate ${iso.id}: ${iso.kernels} kernel(s), ${iso.wasmMiB} MiB after admission; evicted ${JSON.stringify(j.evicted ?? [])}; run got ${j.memoryMiB} MiB${j.memoryAsked ? ` of ${j.memoryAsked}` : ""}; cross-object pulses ${iso.crossObjectPulses}`;
	}],
	["ci", async () => {
		// Started before the other stages (ciRun below): it waits mostly on the network (apk, git) while they compute.
		const { s, v, ms } = await ciRun;
		must(v.state === "done" && v.result === "pass", `run ${v.state} ${v.result} ${JSON.stringify(v.counts ?? {})}`, { note: v.note, jobs: (v.jobs ?? []).map((j) => ({ name: j.name, state: j.state, rc: j.rc, note: j.note, tail: j.tail })) });
		// The run page with its view key alone (no bearer), a bad key, and a stored log through the run's key.
		const key = await viewKey(s.id);
		const page = await fetch(`${BASE}/ci/ui/run/${s.id}?v=${key}`);
		const html = await page.text();
		must(page.status === 200 && html.includes(s.id), `run page with view key ${page.status}`);
		const bad = await fetch(`${BASE}/ci/ui/run/${s.id}?v=00`);
		must(bad.status === 401, `bad view key ${bad.status}`);
		const logs = [...html.matchAll(/\/ci\/blob\/(logs\/[^"'?&<]+)/g)].map((m) => m[1]);
		must(logs.length >= 1, "no stored log linked from the run page", html.slice(0, 2000));
		const lg = await fetch(`${BASE}/ci/blob/${logs[0]}?v=${key}`);
		const lt = await lg.text();
		must(lg.status === 200 && /\[ci\] exit 0/.test(lt), `log ${logs[0]} ${lg.status}`, lt.slice(-800));
		return `${s.id} pass ${JSON.stringify(v.counts ?? v.summary ?? "")} in ${Math.round(ms / 1000)} s from its start; ${logs.length} logs; page 200 with key, 401 without`;
	}],
	["terminal", async () => {
		const out = await term(`${tag}-t`, ["echo h''i", `${SWAP_SHOW}`], /\/data\/swapfile[\s\S]*\n[YN]\n/, 90000);
		must(/^hi$/m.test(out), "no hi", out.slice(-2000));
		must(swapOk(out), "swap not on in the terminal", out.slice(-2000));
		return "echo hi -> hi; swapfile on";
	}],
];
stages.push(...stages.splice(stages.findIndex(([n]) => n === "ci"), 1)); // last: it ran alongside the others
if (FULL) stages.push(["swap/terminal", async () => {
	// Anchored: the terminal echoes the command, whose text contains "echo HOG_OK" (an unanchored match ended the wait at once).
	const out = await term(`${tag}-t2`, [hog(192)], /^HOG_OK \d+MB/m, 240000);
	must(/^HOG_OK \d+MB/m.test(out), "hog in the terminal", out.slice(-2000));
	return out.match(/^HOG_OK \d+MB.*/m)[0];
}]);

if (process.env.E2E_LLMGW === "1") stages.push(["llmgw", async () => {
	// The LLM gateway (src/net.ts handleLlm; e2e.sh --llmgw starts tools/llmgw-mock.mjs, which 401s any other key).
	// The key is a fresh random canary in the dev server's .dev.vars; the guest only ever gets "dummy". Checks the
	// injection (the mock saw the canary on every request, never a guest credential), the refusals, the budget, and
	// that the canary (raw, hex, base64) is in no /run/ reply (guest env, /proc, an upstream that echoes the
	// request), nor the dev server log, nor the object's storage.
	const vars = readFileSync(process.env.E2E_DEV_VARS, "utf8"), key = /^LLM_API_KEY=(.*)$/m.exec(vars)[1].trim();
	const forms = (b) => { const s = Buffer.from(b); return [s, Buffer.from(s.toString("hex")), ...[0, 1, 2].map((k) => Buffer.from(Buffer.concat([Buffer.alloc(k), s]).toString("base64").slice(4, -4)))]; };
	const hits = (buf) => forms(key).reduce((n, f) => { let i = -1, c = 0; while ((i = buf.indexOf(f, i + 1)) >= 0) c++; return n + c; }, 0);
	const req = (head, body = "") => `printf '${head.replace(/\n/g, "\\r\\n")}\\r\\n\\r\\n${body}' | nc -w 10 192.0.2.81 80`;
	const chat = (content, extra = "") => { const b = JSON.stringify({ model: "mock-1", stream: true, messages: [{ role: "user", content }] }); return req(`POST /v1/chat/completions HTTP/1.1\nHost: 192.0.2.81\ncontent-type: application/json\ncontent-length: ${b.length}${extra}\nconnection: close`, b); };
	const status = (o) => (/^HTTP\/1\.1 (\d+)/.exec(o ?? "") ?? [])[1];
	const cmds = [
		chat("hi", "\nauthorization: Bearer GUEST-AUTH\nx-api-key: GUEST-XKEY\ncookie: c=GUEST-COOKIE\napi-key: GUEST-APIKEY"),
		chat("ECHO_HEADERS"),
		req("GET /v1/files HTTP/1.1\nHost: x"),
		req("DELETE /v1/chat/completions HTTP/1.1\nHost: x"),
		req("GET http://evil.example/v1/models HTTP/1.1\nHost: evil.example"),
		req("GET /v1/models/../models HTTP/1.1\nHost: x"),
		req("CONNECT example.com:443 HTTP/1.1\nHost: example.com:443"),
		`head -c 9437184 /dev/zero > /tmp/big && { printf 'POST /v1/chat/completions HTTP/1.1\\r\\nHost: x\\r\\ncontent-length: 9437184\\r\\n\\r\\n'; cat /tmp/big; } | nc -w 20 192.0.2.81 80 | head -1; rm -f /tmp/big`,
		"env; for p in /proc/[0-9]*; do cat $p/environ $p/cmdline 2>/dev/null; echo; done",
		`for i in $(seq 1 ${Number(process.env.E2E_LLM_BUDGET ?? 12)}); do printf 'GET /v1/models HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n' | nc -w 10 192.0.2.81 80 | head -1; done | sort | uniq -c`,
	];
	const n0 = readFileSync(process.env.E2E_LLM_MOCK_LOG, "utf8").split("\n").filter(Boolean).length;
	const j = await run(`${tag}-llm`, cmds, { timeoutSec: 300, swap: 0, outMax: 20000 });
	const o = (i) => String(res(j, i).out ?? "");
	const seen = readFileSync(process.env.E2E_LLM_MOCK_LOG, "utf8").split("\n").filter(Boolean).slice(n0).map((l) => JSON.parse(l));
	must(status(o(0)) === "200" && (o(0).match(/"content":"/g) ?? []).length >= 10, `chat ${status(o(0))}: injection failed or no stream`, o(0).slice(0, 600));
	must(seen.length > 0 && seen.every((r) => r.headers.authorization === `Bearer ${key}`) && !JSON.stringify(seen).includes("GUEST-"), "upstream did not get exactly the canary credential", seen.map((r) => ({ url: r.url, ok: r.ok, keys: Object.keys(r.headers) })));
	must(status(o(1)) === "400" && /\*{20,}/.test(o(1)), `echo ${status(o(1))}: the echoed credential was not masked`, o(1).slice(0, 400).replaceAll(key, "<KEY>"));
	const codes = [2, 3, 4, 5, 6].map((i) => status(o(i)));
	must(codes.join() === "403,403,403,403,405", `refusals ${codes.join()} (want 403,403,403,403,405)`, codes);
	must(o(7).startsWith("HTTP/1.1 413"), `oversize: ${o(7).slice(0, 80)}`);
	const budget = o(9).replace(/\s+/g, " ").trim();
	must(/429/.test(budget), `budget: no 429 (${budget})`);
	const leaks = { replies: hits(Buffer.from(JSON.stringify(j))), devLog: process.env.E2E_DEV_LOG ? hits(readFileSync(process.env.E2E_DEV_LOG)) : 0, storage: 0 };
	const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (e.isFile()) leaks.storage += hits(readFileSync(p)); } };
	if (process.env.E2E_STATE_DIR && existsSync(process.env.E2E_STATE_DIR)) walk(process.env.E2E_STATE_DIR);
	must(!leaks.replies && !leaks.devLog && !leaks.storage, `credential bytes found: ${JSON.stringify(leaks)}`, leaks);
	return `injected on ${seen.length}/${seen.length} upstream requests, guest creds dropped, echo masked, refusals ${codes.join()}, 413, budget "${budget}", canary hits replies/log/storage 0/0/0`;
}]);

if (process.env.E2E_LLMGW_AI === "1") stages.push(["llmgw/ai", async () => {
	// The LLM gateway's Workers AI mode (src/llm-ai.ts; e2e.sh --llmgw-ai): LLM_UPSTREAM=binding with the recorded fake
	// binding (src/llm-fake.ts, E2E_HOOKS), so no network and no spend. Checks the translation (text stream, a tool call,
	// the JSON shape, usage), the caps the Worker applies (max tokens, reasoning), the model allowlist (403), the route
	// list (403), and the per-VM token ledger: 429 at the budget, still 429 after a reboot, counters in the /run/ reply.
	const M = "@cf/thinkingmachines/inkling-2-small", TB = Number(process.env.E2E_LLM_TOKEN_BUDGET ?? 700);
	const req = (head, body = "") => `printf '${head.replace(/\n/g, "\\r\\n")}\\r\\n\\r\\n%s' '${body}' | nc -w 10 192.0.2.81 80`;
	const post = (o) => { const b = JSON.stringify(o); return req(`POST /v1/chat/completions HTTP/1.1\nHost: 192.0.2.81\ncontent-type: application/json\ncontent-length: ${b.length}\nconnection: close`, b); };
	const msg = (content) => [{ role: "user", content }];
	const tools = [{ type: "function", function: { name: "bash", description: "Run a shell command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }];
	const text = post({ model: M, stream: true, stream_options: { include_usage: true }, max_completion_tokens: 99999, reasoning_effort: "max", messages: msg("Say hello in five words") });
	const cmds = [
		text,
		post({ model: M, stream: true, tools, tool_choice: "auto", messages: msg("List the files in / using the bash tool.") }),
		post({ model: M, max_tokens: 64, messages: msg("Say hi") }),
		post({ model: "gpt-4o", stream: true, messages: msg("hi") }),
		post({ model: M, messages: msg("hi") }).replace("/v1/chat/completions", "/v1/messages"),
		req("GET /v1/models HTTP/1.1\nHost: x"),
		req("POST /v1/chat/completions HTTP/1.1\nHost: x\ncontent-length: 5", "nope!"),
		// Whole replies (no `| head`, which hangs up early and overlaps the next request with the drain).
		`for i in 1 2 3 4; do ${text} > /tmp/r; head -1 /tmp/r; done`,
	];
	const status = (o) => (/^HTTP\/1\.1 (\d+)/.exec(o ?? "") ?? [])[1];
	const sse = (o) => o.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
	const vm = `${tag}-ai`;
	const j = await run(vm, cmds, { timeoutSec: 300, swap: 0, outMax: 60000 });
	const o = (i) => String(res(j, i).out ?? "");
	// 0: text stream, extras dropped, usage once at the end, [DONE].
	const c0 = sse(o(0)), content = c0.map((c) => c.choices[0]?.delta?.content ?? "").join(""), u0 = c0.at(-1)?.usage;
	must(status(o(0)) === "200" && /content-type: text\/event-stream/.test(o(0)) && content === "Hello to you, dear friend", `text stream ${status(o(0))}: "${content}"`, o(0).slice(0, 800));
	must(!/"p":|neurons|"reasoning":|"response":/.test(o(0)) && o(0).trim().endsWith("data: [DONE]"), "text stream: binding extras not dropped or no [DONE]", o(0).slice(-600));
	must(u0?.prompt_tokens === 27 && u0?.completion_tokens === 148 && c0.filter((c) => c.usage).length === 1, `text usage ${JSON.stringify(u0)}`);
	must(c0.some((c) => c.choices[0]?.delta?.reasoning_content) && c0.some((c) => c.choices[0]?.finish_reason === "stop"), "text stream: no reasoning_content or finish stop");
	// 1: tool call.
	const c1 = sse(o(1)), tc = c1.flatMap((c) => c.choices[0]?.delta?.tool_calls ?? []);
	const args = tc.map((t) => t.function?.arguments ?? "").join(""), u1 = c1.at(-1)?.usage;
	must(tc[0]?.id === "chatcmpl-tool-986ed9dbad418164" && tc[0]?.function?.name === "bash" && args === '{"command":"ls -la /"}' && c1.some((c) => c.choices[0]?.finish_reason === "tool_calls"), `tool call: ${JSON.stringify(tc).slice(0, 300)}`, o(1).slice(0, 800));
	must(u1?.prompt_tokens === 105 && u1?.completion_tokens === 66, `tool usage ${JSON.stringify(u1)}`);
	// 2: JSON.
	const b2 = JSON.parse(o(2).slice(o(2).indexOf("\r\n\r\n") + 4));
	must(status(o(2)) === "200" && b2.object === "chat.completion" && b2.choices[0].message.content === "Hi! I'm In" && b2.usage.prompt_tokens === 17 && b2.usage.completion_tokens === 64 && !("neurons" in b2.usage), `json: ${o(2).slice(0, 400)}`);
	// 3-6: refusals and the model list.
	const codes = [3, 4, 6].map((i) => status(o(i)));
	must(codes.join() === "403,403,400", `refusals ${codes.join()} (want 403 other model, 403 /v1/messages, 400 bad JSON)`, [o(3), o(4), o(6)].map((x) => x.slice(0, 200)));
	must(status(o(5)) === "200" && o(5).includes(`"id":"${M}"`), `models: ${o(5).slice(0, 300)}`);
	// The caps: the first request asked for 99999 tokens at "max"; the Worker sent 1024 at "low".
	const firstAi = (j.logs ?? []).find((l) => l.startsWith("[llm] ai ")) ?? "";
	must(firstAi.startsWith("[llm] ai stream max=1024 effort=low "), `caps: first request logged "${firstAi.slice(0, 80)}" (want max=1024 effort=low)`, j.logs);
	// 7: the token ledger (TB tokens): 427 spent above, 175 per text request, so 200 200 429 429.
	const seq = o(7).match(/HTTP\/1\.1 \d+/g)?.map((x) => x.slice(9)).join() ?? "";
	const want = [];
	for (let used = 427, i = 0; i < 4; i++) { want.push(used < TB ? "200" : "429"); if (used < TB) used += 175; }
	must(seq === want.join(), `token budget ${TB}: ${seq} (want ${want.join()})`, { out: o(7), logs: (j.logs ?? []).filter((l) => l.includes("[llm]")), llm: j.llm });
	const spent = 427 + 175 * want.filter((x) => x === "200").length;
	must(j.llm?.mode === "binding" && j.llm.vm.input + j.llm.vm.output === spent && j.llm.boot.inputTokens + j.llm.boot.outputTokens === spent, `reply counters: ${JSON.stringify(j.llm)}`);
	// A reboot (a new /run/ on the same VM) keeps the ledger: still 429.
	const j2 = await run(vm, [`${text} > /tmp/r; head -1 /tmp/r`], { timeoutSec: 120, swap: 0 });
	must(/429/.test(String(res(j2, 0).out ?? "")) && j2.llm.vm.input + j2.llm.vm.output === spent && j2.llm.boot.requests === 0, `after reboot: ${String(res(j2, 0).out).slice(0, 80)} ${JSON.stringify(j2.llm)}`);
	return `text "${content}" 27/148, tool bash ${args} 105/66, json 17/64, refusals ${codes.join()}, caps 1024/low, ledger ${seq} then 429 after reboot, vm ${spent} tokens $${j.llm.vm.costUsd}`;
}]);

if (process.env.E2E_KPROF === "1") stages.push(["prof", async () => {
	// kprof (KPROF_PERIOD set): the web kernel samples; /vm/<id>/prof.* and their auth (as kprof's smoke-on.sh).
	const vm = `${tag}-kp`, u = `${BASE}/vm/${vm}`;
	const w = await fetch(`${u}/http/`, { headers: auth });
	must([200, 404, 502].includes(w.status), `web boot ${w.status}`);
	for (let i = 0; i < 3; i++) await (await fetch(`${u}/http/x${i}`, { headers: auth })).arrayBuffer();
	const j = await (await fetch(`${u}/prof.json`, { headers: auth })).json();
	must(j.samples > 0, `prof.json ${JSON.stringify(j).slice(0, 200)}`);
	const svg = await fetch(`${u}/prof.svg?sec=60`, { headers: auth });
	must(svg.status === 200 && (svg.headers.get("content-type") ?? "").startsWith("image/svg+xml") && (await svg.text()).length > 1000, `prof.svg ${svg.status}`);
	const folded = (await (await fetch(`${u}/prof.folded`, { headers: auth })).text()).split("\n").length;
	must(folded > 3, `prof.folded ${folded} lines`);
	const codes = { none: (await fetch(`${u}/prof.json`)).status, t: (await fetch(`${u}/prof.json?t=${encodeURIComponent(RUN)}`)).status, wrong: (await fetch(`${u}/prof.json`, { headers: { authorization: "Bearer wrong" } })).status, badKey: (await fetch(`${u}/prof.json?v=deadbeef`, { redirect: "manual" })).status };
	must(Object.values(codes).every((c) => c === 401), `want 401s: ${JSON.stringify(codes)}`);
	const key = await viewKey(vm, "prof");
	const r = await fetch(`${u}/prof.json?v=${key}`, { redirect: "manual" });
	const ck = (r.headers.get("set-cookie") ?? "").split(";")[0];
	must(r.status === 303 && ck === `ukp=${key}` && !/v=/.test(r.headers.get("location") ?? ""), `view key ${r.status}`);
	must((await fetch(`${u}/prof.json`, { headers: { cookie: ck } })).status === 200, "cookie");
	must((await fetch(`${BASE}/vm/other${vm}/prof.json`, { headers: { cookie: ck } })).status === 401, "cookie for another vm");
	must((await fetch(`${BASE}/vm/nobody${vm}/prof.json`, { headers: auth })).status === 404, "vm not running");
	return `${j.samples} samples, svg + folded (${folded} lines), 4x401, view-key cookie 200, other vm 401, not running 404`;
}]);

if (process.env.E2E_NATIVEFN === "1") stages.push(["nativefn", async () => {
	// Native functions (tools/nativefn): the patched guest git's forced repack of commander.js with the host on
	// and off. Same pack bytes both ways, stock git's fsck passes, and only the "on" run reaches the host. Then with
	// pack.threads=2 (two delta threads, each its own connection; with pack-objects' own, MAX_OPEN in
	// src/nativefn.ts): a valid pack (not always the same bytes), every thread reaching the host.
	const root = new URL("..", import.meta.url).pathname, bin = `${root}build/nativefn/git`, mod = `${root}src/nativefn.wasm`;
	if (!existsSync(bin) || !existsSync(mod) || statSync(mod).size <= 8) return { skip: "not built: run tools/nativefn/build.sh (needs zig 0.16.0)" };
	const vm = `${tag}-nf`, SHA = "a5a7dc084d4d2b7932e85ca049c5204e50a2c721", OBJECTS = 7640; // objects reachable from SHA
	const up = await fetch(`${BASE}/run/${vm}/file?path=/home/user/kwgit/git`, { method: "PUT", headers: auth, body: readFileSync(bin) });
	const uj = await up.json().catch(() => ({}));
	must(up.ok && uj.code === 0, `upload ${up.status}`, uj);
	const repack = (on, threads = 1) => `rm -rf ~/r && cp -a ~/orig ~/r && cd ~/r && GIT_EXEC_PATH=/home/user/kwgit GIT_KW_NATIVE=${on} /home/user/kwgit/git -c pack.threads=${threads} repack -a -d -f --depth=50 --window=10 && sha256sum .git/objects/pack/*.pack | cut -c1-64 && git rev-list --all --objects | wc -l && git fsck --full >/dev/null 2>&1; echo fsck_rc=$?`;
	const j = await run(vm, [
		// apk over https fails TLS verification inside the local guest: the stage uses the http mirrors.
		"sudo sed -i 's#^https://#http://#' /etc/apk/repositories && { command -v git >/dev/null || sudo apk add -q git; } && git --version",
		// master only: upstream's other branches (dependabot, release/*) and tags move the object count.
		`cd ~ && rm -rf orig && git clone -q --single-branch --no-tags https://github.com/tj/commander.js orig && git -C orig rev-parse HEAD`,
		repack(1), repack(0), repack(1, 2),
	], { memoryMiB: 96, timeoutSec: 900 });
	must(res(j, 0).code === 0 && res(j, 1).code === 0, "setup/clone", brief(j));
	must(res(j, 1).out.trim().endsWith(SHA), `commander.js HEAD is not ${SHA} (upstream moved?)`, brief(j));
	const parse = (r) => { const [sha, n, f] = String(r.out ?? "").trim().split("\n").slice(-3); return { code: r.code, sha, n: Number(n), fsck: f, nf: r.nativeFn }; };
	const on = parse(res(j, 2)), off = parse(res(j, 3)), th = parse(res(j, 4));
	const ctx = { on, off, th, ...brief(j) };
	must(on.code === 0 && off.code === 0, "repack rc", ctx);
	must(on.fsck === "fsck_rc=0" && off.fsck === "fsck_rc=0", "fsck", ctx);
	must(on.n === OBJECTS && off.n === OBJECTS, `objects ${on.n}/${off.n}, want ${OBJECTS}`, ctx);
	must(/^[0-9a-f]{64}$/.test(on.sha) && on.sha === off.sha, "pack sha256 differs between native on and off", ctx);
	must(on.nf && on.nf.window > 0 && on.nf.sha1 > 0 && on.nf.crc32 > 0, `host counters with native on: ${JSON.stringify(on.nf)}`, ctx);
	must(!off.nf, `host reached with native off: ${JSON.stringify(off.nf)}`, ctx);
	must(th.code === 0 && th.fsck === "fsck_rc=0" && th.n === OBJECTS && /^[0-9a-f]{64}$/.test(th.sha), "pack.threads=2: rc, fsck or objects", ctx);
	// One connection each for repack and pack-objects, one per delta thread; at most 3 open at once, none refused.
	must(th.nf && th.nf.conns === 4 && th.nf.refused === 0 && th.nf.window > 0 && th.nf.errors === 0, `host counters at pack.threads=2: ${JSON.stringify(th.nf)}`, ctx);
	return `pack ${on.sha.slice(0, 12)} both ways, ${OBJECTS} objects, fsck 0/0; on ${res(j, 2).ms} ms (window ${on.nf.window}, sha1 ${on.nf.sha1}, crc32 ${on.nf.crc32}, deflate ${on.nf.deflate}, inflate ${on.nf.inflate}), off ${res(j, 3).ms} ms; threads=2 pack ${th.sha.slice(0, 12)} fsck 0, ${res(j, 4).ms} ms (conns ${th.nf.conns}, window ${th.nf.window})`;
}]);

if (process.env.E2E_WASM_IPACK === "1") stages.push(["wasm/index-pack", async () => {
	// `git clone` with index-pack as whole-program wasm (tools/wasmexec/git: git-wrap overlay, kwrun, git.wasm; needs
	// LOADER + GOLDEN + WASM_EXEC=1). No network: the source repo is made in the guest with fast-import (300 commits,
	// 900 objects). The wasm clone's .idx must equal stock git's, fsck must pass, and the run must have used the
	// write mirror (KWWM), and the loaded isolate's live bytes (module + every run in it, at their most) must stay
	// within its 64 MiB budget. E2E_KWRUN / E2E_GIT_WASM: the built kwrun (aarch64) and git.wasm. E2E_WASM_KWMEM=<MiB>
	// sets the run's wasm memory cap (KWMEM; default 32): a cap below what index-pack needs must fail the stage.
	const kw = process.env.E2E_KWRUN ?? "", gw = process.env.E2E_GIT_WASM ?? "", dir = new URL("./wasmexec/git/", import.meta.url).pathname;
	if (!existsSync(kw) || !existsSync(gw)) return { skip: "set E2E_KWRUN and E2E_GIT_WASM to the built kwrun and git.wasm" };
	const vm = `${tag}-wip`;
	for (const [path, file] of [["/home/user/kwrun", kw], ["/home/user/git.wasm", gw], ["/home/user/git-wrap", `${dir}git-wrap`], ["/home/user/mk-overlay.sh", `${dir}mk-overlay.sh`]]) {
		const up = await fetch(`${BASE}/run/${vm}/file?path=${path}`, { method: "PUT", headers: auth, body: readFileSync(file) });
		const uj = await up.json().catch(() => ({}));
		must(up.ok && uj.code === 0, `upload ${path} ${up.status}`, uj);
	}
	const gen = `awk 'BEGIN{for(i=1;i<=300;i++){b="";for(j=1;j<=i;j++)b=b "line " j " of commit " int(j*7919%1000) "\\n"; printf "blob\\nmark :%d\\ndata %d\\n%s\\n",i,length(b),b; printf "commit refs/heads/main\\ncommitter t <t@e> %d +0000\\ndata 4\\nc%03d\\nM 100644 :%d f.txt\\nM 100644 :%d g%d.txt\\n\\n",1700000000+i,i,i,i,i%7}}'`;
	const clone = (o, env = "") => `cd ~ && rm -rf ${o} && ${env} git clone -q --no-local file:///home/user/src ${o} 2>/dev/null; echo rc=$? idx=$(sha256sum ${o}/.git/objects/pack/*.idx | cut -c1-64) fsck=$(git -C ${o} fsck --full --strict >/dev/null 2>&1; echo $?)`;
	const j = await run(vm, [
		"sudo sed -i 's#^https://#http://#' /etc/apk/repositories && { command -v git >/dev/null || sudo apk add -q git; } && sudo mkdir -p /usr/local/bin /usr/local/lib && sudo install -m755 ~/kwrun /usr/local/bin/kwrun && sudo install -m644 ~/git.wasm /usr/local/lib/git.wasm && { echo $(sha256sum /usr/local/lib/git.wasm | cut -c1-64) $(stat -c %s /usr/local/lib/git.wasm) | sudo tee /usr/local/lib/git.wasm.sha256 >/dev/null; } && sh ~/mk-overlay.sh ~/wx /usr/bin/git $(git --exec-path) ~/git-wrap",
		`cd ~ && rm -rf src && git init -q src && ${gen} | git -C src fast-import --quiet && git -C src config pack.threads 1 && git -C src count-objects -v | grep in-pack`,
		clone("stock"), clone("wasm", `GIT_EXEC_PATH=/home/user/wx${process.env.E2E_WASM_KWMEM ? ` KWMEM=${process.env.E2E_WASM_KWMEM}` : ""}`),
	], { memoryMiB: 96, timeoutSec: 600 });
	must(res(j, 0).code === 0 && res(j, 1).code === 0, "setup", brief(j));
	const kv = (r) => Object.fromEntries(String(r.out ?? "").trim().split(/\s+/).map((x) => x.split("=")));
	const stock = kv(res(j, 2)), wasm = kv(res(j, 3)), runs = res(j, 3).wasmExec?.runs ?? [], ip = runs.find((r) => r.wmHits > 0);
	const ctx = { stock, wasm, runs, ...brief(j) };
	must(stock.rc === "0" && stock.fsck === "0" && /^[0-9a-f]{64}$/.test(stock.idx), "stock clone", ctx);
	must(wasm.rc === "0" && wasm.fsck === "0", "wasm clone rc or fsck", ctx);
	must(wasm.idx === stock.idx, `wasm .idx ${wasm.idx} != stock ${stock.idx}`, ctx);
	must(ip && ip.code === 0, "no wasm index-pack run with write-mirror hits (did the overlay fall back?)", ctx);
	// The loaded isolate admits a run only if module + committed + the run's need fits the budget (wasmexec.ts SHIM),
	// and the run's wasm memory never grows past its cap: both must hold for the run that happened.
	const isoMax = ip.fixed + ip.adm.committed + ip.adm.need;
	must(ip.budget === 64 * 1048576 && isoMax <= ip.budget && ip.memBytes <= ip.adm.capBytes, `loaded isolate reserved ${isoMax} B (budget ${ip.budget}), memory ${ip.memBytes} B (cap ${ip.adm.capBytes})`, ctx);
	return `idx ${stock.idx.slice(0, 12)} both ways, fsck 0/0; wasm index-pack ${ip.calls} calls, ${ip.wmHits} mirror hits / ${ip.wmMiss} misses, launch ${ip.launchMs} ms, shim ${ip.shim} (${ip.shimRev}); isolate reserved ${isoMax} B (module ${ip.fixed}, committed ${ip.adm.committed}, need ${ip.adm.need}) <= 64 MiB; memory ${ip.memBytes} B <= cap ${ip.adm.capBytes}`;
}]);

if (process.env.E2E_WARM === "1") stages.push(["warm", async () => {
	// Warm images (src/warm.ts; e2e.sh --warm): a web kernel with a long-lived guest process holding a secret only in
	// its memory is made into an image; two NEW vms start from it. Checks: the process and its secret arrived in both
	// (restore, not boot), the clones' /dev/urandom, uuid and machine-id differ (the kernel's vmfork reseed on restore
	// plus the host's hygiene step), the guest clock is the host's, and an image made with another kernel sha is refused.
	const ex = async (vm, cmd) => {
		const r = await fetch(`${BASE}/vm/${vm}/web/exec`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ cmd, timeoutMs: 60000 }) });
		const t = await r.text();
		must(r.ok, `web/exec ${r.status}: ${t.slice(0, 200)}`);
		const lines = t.split("\n");
		return { start: JSON.parse(lines[0]), out: lines.slice(1).filter((l) => !l.startsWith('{"event"')).join("\n"), end: JSON.parse(lines.filter((l) => l.startsWith('{"event"')).at(-1)) };
	};
	const warm = async (img, body, clone = false) => {
		const r = await fetch(`${BASE}/warm/${img}${clone ? "/clone" : ""}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
		return { status: r.status, j: await r.json() };
	};
	const src = `${tag}-ws`, img = `${tag}-img`, bad = `${tag}-bad`;
	const holder = `rm -f ~/q; mkfifo ~/q; setsid sh -c 'S=$(head -c8 /dev/urandom | od -An -tx1 | tr -d " \\n"); N=0; while :; do while read -r l; do N=$((N+1)); echo "secret=$S count=$N" > /home/user/a; done < /home/user/q; done' </dev/null >/dev/null 2>&1 & sleep 0.5; echo ping > ~/q; sleep 0.3; cat ~/a`;
	const probe = `echo ping > ~/q; sleep 0.3; cat ~/a; echo urandom=$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \\n'); echo uuid=$(cat /proc/sys/kernel/random/uuid); echo machine_id=$(cat /etc/machine-id); echo date=$(date +%s)`;
	const h = await ex(src, holder);
	const secret = /secret=([0-9a-f]{16}) count=1/.exec(h.out)?.[1];
	must(secret, "holder did not start", h);
	const c = await warm(img, { vm: src });
	must(c.status === 200 && c.j.ok && c.j.parts > 0, `create ${c.status}`, c.j);
	const kv = (out) => Object.fromEntries(out.split(/\s+/).filter((x) => x.includes("=")).map((x) => x.split("=")));
	const clones = [];
	for (const v of ["a", "b"]) {
		const vm = `${tag}-w${v}`;
		const k = await warm(img, { vm }, true);
		must(k.status === 200 && k.j.ok, `clone ${vm} ${k.status}`, k.j);
		const p = await ex(vm, probe);
		must(p.start.boot?.path === "snapshot", `clone ${vm} booted (${p.start.boot?.path}), want a restore`, p.start);
		clones.push({ ...kv(p.out), restoreMs: p.start.boot?.restoreMs, hostNow: Math.floor(p.end.at / 1000) });
	}
	const [a, b] = clones, ctx = { secret, create: c.j, clones };
	must(a.secret === secret && b.secret === secret && a.count === "2" && b.count === "2", "the in-memory state did not arrive in both clones", ctx);
	must(a.urandom && a.urandom !== b.urandom, "/dev/urandom is the same in both clones", ctx);
	must(a.uuid !== b.uuid, "uuid is the same in both clones", ctx);
	must(/^[0-9a-f]{32}$/.test(a.machine_id) && a.machine_id !== b.machine_id, "machine-id is the same in both clones", ctx);
	must(clones.every((x) => Math.abs(Number(x.date) - x.hostNow) <= 2), "the guest clock is not the host's", ctx);
	// Read-through and the hot list (store.ts gchk, fillGolden): clone a holds the golden chunks its guest read; a new
	// clone gets exactly those at clone time; its disk is then the golden, block for block (logical digest), and still
	// is after a pool reset that keeps the read-through rows (the prepare of the same golden again).
	const json = async (r) => ({ status: r.status, j: await r.json() });
	const hot = await warm(`${img}/hot`, { vm: `${tag}-wa` });
	must(hot.status === 200 && hot.j.ok && hot.j.chunks > 0, `hot list ${hot.status}`, hot.j);
	const fc = `${tag}-wf`, fk = await warm(img, { vm: fc }, true);
	must(fk.status === 200 && fk.j.ok && fk.j.fill?.chunks === hot.j.chunks, `fill clone: want ${hot.j.chunks} chunks`, fk.j);
	const gd = await json(await fetch(`${BASE}/ci/golden/warm-${img}/digest`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ vm: `${tag}-wd` }) }));
	const digest = async () => json(await fetch(`${BASE}/ci/vm/${fc}/digest`, { headers: auth }));
	const d0 = await digest();
	must(gd.status === 200 && /^[0-9a-f]{64}$/.test(gd.j.sha256 ?? "") && d0.j.sha256 === gd.j.sha256 && d0.j.gchkRows === hot.j.chunks, "a filled clone's disk is not the golden", { golden: gd.j, clone: d0.j });
	const fp = await ex(fc, probe);
	must(fp.start.boot?.path === "snapshot" && kv(fp.out).secret === secret, "the filled clone did not restore", fp.start);
	const st = await fetch(`${BASE}/vm/${fc}/web/stop`, { method: "POST", headers: auth });
	must(st.ok, `stop ${st.status}`);
	const d1 = await digest();
	must(d1.j.sha256 !== gd.j.sha256, "the clone's run changed nothing on its disk (the reset check would prove nothing)", d1.j);
	const again = await warm(img, { vm: fc }, true);
	must(again.status === 200 && again.j.ok && again.j.prepare?.reused === true, `re-clone ${again.status}`, again.j);
	const d2 = await digest();
	must(d2.j.sha256 === gd.j.sha256 && d2.j.gchkRows >= hot.j.chunks && d2.j.segRows === 0, "after a reset the disk is not the golden", { golden: gd.j.sha256, before: d1.j, after: d2.j });
	const t = await warm(bad, { vm: `${tag}-wa`, tamperKernelSha: true }); // from clone a (its web kernel is up)
	must(t.status === 200 && t.j.ok, `tampered create ${t.status}`, t.j);
	const r = await warm(bad, { vm: `${tag}-wr` }, true);
	must(r.status === 409 && r.j.refused === true && /kernel/.test(r.j.failed), `a mismatched kernel sha was not refused: ${r.status}`, r.j);
	return `hot list ${hot.j.chunks} chunks; fill clone digest = golden (${d0.j.blocks} blocks), changed by a run, = golden again after reset (gchk rows kept ${d2.j.gchkRows}); image ${c.j.parts} parts ${c.j.bytes} B; 2 clones restored (${a.restoreMs}/${b.restoreMs} ms), secret arrived, urandom/uuid/machine-id differ, clock ok; bad kernel sha -> 409`;
}]);

if (process.env.E2E_KNODE === "1") stages.push(["knode", async () => {
	// knode (src/knode/host.ts, tools/knode/knode): the same scripts under the guest's interpreted node and under knode
	// (host V8 in a Worker Loader isolate, fs/child_process/stdio bridged to the guest). Output and exit code must match:
	// CJS + JSON + a local module, an ESM import, a file written and read back, execSync and an async spawn, a caught
	// throw, process.exitCode 7; and an uncaught throw (exit 1, same first stderr line).
	const root = new URL("..", import.meta.url).pathname, vm = `${tag}-kn`;
	const up = await fetch(`${BASE}/run/${vm}/file?path=/home/user/.local/bin/knode`, { method: "PUT", headers: auth, body: readFileSync(`${root}tools/knode/knode`) });
	const uj = await up.json().catch(() => ({}));
	must(up.ok && uj.code === 0, `upload ${up.status}`, uj);
	const files = {
		"lib.cjs": "exports.twice = (x) => x * 2;\n",
		"data.json": '{"n": 21}\n',
		"m.mjs": "export const hello = (s) => `hello ${s}`;\nexport default 40;\n",
		"t.cjs": [
			"const fs = require('fs'), path = require('path'), cp = require('child_process');",
			"const { twice } = require('./lib.cjs'); const { n } = require('./data.json');",
			"console.log('cjs', twice(n));",
			"fs.writeFileSync(path.join(__dirname, 'out.txt'), 'written ' + process.argv.slice(2).join(','));",
			"console.log(fs.readFileSync(path.join(__dirname, 'out.txt'), 'utf8'), fs.existsSync('/nope'));",
			"console.log('exec', cp.execSync('echo from-sh $KN_VAR').toString().trim());",
			"try { JSON.parse('{'); } catch (e) { console.log('caught', e.name); }",
			"console.error('to stderr');",
			"const c = cp.spawn('sh', ['-c', 'echo spawned; exit 3']); let o = '';",
			"c.stdout.on('data', (d) => o += d); c.on('close', (code) => { console.log('spawn', o.trim(), code); process.exitCode = 7; });",
		].join("\n") + "\n",
		"e.mjs": "import { hello } from './m.mjs';\nimport n, { readFileSync } from 'node:fs';\nimport { createRequire } from 'node:module';\nconst { twice } = createRequire(import.meta.url)('./lib.cjs');\nconsole.log('esm', hello('x'), twice(21), typeof n.statSync, readFileSync('data.json', 'utf8').trim());\nprocess.exit(5);\n",
		"throw.cjs": "console.log('before');\nthrow new Error('boom');\n",
	};
	const write = Object.entries(files).map(([f, c]) => `printf '%s' '${Buffer.from(c).toString("base64")}' | base64 -d > ~/kn/${f}`).join(" && ");
	const both = (bin, f, args = "") => `cd ~/kn && rm -f out.txt && KN_VAR=v1 PATH=$HOME/.local/bin:$PATH ${bin} ${f} ${args} > o.txt 2> e.txt; echo "rc=$?"; cat o.txt; echo ---; head -1 e.txt; cat out.txt 2>/dev/null; echo`;
	const j = await run(vm, [
		`sudo sed -i 's#^https://#http://#' /etc/apk/repositories && { test -x /usr/bin/node || sudo apk add -q nodejs; } && mkdir -p ~/kn && ${write} && ls ~/kn | wc -l`,
		both("/usr/bin/node", "t.cjs", "a b"), both("knode", "t.cjs", "a b"),
		both("/usr/bin/node", "throw.cjs"), both("knode", "throw.cjs"),
		both("/usr/bin/node", "e.mjs"), both("knode", "e.mjs"),
	], { memoryMiB: 128, timeoutSec: 600 });
	must(res(j, 0).code === 0, "setup", brief(j));
	const out = (i) => String(res(j, i).out ?? "");
	const ctx = { node: out(1), knode: out(2), nodeThrow: out(3), knodeThrow: out(4), nodeEsm: out(5), knodeEsm: out(6), ...brief(j) };
	must(/^rc=7$/m.test(out(1)) && /spawn spawned 3/.test(out(1)), "interpreted node did not give the expected output", ctx);
	must(out(2) === out(1), "knode output or exit code differs from interpreted node (t.cjs)", ctx);
	must(/^rc=5$/m.test(out(5)) && /esm hello x 42 function/.test(out(5)) && out(6) === out(5), "knode ESM output or exit code differs (e.mjs)", ctx);
	// Uncaught throw: same stdout and exit code. stderr differs by design: node prints the source line and caret first;
	// knode prints the error and stack only.
	const so = (t) => t.split("\n---\n")[0];
	must(/^rc=1$/m.test(out(3)) && so(out(4)) === so(out(3)) && /Error: boom/.test(out(4)), "knode uncaught throw differs from interpreted node", ctx);
	return `t.cjs rc 7, e.mjs rc 5 identical both ways, throw.cjs rc 1 + stdout identical; t.cjs node ${res(j, 1).ms} ms, knode ${res(j, 2).ms} ms`;
}]);

let failed = 0;
const T0 = Date.now();
const ciRun = !ONLY.length || ONLY.includes("ci") ? ciStart() : undefined;
ciRun?.catch(() => {}); // reported by the "ci" stage
for (const [name, fn] of stages) {
	if (ONLY.length && !ONLY.includes(name)) continue;
	const t0 = Date.now();
	let line;
	const secs = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
	try { const d = await fn(); line = d?.skip ? `SKIP  ${name.padEnd(14)} ${secs()}s  ${d.skip}` : `PASS  ${name.padEnd(14)} ${secs()}s  ${d}`; }
	catch (e) { failed++; line = `FAIL  ${name.padEnd(14)} ${secs()}s  ${String(e.message).slice(0, 300)}`; log(name, e.ctx ?? e.stack); }
	console.log(line);
}
console.log(`${failed ? "FAIL" : "PASS"}  total          ${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s  ${failed} failed`);
process.exit(failed ? 1 : 0);
