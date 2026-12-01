const fs = require("fs"), N = __dirname; const nat = require(N + "/oracle/native/summary.json");
const md5 = Object.fromEntries(fs.readFileSync(N + "/oracle/native/md5.txt", "utf8").trim().split("\n").map((l) => l.split(" ")));
const pre = process.argv[2] ?? "oracle-kb";
let tk = 0, tn = 0, same = 0, rows = [], fails = [];
for (let b = 0; b < 5; b++) { let j; try { j = JSON.parse(fs.readFileSync(`${N}/runs/${pre}${b}.json`)); } catch { console.log("batch", b, "missing"); continue; }
  (j.results ?? []).slice(1).forEach((r, k) => { const i = b * 10 + k; const m = (r.out ?? "").match(/rc=(\d+) (\w+)/); tk += r.ms; tn += nat[i].ms; const eq = m && m[2] === md5[i]; if (eq) same++; rows.push(`${i}\t${r.ms}\t${nat[i].ms}\t${m?.[1]}/${nat[i].rc}\t${eq ? "same" : "DIFF"}\t${nat[i].c.replace("node ", "").slice(0, 45)}`); if (!eq) fails.push(`${i} ${nat[i].c}: ${(r.out ?? "").split("\n").slice(1).join(" | ").slice(0, 330)}`); });
  if (j.failed || j.raw) console.log("batch", b, j.failed ?? j.raw?.slice(0, 200)); }
console.log(rows.join("\n")); console.log("knode sum", tk, "ms; native sum", tn, "ms; identical stdout", same, "/", rows.length); console.log(fails.join("\n"));
