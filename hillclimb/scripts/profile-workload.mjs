// Host-side V8 CPU profile (workerd inspector :9240) plus optional guest kprof.
// Local miniflare only. Maps wasm-function[N] via the bundled name section.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { run, brief, writeJson, getKprof, OUT, cmdOf, loadTokens, median } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc1";
const MEM = Number(process.env.HC_MEM ?? 96);
const INSPECTOR = process.env.HC_INSPECTOR ?? "ws://127.0.0.1:9240/ws";
const KEY = process.env.PROF_KEY ?? "hc-host";
const CMD = process.env.PROF_CMD ?? "/data/hillclimb/micro/micro int";
const PERIOD = Number(process.env.KPROF_PERIOD ?? 10000);
const WITH_KPROF = process.env.KPROF !== "0";
const INTERVAL = Number(process.env.PROF_INTERVAL_US ?? 100);

const names = JSON.parse(readFileSync(join(OUT, "wasm-func-names.json"), "utf8"));

function resolveName(raw) {
	if (!raw) return "(anonymous)";
	let s = String(raw);
	const m =
		s.match(/wasm-function\[(\d+)\]/) ||
		s.match(/^\$(\d+)$/) ||
		s.match(/function\[(\d+)\]/);
	if (m && names[m[1]]) return names[m[1]];
	if (names[s]) return names[s];
	return s;
}

function cdp(url) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { headers: { Origin: "http://127.0.0.1:9240" } });
		let next = 1;
		const pending = new Map();
		const events = [];
		ws.addEventListener("open", () => {
			resolve({
				ws,
				events,
				send(method, params) {
					const id = next++;
					return new Promise((res, rej) => {
						const t = setTimeout(() => {
							pending.delete(id);
							rej(new Error(`CDP timeout ${method}`));
						}, 120_000);
						pending.set(id, (msg) => {
							clearTimeout(t);
							if (msg.error) rej(Object.assign(new Error(msg.error.message || method), msg.error));
							else res(msg.result);
						});
						ws.send(JSON.stringify({ id, method, params }));
					});
				},
				close() {
					try { ws.close(); } catch {}
				},
			});
		});
		ws.addEventListener("error", (e) => reject(e.error ?? e));
		ws.addEventListener("message", (ev) => {
			const msg = JSON.parse(ev.data);
			if (msg.id && pending.has(msg.id)) {
				const fn = pending.get(msg.id);
				pending.delete(msg.id);
				fn(msg);
			} else if (msg.method) {
				if (events.length < 50) events.push({ method: msg.method, params: msg.params && Object.keys(msg.params) });
			}
		});
	});
}

function aggregateProfile(profile) {
	const nodes = profile.nodes ?? [];
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const parentOf = new Map();
	for (const n of nodes) {
		for (const c of n.children ?? []) parentOf.set(c, n.id);
	}
	const self = new Map();
	const incl = new Map();
	const samples = profile.samples ?? [];
	const timeDeltas = profile.timeDeltas ?? [];
	const useTime = timeDeltas.length === samples.length;
	let total = 0;
	const add = (map, name, w) => map.set(name, (map.get(name) ?? 0) + w);

	function frameName(node) {
		const cf = node.callFrame || {};
		const raw = cf.functionName || cf.url || "(anonymous)";
		return resolveName(raw);
	}

	if (samples.length) {
		for (let i = 0; i < samples.length; i++) {
			const w = useTime ? (timeDeltas[i] || 1) : 1;
			total += w;
			const node = byId.get(samples[i]);
			if (!node) continue;
			add(self, frameName(node), w);
			const seen = new Set();
			let cur = node;
			while (cur && !seen.has(cur.id)) {
				seen.add(cur.id);
				add(incl, frameName(cur), w);
				const pid = parentOf.get(cur.id) ?? cur.parent ?? cur.parentId;
				cur = pid != null ? byId.get(pid) : null;
			}
		}
	} else {
		for (const n of nodes) {
			const w = n.hitCount ?? 0;
			if (!w) continue;
			total += w;
			add(self, frameName(n), w);
		}
	}

	const rank = (map, top = 40) =>
		[...map.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, top)
			.map(([name, n]) => ({ name, samples: n, pct: total ? +((n / total) * 100).toFixed(2) : 0 }));

	// classify emulator vs kernel vs JS
	const classes = { a64: 0, emu: 0, kernel: 0, js: 0, other: 0, generic_fp: 0, execGeneric: 0, kw_run: 0, translate: 0, loadstore_slow: 0, v8_idle: 0 };
	const jsHints = new Set(["toArray","next","Connection","URL","TextDecoder","open","customSections","exec","(program)","(idle)","(garbage collector)"]);
	for (const [name, n] of self) {
		if (name.includes("opexec.execGeneric") || name.includes("decode.exec")) classes.execGeneric += n;
		if (name.includes("fparith") || name.includes("simd_fp") || name.includes("fp.fromInt")) classes.generic_fp += n;
		if (name === "kw_run" || name.endsWith(".tier.run") || name.includes("opexec.run")) classes.kw_run += n;
		if (name.includes("Cpu.translate")) classes.translate += n;
		if (name.includes("loadSlow") || name.includes("storeSlow") || name.includes("ldSlow") || name.includes("stSlow") || name.includes("stNSlow")) classes.loadstore_slow += n;
		if (name === "(idle)" || name === "(program)" || name === "(garbage collector)") classes.v8_idle += n;
		if (name.startsWith(".La64.") || name === "kw_run" || name.includes("opexec.")) classes.a64 += n;
		else if (name.startsWith(".Lemu.") || name.startsWith("kw_")) classes.emu += n;
		else if (name.startsWith("file:") || name.includes(".js") || name.includes("bundle/") || jsHints.has(name) || name.startsWith("(")) classes.js += n;
		else if (name.startsWith("wasm-function") || name.startsWith(".L")) classes.other += n;
		else classes.kernel += n;
	}
	const classPct = Object.fromEntries(Object.entries(classes).map(([k, n]) => [k, { samples: n, pct: total ? +((n / total) * 100).toFixed(2) : 0 }]));

	return {
		total,
		sampleCount: samples.length,
		nodes: nodes.length,
		startTime: profile.startTime,
		endTime: profile.endTime,
		durationUs: profile.endTime && profile.startTime ? profile.endTime - profile.startTime : null,
		self: rank(self),
		inclusive: rank(incl),
		classes: classPct,
		unresolved: rank(new Map([...self].filter(([n]) => n.startsWith("wasm-function") || /^\$\d+$/.test(n))), 20),
	};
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
	const rank = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([name, n]) => ({ name, samples: n, pct: total ? +((n / total) * 100).toFixed(2) : 0 }));
	return { total, stacks: rows.length, leaf: rank(leaf), inclusive: rank(any) };
}

