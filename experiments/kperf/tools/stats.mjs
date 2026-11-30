// stats.mjs <reply.json> [i,j,...]: per-command kwemu and host counters, derived rates.
import { readFileSync } from "node:fs";
const r = JSON.parse(readFileSync(process.argv[2], "utf8"));
const pick = process.argv[3] ? process.argv[3].split(",").map(Number) : null;
r.results.forEach((e, i) => {
	if (pick && !pick.includes(i)) return;
	const w = e.kwemu, p = e.kperf; if (!w) return;
	const M = w.icount / 1e6;
	const stat = /STAT cpu (\d+) \d+ (\d+) (\d+) (\d+).* \/ cpu (\d+) \d+ (\d+) (\d+) (\d+)/.exec(e.out || "");
	const st = stat ? { user: stat[5] - stat[1], sys: stat[6] - stat[2], idle: stat[7] - stat[3], iowait: stat[8] - stat[4] } : null;
	const susp = p ? Object.values(p.idle).reduce((a, b) => a + b, 0) + p.yields + p.switches : 0;
	console.log(JSON.stringify({ i, cmd: e.cmd.replace(/^.*?\( /, "").slice(0, 50), ms: e.ms, Minsn: +M.toFixed(1),
		decoded: w.decoded, decPerM: +(w.decoded / M).toFixed(0), insPerDecode: +(w.icount / w.decoded).toFixed(0), decInsnsPct: +(100 * w.ar_dec_slots / w.icount).toFixed(2),
		decWhy: { gone: w.ar_dec_gone, evict: w.ar_dec_evict, empty: w.ar_dec_empty, host: w.ar_dec_host, changed: w.ar_dec_changed }, nurseryResets: w.ar_nursery_resets,
		revalidated: w.revalidated, lookupsSlowPerM: +(w.lookups_slow / M).toFixed(0), blocks: w.blocks, insPerBlock: +(w.block_insns / w.blocks).toFixed(1),
		walksPerM: { r: +(w.walks_r / M).toFixed(1), w: +(w.walks_w / M).toFixed(1), x: +(w.walks_x / M).toFixed(1) }, genericPct: +(100 * w.generic_ops / w.icount).toFixed(2), singleSteps: w.single_steps,
		proc: st, host: p && { suspends: susp, idle: p.idle, idleMs: p.idleMs, yields: p.yields, switches: p.switches, blk: p.blk, blkAsyncMs: p.blkAsyncMs, pollReady: p.pollReady,
			clock: p.imports.clock_time_get, topImports: Object.entries(p.imports).sort((a, b) => b[1] - a[1]).slice(0, 8) } }));
});
