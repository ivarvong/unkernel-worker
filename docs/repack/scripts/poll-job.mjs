import { appendFileSync, writeFileSync } from "node:fs";
const url = process.env.URL, token = process.env.RUN_TOKEN, id = process.env.JOB_ID;
const log = "/workspace/unkernel-wp/out/repack/logs/guest-job-poll.log";
const snap = "/workspace/unkernel-wp/out/repack/logs/guest-job-status.json";
const terminal = new Set(["done", "error", "timeout", "cancelled", "failed", "lost"]);
for (;;) {
  const r = await fetch(`${url}/job/repack/${id}`, { headers: { authorization: `Bearer ${token}` } });
  const j = await r.json();
  const b = j.body ?? j;
  const hops = b.hops;
  const n = Array.isArray(hops) ? hops.length : hops;
  const last = Array.isArray(hops) && hops.length ? hops[hops.length - 1] : null;
  const tail = String(b.outTail ?? b.out ?? b.tail ?? "").slice(-2000);
  const rec = {
    at: new Date().toISOString(),
    http: r.status,
    state: b.state,
    rc: b.rc,
    hops: n,
    lastHop: last && { n: last.n, end: last.end, trigger: last.trigger, wallMs: last.wallMs, bootMs: last.bootMs, restoreMs: last.restoreMs, cpuEstMs: last.cpuEstMs },
    error: b.error,
    tail,
  };
  writeFileSync(snap, JSON.stringify(rec, null, 2));
  const line = `${rec.at} state=${rec.state} hops=${n} rc=${rec.rc ?? ""} trigger=${rec.lastHop?.trigger ?? ""} wallMs=${rec.lastHop?.wallMs ?? ""} tail=${JSON.stringify(tail.slice(-240))}\n`;
  appendFileSync(log, line);
  if (terminal.has(String(b.state)) || b.done === true) process.exit(0);
  await new Promise((res) => setTimeout(res, 20000));
}
