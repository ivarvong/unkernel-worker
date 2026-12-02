// CI-shaped suite three ways: interpreted aarch64 tools, the same tools as host-compiled wasm (kwrun, WASM_EXEC=1),
// and native on this box. Local miniflare only. Needs hillclimb/scripts/setup-wasm.sh run once on the VM.
//   REPEATS=5 node hillclimb/scripts/bench-wasm.mjs            (ONLY=a,b limits the rows; MODES=interp,wasm the arms)
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { run, writeJson, OUT, WORKLOADS, median, fmtMs, loadTokens } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc1";
const REPEATS = Number(process.env.REPEATS ?? 5);
const D = "/data/hillclimb";
// One command per boot registers binfmt_misc (root, lost at every /run boot); the timed command only sets PATH.
const ARM = "sudo sh /data/wasm/install.sh >/dev/null";
const W = `export PATH=${process.env.WASM_BIN ?? "/data/wasm/bin"}:$PATH; `;
const TCC = process.env.TCC_NATIVE ?? "tcc";

// guest: the command for the interpreted arm; wasm: for the wasm arm (default: the same text with PATH set);
// native: argv for bash -c on this box, run in hillclimb/workloads. id: both guest arms must print the same.
const rows = [
	{ name: "hello_cc", guest: `cd /tmp && rm -f h && gcc -O0 -o h ${D}/hello.c && ./h`, wasm: `cd /tmp && rm -f h && tcc -O0 -o h ${D}/hello.c && ./h`,
		native: `gcc -O0 -o /tmp/hc-h hello.c && /tmp/hc-h`, native2: [`${TCC} -O0 -o /tmp/hc-h hello.c && /tmp/hc-h`, "tcc"], note: "interp gcc 15.2; wasm tcc 0.9.27 (tool swap)" },
	{ name: "multifile_cc", guest: `cd /tmp && rm -f mf && gcc -O0 -o mf ${D}/multifile/main.c ${D}/multifile/mod*.c && ./mf`, wasm: `cd /tmp && rm -f mf && tcc -O0 -o mf ${D}/multifile/main.c ${D}/multifile/mod*.c && ./mf`,
		native: `gcc -O0 -o /tmp/hc-mf multifile/main.c multifile/mod*.c && /tmp/hc-mf`, native2: [`${TCC} -O0 -o /tmp/hc-mf multifile/main.c multifile/mod*.c && /tmp/hc-mf`, "tcc"], note: "interp gcc 15.2; wasm tcc 0.9.27 (tool swap)" },
	{ name: "make_cc", guest: `rm -rf /tmp/b && mkdir /tmp/b && cd /tmp/b && make -s -f ${D}/Makefile.mf CC=gcc && ./mf`, wasm: `rm -rf /tmp/b && mkdir /tmp/b && cd /tmp/b && make -s -f ${D}/Makefile.mf CC=tcc && ./mf`,
		native: `W=$PWD; rm -rf /tmp/hc-b && mkdir /tmp/hc-b && cd /tmp/hc-b && make -s -f $W/Makefile.mf S=$W/multifile CC=gcc && ./mf`, native2: [`W=$PWD; rm -rf /tmp/hc-b && mkdir /tmp/hc-b && cd /tmp/hc-b && make -s -f $W/Makefile.mf S=$W/multifile CC=${TCC} && ./mf`, "make + tcc"],
		note: "GNU make, one compiler process per file and a link (14 execs): interp make + gcc; wasm make 4.4.1 + tcc (needs posix_spawn: the Linux-ABI tools only)" },
	{ name: "targz", guest: `cd ${D} && rm -rf /tmp/untar /tmp/tree.tar.gz && mkdir -p /tmp/untar && tar czf /tmp/tree.tar.gz tree && tar xzf /tmp/tree.tar.gz -C /tmp/untar && (cd /tmp/untar && find tree -type f | sort | xargs /usr/bin/sha256sum | /usr/bin/sha256sum) && rm -rf /tmp/untar /tmp/tree.tar.gz`,
		native: `rm -rf /tmp/hc-untar /tmp/hc-tree.tar.gz && mkdir -p /tmp/hc-untar && tar czf /tmp/hc-tree.tar.gz tree && tar xzf /tmp/hc-tree.tar.gz -C /tmp/hc-untar && (cd /tmp/hc-untar && find tree -type f | sort | xargs sha256sum | sha256sum) && rm -rf /tmp/hc-untar /tmp/hc-tree.tar.gz`, note: "interp busybox tar; wasm bsdtar 3.8.1; native GNU tar. The find|sha256sum check runs interpreted in both guest arms" },
	{ name: "targz_only", guest: `cd ${D} && rm -rf /tmp/untar /tmp/tree.tar.gz && mkdir -p /tmp/untar && tar czf /tmp/tree.tar.gz tree && tar xzf /tmp/tree.tar.gz -C /tmp/untar && test -d /tmp/untar/tree && rm -rf /tmp/untar /tmp/tree.tar.gz`,
		native: `rm -rf /tmp/hc-untar /tmp/hc-tree.tar.gz && mkdir -p /tmp/hc-untar && tar czf /tmp/hc-tree.tar.gz tree && tar xzf /tmp/hc-tree.tar.gz -C /tmp/hc-untar && test -d /tmp/hc-untar/tree && rm -rf /tmp/hc-untar /tmp/hc-tree.tar.gz`, note: "the suite's original command (no content check)" },
	{ name: "targz_warm", pre: `cat ${D}/tree/*/* >/dev/null`, guest: `cd ${D} && rm -rf /tmp/untar /tmp/tree.tar.gz && mkdir -p /tmp/untar && tar czf /tmp/tree.tar.gz tree && tar xzf /tmp/tree.tar.gz -C /tmp/untar && test -d /tmp/untar/tree && rm -rf /tmp/untar /tmp/tree.tar.gz`,
		native: `rm -rf /tmp/hc-untar /tmp/hc-tree.tar.gz && mkdir -p /tmp/hc-untar && tar czf /tmp/hc-tree.tar.gz tree && tar xzf /tmp/hc-tree.tar.gz -C /tmp/hc-untar && test -d /tmp/hc-untar/tree && rm -rf /tmp/hc-untar /tmp/hc-tree.tar.gz`, note: "targz_only with the tree read once before the timed command: every /run boots with an empty page cache, native has a warm one" },
	{ name: "gawk_sed", guest: `cd ${D} && gawk -f count.awk access.log | wc -l >/tmp/o && sed -f fix.sed access.log | gawk -f count.awk | wc -l >>/tmp/o && cat /tmp/o`,
		native: `gawk -f count.awk access.log | wc -l >/tmp/hc-o && sed -f fix.sed access.log | gawk -f count.awk | wc -l >>/tmp/hc-o && cat /tmp/hc-o`, note: "gawk + GNU sed on all three" },
	...["1kb", "100kb", "1mb"].flatMap((sz) => [
		{ name: `jq_ident_${sz}`, guest: `jq . ${D}/payload-${sz}.json | /usr/bin/sha256sum`, native: `jq . payload-${sz}.json | sha256sum`, note: "sha256sum of the output is part of the command (interpreted in both guest arms)" },
		{ name: `jq_ident_${sz}_null`, guest: `jq . ${D}/payload-${sz}.json >/dev/null`, native: `jq . payload-${sz}.json >/dev/null`, id: false },
		{ name: `jq_filter_${sz}`, guest: `jq '[.items[] | select(.ok == true)] | length' ${D}/payload-${sz}.json`, native: `jq '[.items[] | select(.ok == true)] | length' payload-${sz}.json` },
	]),
];