const dir = join(OUT, "hostprof");
mkdirSync(dir, { recursive: true });
mkdirSync(join(OUT, "kprof"), { recursive: true });

console.log("CDP connect", INSPECTOR);
const session = await cdp(INSPECTOR);
try {
	await session.send("Profiler.enable");
	await session.send("Profiler.setSamplingInterval", { interval: INTERVAL });
	await session.send("Profiler.start");
	console.log("profiler started, running", CMD, "kprof", WITH_KPROF);

	const extra = { memoryMiB: MEM, timeoutSec: 600, outMax: 8000 };
	if (WITH_KPROF) extra.telemetry = { period: PERIOD, key: KEY };
	const t0 = Date.now();
	const j = await run(VM, [CMD], extra, { timeoutMs: 650_000 });
	const ranMs = Date.now() - t0;
	const c = cmdOf(j, 0);
	console.log("run ok", !!(j.done && c.code === 0), "cmdMs", c.ms, "bootMs", j.bootMs, "elapsed", j.elapsedMs, "hostWait", ranMs, "out", String(c.out ?? "").slice(-400));

	const { profile } = await session.send("Profiler.stop");
	const agg = aggregateProfile(profile || { nodes: [] });
	console.log("host samples", agg.sampleCount, "total", agg.total, "durationUs", agg.durationUs);
	console.log("classes", JSON.stringify(agg.classes, null, 2));
	console.log("self top:");
	for (const r of agg.self.slice(0, 15)) console.log(`  ${r.pct.toFixed(2).padStart(6)}%  ${r.name}`);
	console.log("inclusive top:");
	for (const r of agg.inclusive.slice(0, 12)) console.log(`  ${r.pct.toFixed(2).padStart(6)}%  ${r.name}`);

	writeFileSync(join(dir, `${KEY}.cpuprofile`), JSON.stringify(profile));
	const report = {
		label: "local-miniflare",
		at: new Date().toISOString(),
		inspector: INSPECTOR,
		intervalUs: INTERVAL,
		key: KEY,
		cmd: CMD,
		kprof: WITH_KPROF,
		kprofPeriod: WITH_KPROF ? PERIOD : 0,
		run: { ok: !!(j.done && c.code === 0), cmdMs: c.ms, bootMs: j.bootMs, elapsedMs: j.elapsedMs, wallMs: j._wallMs, code: c.code, out: String(c.out ?? "").slice(-800) },
		host: agg,
		otel: "no OpenTelemetry spans on this /run path; kwtel is guest PC telemetry only",
	};

	if (WITH_KPROF) {
		try {
			const folded = await getKprof(`${KEY}.folded`);
			writeFileSync(join(OUT, "kprof", `${KEY}.folded`), folded);
			report.kprofSummary = parseFolded(folded.toString("utf8"));
			console.log("kprof total", report.kprofSummary.total, "leaf:");
			for (const r of report.kprofSummary.leaf.slice(0, 8)) console.log(`  ${r.pct}% ${r.name}`);
		} catch (e) {
			report.kprofError = e.message;
			console.warn("kprof fetch failed", e.message);
		}
	}

	writeJson(join(OUT, `hostprof-${KEY}.json`), report);
	console.log("wrote", join(OUT, `hostprof-${KEY}.json`));
	session.close();
	process.exit(j.done && c.code === 0 ? 0 : 1);
} finally {
	try { session.close(); } catch {}
}
