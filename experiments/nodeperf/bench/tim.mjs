// node tim.mjs <runs> <label> <shell cmd>: wall ms per run (spawnSync sh -c), prints label, median, min, all, last stdout line
import { spawnSync } from "node:child_process";
const [runs, label, cmd] = [Number(process.argv[2]), process.argv[3], process.argv[4]];
const ms = []; let last = "";
for (let i = 0; i < runs; i++) { const t = performance.now(); const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8" }); ms.push(performance.now() - t); last = (r.stdout + r.stderr).trim().split("\n").pop(); if (r.status) last = "RC" + r.status + " " + last; }
const s = [...ms].sort((a, b) => a - b);
console.log(JSON.stringify({ label, median: +s[Math.floor(s.length / 2)].toFixed(1), min: +s[0].toFixed(1), first: +ms[0].toFixed(1), all: ms.map((x) => +x.toFixed(0)), last: last.slice(0, 300) }));