const only = (process.env.ONLY ?? "").split(",").filter(Boolean);
const modes = (process.env.MODES ?? "interp,wasm,native").split(",");
const list = only.length ? rows.filter((r) => only.includes(r.name)) : rows;

function nativeMs(cmd) {
	const xs = [];
	let out = "";
	for (let i = 0; i < Math.max(REPEATS, 5) + 1; i++) {
		const t0 = process.hrtime.bigint();
		out = execFileSync("bash", ["-c", cmd], { cwd: WORKLOADS, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		if (i) xs.push(Number(process.hrtime.bigint() - t0) / 1e6); // the first run warms the page cache
	}
	return { ms: xs.map((x) => +x.toFixed(2)), p50: +median(xs).toFixed(2), out: out.trim().slice(-200) };
}

async function guestMs(cmd, wasm, pre) {
	const runs = [];
	for (let i = 0; i < REPEATS + (wasm ? 1 : 0); i++) {
		const cmds = [...(wasm ? [ARM] : []), ...(pre ? [pre] : []), (wasm ? W : "") + cmd], at = cmds.length - 1;
		const j = await run(VM, cmds, { memoryMiB: 96, timeoutSec: 600, outMax: 8000 }, { timeoutMs: 650_000 });
		const c = (j.results ?? [])[at] ?? {};
		const wx = (c.wasmExec?.runs ?? []).map((r) => ({ native: r.native === true, prog: String(r.argv0).split("/").pop(), totalMs: r.ms?.total, sysMs: r.ms?.sys, computeMs: r.ms?.compute, calls: r.calls, hostMs: r.hostMs, memBytes: r.memBytes, code: r.code, trap: r.trap }));
		runs.push({ ok: !!(j.done && c.state === "done" && c.code === 0), ms: c.ms, bootMs: j.bootMs, out: String(c.out ?? "").trim().slice(-200), wx, loads: c.wasmExec?.loads });
		if (!runs.at(-1).ok) console.log(`  FAILED ${JSON.stringify(c).slice(0, 600)} ${j.error ?? ""}`);
	}
	// The first wasm run of a module after a Worker start compiles it (Loader isolate); it is reported apart.
	const timed = wasm ? runs.slice(1) : runs, ok = timed.filter((r) => r.ok);
	return { ms: ok.map((r) => r.ms), p50: ok.length ? median(ok.map((r) => r.ms)) : null, first: wasm ? runs[0].ms : undefined, out: runs.at(-1).out, ok: ok.length, of: timed.length,
		wx: wasm ? runs.at(-1).wx : undefined, wxSum: wasm ? { computeMs: median(ok.map((r) => r.wx.reduce((a, x) => a + (x.computeMs ?? 0), 0))), sysMs: median(ok.map((r) => r.wx.reduce((a, x) => a + (x.sysMs ?? 0), 0))), calls: median(ok.map((r) => r.wx.reduce((a, x) => a + (x.calls ?? 0), 0))) } : undefined };
}

const report = { label: "local-miniflare", at: new Date().toISOString(), url: loadTokens().URL, vm: VM, repeats: REPEATS, rows: {} };
for (const r of list) {
	const e = { note: r.note, guestCmd: r.guest, wasmCmd: r.wasm ?? r.guest, nativeCmd: r.native };
	if (modes.includes("native")) { e.native = nativeMs(r.native); if (r.native2) { try { e.native2 = { tool: r.native2[1], ...nativeMs(r.native2[0]) }; } catch (x) { e.native2 = { tool: r.native2[1], error: String(x).slice(0, 200) }; } } }
	if (modes.includes("interp")) e.interp = await guestMs(r.guest, false, r.pre);
	if (modes.includes("wasm")) e.wasm = await guestMs(r.wasm ?? r.guest, true, r.pre);
	if (e.interp && e.wasm && r.id !== false) e.identical = e.interp.out === e.wasm.out;
	if (e.native && e.wasm && r.id !== false) e.identicalNative = e.native.out === e.wasm.out;
	const x = (a, b) => (a?.p50 && b?.p50 ? +(a.p50 / b.p50).toFixed(1) : null);
	e.interpVsNative = x(e.interp, e.native); e.wasmVsNative = x(e.wasm, e.native); e.speedup = x(e.interp, e.wasm);
	report.rows[r.name] = e;
	console.log(`== ${r.name}: interp ${fmtMs(e.interp?.p50)} (${e.interpVsNative}x)  wasm ${fmtMs(e.wasm?.p50)} (${e.wasmVsNative}x; first ${fmtMs(e.wasm?.first)}; compute ${e.wasm?.wxSum?.computeMs} sys ${e.wasm?.wxSum?.sysMs} calls ${e.wasm?.wxSum?.calls})  native ${fmtMs(e.native?.p50)}${e.native2?.p50 ? ` (${e.native2.tool} ${fmtMs(e.native2.p50)})` : ""}  speedup ${e.speedup}x  same-as-interp=${e.identical} same-as-native=${e.identicalNative}`);
}
writeJson(join(OUT, process.env.OUT_NAME ?? "wasm-suite.json"), report);
