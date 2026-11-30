// Fan out N identical jobs to N Durable Objects in parallel.
// Local miniflare runs every object in one isolate (unlike production, where
// each DO can be its own isolate). We measure both a high local budget
// (ISOLATE_BUDGET_MIB already set on the server) and record evictions/shrinks.
import { join } from "node:path";
import { run, writeJson, OUT, cmdOf, loadTokens, fmtMs } from "./lib.mjs";

const N = Number(process.env.FANOUT_N ?? 2);
const MEM = Number(process.env.HC_MEM ?? 96);
const SWAP = Number(process.env.HC_SWAP ?? 0);
const PREFIX = process.env.FANOUT_PREFIX ?? "hcfan";
const NAME = process.env.EXP_NAME ?? `fanout-n${N}-m${MEM}`;
// Self-contained: no uploaded tree required. ~1 MiB gzip + a little awk.
const cmd = process.env.EXP_CMD ?? `dd if=/dev/zero bs=1024 count=1024 2>/dev/null | gzip -1 > /tmp/z.gz && wc -c /tmp/z.gz && i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done; echo done-$i`;

console.log(`fanout N=${N} mem=${MEM} prefix=${PREFIX} (local miniflare, one isolate)`);
const t0 = Date.now();
const promises = [];
for (let i = 0; i < N; i++) {
	const vm = `${PREFIX}${i}`;
	promises.push(
		run(vm, [cmd], { memoryMiB: MEM, swap: SWAP, timeoutSec: 300, outMax: 4000 }, { timeoutMs: 360_000 })
			.then((j) => {
				const c = cmdOf(j, 0);
				return {
					vm, ok: !!(j.done && c.state === "done" && c.code === 0),
					cmdMs: c.ms, bootMs: j.bootMs, elapsedMs: j.elapsedMs, wallMs: j._wallMs,
					code: c.code, state: c.state, error: j.error, isolate: j.isolate,
					evicted: j.evicted, memoryMiB: j.memoryMiB, memoryAsked: j.memoryAsked,
					busy: j.isolateBusy, out: String(c.out ?? "").slice(-200),
				};
			})
			.catch((e) => ({ vm, ok: false, error: String(e.message ?? e).slice(0, 400) })),
	);
}
const runs = await Promise.all(promises);
const wallMs = Date.now() - t0;
const ok = runs.filter((r) => r.ok);
const sumCmd = ok.reduce((a, r) => a + (r.cmdMs ?? 0), 0);
const out = {
	label: "local-miniflare",
	name: NAME,
	at: new Date().toISOString(),
	url: loadTokens().URL,
	n: N, memoryMiB: MEM, swap: SWAP, cmd,
	wallMs,
	ok: ok.length,
	aggregateJobsPerSec: ok.length ? +(ok.length / (wallMs / 1000)).toFixed(3) : 0,
	// If jobs were perfectly parallel, wall ≈ max(elapsed). If fully serial, wall ≈ sum(elapsed).
	sumElapsedMs: ok.reduce((a, r) => a + (r.elapsedMs ?? 0), 0),
	maxElapsedMs: ok.length ? Math.max(...ok.map((r) => r.elapsedMs ?? 0)) : null,
	sumCmdMs: sumCmd,
	maxCmdMs: ok.length ? Math.max(...ok.map((r) => r.cmdMs ?? 0)) : null,
	parallelism: (ok.length && wallMs) ? +((ok.reduce((a, r) => a + (r.elapsedMs ?? 0), 0) / wallMs)).toFixed(2) : null,
	note: "local miniflare: all Durable Objects share one isolate and one core of this box. Production places DOs in separate isolates (still one guest core each) so aggregate throughput can scale with the number of isolates, up to account limits. A 110 MiB isolate budget admits only one 96 MiB guest at a time; extra VMs shrink to 64 or wait (IsolateBusy).",
	runs,
};
writeJson(join(OUT, "experiments", `${NAME}.json`), out);
console.log(JSON.stringify({ ...out, runs: undefined }, null, 2));
for (const r of runs) console.log(`  ${r.vm} ok=${r.ok} cmd=${r.cmdMs} elapsed=${r.elapsedMs} mem=${r.memoryMiB} asked=${r.memoryAsked} evicted=${JSON.stringify(r.evicted) ?? ""} err=${r.error ?? ""}`);
console.log(`== ${NAME} wall=${fmtMs(wallMs)} ok=${ok.length}/${N} jobs/s=${out.aggregateJobsPerSec} parallelism≈${out.parallelism}`);
