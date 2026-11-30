// v8prof.mjs <seconds|until-file> <out.cpuprofile> [intervalUs]: V8 CPU profile of the cf dev Worker over its
// inspector (port 8972), for `seconds` or until the file <until-file> exists; prints self time by function.
import { writeFileSync, existsSync } from "node:fs";
const [arg, out, iv] = process.argv.slice(2);
import { createRequire } from "node:module";
const WS = createRequire("~/code/unkernel-worker/cf-worker/package.json")("ws");
const ws = new WS("ws://127.0.0.1:8972/ws", { headers: { origin: "https://devtools.devprod.cloudflare.dev" }, maxPayload: 2 ** 31 });
let id = 0; const pend = new Map();
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(JSON.stringify(d.error))) : p.res(d.result); } };
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
await send("Profiler.enable");
await send("Profiler.setSamplingInterval", { interval: Number(iv ?? 200) });
await send("Profiler.start");
const t0 = Date.now();
if (/^\d+$/.test(arg)) await new Promise((r) => setTimeout(r, Number(arg) * 1000));
else while (!existsSync(arg)) await new Promise((r) => setTimeout(r, 250));
const { profile } = await send("Profiler.stop");
writeFileSync(out, JSON.stringify(profile));
const self = new Map(); const dt = profile.timeDeltas; const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const cnt = new Map(); for (const s of profile.samples) cnt.set(s, (cnt.get(s) ?? 0) + 1);
let tot = 0; for (const [nid, c] of cnt) { const n = byId.get(nid); const k = n.callFrame.functionName || `(${n.callFrame.url.split("/").pop()}:${n.callFrame.lineNumber})`; self.set(k, (self.get(k) ?? 0) + c); tot += c; }
console.log(`samples ${tot} over ${((Date.now() - t0) / 1000).toFixed(1)} s`);
for (const [k, c] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`${(100 * c / tot).toFixed(2).padStart(6)}% ${k.slice(0, 120)}`);
ws.close(); process.exit(0);
