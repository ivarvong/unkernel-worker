#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// tools/ci-trace/trace.mjs: one CI run as a trace, and its charts.
//
//   node tools/ci-trace/trace.mjs export <ci-summary.json> [--golden <goldens.json>] [--name <golden>] [--trigger-ms <ms>] [--end-ms <ms>] > run.otlp.json
//   node tools/ci-trace/trace.mjs render <run.otlp.json> <outdir>       # gantt.png, phases.png, top15.md, stats.json
//
// <ci-summary.json> is `GET /ci/<ciRunId>` (ci.ts summary(): jobs with their attempt history, shards, shardLog).
// <goldens.json> is `GET /ci/goldens` (the golden build log, one entry per build step). The export is OTLP/JSON
// (one trace = the run; spans = golden steps, shard prepares, job attempts and their phases, job-API hops).
// render needs mpljs (a pure-TypeScript matplotlib port): set MPLJS to its checkout (the directory holding
// src/index.ts). Nothing is added to this repo's dependencies.
//
// Clocks: t0/t1 of attempts and prepares are the CI object's Date.now() taken right after awaited RPCs; boot and
// command ms are the VM object's; job-API hop `at`/wallMs are the VM object's; guestT0/guestT1 are the guest's
// `date +%s%N` around the command. Durable Object clocks only advance at I/O, so each is exact at those points.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";

const hex = (s, n) => createHash("sha256").update(s).digest("hex").slice(0, n);
const ns = (ms) => String(BigInt(Math.round(ms)) * 1000000n);
const attr = (o) => Object.entries(o).filter(([, v]) => v !== null && v !== undefined).map(([key, v]) => ({
	key, value: typeof v === "number" ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { boolValue: v } : { stringValue: String(v) },
}));

/** Job category, for the stacked bars. */
export function category(name) {
	if (name.startsWith("check:")) return name === "check:typecheck" ? "typecheck" : "lint/strict";
	if (name.startsWith("compare[")) return "pixel cases";
	if (name.startsWith("test:")) return "test files";
	return "other";
}

/** Phases of one attempt, as [phase, t0, t1] on the CI object's clock (hop phases shifted onto it at the hop's `at`). */
function attemptPhases(h) {
	const t0 = h.t0, t1 = h.t1;
	if (typeof t0 !== "number" || typeof t1 !== "number") return [];
	const final = h.state === "pass" || h.state === "fail";
	if (!final) return [["retry", t0, t1]];
	if (h.mode === "job") {
		const out = [];
		let cur = t0;
		const hops = (h.hopLog ?? []).filter((x) => typeof x.at === "number").sort((a, b) => a.n - b.n);
		for (const x of hops) {
			const at = Math.max(cur, Math.min(x.at, t1));
			if (at > cur) out.push(["dispatch", cur, at]);
			const wall = x.wallMs ?? 0, boot = Math.min(wall, x.bootMs ?? x.restoreMs ?? 0);
			const died = /^died|recycled|error/.test(String(x.end ?? ""));
			if (died) { out.push(["retry", at, Math.min(t1, at + wall)]); cur = Math.min(t1, at + wall); continue; }
			out.push([x.bootMs !== undefined ? "boot" : "restore", at, Math.min(t1, at + boot)]);
			// The hop's guest idle wall (job.ts idleWallMs: the guest waiting, mostly on disk reads) as "io-wait", after its
			// compute ("run"); within the hop the two interleave, only the sums are exact.
			const idle = Math.max(0, Math.min(wall - boot, x.idleWallMs ?? 0)), r0 = Math.min(t1, at + boot), r1 = Math.min(t1, at + wall - idle);
			out.push(["run", r0, r1]);
			if (idle) out.push(["io-wait", r1, Math.min(t1, at + wall)]);
			cur = Math.min(t1, at + wall);
			if (x.end === "checkpoint" && x.snapMs) { out.push(["checkpoint", cur, Math.min(t1, cur + x.snapMs)]); cur = Math.min(t1, cur + x.snapMs); }
		}
		if (t1 > cur) out.push(["dispatch", cur, t1]);
		return out.filter(([, a, b]) => b > a);
	}
	// /run/: [dispatch: RPC + isolate recycles][boot][command][vm-other: swap on, sync, teardown][dispatch: reply]
	const el = typeof h.elapsedMs === "number" ? h.elapsedMs : t1 - t0;
	const pre = Math.max(0, (t1 - t0) - el);
	const boot = Math.max(0, h.bootMs ?? 0), cmd = Math.max(0, h.cmdMs ?? (el - boot));
	const a = t0 + pre, b = a + boot, c = Math.min(t1, b + cmd);
	return [[h.recycles ? "retry" : "dispatch", t0, a], ["boot", a, b], ["run", b, c], ["vm-other", c, t1]].filter(([, x, y]) => y > x);
}

