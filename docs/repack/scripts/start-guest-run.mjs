#!/usr/bin/env node
// POST /run/repack with guest-repack.sh and kprof telemetry. Tokens from env, never printed.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const url = process.env.URL;
const token = process.env.RUN_TOKEN;
if (!url || !token) { console.error("set URL and RUN_TOKEN"); process.exit(2); }

const script = process.argv[2] || join(process.env.ROOT || ".", "out/repack/scripts/guest-repack.sh");
const key = process.env.KPROF_KEY || "repack";
const period = Number(process.env.KPROF_PERIOD_RUN || 250000);
const b64 = Buffer.from(readFileSync(script)).toString("base64");
const cmds = [`printf %s ${b64} | base64 -d | sh -eu`];
const body = {
  memoryMiB: 96,
  swap: 1024,
  timeoutSec: 3600,
  cmds,
  outMax: 200000,
  telemetry: { period, key },
};

const t0 = Date.now();
const r = await fetch(`${url.replace(/\/$/, "")}/run/repack`, {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify(body),
});
const text = await r.text();
const wallMs = Date.now() - t0;
const lines = text.trim().split("\n").filter(Boolean);
const last = lines.at(-1) ?? text;
let j;
try { j = JSON.parse(last); } catch { j = { raw: text.slice(-8000), status: r.status }; }
j._http = r.status;
j._wallMs = wallMs;
const outDir = join(process.env.ROOT || ".", "out/repack/logs");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "guest-run.json"), JSON.stringify(j, null, 2) + "\n");
const out = String(j.out ?? j.console ?? j.raw ?? "").slice(-20000);
writeFileSync(join(outDir, "guest-run.out"), out);
const brief = {
  http: r.status,
  done: j.done,
  error: j.error,
  failed: j.failed,
  elapsedMs: j.elapsedMs,
  wallMs,
  bootMs: j.bootMs,
  memoryMiB: j.memoryMiB,
  swap: j.swap,
  telemetry: j.telemetry,
  results: (j.results ?? []).map((x) => ({
    cmd: String(x.cmd ?? "").slice(0, 80),
    code: x.code,
    state: x.state,
    ms: x.ms,
    insns: x.insns,
    mips: x.mips,
    outTail: String(x.out ?? "").slice(-4000),
  })),
};
writeFileSync(join(outDir, "guest-run-brief.json"), JSON.stringify(brief, null, 2) + "\n");
console.log(JSON.stringify(brief, null, 2));
process.exit(j.done && (j.results?.[0]?.code === 0 || j.results?.[0]?.code === undefined) ? 0 : 1);
