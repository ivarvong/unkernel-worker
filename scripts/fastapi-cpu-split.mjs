#!/usr/bin/env node
// LOCAL only (/vm/<vm>/guest-exec, KOTEL_LOCAL=1): guest CPU time by mode and process around n requests at c=1, from
// the guest's /proc/stat and /proc/<pid>/stat (user vs system ticks; the guest clock is the host's vclock).
// usage: fastapi-cpu-split.mjs <vm> <n> <case>...  -> JSON lines
import { execFileSync } from "node:child_process";
const { URL: url, RUN_TOKEN: token } = process.env;
const [vm, nArg, ...cases] = process.argv.slice(2);
const auth = { authorization: `Bearer ${token}` };
const gx = async (cmd) => (await (await fetch(`${url}/vm/${vm}/guest-exec`, { method: "POST", headers: auth, body: JSON.stringify({ cmd }) })).json()).out;
const snap = async () => {
	const out = await gx("head -1 /proc/stat; for p in /proc/[0-9]*; do [ -r $p/stat ] && cat $p/stat 2>/dev/null; echo; done");
	const [cpu, ...ps] = out.split("\n");
	const c = cpu.trim().split(/\s+/).slice(1).map(Number); // user nice system idle iowait irq softirq
	const by = {};
	for (const l of ps) {
		const m = /^\d+ \((.*?)\) \S+ (.*)$/.exec(l.trim()); if (!m) continue;
		const f = m[2].split(" ").map(Number); // fields from ppid (4th) on: utime = index 10, stime = 11
		const k = m[1]; by[k] ??= { u: 0, s: 0 }; by[k].u += f[10]; by[k].s += f[11];
	}
	return { user: c[0] + c[1], system: c[2], idle: c[3] + c[4], irq: c[5] + c[6], by };
};
const bench = new URL("./fastapi-bench.mjs", import.meta.url).pathname;
for (const k of cases) {
	const a = await snap();
	const r = JSON.parse(execFileSync(process.execPath, [bench, `${url}/vm/${vm}/http`, k, "1", nArg], { env: { ...process.env, AUTH: "1" } }).toString());
	const b = await snap();
	const d = (x) => b[x] - a[x], tot = d("user") + d("system") + d("idle") + d("irq");
	const procs = Object.fromEntries(Object.keys(b.by).map((p) => [p, { user: b.by[p].u - (a.by[p]?.u ?? 0), sys: b.by[p].s - (a.by[p]?.s ?? 0) }]).filter(([, v]) => v.user + v.sys > 0));
	console.log(JSON.stringify({ case: k, n: r.n, rps: r.rps, p50Ms: r.p50Ms, ticks: { user: d("user"), system: d("system"), idle: d("idle"), irq: d("irq") }, pct: { user: +(100 * d("user") / tot).toFixed(1), system: +(100 * d("system") / tot).toFixed(1), idle: +(100 * d("idle") / tot).toFixed(1), irq: +(100 * d("irq") / tot).toFixed(1) }, procs }));
}