function exportRun(summary, goldens, goldenName, triggerMs, endMs) {
	const traceId = hex(String(summary.id), 32);
	const spans = [];
	const created = Date.parse(summary.created), started = Date.parse(summary.startedAt), finished = endMs ?? Date.parse(summary.finishedAt ?? new Date().toISOString());
	const rootId = hex(`${summary.id}/root`, 16);
	let runStart = triggerMs ?? started;
	const g = (goldens ?? []).find((x) => x.name === (goldenName ?? summary.spec?.golden));
	const glog = g ? (typeof g.log === "string" ? JSON.parse(g.log) : g.log ?? []) : [];
	for (const [i, e] of glog.entries()) {
		const t0 = typeof e.t0 === "number" ? e.t0 : Date.parse(e.at) - (e.ms ?? 0);
		// A golden built for an earlier run (reused here) is not part of this run.
		if (triggerMs !== undefined && t0 < triggerMs) continue;
		runStart = Math.min(runStart, t0);
		spans.push({ traceId, spanId: hex(`${summary.id}/g/${i}`, 16), parentSpanId: rootId, name: `golden ${e.step}`, kind: 1, startTimeUnixNano: ns(t0), endTimeUnixNano: ns(t0 + (e.ms ?? 0)),
			attributes: attr({ "ci.lane": "golden", "ci.phase": "golden", "ci.step": e.step, "ci.ok": e.ok, "ci.tries": e.tries, "ci.boot_ms": e.bootMs, "ci.cmd_ms": e.cmdMs, "ci.rows_written": e.rows, "ci.image_source": e.imageSource, "ci.packed_bytes": e.packed }) });
	}
	for (const [i, s] of (summary.shardLog ?? []).entries()) {
		spans.push({ traceId, spanId: hex(`${summary.id}/s/${i}`, 16), parentSpanId: rootId, name: `prepare ${s.kind}`, kind: 1, startTimeUnixNano: ns(s.t0), endTimeUnixNano: ns(Math.max(s.t1, s.t0)),
			attributes: attr({ "ci.lane": `shard ${s.shard}`, "ci.shard": s.shard, "ci.phase": s.kind === "prepare-failed" ? "retry" : "prepare", "ci.kind": s.kind, "ci.rows_written": s.rows, "ci.note": s.note }) });
	}
	for (const j of summary.jobs) {
		for (const [n, h] of (j.history ?? []).entries()) {
			if (typeof h.t0 !== "number") continue;
			const id = hex(`${summary.id}/j/${j.idx}/${n}`, 16);
			spans.push({ traceId, spanId: id, parentSpanId: rootId, name: j.name, kind: 1, startTimeUnixNano: ns(h.t0), endTimeUnixNano: ns(h.t1),
				attributes: attr({ "ci.lane": `shard ${h.shard}`, "ci.shard": h.shard, "ci.job": j.name, "ci.category": category(j.name), "ci.attempt": n + 1, "ci.state": h.state, "ci.final_state": j.state, "ci.mode": h.mode,
					"ci.note": h.note, "ci.memory_mib": h.mem, "ci.rows_written": h.rows, "ci.rows_read": h.rowsRead, "ci.boot_ms": h.bootMs, "ci.cmd_ms": h.cmdMs, "ci.elapsed_ms": h.elapsedMs, "ci.cpu_ms": h.cpuMs,
					"ci.recycles": h.recycles, "ci.hops": h.hops, "ci.image_source": h.imageSource, "ci.image_ms": h.imageMs, "ci.instructions": h.insns, "ci.mips": h.mips,
					"ci.guest_ms": h.guestMs ?? null }) });
			for (const [k, [ph, a, b]] of attemptPhases(h).entries()) {
				spans.push({ traceId, spanId: hex(`${id}/${k}`, 16), parentSpanId: id, name: `${j.name} ${ph}`, kind: 1, startTimeUnixNano: ns(a), endTimeUnixNano: ns(b),
					attributes: attr({ "ci.lane": `shard ${h.shard}`, "ci.shard": h.shard, "ci.job": j.name, "ci.category": category(j.name), "ci.phase": ph }) });
			}
			for (const x of h.hopLog ?? []) {
				if (typeof x.at !== "number") continue;
				spans.push({ traceId, spanId: hex(`${id}/hop/${x.n}`, 16), parentSpanId: id, name: `${j.name} hop ${x.n}`, kind: 1, startTimeUnixNano: ns(x.at), endTimeUnixNano: ns(x.at + (x.wallMs ?? 0) + (x.snapMs ?? 0)),
					attributes: attr({ "ci.shard": h.shard, "ci.hop": x.n, "ci.hop_end": x.end, "ci.trigger": x.trigger, "ci.boot_ms": x.bootMs, "ci.restore_ms": x.restoreMs, "ci.cpu_est_ms": x.cpuEstMs,
						"ci.snap_bytes": x.snapBytes, "ci.park_ms": x.parkMs, "ci.write_ms": x.writeMs, "ci.snap_ms": x.snapMs, "ci.rows_written": x.rowsWritten, "ci.error": x.error }) });
			}
		}
	}
	// A job still running when the run ended (cancelled, or a budget hit): its last attempt to the run's end, as "unfinished".
	for (const j of summary.jobs.filter((x) => x.state === "running" && typeof x.shard === "number")) {
		const prev = (j.history ?? []).filter((h) => typeof h.t1 === "number").map((h) => h.t1);
		const t0 = prev.length ? Math.max(...prev) : j.started, id = hex(`${summary.id}/j/${j.idx}/open`, 16);
		spans.push({ traceId, spanId: id, parentSpanId: rootId, name: `${j.name} (unfinished)`, kind: 1, startTimeUnixNano: ns(t0), endTimeUnixNano: ns(finished),
			attributes: attr({ "ci.lane": `shard ${j.shard}`, "ci.shard": j.shard, "ci.job": j.name, "ci.category": category(j.name), "ci.phase": "unfinished", "ci.mode": j.mode, "ci.attempt": (j.history ?? []).length + 1, "ci.state": "running" }) });
	}
	const counts = summary.counts ?? {};
	spans.unshift({ traceId, spanId: rootId, name: `ci run ${summary.spec?.repo ?? ""}`, kind: 1, startTimeUnixNano: ns(runStart), endTimeUnixNano: ns(finished),
		attributes: attr({ "ci.run": summary.id, "ci.repo": summary.spec?.repo, "ci.sha": summary.spec?.sha, "ci.shards": summary.spec?.shards, "ci.jobs": summary.jobs.length, "ci.pass": counts.pass ?? 0,
			"ci.created_ms": created, "ci.started_ms": started, "ci.finished_ms": finished, "ci.rows_written": summary.rowsWritten?.total, "ci.busy_ms": summary.busyMs, "ci.golden": summary.spec?.golden }) });
	return { resourceSpans: [{ resource: { attributes: attr({ "service.name": "unkernel-ci" }) }, scopeSpans: [{ scope: { name: "tools/ci-trace" }, spans }] }] };
}

