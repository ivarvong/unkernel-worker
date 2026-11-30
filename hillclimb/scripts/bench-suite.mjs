// Guest CI-shaped suite vs native baselines. Local miniflare, labels as such.
import { join } from "node:path";
import { run, brief, writeJson, OUT, cmdOf, loadTokens, slowdown, fmtMs } from "./lib.mjs";
import { readFileSync } from "node:fs";

const VM = process.env.HC_VM ?? "hc1";
const MEM = Number(process.env.HC_MEM ?? 96);
const SWAP = Number(process.env.HC_SWAP ?? 0);
const REPEATS = Number(process.env.REPEATS ?? 3);
const native = JSON.parse(readFileSync(join(OUT, "native.json"), "utf8"));

const benches = [
	{ name: "hello_tcc", nativeKey: "hello_gcc", cmd: "cd /tmp && rm -f hello && tcc -O0 -o hello /data/hillclimb/hello.c && ./hello" },
	{ name: "hello_gcc", nativeKey: "hello_gcc", cmd: "cd /tmp && rm -f hello-gcc && gcc -O0 -o hello-gcc /data/hillclimb/hello.c && ./hello-gcc" },
	{ name: "multifile_tcc", nativeKey: "multifile_gcc", cmd: "cd /tmp && rm -f mf && tcc -O0 -o mf /data/hillclimb/multifile/main.c /data/hillclimb/multifile/mod*.c && ./mf" },
	{ name: "multifile_gcc", nativeKey: "multifile_gcc", cmd: "cd /tmp && rm -f mf-gcc && gcc -O0 -o mf-gcc /data/hillclimb/multifile/main.c /data/hillclimb/multifile/mod*.c && ./mf-gcc" },
	{ name: "targz", nativeKey: "targz", cmd: "cd /data/hillclimb && rm -rf /tmp/untar /tmp/tree.tar.gz && mkdir -p /tmp/untar && tar czf /tmp/tree.tar.gz tree && tar xzf /tmp/tree.tar.gz -C /tmp/untar && test -d /tmp/untar/tree && rm -rf /tmp/untar /tmp/tree.tar.gz" },
	{ name: "shell_awk_sed", nativeKey: "shell_awk_sed", cmd: "cd /data/hillclimb && awk -f count.awk access.log | wc -l >/tmp/hc-awk.out && sed -f fix.sed access.log | awk -f count.awk | wc -l >>/tmp/hc-awk.out && cat /tmp/hc-awk.out" },
	{ name: "shell_gawk_sed", nativeKey: "shell_awk_sed", cmd: "cd /data/hillclimb && gawk -f count.awk access.log | wc -l >/tmp/hc-gawk.out && sed -f fix.sed access.log | gawk -f count.awk | wc -l >>/tmp/hc-gawk.out && cat /tmp/hc-gawk.out" },
	{ name: "jq_ident_1kb", nativeKey: "jq_ident_1kb", cmd: "jq . /data/hillclimb/payload-1kb.json >/dev/null" },
	{ name: "jq_filter_1kb", nativeKey: "jq_filter_1kb", cmd: "jq '[.items[] | select(.ok == true)] | length' /data/hillclimb/payload-1kb.json" },
	{ name: "jq_ident_100kb", nativeKey: "jq_ident_100kb", cmd: "jq . /data/hillclimb/payload-100kb.json >/dev/null" },
	{ name: "jq_filter_100kb", nativeKey: "jq_filter_100kb", cmd: "jq '[.items[] | select(.ok == true)] | length' /data/hillclimb/payload-100kb.json" },
	{ name: "jq_ident_1mb", nativeKey: "jq_ident_1mb", cmd: "jq . /data/hillclimb/payload-1mb.json >/dev/null" },
	{ name: "jq_filter_1mb", nativeKey: "jq_filter_1mb", cmd: "jq '[.items[] | select(.ok == true)] | length' /data/hillclimb/payload-1mb.json" },
];

const only = (process.env.ONLY ?? "").split(",").filter(Boolean);
const list = only.length ? benches.filter((b) => only.includes(b.name)) : benches;

const report = {
	label: "local-miniflare",
	at: new Date().toISOString(),
	url: loadTokens().URL,
	vm: VM,
	memoryMiB: MEM,
	swap: SWAP,
	repeats: REPEATS,
	benches: {},
};

for (const b of list) {
	const runs = [];
	for (let i = 0; i < REPEATS; i++) {
		const j = await run(VM, [b.cmd], { memoryMiB: MEM, swap: SWAP, timeoutSec: 600, outMax: 8000 }, { timeoutMs: 650_000 });
		const c = cmdOf(j, 0);
		runs.push({
			ok: !!(j.done && c.state === "done" && c.code === 0),
			cmdMs: c.ms,
			bootMs: j.bootMs,
			elapsedMs: j.elapsedMs,
			wallMs: j._wallMs,
			insns: c.insns,
			mips: c.mips,
			code: c.code,
			state: c.state,
			out: String(c.out ?? "").slice(-400),
			error: j.error,
			disk: j.disk,
			isolate: j.isolate,
			evicted: j.evicted,
		});
		console.log(`${b.name}[${i}] ok=${runs.at(-1).ok} cmd=${c.ms}ms boot=${j.bootMs}ms elapsed=${j.elapsedMs}ms mips=${c.mips} code=${c.code}`);
		if (!runs.at(-1).ok) console.log(JSON.stringify(brief(j), null, 2));
	}
	const ok = runs.filter((r) => r.ok && Number.isFinite(r.cmdMs));
	const p50 = (xs) => {
		const a = [...xs].sort((x, y) => x - y);
		const m = Math.floor(a.length / 2);
		return a.length ? (a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2) : null;
	};
	const nat = native.benches[b.nativeKey];
	const guestP50 = p50(ok.map((r) => r.cmdMs));
	const nativeP50 = nat?.p50 ?? null;
	report.benches[b.name] = {
		cmd: b.cmd,
		nativeKey: b.nativeKey,
		guest: {
			ok: ok.length,
			repeats: REPEATS,
			cmdMs: ok.map((r) => r.cmdMs),
			bootMs: runs.map((r) => r.bootMs),
			elapsedMs: runs.map((r) => r.elapsedMs),
			p50CmdMs: guestP50,
			p50BootMs: p50(runs.map((r) => r.bootMs).filter(Number.isFinite)),
			p50ElapsedMs: p50(runs.map((r) => r.elapsedMs).filter(Number.isFinite)),
			mips: ok.map((r) => r.mips),
		},
		nativeP50Ms: nativeP50,
		slowdownVsNative: slowdown(guestP50, nativeP50),
		runs,
	};
	console.log(`== ${b.name} guest p50=${fmtMs(guestP50)} native p50=${fmtMs(nativeP50)} slowdown=${slowdown(guestP50, nativeP50) ?? "n/a"}x`);
}

writeJson(join(OUT, "suite.json"), report);
console.log(`wrote ${join(OUT, "suite.json")}`);
