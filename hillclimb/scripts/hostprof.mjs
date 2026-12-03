// hostprof.mjs '<cmd>' ['<cmd>' ...]: V8 CPU profile (100 us) of the Worker's isolate while one /run executes the
// commands; prints self time by function (kernel functions by their wasm names). Local miniflare only.
// It samples the Durable Object's isolate only: a Worker Loader isolate (wasm exec) shows up there as (idle).
// workerd crashed once in this session with the profiler attached during a wasm exec run; restart cf dev if so.
//   TOP=30 node hillclimb/scripts/hostprof.mjs 'cmd'     (URL and RUN_TOKEN from hillclimb/tokens.env; HC_INSPECTOR, default http://127.0.0.1:9240)
import { loadTokens } from "./lib.mjs";
const INS = process.env.HC_INSPECTOR ?? "http://127.0.0.1:9240", TOK = loadTokens(), VM = process.env.HC_VM ?? "hc1";
const cmds = process.argv.slice(2);
const targets = await (await fetch(INS + "/json")).json();
console.error("targets:", targets.map((t) => t.id + " " + t.title).join(" | "));
function cdp(url) { return new Promise((res, rej) => { const ws = new WebSocket(url, { headers: { Origin: INS } }); const q = [];
	// wrangler's inspector proxy renumbers ids: requests are sent one at a time and replies are taken in order.
	ws.addEventListener("open", () => res({ send: (m, a) => new Promise((r, j) => { q.push((x) => x.error ? j(new Error(x.error.message)) : r(x.result)); ws.send(JSON.stringify({ id: q.length, method: m, params: a })); }), close: () => ws.close() }));
	ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id !== undefined && q.length) q.shift()(m); }); ws.addEventListener("error", (e) => rej(e.error ?? e)); }); }
const cs = [];
for (const t of targets) { try { const c = await cdp(t.webSocketDebuggerUrl); await c.send("Profiler.enable"); await c.send("Profiler.setSamplingInterval", { interval: 100 }); await c.send("Profiler.start"); cs.push([t, c]); } catch (e) { console.error("skip", t.id, String(e)); } }
console.error("profiling started"); const t0 = Date.now();
const r = await fetch(`${TOK.URL.replace(/\/$/, "")}/run/${VM}`, { method: "POST", headers: { authorization: `Bearer ${TOK.RUN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ cmds, timeoutSec: 600 }) });
console.error("run done", Date.now() - t0); const txt = (await r.text()).trim(); let j; try { j = JSON.parse(txt.split("\n").pop()); } catch { console.error("bad reply:", txt.slice(0, 300)); j = {}; }
console.log("wall", Date.now() - t0, "ms; cmd ms:", (j.results ?? []).map((x) => x.ms).join(","), "; wx:", JSON.stringify((j.results ?? []).at(-1)?.wasmExec?.runs?.map((x) => ({ p: x.argv0.split("/").pop(), ...x.ms, calls: x.calls, vs: x.vsockMs }))));
for (const [t, c] of cs) {
	const { profile } = await c.send("Profiler.stop");
	const self = new Map(); const byId = new Map(profile.nodes.map((n) => [n.id, n])); let total = 0;
	const dt = profile.timeDeltas ?? [];
	profile.samples.forEach((id, i) => { const n = byId.get(id), k = (n.callFrame.functionName || "(anon)") + (n.callFrame.url ? " @" + n.callFrame.url.split("/").pop() + ":" + n.callFrame.lineNumber : ""); const d = dt[i] ?? 0; self.set(k, (self.get(k) ?? 0) + d); total += d; });
	const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, Number(process.env.TOP ?? 28));
	console.log(`-- target ${t.title}: ${(total / 1000).toFixed(0)} ms sampled`);
	for (const [k, v] of top) console.log(`${(v / 1000).toFixed(1).padStart(8)} ms ${(100 * v / total).toFixed(1).padStart(5)}%  ${k}`);
	c.close();
}
process.exit(0);
