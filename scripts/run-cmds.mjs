#!/usr/bin/env node
// POST /run/<vm> or /job/<vm> with cmds from argv or a file. Tokens from env, never printed.
import { readFileSync } from "node:fs";

const url = process.env.URL;
const token = process.env.RUN_TOKEN;
if (!url || !token) { console.error("set URL and RUN_TOKEN"); process.exit(2); }
const mode = process.argv[2]; // run | job | job-status | http | kotel
const vm = process.argv[3];
const rest = process.argv.slice(4);

const auth = { authorization: `Bearer ${token}` };

async function readBody(res) {
  const t = await res.text();
  // /run streams newlines then JSON
  const lines = t.trim().split("\n").filter(Boolean);
  const last = lines.at(-1) ?? t;
  try { return JSON.parse(last); } catch { return { raw: t.slice(-4000), status: res.status }; }
}

if (mode === "run") {
  const mem = Number(rest[0]) || 112;
  let cmds;
  if (rest[1] === "--file") {
    const b64 = Buffer.from(readFileSync(rest[2])).toString("base64");
    cmds = [`sudo sh -c 'printf %s ${b64} | base64 -d | sh -eu'`];
  } else cmds = rest.slice(1);
  const r = await fetch(`${url}/run/${vm}`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ memoryMiB: mem, swap: 1024, timeoutSec: 3600, cmds, outMax: 200000 }),
  });
  const j = await readBody(r);
  console.log(JSON.stringify({ http: r.status, rc: j.rc, elapsedMs: j.elapsedMs, error: j.error, failed: j.failed, out: String(j.out ?? j.console ?? "").slice(-4000) }, null, 2));
  process.exit(j.rc === 0 || j.done ? 0 : 1);
}

if (mode === "job") {
  const mem = Number(rest[0]) || 112;
  let cmds;
  if (rest[1] === "--file") {
    const b64 = Buffer.from(readFileSync(rest[2])).toString("base64");
    cmds = [`sudo sh -c 'printf %s ${b64} | base64 -d | sh -eu'`];
  } else cmds = rest.slice(1);
  const r = await fetch(`${url}/job/${vm}`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ memoryMiB: mem, swap: 1024, timeoutSec: 14400, budgetMs: 240000, maxHops: 80, cmds, outMax: 200000 }),
  });
  const j = await r.json();
  console.log(JSON.stringify(j));
  if (!j.id && !j.body?.id) process.exit(1);
  const id = j.id ?? j.body?.id;
  for (;;) {
    await new Promise((res) => setTimeout(res, 5000));
    const s = await fetch(`${url}/job/${vm}/${id}`, { headers: auth });
    const st = await s.json();
    const body = st.body ?? st;
    const state = String(body.state ?? body.status ?? "");
    const hops = Array.isArray(body.hops) ? body.hops.length : (body.hop ?? body.hops ?? "");
    console.error(`[job] ${new Date().toISOString()} state=${state || "?"} hops=${hops} rc=${body.rc ?? ""}`);
    const terminal = ["done", "error", "timeout", "cancelled", "failed", "lost"].includes(state);
    if (terminal || body.done === true || (body.error && state)) {
      const tail = String(body.out ?? body.output ?? body.log ?? body.tail ?? "").slice(-6000);
      console.log(JSON.stringify({ id, state, rc: body.rc, hops: body.hops, error: body.error, tail }, null, 2));
      process.exit(state === "done" && (body.rc === 0 || body.rc === "0" || body.rc === undefined) && !body.error ? 0 : 1);
    }
  }
}

if (mode === "http") {
  const path = rest[0] || "/";
  const r = await fetch(`${url}/vm/${vm}/http${path}`, { headers: auth, redirect: "manual" });
  const buf = Buffer.from(await r.arrayBuffer());
  console.log(JSON.stringify({ status: r.status, bytes: buf.length, head: buf.subarray(0, 300).toString("utf8") }));
  if (rest[1]) require("fs").writeFileSync(rest[1], buf);
  process.exit(r.status >= 200 && r.status < 400 ? 0 : 1);
}

console.error("usage: run-cmds.mjs run|job|http vm ...");
process.exit(2);
