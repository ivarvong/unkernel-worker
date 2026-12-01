// Starts server.mjs as a child (same node flags), then N sequential keep-alive GETs. Prints one JSON line.
// Usage: node [flags] httpbench.mjs [http|express] [N] [port]
import { spawn } from "node:child_process";
import http from "node:http";
const mode = process.argv[2] ?? "http", N = Number(process.argv[3] ?? 200), port = Number(process.argv[4] ?? 18080);
const t0 = performance.now();
const child = spawn(process.execPath, [...process.execArgv, new URL("./server.mjs", import.meta.url).pathname, String(port), mode], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r, j) => { child.stdout.on("data", (d) => String(d).includes("listening") && r()); child.on("exit", (c) => j(new Error("server exit " + c))); });
const startMs = performance.now() - t0;
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const get = (p) => new Promise((r, j) => http.get({ host: "127.0.0.1", port, path: p, agent }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => r(b)); }).on("error", j));
const lat = [];
let bytes = 0;
const t1 = performance.now();
for (let i = 0; i < N; i++) { const s = performance.now(); bytes += (await get(`/api/items/a${i}?n=20`)).length; lat.push(performance.now() - s); }
const total = performance.now() - t1;
const first = lat[0];
lat.sort((a, b) => a - b);
const q = (p) => +lat[Math.min(lat.length - 1, Math.floor(p * lat.length))].toFixed(2);
console.log(JSON.stringify({ mode, n: N, startMs: +startMs.toFixed(1), totalMs: +total.toFixed(1), rps: +(N / total * 1000).toFixed(1), p50: q(0.5), p90: q(0.9), p99: q(0.99), first: +first.toFixed(2), bytes }));
child.kill(); agent.destroy();
