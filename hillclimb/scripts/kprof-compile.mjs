// Profile the compile workload with kprof (user-instruction samples, not wall time).
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { run, brief, writeJson, getKprof, OUT, cmdOf } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc1";
const KEY = process.env.KPROF_KEY ?? "hc-compile";
const cmd = process.env.KPROF_CMD ?? "cd /tmp && rm -f mf-gcc && gcc -O0 -o mf-gcc /data/hillclimb/multifile/main.c /data/hillclimb/multifile/mod*.c && ./mf-gcc";

const j = await run(
	VM,
	[cmd],
	{ memoryMiB: 96, swap: 0, timeoutSec: 600, outMax: 8000, telemetry: { period: 100000, key: KEY } },
	{ timeoutMs: 650_000 },
);
writeJson(join(OUT, "kprof-compile-run.json"), brief(j));
console.log("run", JSON.stringify(brief(j), null, 2));
if (!j.done) process.exit(1);

const dir = join(OUT, "kprof");
mkdirSync(dir, { recursive: true });
for (const ext of ["folded", "svg", "kwtel.gz", "syms.json"]) {
	try {
		const buf = await getKprof(`${KEY}.${ext}`);
		writeFileSync(join(dir, `${KEY}.${ext}`), buf);
		console.log(`saved ${ext} ${buf.length} B`);
	} catch (e) {
		console.warn(`missing ${ext}: ${e.message}`);
	}
}

function parseFolded(text) {
	const lines = text.trim().split(/\n/).filter(Boolean);
	const rows = lines.map((l) => {
		const sp = l.lastIndexOf(" ");
		const stack = l.slice(0, sp);
		const n = Number(l.slice(sp + 1));
		return { stack, n, frames: stack.split(";") };
	}).filter((r) => r.n > 0);
	const total = rows.reduce((a, r) => a + r.n, 0);
	const leaf = new Map();
	const any = new Map();
	for (const r of rows) {
		const top = r.frames.at(-1) ?? "(unknown)";
		leaf.set(top, (leaf.get(top) ?? 0) + r.n);
		const seen = new Set();
		for (const f of r.frames) {
			if (seen.has(f)) continue;
			seen.add(f);
			any.set(f, (any.get(f) ?? 0) + r.n);
		}
	}
	const rank = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([name, n]) => ({ name, samples: n, pct: +((n / total) * 100).toFixed(2) }));
	return { total, stacks: rows.length, leaf: rank(leaf), inclusive: rank(any) };
}

let folded;
try { folded = writeFileSync && (await import("node:fs")).readFileSync(join(dir, `${KEY}.folded`), "utf8"); } catch { folded = ""; }
if (folded) {
	const summary = parseFolded(folded);
	writeJson(join(OUT, "kprof-compile.json"), { key: KEY, cmd, run: { cmdMs: cmdOf(j, 0).ms, bootMs: j.bootMs, elapsedMs: j.elapsedMs, insns: cmdOf(j, 0).insns, mips: cmdOf(j, 0).mips, disk: j.disk, telemetry: j.telemetry }, summary });
	console.log(`samples=${summary.total} stacks=${summary.stacks}`);
	console.log("top leaf:");
	for (const r of summary.leaf.slice(0, 15)) console.log(`  ${r.pct.toFixed(1)}%  ${r.name}`);
	console.log("top inclusive:");
	for (const r of summary.inclusive.slice(0, 15)) console.log(`  ${r.pct.toFixed(1)}%  ${r.name}`);
}
