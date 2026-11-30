#!/usr/bin/env node
// Build a compact timeline JSON from a kotel-verify (or kotel) dump, for the render PNG.
import { readFileSync, writeFileSync } from "node:fs";
import {
  parseKwtel, mysqlPackets, decodeCommand, isMysqlClientWrite, isMysqlClientRead, assignCopies,
} from "./decode-kotel.mjs";

const src = process.argv[2];
const out = process.argv[3];
if (!src || !out) { console.error("usage: extract-render-timeline.mjs dump.json out.json"); process.exit(2); }

const dump = JSON.parse(readFileSync(src, "utf8"));
const log = Buffer.from(dump.log, "base64");
const copies = (dump.copies || []).map((c) => ({
  ts: c.ts, n: c.n, ret: c.ret, truncated: c.truncated, bytes: Buffer.from(c.b, "base64"),
}));
const { recs, samples } = parseKwtel(log);

function commGroup(c) {
  const s = String(c || "").toLowerCase();
  if (s.includes("mariadb") || s.includes("mysqld") || s === "one_connection" || s.startsWith("ib_") ||
      s.includes("innodb") || s.includes("tpool") || s === "statement_timer" || s.startsWith("aria")) return "mysqld";
  if (s.includes("php-fpm") || s === "php" || s.includes("php83")) return "php-fpm";
  if (s.includes("nginx")) return "nginx";
  if (s.includes("kwtty")) return "kwtty";
  return s || "?";
}

const socks = recs.filter((r) => r.kind === "SOCK");
const sys = recs.filter((r) => r.kind === "SYS");
const accept = socks.filter((s) => s.op === "ACCEPT" && s.lport === 80).sort((a, b) => a.ts - b.ts)[0];
if (!accept) throw new Error("no nginx ACCEPT on :80");
const t0 = accept.ts;
const rel = (ts) => (ts - t0) / 1e6;

