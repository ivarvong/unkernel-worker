// node run.mjs <vm> <out.json> [timeoutSec] < cmds.json   (cmds.json: {"cmds":[...], ...extra})
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
const N = new URL(".", import.meta.url).pathname;
const tok = readFileSync(N + (process.env.NP_W ?? "w") + "/.dev.vars", "utf8").match(/^RUN_TOKEN=(.*)$/m)[1];
const [vm, out] = process.argv.slice(2);
const body = JSON.parse(readFileSync(0, "utf8"));
body.timeoutSec ??= 1800;
const t0 = Date.now();
const port = Number(process.env.NP_PORT ?? 8893);
const t = await new Promise((res, rej) => { const q = http.request({ host: "127.0.0.1", port, path: `/run/${vm}`, method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" } }, (r) => { let b = ""; r.setEncoding("utf8"); r.on("data", (d) => (b += d)); r.on("end", () => res(b.trim())); }); q.on("error", rej); q.setTimeout(0); q.end(JSON.stringify(body)); });
const r = { status: 0 };
let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(-4000), status: r.status }; }
j.wallMs = Date.now() - t0;
writeFileSync(out, JSON.stringify(j, null, 1));
for (const x of j.results ?? []) console.log(`${String(x.code).padStart(3)} ${String(x.ms).padStart(8)}ms ${String(x.insns ?? "").padStart(13)} | ${x.cmd.slice(0, 90)}\n      ${String(x.out ?? "").slice(-400).replace(/\n/g, "\n      ")}`);
if (j.failed || j.error || j.raw) console.log("ERR", j.failed ?? j.error ?? j.raw);
console.log("total", j.wallMs, "ms boot", j.bootMs);
