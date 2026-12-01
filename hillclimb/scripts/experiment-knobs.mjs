// One-at-a-time disk/memory/userland experiments. Each comparison uses the same
// guest command. Knob changes that need a server restart are done by the caller
// (restart-dev.sh) — this script only runs benches and records before/after
// when the server already has the desired .dev.vars.
import { join } from "node:path";
import { run, brief, writeJson, OUT, cmdOf, fmtMs, slowdown, loadTokens } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc1";
const NAME = process.env.EXP_NAME ?? "run";
const MEM = Number(process.env.HC_MEM ?? 96);
const SWAP = Number(process.env.HC_SWAP ?? 0);
const REPEATS = Number(process.env.REPEATS ?? 2);
const cmd = process.env.EXP_CMD ?? "cd /data/hillclimb && rm -rf /tmp/untar /tmp/tree.tar.gz && mkdir -p /tmp/untar && tar czf /tmp/tree.tar.gz tree && tar xzf /tmp/tree.tar.gz -C /tmp/untar && test -d /tmp/untar/tree";

const runs = [];
for (let i = 0; i < REPEATS; i++) {
	const j = await run(VM, [cmd], { memoryMiB: MEM, swap: SWAP, timeoutSec: 600, outMax: 8000 }, { timeoutMs: 650_000 });
	const c = cmdOf(j, 0);
	const row = {
		ok: !!(j.done && c.state === "done" && c.code === 0),
		cmdMs: c.ms, bootMs: j.bootMs, elapsedMs: j.elapsedMs, wallMs: j._wallMs,
		insns: c.insns, mips: c.mips, code: c.code, state: c.state,
		out: String(c.out ?? "").slice(-300), error: j.error, disk: j.disk,
		isolate: j.isolate, evicted: j.evicted, memoryMiB: j.memoryMiB, memoryAsked: j.memoryAsked, swap: j.swap,
	};
	runs.push(row);
	console.log(`${NAME}[${i}] ok=${row.ok} cmd=${c.ms}ms boot=${j.bootMs}ms elapsed=${j.elapsedMs} mips=${c.mips} dirtyMax=${j.disk?.dirtyMax} saveChunk=${j.disk?.saveChunk} cowRa=${JSON.stringify(j.disk?.cowRa)} forcedFlushes=${j.disk?.forcedFlushes} aheadHits=${j.disk?.aheadHits} storeReads=${j.disk?.storeReads} syncMs=${j.disk?.store?.syncMs}`);
	if (!row.ok) console.log(JSON.stringify(brief(j), null, 2));
}
const ok = runs.filter((r) => r.ok);
const p50 = (xs) => {
	const a = [...xs].sort((x, y) => x - y);
	if (!a.length) return null;
	const m = Math.floor(a.length / 2);
	return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const out = {
	label: "local-miniflare",
	name: NAME,
	at: new Date().toISOString(),
	url: loadTokens().URL,
	vm: VM, memoryMiB: MEM, swap: SWAP, cmd, repeats: REPEATS,
	p50CmdMs: p50(ok.map((r) => r.cmdMs)),
	p50BootMs: p50(ok.map((r) => r.bootMs)),
	p50ElapsedMs: p50(ok.map((r) => r.elapsedMs)),
	runs,
};
const path = join(OUT, "experiments", `${NAME}.json`);
writeJson(path, out);
console.log(`== ${NAME} p50 cmd=${fmtMs(out.p50CmdMs)} boot=${fmtMs(out.p50BootMs)} elapsed=${fmtMs(out.p50ElapsedMs)} wrote ${path}`);
