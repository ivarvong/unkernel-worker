// verify-native.mjs: check the claims of Hillclimb #3 and #4 one by one against a running dev server, each by an
// observation that could not come out this way if the claim were false. Prints PASS or FAIL per check; exit 0 only
// if all pass. Local miniflare only.
//
//   KWLIBC=/tmp/kwlibc KWTOOLS=/tmp/kwtools node hillclimb/scripts/verify-native.mjs          a kernel with kwnative
//   KWLIBC=... KWTOOLS=... node hillclimb/scripts/verify-native.mjs --pin                      the pinned kernel
//
// Needs: hillclimb/tokens.env, the VM set up by setup-guest.mjs and setup-wasm.sh (interpreted gcc, jq, gawk, sed,
// the workloads, /data/wasm with kwrun and tcc's lib), `sudo apk add make` in the guest, WASM_EXEC=1 and
// NATIVE_EXEC=1 in .dev.vars. KWLIBC is the output of tools/kwlibc/build.sh, KWTOOLS of build-tools.sh.
// It builds tools/kwlibc/test/*.c, bundles them and the tools into the Worker (src/native/, which makes cf dev
// reload) and puts the same files in the guest under /data/wasm/lbin and /data/wasm/test.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { run, loadTokens, REPO, median } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc1", PIN = process.argv.includes("--pin");
const KWLIBC = process.env.KWLIBC, KWTOOLS = process.env.KWTOOLS;
if (!KWLIBC || !KWTOOLS) { console.error("set KWLIBC (tools/kwlibc/build.sh OUT) and KWTOOLS (build-tools.sh OUT)"); process.exit(2); }
const { URL, RUN_TOKEN } = loadTokens();
const D = "/data/hillclimb", T = "/data/wasm/test", L = "/data/wasm/lbin";
const ARM = "sudo sh /data/wasm/install.sh >/dev/null";
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`); };

async function put(file, path) {
	const r = await fetch(`${URL}/run/${VM}/file?path=${path}`, { method: "PUT", headers: { authorization: `Bearer ${RUN_TOKEN}` }, body: readFileSync(file) });
	const t = await r.text();
	if (!r.ok || !/"code":0/.test(t)) throw new Error(`PUT ${path}: ${r.status} ${t.slice(-200)}`);
}
/** One boot: the binfmt registration, then the commands; returns their result entries. */
async function guest(...cmds) {
	const j = await run(VM, [ARM, ...cmds], { memoryMiB: 96, timeoutSec: 600, outMax: 20000 }, { timeoutMs: 650_000 });
	if (!j.done) throw new Error(`/run failed: ${j.error ?? JSON.stringify(j).slice(0, 300)}`);
	return j.results.slice(1);
}
const out = (r) => String(r.out ?? "").trim();

// 0. Build the tests, and look at the modules before anything runs.
const tests = ["hello", "spawn", "syscost"], tools = ["gawk", "jq", "sed", "tar", "tcc", "make"];
for (const t of tests) execFileSync(join(KWLIBC, "bin/kwcc"), ["-O2", join(REPO, `tools/kwlibc/test/${t}.c`), "-o", join(KWLIBC, `work/${t}.wasm`)], { stdio: "inherit" });
const files = [...tools.map((t) => join(KWTOOLS, "bin", t)), ...tests.map((t) => join(KWLIBC, `work/${t}.wasm`))];
const imports = files.map((f) => WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(f))).map((i) => `${i.module}.${i.name}`));
check("1. every program is a wasm module whose only import is kw.syscall (no WASI, no host calls per syscall)",
	imports.every((i) => i.length === 1 && i[0] === "kw.syscall"), `${files.length} modules: ${[...new Set(imports.flat())].join(", ")}`);

// Put them in the guest, then in the Worker (the bundle makes cf dev reload: wait for it).
await guest(`mkdir -p ${L} ${T}`);
for (const t of tools) await put(join(KWTOOLS, "bin", t), `${L}/${t}`);
for (const t of tests) await put(join(KWLIBC, `work/${t}.wasm`), `${T}/${t}`);
await guest(`ln -sf gawk ${L}/awk; chmod 755 ${L}/* ${T}/*`);
execFileSync(process.execPath, [join(REPO, "tools/wasmexec/tools/native-bundle.mjs"), ...files], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 10_000));
for (let i = 0; ; i++) { try { await guest("true"); break; } catch (e) { if (i > 20) throw e; await new Promise((r) => setTimeout(r, 2000)); } }

const P = `export PATH=${L}:$PATH; `;
if (PIN) {
	// The pinned kernel has no kwnative.c: it never asks the host, so nothing of this may change anything.
	const [a, b] = await guest(`${T}/hello; echo "exit $?"`, `${P}cd /tmp && /usr/bin/jq -c . ${D}/payload-1kb.json | /usr/bin/sha256sum`);
	check("P1. on the pinned kernel a Linux-ABI program does not run (it is refused, exit 126), and nothing else changes", /exit 126/.test(out(a)) && /^[0-9a-f]{64}/.test(out(b)), out(a).split("\n").slice(-2).join(" | "));
	console.log(failed ? `${failed} check(s) FAILED` : "all checks passed (pinned kernel)");
	process.exit(failed ? 1 : 0);
}

// 2. A real task of the guest kernel: what the program sees is the kernel's.
{
	const [h] = await guest(`cd /tmp && rm -f kwlibc-test.txt && ${T}/hello one "two words"; echo "exit $?"; stat -c '%a %U' /tmp/kwlibc-test.txt; id -u`);
	const o = out(h), uid = o.split("\n").at(-1);
	check("2. it runs as a task of the guest kernel: argv, cwd, its own pid and uid, a file it wrote with the mode it asked for, its exit code",
		o.includes("argc=3") && o.includes("arg 2: two words") && o.includes(`uid=${uid}`) && o.includes("PWD=/tmp") && /\/etc\/passwd: mode 100644 uid 0/.test(o) && o.includes("longjmp ok") && o.includes("read back: 3.142 2.5") && o.includes("exit 42") && o.includes("640 user"),
		o.split("\n").filter((l) => /^hello|passwd|exit|640/.test(l)).join(" | "));
}

// 3. Not through the proxy: the old path's counters stay at zero, and a syscall costs microseconds, not 200 of them.
{
	const n = 200000, ms = [];
	for (let i = 0; i < 3; i++) { const [a, b] = await guest(`${T}/syscost 0`, `${T}/syscost ${n}`); ms.push([a.ms, b.ms, b.wasmExec]); }
	const us = median(ms.map(([a, b]) => (b - a) * 1000 / n)), wx = ms[0][2];
	check("3a. no vsock frame and no Worker Loader isolate is involved (the proxy path's counters do not move)", wx && wx.frames === 0 && wx.loads === 0 && wx.runs?.at(-1)?.native === true, JSON.stringify({ frames: wx?.frames, loads: wx?.loads, native: wx?.runs?.at(-1)?.native, abi: wx?.runs?.at(-1)?.abi }));
	check("3b. one syscall (getppid) costs under 50 us; through the proxy a round trip measured 190-255 us", us > 0 && us < 50, `${us.toFixed(2)} us per syscall (${n} calls, 3 runs: ${ms.map(([a, b]) => `${b - a} ms`).join(", ")})`);
}

// 4. The semantics are the kernel's: metadata through tar, and processes.
{
	const [t, s] = await guest(
		`${P}cd ${D} && chmod 750 tree/d0 && chmod 755 tree/d1/blob33.bin && ln -sf blob33.bin tree/d1/link && rm -rf /tmp/untar && mkdir /tmp/untar && tar czf /tmp/t.tgz tree && tar xzf /tmp/t.tgz -C /tmp/untar; ` +
		`for d in /tmp/untar ${D}; do (cd $d && find tree -type f | sort | xargs stat -c '%n %a %Y %s %U' && find tree -type d | sort | xargs stat -c '%n %a %Y %U' && find tree -type l | xargs readlink && find tree -type f | sort | xargs /usr/bin/sha256sum) | /usr/bin/sha256sum; done; rm tree/d1/link; chmod 755 tree/d0; chmod 644 tree/d1/blob33.bin`,
		`${T}/spawn`);
	const [x, y] = out(t).split("\n").slice(-2);
	check("4a. bsdtar (unmodified) create + extract keeps every file's mode, mtime, size, owner, contents and a symlink", !!x && x === y && /^[0-9a-f]{64}/.test(x), `extracted ${x?.slice(0, 16)} source ${y?.slice(0, 16)}`);
	const so = out(s);
	check("4b. posix_spawnp with file actions and a pipe, a missing program's errno, popen, system; fork is refused",
		so.includes("spawnp r=0 pid>0=1 out=aarch64 status=0") && so.includes("missing: 2") && so.includes("popen: popen-42 status=5") && so.includes("system: 3") && /fork: -1/.test(so), so.replace(/\n/g, " | "));
}

// 5. Same answers as the interpreted aarch64 tools, and how long each takes on the harness's clock.
{
	const rows = [
		["jq identity 1 MB", `jq . ${D}/payload-1mb.json | /usr/bin/sha256sum`, 10],
		["gawk + sed + gawk, 2 MB log", `cd ${D} && sed -f fix.sed access.log | gawk -f count.awk | /usr/bin/sha256sum`, 10],
		["GNU make: 13 compiles and a link", null, 10],
	];
	for (const [name, cmd, want] of rows) {
		const mk = (cc) => `rm -rf /tmp/b && mkdir /tmp/b && cd /tmp/b && make -s -f ${D}/Makefile.mf CC=${cc} && ./mf`;
		const [i] = await guest(cmd ?? mk("gcc"));
		const ws = []; let w;
		for (let k = 0; k < 3; k++) { [w] = await guest(P + (cmd ?? mk("tcc"))); ws.push(w.ms); }
		const speed = i.ms / median(ws);
		check(`5. ${name}: the same output as the interpreted tools, at least ${want}x faster`, out(i) === out(w) && out(i).length > 0 && speed >= want,
			`interpreted ${i.ms} ms, wasm ${ws.join("/")} ms (${speed.toFixed(0)}x); output ${out(w).slice(0, 16)}${cmd ? "" : " (interpreted: make + gcc; wasm: make + tcc)"}`);
	}
}
console.log(failed ? `${failed} check(s) FAILED` : "all checks passed");
process.exit(failed ? 1 : 0);
