// Guest instruction-mix micros vs native. Local miniflare.
// Each /run cold-boots, so the binary lives on /data, and all timed
// repeats run in one guest session (clock_gettime, not boot).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { run, brief, writeJson, OUT, WORKLOADS, cmdOf, loadTokens, median } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc1";
const MEM = Number(process.env.HC_MEM ?? 96);
const REPEATS = Number(process.env.REPEATS ?? 5);
const names = ["int", "memcpy", "copy_words", "chase", "fp", "syscall"];
const src = readFileSync(join(WORKLOADS, "micro/micro.c"));
const b64 = src.toString("base64");
const native = JSON.parse(readFileSync(join(OUT, "micro-native.json"), "utf8"));
const flags = "gcc -O2 -fno-tree-vectorize -fno-unroll-loops";

function parseLines(out) {
	const rows = [];
	for (const line of String(out ?? "").split(/\n/)) {
		const m = /^(\S+) checksum=(\d+) wall_ns=(\d+)\s*$/.exec(line.trim());
		if (m) rows.push({ name: m[1], checksum: m[2], wallNs: Number(m[3]), wallMs: +(Number(m[3]) / 1e6).toFixed(3) });
	}
	return rows;
}

const inner = names.map((n) => `for i in $(seq ${REPEATS}); do /data/hillclimb/micro/micro ${n}; done`).join("; ");
const cmd = [
	`mkdir -p /data/hillclimb/micro`,
	`echo ${b64} | base64 -d > /data/hillclimb/micro/micro.c`,
	`${flags} -o /data/hillclimb/micro/micro /data/hillclimb/micro/micro.c`,
	`ls -l /data/hillclimb/micro/micro`,
	`sha256sum /data/hillclimb/micro/micro /data/hillclimb/micro/micro.c`,
	`echo '---BENCH---'`,
	inner,
].join(" && ");

console.log("compile+run all micros on", VM, "repeats", REPEATS);
const j = await run(VM, [cmd], { memoryMiB: MEM, timeoutSec: 600, outMax: 20000 }, { timeoutMs: 650_000 });
const c = cmdOf(j, 0);
const out = String(c.out ?? "");
const split = out.split("---BENCH---");
const setupOut = split[0] ?? "";
const benchOut = split.slice(1).join("---BENCH---");
const rows = parseLines(benchOut);
console.log("run ok", !!(j.done && c.code === 0), "cmdMs", c.ms, "bootMs", j.bootMs, "elapsed", j.elapsedMs, "rows", rows.length);
console.log(setupOut.slice(-500));
console.log(benchOut);

if (!(j.done && c.state === "done" && c.code === 0)) {
	console.log(JSON.stringify(brief(j), null, 2));
	process.exit(1);
}

const report = {
	label: "local-miniflare",
	at: new Date().toISOString(),
	url: loadTokens().URL,
	vm: VM,
	memoryMiB: MEM,
	repeats: REPEATS,
	flags,
	compileAndAllMs: c.ms,
	bootMs: j.bootMs,
	elapsedMs: j.elapsedMs,
	wallMs: j._wallMs,
	benches: {},
};

for (const name of names) {
	const runs = rows.filter((r) => r.name === name);
	const cks = [...new Set(runs.map((r) => r.checksum))];
	const nat = native.benches[name];
	const guestP50 = runs.length ? +median(runs.map((r) => r.wallMs)).toFixed(3) : null;
	const nativeP50 = nat?.p50Ms ?? null;
	const matchNative = cks.length === 1 && !!nat?.checksums?.includes(cks[0]);
	report.benches[name] = {
		guest: { ok: runs.length, repeats: REPEATS, p50Ms: guestP50, checksums: cks, matchNative, runs },
		native: { p50Ms: nativeP50, checksums: nat?.checksums },
		slowdown: guestP50 && nativeP50 ? +(guestP50 / nativeP50).toFixed(2) : null,
	};
	console.log(`== ${name} guest p50=${guestP50}ms native p50=${nativeP50}ms slowdown=${report.benches[name].slowdown}x match=${matchNative} n=${runs.length}`);
}

writeJson(join(OUT, "micro-guest.json"), report);
console.log("wrote", join(OUT, "micro-guest.json"));