// ---- render ----
const val = (v) => v.stringValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.doubleValue ?? v.boolValue);
function readSpans(otlp) {
	return otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)).map((s) => ({
		id: s.spanId, parent: s.parentSpanId ?? null, name: s.name, t0: Number(BigInt(s.startTimeUnixNano) / 1000000n), t1: Number(BigInt(s.endTimeUnixNano) / 1000000n),
		a: Object.fromEntries((s.attributes ?? []).map((x) => [x.key, val(x.value)])),
	}));
}
export const PHASES = ["golden", "prepare", "dispatch", "boot", "restore", "run", "io-wait", "checkpoint", "vm-other", "retry", "unfinished", "idle"];
const COLOR = { golden: "#8D58EE", prepare: "#F5B647", dispatch: "#B9D6FF", boot: "#E8649D", restore: "#D37536", run: "#4290F0", "io-wait": "#1E3A8A", checkpoint: "#50C3B6", "vm-other": "#9CA3AF", retry: "#FC574A", unfinished: "#374151", idle: "#EEEEEE" };

/** Lanes (shards), the leaf phase spans of each, idle gaps, and the critical path. */
export function analyze(spans) {
	const root = spans.find((s) => !s.parent || !spans.some((p) => p.id === s.parent));
	const start = root.t0, end = root.t1, runStart = Number(root.a["ci.started_ms"]) || start;
	const leaf = spans.filter((s) => s.a["ci.phase"] && s.id !== root.id);
	const lanes = new Map();
	for (const s of leaf) { const l = s.a["ci.lane"]; if (!lanes.has(l)) lanes.set(l, []); lanes.get(l).push(s); }
	// Idle: gaps on a shard between the CI run's start and its last span.
	const jobsEnd = Math.max(...leaf.filter((s) => s.a["ci.lane"] !== "golden").map((s) => s.t1));
	for (const [l, ss] of lanes) {
		if (l === "golden") continue;
		ss.sort((a, b) => a.t0 - b.t0);
		let cur = runStart;
		const gaps = [];
		for (const s of ss) { if (s.t0 > cur + 1) gaps.push({ name: "idle", t0: cur, t1: s.t0, a: { "ci.lane": l, "ci.phase": "idle" } }); cur = Math.max(cur, s.t1); }
		if (jobsEnd > cur + 1) gaps.push({ name: "idle (done)", t0: cur, t1: jobsEnd, a: { "ci.lane": l, "ci.phase": "idle", "ci.tail": true } });
		ss.push(...gaps);
	}
	// Critical path: the golden build, then the job that ended last, over all its attempts (on whichever shards),
	// with the waits before and between them ("queued"). Shards run one job at a time and jobs are list-scheduled
	// longest first, so nothing else delays that job once it is handed out.
	const last = leaf.filter((s) => s.a["ci.job"]).reduce((a, s) => (s.t1 > a.t1 ? s : a));
	const critJob = last.a["ci.job"];
	const mine = leaf.filter((s) => s.a["ci.job"] === critJob).sort((a, b) => a.t0 - b.t0);
	const crit = {};
	let cur = runStart;
	for (const s of mine) { if (s.t0 > cur) crit.queued = (crit.queued ?? 0) + (s.t0 - cur) / 1000; crit[s.a["ci.phase"]] = (crit[s.a["ci.phase"]] ?? 0) + (s.t1 - s.t0) / 1000; cur = Math.max(cur, s.t1); }
	const critLane = last.a["ci.lane"];
	return { root, start, end, runStart, jobsEnd, lanes, critLane, critJob, crit };
}

