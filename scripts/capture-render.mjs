#!/usr/bin/env node
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const url = process.env.URL, token = process.env.RUN_TOKEN;
if (!url || !token) { console.error("set URL and RUN_TOKEN"); process.exit(2); }
const vm = process.argv[2] || "wp1";
const outDir = process.argv[3] || resolve(repoRoot, "out/render");
const auth = { authorization: `Bearer ${token}` };

async function run(cmds, mem = 96) {
  const r = await fetch(`${url}/run/${vm}`, {
    method: "POST", headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ memoryMiB: mem, swap: 1024, timeoutSec: 180, cmds }),
  });
  const t = await r.text();
  const j = JSON.parse(t.trim().split("\n").filter(Boolean).at(-1));
  return j;
}

function outOf(j, i = 0) {
  return String(j.results?.[i]?.out ?? "").trim();
}

mkdirSync(outDir, { recursive: true });
console.error("read post path");
const st = await run(["cat /data/web/post-path", "cat /data/web/post-id", "test -f /data/web/start.sh && echo has-start"]);
const path = outOf(st, 0) || "/?p=1";
console.error(`path=${path} id=${outOf(st, 1)} start=${outOf(st, 2)}`);
writeFileSync(`${outDir}/post-path.txt`, path);

console.error("warm GET (not traced)");
const warm = await fetch(`${url}/vm/${vm}/http${path}`, { headers: auth, redirect: "manual" });
const warmBody = Buffer.from(await warm.arrayBuffer());
console.error(`warm HTTP ${warm.status} ${warmBody.length} bytes`);
writeFileSync(`${outDir}/warm.head.txt`, `status ${warm.status}\n` + warmBody.subarray(0, 500).toString("utf8"));

// A second warm to finish OPcache if the first was the compile.
const warm2 = await fetch(`${url}/vm/${vm}/http${path}`, { headers: auth, redirect: "manual" });
const warm2b = Buffer.from(await warm2.arrayBuffer());
console.error(`warm2 HTTP ${warm2.status} ${warm2b.length} bytes`);

console.error("traced GET via /kotel");
const kr = await fetch(`${url}/vm/${vm}/kotel?path=${encodeURIComponent(path)}`, { method: "POST", headers: auth });
const dumpText = await kr.text();
writeFileSync(`${outDir}/kotel-raw.txt`, dumpText.slice(0, 2000));
if (!kr.ok) {
  console.error(`kotel HTTP ${kr.status}: ${dumpText.slice(0, 1000)}`);
  process.exit(1);
}
const dump = JSON.parse(dumpText);
writeFileSync(`${outDir}/kotel-dump.json`, JSON.stringify(dump));
console.error(`kotel status=${dump.status} wallMs=${dump.wallMs} body=${dump.bodyBytes} copies=${dump.copies?.length} log=${(dump.log||"").length} chars b64`);

const dec = spawnSync("node", [resolve(repoRoot, "scripts/decode-kotel.mjs"), `${outDir}/kotel-dump.json`, outDir], { encoding: "utf8" });
process.stdout.write(dec.stdout || "");
process.stderr.write(dec.stderr || "");
if (dec.status !== 0) process.exit(dec.status ?? 1);

const png = spawnSync("python3", [resolve(repoRoot, "scripts/render-query-timeline.py"), `${outDir}/queries.json`, `${outDir}/timeline.png`], { encoding: "utf8" });
process.stdout.write(png.stdout || "");
process.stderr.write(png.stderr || "");
process.exit(png.status ?? 0);
