import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
const url = process.env.URL, token = process.env.RUN_TOKEN;
const idPath = "/workspace/unkernel-wp/out/repack/logs/guest-job-id.txt";
const jsonl = "/workspace/unkernel-wp/out/repack/logs/guest-progress.jsonl";
const snap = "/workspace/unkernel-wp/out/repack/logs/guest-job-status.json";
const pollLog = "/workspace/unkernel-wp/out/repack/logs/guest-job-poll.log";
const devLog = "/workspace/unkernel-wp/dev/dev.log";
const terminal = new Set(["done", "error", "timeout", "cancelled", "canceled", "failed", "lost"]);
const seen = new Set();

function etNow() {
  return new Date().toLocaleString("sv-SE", { timeZone: "America/New_York" }).replace(" ", "T") + "-05:00";
}
function append(obj) {
  const key = `${obj.source}|${obj.ts}|${obj.hop_t_ms ?? ""}|${obj.phase ?? ""}|${obj.du_git ?? ""}|${obj.hop ?? ""}`;
  if (seen.has(key)) return false;
  seen.add(key);
  appendFileSync(jsonl, JSON.stringify(obj) + "\n");
  return true;
}
function parseHopLine(line, job) {
  const m = line.match(new RegExp(`\\[job\\] repack ${job} hop (\\d+) t=(\\d+) gap=(\\d+) cpu=(\\d+) yields=(\\d+) idles=(\\d+) reads=(\\d+) block=(\\{[^}]+\\})`));
  if (!m) return null;
  let block = {};
  try { block = JSON.parse(m[8]); } catch { block = { raw: m[8] }; }
  return {
    ts: etNow(),
    source: "host-hop",
    job,
    hop: Number(m[1]),
    hop_t_ms: Number(m[2]),
    gap_ms: Number(m[3]),
    hop_cpu_ms: Number(m[4]),
    yields: Number(m[5]),
    idles: Number(m[6]),
    reads: Number(m[7]),
    block,
  };
}

let devOff = 0;
try { devOff = readFileSync(devLog).length; } catch {}

for (;;) {
  const id = existsSync(idPath) ? readFileSync(idPath, "utf8").trim() : "";
  if (!id) { await new Promise((r) => setTimeout(r, 2000)); continue; }
  try {
    const r = await fetch(`${url}/job/repack/${id}`, { headers: { authorization: `Bearer ${token}` } });
    const b = await r.json();
    writeFileSync(snap, JSON.stringify(b, null, 2));
    const tail = String(b.outTail ?? b.out ?? b.tail ?? "");
    let lastProg = null;
    for (const line of tail.split("\n")) {
      const i = line.indexOf("PROGRESS_JSON ");
      if (i < 0) continue;
      try {
        const guest = JSON.parse(line.slice(i + "PROGRESS_JSON ".length));
        const rec = {
          ts: etNow(),
          source: "guest-sampler",
          job: id,
          state: b.state,
          hops: b.hops,
          cpuEstMs: b.cpuEstMs,
          guest_unix: guest.ts,
          ...guest,
          ts: etNow(), // host receive time in ET; guest_unix is guest clock
        };
        if (append(rec)) lastProg = rec;
      } catch {}
    }
    const line = `${etNow()} state=${b.state} hops=${b.hops} rc=${b.rc ?? ""} cpuEstMs=${b.cpuEstMs ?? ""} phase=${lastProg?.phase ?? ""} du_git=${lastProg?.du_git ?? ""} swap_used_kb=${lastProg?.swap_used_kb ?? ""}\n`;
    appendFileSync(pollLog, line);
    // wrangler hop samples since last read
    try {
      const buf = readFileSync(devLog);
      const chunk = buf.subarray(devOff).toString("utf8");
      devOff = buf.length;
      for (const ln of chunk.split("\n")) {
        const hop = parseHopLine(ln, id);
        if (hop) {
          hop.state = b.state;
          hop.clone_mode = lastProg?.clone_mode;
          hop.phase = lastProg?.phase;
          append(hop);
        }
      }
    } catch {}
    if (terminal.has(String(b.state))) {
      append({ ts: etNow(), source: "job-end", job: id, state: b.state, rc: b.rc, error: b.error, hops: b.hops, cpuEstMs: b.cpuEstMs, tail_end: tail.slice(-1500) });
      process.exit(0);
    }
  } catch (e) {
    appendFileSync(pollLog, `${etNow()} poll_error=${String(e).slice(0, 200)}\n`);
  }
  await new Promise((r) => setTimeout(r, 20000));
}