async function render(file, outDir) {
	const M = process.env.MPLJS;
	if (!M) throw new Error("set MPLJS to an mpljs checkout (the directory holding src/index.ts)");
	const mpl = await import(`${M}/src/index.ts`);
	const spans = readSpans(JSON.parse(readFileSync(file, "utf8")));
	const { root, start, runStart, jobsEnd, lanes, critLane, critJob, crit } = analyze(spans);
	mkdirSync(outDir, { recursive: true });
	const laneNames = [...lanes.keys()].sort((a, b) => (a === "golden" ? -1 : b === "golden" ? 1 : Number(a.split(" ")[1]) - Number(b.split(" ")[1])));
	const title = `${String(root.a["ci.repo"]).split("/").pop()} @ ${String(root.a["ci.sha"]).slice(0, 7)}: ${root.a["ci.jobs"]} jobs, ${root.a["ci.shards"]} shards`;

	// (a) Gantt
	{
		const [fig, ax] = mpl.subplots({ figsize: [14, Math.max(5, laneNames.length * 0.22 + 1.5)], dpi: 110 });
		const seen = new Set();
		laneNames.forEach((l, y) => {
			for (const s of lanes.get(l)) {
				const ph = s.a["ci.phase"], x0 = (s.t0 - start) / 1000, w = (s.t1 - s.t0) / 1000;
				if (w <= 0) continue;
				const label = seen.has(ph) ? undefined : ph; seen.add(ph);
				ax.barh([y], [w], { left: [x0], height: 0.8, color: COLOR[ph] ?? "#999", edgecolor: s.a["ci.job"] === critJob ? "#111827" : "none", linewidth: s.a["ci.job"] === critJob ? 1.2 : 0, ...(label ? { label } : {}) });
			}
		});
		ax.set_yticks(laneNames.map((_, i) => i));
		ax.set_yticklabels(laneNames, { fontsize: 6 });
		ax.set_xlim(0, (jobsEnd - start) / 1000 * 1.01);
		ax.invert_yaxis();
		ax.axvline((runStart - start) / 1000, { color: "#6B7280", linestyle: "--", linewidth: 0.8 });
		ax.axvline((jobsEnd - start) / 1000, { color: "#111827", linestyle: "--", linewidth: 0.8 });
		ax.set_xlabel("seconds since trigger (CI object clock)");
		ax.set_title(`${title}: shard timeline by phase (outlined: critical path, ${critJob})`, { loc: "left" });
		ax.legend({ loc: "upper right", fontsize: 7, ncols: 5 });
		fig.tight_layout();
		writeFileSync(`${outDir}/gantt.png`, fig.toPNGSync());
	}

	// (b) shard-seconds by phase and by category
	const byPhase = {}, byCat = {};
	for (const [l, ss] of lanes) for (const s of ss) {
		const ph = s.a["ci.phase"], sec = (s.t1 - s.t0) / 1000, cat = l === "golden" ? "golden build" : s.a["ci.category"] ?? (ph === "idle" ? "idle" : "shard prepare");
		byPhase[ph] = (byPhase[ph] ?? 0) + sec;
		(byCat[cat] ??= {})[ph] = (byCat[cat][ph] ?? 0) + sec;
	}
	{
		const cats = ["golden build", "shard prepare", "typecheck", "lint/strict", "test files", "pixel cases", "idle"].filter((c) => byCat[c]);
		const [fig, ax] = mpl.subplots({ figsize: [10, 4.5], dpi: 110 });
		const bottom = cats.map(() => 0);
		for (const ph of PHASES) {
			const v = cats.map((c) => byCat[c]?.[ph] ?? 0);
			if (!v.some((x) => x > 0)) continue;
			ax.bar(cats.map((_, i) => i), v, { bottom: [...bottom], color: COLOR[ph], label: ph, width: 0.6 });
			v.forEach((x, i) => { bottom[i] += x; });
		}
		cats.forEach((c, i) => ax.text(i, bottom[i], `${Math.round(bottom[i])} s`, { ha: "center", va: "bottom", fontsize: 8 }));
		ax.set_xticks(cats.map((_, i) => i)); ax.set_xticklabels(cats);
		ax.set_ylabel("shard-seconds");
		ax.set_title(`${title}: shard-seconds by job category and phase`, { loc: "left" });
		ax.legend({ fontsize: 7 });
		fig.tight_layout();
		writeFileSync(`${outDir}/phases.png`, fig.toPNGSync());
	}

	// (c) the 15 longest jobs (final attempt) with their phase split
	const attempts = spans.filter((s) => s.a["ci.job"] && !s.a["ci.phase"]);
	const finals = new Map();
	for (const s of attempts) { const p = finals.get(s.a["ci.job"]); if (!p || s.a["ci.attempt"] > p.a["ci.attempt"]) finals.set(s.a["ci.job"], s); }
	const kids = (id) => spans.filter((s) => s.parent === id && s.a["ci.phase"]);
	const rows = [...finals.values()].sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0)).slice(0, 15).map((s) => {
		const ph = {}; for (const k of kids(s.id)) ph[k.a["ci.phase"]] = (ph[k.a["ci.phase"]] ?? 0) + (k.t1 - k.t0) / 1000;
		const tries = attempts.filter((x) => x.a["ci.job"] === s.a["ci.job"]);
		const retryS = tries.filter((x) => x !== s).reduce((a, x) => a + (x.t1 - x.t0) / 1000, 0);
		return { job: s.a["ci.job"], shard: s.a["ci.shard"], mode: s.a["ci.mode"], state: s.a["ci.state"], wall: (s.t1 - s.t0) / 1000, hops: s.a["ci.hops"] ?? null, attempts: tries.length, earlierAttemptsS: retryS, ...ph, guest: s.a["ci.guest_ms"] ? s.a["ci.guest_ms"] / 1000 : null, rows: s.a["ci.rows_written"] };
	});
	const f = (x) => (typeof x === "number" ? x.toFixed(1) : "");
	const md = ["| job | shard | mode | wall s | dispatch | boot/restore | run | io-wait | checkpoint | vm-other | died hops / retry | guest s | hops | attempts (earlier s) | rows |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
		...rows.map((r) => `| ${r.job} | ${r.shard} | ${r.mode} | ${f(r.wall)} | ${f(r.dispatch)} | ${f((r.boot ?? 0) + (r.restore ?? 0))} | ${f(r.run)} | ${f(r["io-wait"])} | ${f(r.checkpoint)} | ${f(r["vm-other"])} | ${f(r.retry)} | ${f(r.guest)} | ${r.hops ?? ""} | ${r.attempts} (${f(r.earlierAttemptsS)}) | ${r.rows ?? ""} |`)];
	writeFileSync(`${outDir}/top15.md`, md.join("\n") + "\n");
	const goldenS = (lanes.get("golden") ?? []).reduce((a, s) => a + (s.t1 - s.t0) / 1000, 0);
	const stats = { wallFromTriggerS: (jobsEnd - start) / 1000, ciRunWallS: (jobsEnd - runStart) / 1000, beforeCiRunS: (runStart - start) / 1000, goldenBuildS: goldenS, shardSecondsByPhase: byPhase, shardSecondsByCategory: byCat,
		criticalPath: { job: critJob, lastLane: critLane, beforeCiRunS: (runStart - start) / 1000, phases: crit }, top15: rows };
	writeFileSync(`${outDir}/stats.json`, JSON.stringify(stats, null, 1));
	console.log(JSON.stringify({ wallFromTriggerS: stats.wallFromTriggerS, ciRunWallS: stats.ciRunWallS, critJob, crit }, null, 0));
}

const [cmd, a1, ...rest] = process.argv.slice(2);
if (cmd === "export") {
	const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
	const gfile = opt("--golden");
	const gj = gfile ? JSON.parse(readFileSync(gfile, "utf8")) : null;
	process.stdout.write(JSON.stringify(exportRun(JSON.parse(readFileSync(a1, "utf8")), Array.isArray(gj) ? gj : gj?.goldens ?? null, opt("--name"), opt("--trigger-ms") ? Number(opt("--trigger-ms")) : undefined, opt("--end-ms") ? Number(opt("--end-ms")) : undefined)));
} else if (cmd === "render") await render(a1, rest[0]);
else { console.error("usage: trace.mjs export <ci-summary.json> [--golden goldens.json] [--name golden] | render <otlp.json> <outdir>"); process.exit(2); }