const writes = socks.filter(isMysqlClientWrite).sort((a, b) => a.ts - b.ts);
assignCopies(writes, copies);
const bySk = new Map();
for (const w of writes) {
  if (!bySk.has(w.sk)) bySk.set(w.sk, { writes: [] });
  bySk.get(w.sk).writes.push(w);
}
const queries = [];
for (const st of bySk.values()) {
  const buf = Buffer.concat(st.writes.map((w) => w.payload || Buffer.alloc(0)));
  const packets = mysqlPackets(buf);
  let off = 0;
  const spans = [];
  for (const w of st.writes) {
    const n = (w.payload || Buffer.alloc(0)).length;
    spans.push({ t0: w.ts, dur: w.dur, tid: w.tid, from: off, to: off + n });
    off += n;
  }
  const tsAt = (b) => spans.find((x) => b >= x.from && b < x.to) || spans.at(-1);
  let cursor = 0;
  for (const pkt of packets) {
    if (pkt.incomplete) break;
    const span = tsAt(cursor);
    const d = decodeCommand(pkt.payload);
    if (d.kind === "COM_QUERY" || d.kind === "COM_INIT_DB") {
      queries.push({ kind: d.kind, sql: d.sql ?? "", ts: span.t0, durNs: span.dur, tid: span.tid });
    }
    cursor += 4 + pkt.payload.length;
  }
}
queries.sort((a, b) => a.ts - b.ts);
const reads = socks.filter(isMysqlClientRead).sort((a, b) => a.ts - b.ts);
let rttSum = 0, rttN = 0;
function tableOf(sql, kind) {
  if (kind === "COM_INIT_DB") return "session";
  if (/^\s*set\s/i.test(sql) || /sql_mode|@@session/i.test(sql)) return "session";
  const s = sql.toLowerCase();
  if (/wp_term_relationships|wp_term_taxonomy|wp_terms/.test(s)) return "wp_terms";
  if (/wp_comments|wp_commentmeta/.test(s)) return "wp_comments";
  if (/wp_users|wp_usermeta/.test(s)) return "wp_users";
  if (/wp_postmeta/.test(s)) return "wp_postmeta";
  if (/wp_posts|found_rows\s*\(/i.test(s)) return "wp_posts";
  if (/wp_options/.test(s)) return "wp_options";
  return "session";
}
function labelOf(q) {
  const sql = q.sql.replace(/\s+/g, " ").trim();
  if (q.kind === "COM_INIT_DB") return "INIT_DB wordpress";
  if (/^SET NAMES utf8mb4$/i.test(sql)) return "SET NAMES";
  if (/SET NAMES.*COLLATE/i.test(sql)) return "SET NAMES+collation";
  if (/SELECT @@SESSION\.sql_mode/i.test(sql)) return "SELECT sql_mode";
  if (/SET SESSION sql_mode/i.test(sql)) return "SET sql_mode";
  if (/autoload IN/i.test(sql)) return "autoload options";
  if (/option_name = 'WPLANG'/i.test(sql)) return "WPLANG";
  if (/theme_files_patterns|_transient_timeout_wp_theme/i.test(sql)) return "theme transients";
  if (/option_name = 'theme_switched'/i.test(sql)) return "theme_switched";
  if (/wp_posts\.ID = 4/i.test(sql)) return "post 4";
  const mObj = sql.match(/object_id IN \((\d+)\)/i);
  if (mObj) return `terms obj ${mObj[1]}`;
  if (/term_id IN \(1\)/i.test(sql)) return "term_id IN (1)";
  const mMeta = sql.match(/FROM wp_postmeta WHERE post_id IN \((\d+)\)/i);
  if (mMeta) return `postmeta ${mMeta[1]}`;
  if (/twentytwentyfive/i.test(sql)) return "theme tt5";
  if (/post_name IN \('single'/i.test(sql)) return "templates";
  if (/can_compress_scripts/i.test(sql)) return "can_compress";
  if (/post_name IN \('header'\)/i.test(sql)) return "header part";
  if (/post_type = 'wp_navigation'/i.test(sql)) return "navigation";
  if (/WHERE ID IN \(5\)/.test(sql)) return "posts ID 5";
  if (/post_type = 'page'/i.test(sql)) return "pages";
  if (/wp_global_styles/i.test(sql)) return "global styles";
  if (/post_date < '/i.test(sql)) return "prev post";
  if (/FROM wp_posts WHERE ID = 1/i.test(sql)) return "post 1";
  if (/post_date > '/i.test(sql)) return "next post";
  if (/wp_comments/i.test(sql)) return "comments 4";
  if (/SQL_CALC_FOUND_ROWS\s+wp_posts/i.test(sql)) return "recent posts";
  if (/FOUND_ROWS\(\)/i.test(sql)) return "FOUND_ROWS()";
  if (/FROM wp_usermeta/i.test(sql)) return "usermeta 1";
  if (/FROM wp_users/i.test(sql)) return "users 1";
  if (/post_name IN \('footer'\)/i.test(sql)) return "footer part";
  if (/option_name = 'site_logo'/i.test(sql)) return "site_logo";
  return sql.slice(0, 28);
}
queries.forEach((q, i) => {
  q.n = i + 1;
  q.tMs = rel(q.ts);
  const rd = reads.find((r) => r.tid === q.tid && r.ts >= q.ts);
  if (rd) {
    q.readMs = rel(rd.ts + rd.dur);
    q.rttMs = ((rd.ts + rd.dur) - q.ts) / 1e6;
    rttSum += q.rttMs;
    rttN++;
  } else {
    q.readMs = q.tMs + (q.durNs || 0) / 1e6;
    q.rttMs = (q.durNs || 0) / 1e6;
  }
  q.table = tableOf(q.sql, q.kind);
  q.label = labelOf(q);
});

const nginxClientWrites = socks
  .filter((s) => commGroup(s.comm) === "nginx" && s.op === "WRITE" && s.lport === 80 && s.ts >= t0)
  .sort((a, b) => a.ts - b.ts);
const reqRead = socks.find((s) => commGroup(s.comm) === "nginx" && s.op === "READ" && s.lport === 80 && s.ts >= t0);
const lastWrite = nginxClientWrites.at(-1);
const closeHttp = socks.find((s) => commGroup(s.comm) === "nginx" && s.op === "CLOSE" && s.lport === 80 && s.ts >= t0);
const fcgiWrite = socks
  .filter((s) => commGroup(s.comm) === "nginx" && s.op === "WRITE" && s.lport !== 80 && s.ts >= t0)
  .sort((a, b) => a.ts - b.ts)[0];

function laneOf(r) {
  const g = commGroup(r.comm);
  if (g === "nginx") return "nginx";
  if (g === "php-fpm") return "php-fpm";
  if (g === "mysqld") return r.comm === "one_connection" || String(r.comm).toLowerCase() === "one_connection" ? "mysqld" : "mysqld-bg";
  return null;
}

const after = (arr) => arr.filter((r) => r.ts >= t0 && rel(r.ts) <= 4000);

const sysOut = after(sys).map((s) => {
  const lane = laneOf(s);
  if (!lane) return null;
  return { lane, tMs: rel(s.ts), durMs: Math.max((s.dur || 0) / 1e6, 0), name: s.name, tid: s.tid };
}).filter(Boolean);

const sampOut = after(samples).map((s) => {
  const lane = laneOf(s);
  if (!lane) return null;
  return { lane, tMs: rel(s.ts), tid: s.tid };
}).filter(Boolean);

const phpSend = after(sys).filter((s) => commGroup(s.comm) === "php-fpm" && s.name === "sendto").map((s) => rel(s.ts));
const phpRecv = after(sys).filter((s) => commGroup(s.comm) === "php-fpm" && s.name === "recvfrom").map((s) => rel(s.ts));

// busiest 300 ms: maximize (query overlap * 40 + SYS starts)
function score(win) {
  const qn = queries.filter((q) => q.tMs < win + 300 && q.readMs > win).length;
  const sn = sysOut.filter((s) => s.tMs >= win && s.tMs < win + 300).length;
  return { qn, sn, sc: qn * 40 + sn };
}
let best = { win: 0, qn: 0, sn: 0, sc: -1 };
for (let t = 0; t <= 2500; t += 5) {
  const s = score(t);
  if (s.sc > best.sc) best = { win: t, ...s };
}

const tEnd = Math.max(rel(closeHttp?.ts ?? lastWrite?.ts ?? t0) + 5, queries.at(-1).readMs + 20, 100);

const data = {
  local: true,
  source: src,
  label: "local miniflare",
  captured: "2026-11-30 10:20 AM America/New_York",
  path: "/?p=4",
  title: "Kotel Post",
  http: {
    status: dump.status,
    wallMs: dump.wallMs,
    bodyBytes: dump.bodyBytes,
    acceptMs: 0,
    reqReadMs: reqRead ? rel(reqRead.ts) : null,
    fcgiBeginMs: fcgiWrite ? rel(fcgiWrite.ts) : null,
    firstQueryMs: queries[0]?.tMs ?? null,
    lastQueryMs: queries.at(-1)?.readMs ?? null,
    firstRespWriteMs: nginxClientWrites[0] ? rel(nginxClientWrites[0].ts) : null,
    lastRespWriteMs: lastWrite ? rel(lastWrite.ts) : null,
    closeMs: closeHttp ? rel(closeHttp.ts) : null,
    guestMs: closeHttp ? rel(closeHttp.ts) : (lastWrite ? rel(lastWrite.ts) : null),
  },
  queries: queries.map((q) => ({
    n: q.n, kind: q.kind, table: q.table, label: q.label,
    tMs: q.tMs, readMs: q.readMs, rttMs: q.rttMs,
  })),
  rttSumMs: rttSum,
  rttN,
  phpSendtoMs: phpSend,
  phpRecvfromMs: phpRecv,
  sys: sysOut,
  samples: sampOut,
  markers: [
    { tMs: 0, name: "ACCEPT" },
    reqRead ? { tMs: rel(reqRead.ts), name: "req READ" } : null,
    fcgiWrite ? { tMs: rel(fcgiWrite.ts), name: "FastCGI" } : null,
    { tMs: queries[0].tMs, name: "first SQL" },
    { tMs: queries.at(-1).readMs, name: "last SQL" },
    nginxClientWrites[0] ? { tMs: rel(nginxClientWrites[0].ts), name: "resp WRITE" } : null,
    closeHttp ? { tMs: rel(closeHttp.ts), name: "CLOSE" } : null,
  ].filter(Boolean),
  zoom: { startMs: best.win, endMs: best.win + 300, queries: best.qn, sys: best.sn },
  tEndMs: tEnd,
  verify: {
    runs: 6,
    matches: "34/34",
    mismatches: 0,
    note: "6 local runs (3 warm + 1 mislabelled-cold + P_S warm + real php-fpm-restart cold)",
  },
  innodb: { readRequests: 90, diskReads: 0 },
};
writeFileSync(out, JSON.stringify(data));
console.log(`queries=${queries.length} rttSum=${rttSum.toFixed(2)}ms guest=${data.http.guestMs?.toFixed(1)} wall=${dump.wallMs} zoom=${best.win}–${best.win + 300} (q=${best.qn} sys=${best.sn}) sys=${sysOut.length} samples=${sampOut.length} -> ${out}`);
