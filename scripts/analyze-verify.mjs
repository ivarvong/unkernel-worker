#!/usr/bin/env node
// Diff one kotel-verify dump against MariaDB general_log + STATUS, and report
// kwtel gaps plus MariaDB internal state (P_S / InnoDB / mysqld syscalls).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseKwtel, mysqlPackets, decodeCommand, isMysqlClientWrite, isMysqlClientRead, assignCopies,
} from "./decode-kotel.mjs";

const SYS_WRITE = new Set(["write", "writev", "sendto", "sendmsg", "sendmmsg", "sendfile", "pwrite64", "pwritev", "pwritev2"]);
const SYS_READ = new Set(["read", "readv", "recvfrom", "recvmsg", "pread64", "preadv", "preadv2"]);
const SYS_FILE = new Set(["pread64", "pwrite64", "preadv", "pwritev", "preadv2", "pwritev2", "fsync", "fdatasync", "openat", "openat2", "close"]);

function normSql(s) {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

function decodeQueries(dump) {
  const log = Buffer.from(dump.log, "base64");
  const copies = (dump.copies || []).map((c) => ({
    ts: c.ts, n: c.n, ret: c.ret, truncated: c.truncated, bytes: Buffer.from(c.b, "base64"),
  }));
  const parsed = parseKwtel(log);
  const { recs, comms, faults = [], samples = [] } = parsed;
  const socks = recs.filter((r) => r.kind === "SOCK");
  const writes = socks.filter(isMysqlClientWrite).sort((a, b) => a.ts - b.ts);
  assignCopies(writes, copies);
  const bySk = new Map();
  for (const w of writes) {
    if (!bySk.has(w.sk)) bySk.set(w.sk, { sk: w.sk, comm: w.comm, laddr: w.laddr, lport: w.lport, raddr: w.raddr, rport: w.rport, writes: [] });
    bySk.get(w.sk).writes.push(w);
  }
  const queries = [];
  const streams = [];
  for (const st of bySk.values()) {
    const buf = Buffer.concat(st.writes.map((w) => w.payload ?? Buffer.alloc(0)));
    const packets = mysqlPackets(buf);
    let off = 0;
    const writeSpans = [];
    for (const w of st.writes) {
      const n = (w.payload ?? Buffer.alloc(0)).length;
      writeSpans.push({ t0: w.ts, t1: w.ts + w.dur, dur: w.dur, comm: w.comm, tid: w.tid, from: off, to: off + n, fd: w.fd, copyCount: w.copyCount, ret: w.ret });
      off += n;
    }
    const tsAt = (byteOff) => writeSpans.find((x) => byteOff >= x.from && byteOff < x.to) || writeSpans.at(-1);
    let cursor = 0;
    const decoded = [];
    for (const pkt of packets) {
      if (pkt.incomplete) { decoded.push({ ...pkt, ts: tsAt(cursor)?.t0 }); break; }
      const span = tsAt(cursor);
      const d = decodeCommand(pkt.payload);
      decoded.push({ ...d, seq: pkt.seq, bytes: pkt.payload.length, ts: span?.t0, durNs: span?.dur, comm: span?.comm, tid: span?.tid, fd: span?.fd, copyCount: span?.copyCount });
      cursor += 4 + pkt.payload.length;
    }
    streams.push({ ...st, bytes: buf.length, writes: st.writes.length, packets: decoded.length, decoded });
    for (const d of decoded) {
      if (d.kind === "COM_QUERY" || d.kind === "COM_INIT_DB" || d.kind === "COM_STMT_PREPARE") {
        queries.push({ kind: d.kind, sql: d.sql ?? "", ts: d.ts, durNs: d.durNs, comm: d.comm, tid: d.tid, bytes: d.bytes, fd: d.fd });
      } else if (d.kind === "COM_STMT_EXECUTE") {
        queries.push({ kind: d.kind, sql: `/* EXECUTE stmt_id=${d.stmtId} */`, ts: d.ts, durNs: d.durNs, comm: d.comm, tid: d.tid, bytes: d.bytes, fd: d.fd });
      }
    }
  }
  queries.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  queries.forEach((q, i) => { q.n = i + 1; q.tRelMs = queries[0]?.ts ? (q.ts - queries[0].ts) / 1e6 : 0; q.durMs = (q.durNs ?? 0) / 1e6; });
  const reads = socks.filter(isMysqlClientRead).sort((a, b) => a.ts - b.ts);
  for (const q of queries) {
    const rd = reads.find((r) => r.tid === q.tid && r.ts >= (q.ts ?? 0));
    if (rd) { q.rttNs = (rd.ts + rd.dur) - q.ts; q.rttMs = q.rttNs / 1e6; }
  }
  return { log, copies, recs, comms, faults, samples, socks, writes, queries, streams };
}

function parseStatus(text) {
  const out = {};
  if (!text) return out;
  for (const line of String(text).split(/\n/)) {
    const m = line.match(/^([A-Za-z0-9_]+)\t(.+)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function parseGenlog(section) {
  const rows = [];
  if (!section) return rows;
  for (const line of section.split(/\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("CONCAT") || t === "---GENLOG---") continue;
    const parts = t.split("||");
    if (parts.length < 5) continue;
    const [event_time, user_host, thread_id, command_type, hex] = parts;
    let argument = "";
    try { argument = Buffer.from(hex, "hex").toString("utf8"); } catch { argument = hex; }
    rows.push({ event_time, user_host, thread_id, command_type, argument });
  }
  return rows;
}

function parsePsStmts(section) {
  const rows = [];
  if (!section) return rows;
  for (const line of section.split(/\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("CONCAT") || t.startsWith("---") || t.includes("ERROR") || t.includes("doesn't exist")) continue;
    const parts = t.split("||");
    if (parts.length < 6) continue;
    const [THREAD_ID, EVENT_ID, EVENT_NAME, DIGEST_TEXT, SQL_TEXT, ROWS_EXAMINED, ROWS_SENT, CREATED_TMP_TABLES, CREATED_TMP_DISK_TABLES, TIMER_WAIT, CURRENT_SCHEMA, MYSQL_ERRNO] = parts;
    rows.push({
      thread_id: THREAD_ID, event_id: EVENT_ID, event_name: EVENT_NAME,
      digest: DIGEST_TEXT, sql: SQL_TEXT, rows_examined: +ROWS_EXAMINED || 0,
      rows_sent: +ROWS_SENT || 0, tmp_tables: +CREATED_TMP_TABLES || 0,
      tmp_disk: +CREATED_TMP_DISK_TABLES || 0, timer_ps: TIMER_WAIT, schema: CURRENT_SCHEMA,
      errno: MYSQL_ERRNO,
    });
  }
  return rows;
}

function parseStages(section) {
  const rows = [];
  if (!section) return rows;
  for (const line of section.split(/\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("CONCAT") || t.startsWith("---") || t.includes("ERROR")) continue;
    const parts = t.split("||");
    if (parts.length < 4) continue;
    rows.push({ thread_id: parts[0], nesting: parts[1], event: parts[2], timer_ps: parts[3] });
  }
  return rows;
}

function splitMarkers(text) {
  const marks = ["---GENLOG---", "---INNODB---", "---PSTATUS---", "---PSTMTS---", "---PSTAGES---"];
  const pos = {};
  for (const m of marks) pos[m] = text.indexOf(m);
  const slice = (a, b) => {
    const i = pos[a];
    if (i < 0) return "";
    let end = text.length;
    for (const o of marks) {
      if (pos[o] > i && pos[o] < end) end = pos[o];
    }
    return text.slice(i + a.length, end);
  };
  const firstMark = marks.map((m) => pos[m]).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  const head = firstMark == null ? text : text.slice(0, firstMark);
  return {
    status: head,
    genlog: slice("---GENLOG---", "---INNODB---"),
    innodb: slice("---INNODB---", "---PSTATUS---"),
    pstatus: slice("---PSTATUS---", "---PSTMTS---"),
    pstmts: slice("---PSTMTS---", "---PSTAGES---"),
    pstages: slice("---PSTAGES---", ""),
  };
}

function isWpHost(h) {
  const s = String(h || "").toLowerCase();
  return s.includes("wp") && (s.includes("127.0.0.1") || s.includes("localhost"));
}

function isSqlEvent(row) {
  const c = String(row.command_type || "").toLowerCase().replace(/\s+/g, "");
  return c === "query" || c === "initdb" || c === "connect" || c === "quit" || c === "prepare" || c === "execute" || c === "close stmt" || c === "closestmt";
}

function logKind(row) {
  const c = String(row.command_type || "").toLowerCase().replace(/\s+/g, "");
  if (c === "query") return "COM_QUERY";
  if (c === "initdb") return "COM_INIT_DB";
  if (c === "prepare") return "COM_STMT_PREPARE";
  if (c === "execute") return "COM_STMT_EXECUTE";
  return row.command_type;
}

function commGroup(c) {
  const s = String(c || "").toLowerCase();
  // MariaDB names user threads "one_connection" and background threads ib_*, statement_timer, etc.
  if (
    s.includes("mariadb") || s.includes("mysqld") || s === "one_connection" ||
    s.startsWith("ib_") || s.includes("innodb") || s.includes("tpool") ||
    s === "statement_timer" || s.startsWith("aria") || s.includes("wsrep")
  ) return "mysqld";
  if (s.includes("php-fpm") || s === "php" || s.includes("php83")) return "php-fpm";
  if (s.includes("nginx")) return "nginx";
  if (!s || s === "?") return "unknown";
  return s.replace(/\s+/g, "_").slice(0, 24);
}

function applyPsComms(comms, osText) {
  // Map tgid/pid from `ps -o pid,...` so records whose SWITCH was cleared still get a name.
  if (!osText) return;
  for (const line of osText.split(/\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)/);
    if (!m) continue;
    const pid = +m[1], comm = m[3];
    if (!comms.has(pid)) comms.set(pid, comm);
  }
}

function looksPath(buf) {
  if (!buf || !buf.length || buf.length > 4096) return null;
  const z = buf.indexOf(0);
  const s = buf.subarray(0, z >= 0 ? z : buf.length).toString("utf8");
  if (!s || s.length < 2 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) return null;
  if (s.startsWith("/") || s.includes(".ibd") || s.includes("ibdata") || s.includes("ib_logfile") || s.includes("mysqld.sock") || s.includes(".frm") || s.includes("mysql")) return s;
  return null;
}

function analyze(dump, label = "run") {
  const dec = decodeQueries(dump);
  applyPsComms(dec.comms, dump.pre?.os || "");
  applyPsComms(dec.comms, dump.post?.os || "");
  for (const r of dec.recs) if (!r.comm || r.comm === "?") r.comm = dec.comms.get(r.tid) || dec.comms.get(r.tgid) || r.comm;
  for (const r of dec.faults) if (!r.comm || r.comm === "?") r.comm = dec.comms.get(r.tid) || dec.comms.get(r.tgid) || r.comm;
  for (const r of dec.samples) if (!r.comm || r.comm === "?") r.comm = dec.comms.get(r.tid) || dec.comms.get(r.tgid) || r.comm;

  const preParts = splitMarkers(dump.pre?.out || "");
  const postParts = splitMarkers(dump.post?.out || "");
  const preSt = parseStatus(preParts.status);
  const postSt = parseStatus(postParts.status || postParts.status);
  // Prefer post's head (STATUS before GENLOG)
  const statusPost = parseStatus(postParts.status);
  const deltas = {};
  const keys = new Set([...Object.keys(preSt), ...Object.keys(statusPost)]);
  for (const k of keys) {
    const a = Number(preSt[k]), b = Number(statusPost[k]);
    if (Number.isFinite(a) && Number.isFinite(b)) deltas[k] = b - a;
  }
  // Post admin connection: SET sql_log_off + SHOW GLOBAL STATUS, both after the render, both counted in post snapshot.
  const questionsAdj = (deltas.Questions ?? 0) - 2;
  const connectionsAdj = (deltas.Connections ?? 0) - 1;

  const allLog = parseGenlog(postParts.genlog);
  const wpLogAll = allLog.filter((r) => isWpHost(r.user_host));
  const wpSql = wpLogAll.filter((r) => {
    const c = String(r.command_type || "").toLowerCase().replace(/\s+/g, "");
    return c === "query" || c === "initdb" || c === "prepare" || c === "execute";
  });
  const otherLog = allLog.filter((r) => !isWpHost(r.user_host));

  const kotelList = dec.queries.map((q) => ({ n: q.n, kind: q.kind, sql: q.sql, norm: normSql(q.sql), ts: q.ts, durMs: q.durMs, rttMs: q.rttMs, comm: q.comm }));
  const logList = wpSql.map((r, i) => ({ n: i + 1, kind: logKind(r), sql: r.argument, norm: normSql(r.argument), thread_id: r.thread_id, event_time: r.event_time, command_type: r.command_type }));

  const mismatches = [];
  const nCmp = Math.max(kotelList.length, logList.length);
  let matches = 0;
  for (let i = 0; i < nCmp; i++) {
    const a = kotelList[i], b = logList[i];
    if (!a || !b) {
      mismatches.push({ i: i + 1, reason: !a ? "kotel missing" : "general_log missing", kotel: a || null, general_log: b || null });
      continue;
    }
    const kindOk = a.kind === b.kind || (a.kind === "COM_INIT_DB" && b.kind === "COM_INIT_DB");
    const sqlOk = a.norm === b.norm || (a.kind === "COM_INIT_DB" && a.norm === b.norm);
    if (kindOk && sqlOk) matches++;
    else mismatches.push({ i: i + 1, reason: "text/kind differ", kotel: { kind: a.kind, sql: a.sql }, general_log: { kind: b.kind, sql: b.sql } });
  }

  // ---- gaps ----
  const socks = dec.socks;
  const unix = socks.filter((s) => s.family === "UNIX" || s.familyId === 1);
  const inet3306 = socks.filter((s) => s.family === "INET" && (s.rport === 3306 || s.lport === 3306));
  const otherInet = socks.filter((s) => s.family === "INET" && s.rport !== 3306 && s.lport !== 3306 && s.rport !== 80 && s.lport !== 80);
  const http80 = socks.filter((s) => s.lport === 80 || s.rport === 80);
  const firstHttpEarly = http80.slice().sort((a, b) => a.ts - b.ts)[0];
  const tStart = firstHttpEarly ? firstHttpEarly.ts : 0; // internals from first :80 SOCK (nginx/kwtty)

  const mysqlClientFds = new Set(); // `${tid}:${fd}`
  const mysqlSk = new Set();
  for (const s of inet3306) {
    if (s.rport === 3306) {
      mysqlClientFds.add(`${s.tid}:${s.fd}`);
      mysqlSk.add(s.sk);
    }
  }

  const sysAll = dec.recs.filter((r) => r.kind === "SYS");
  const sys = sysAll.filter((r) => !tStart || r.ts >= tStart);
  const onMysqlFd = sys.filter((r) => mysqlClientFds.has(`${r.tid}:${r.a0}`));
  const writeLike = onMysqlFd.filter((r) => SYS_WRITE.has(r.name) && r.ret > 0);
  const writevSend = writeLike.filter((r) => r.name === "writev" || r.name === "sendmsg" || r.name === "sendto" || r.name === "sendmmsg" || r.name === "sendfile");
  // Payload coverage: SOCK WRITE already assigned copies. Also check SYS write/writev without SOCK?
  const sockWriteMysql = socks.filter(isMysqlClientWrite);
  const writesMissingPayload = sockWriteMysql.filter((w) => !w.payload || w.payload.length !== Number(w.ret));
  const writesZeroCopy = sockWriteMysql.filter((w) => w.copyCount === 0 && w.ret > 0);

  // First events for window timing
  const allTs = [
    ...dec.recs.map((r) => r.ts),
    ...dec.faults.map((r) => r.ts),
    ...dec.samples.map((r) => r.ts),
  ].filter(Boolean).sort((a, b) => a - b);
  const tMin = allTs[0] || 0;
  const firstHttp = http80.slice().sort((a, b) => a.ts - b.ts)[0];
  const firstAccept = socks.filter((s) => s.op === "ACCEPT" && (s.lport === 80 || s.rport === 80)).sort((a, b) => a.ts - b.ts)[0]
    || socks.filter((s) => s.op === "ACCEPT").sort((a, b) => a.ts - b.ts)[0];
  const firstHttpRead = http80.filter((s) => s.op === "READ").sort((a, b) => a.ts - b.ts)[0];
  const firstMysql = sockWriteMysql.sort((a, b) => a.ts - b.ts)[0];

  const windowBeforeNginx = firstHttp && tMin && firstHttp.ts - tMin > 5e6; // >5ms of records before HTTP? unusual
  const mysqlBeforeHttp = firstMysql && firstHttp && firstMysql.ts < firstHttp.ts;

  // openat path correlation via copy_from_user
  const fdPath = new Map(); // tgid:fd -> path
  const openSys = sys.filter((r) => r.name === "openat" || r.name === "openat2");
  for (const o of openSys) {
    if (o.ret < 0) continue;
    const t0 = o.ts, t1 = o.ts + Math.max(o.dur, 1) + 1000;
    let path = null;
    for (const c of dec.copies) {
      if (c.ts >= t0 && c.ts <= t1) {
        const p = looksPath(c.bytes);
        if (p) path = p;
      }
    }
    const key = `${o.tgid}:${o.ret}`;
    if (path) fdPath.set(key, path);
  }
  const closeSys = sys.filter((r) => r.name === "close");
  // Don't delete on close mid-window; keep last path.

  const ioByPath = {};
  const ioByComm = {};
  const fileSys = sys.filter((r) => SYS_FILE.has(r.name) || SYS_READ.has(r.name) || SYS_WRITE.has(r.name));
  for (const r of fileSys) {
    const g = commGroup(r.comm);
    ioByComm[g] ??= { n: 0, durNs: 0, byName: {} };
    ioByComm[g].n++;
    ioByComm[g].durNs += r.dur || 0;
    ioByComm[g].byName[r.name] ??= { n: 0, bytes: 0, durNs: 0 };
    ioByComm[g].byName[r.name].n++;
    ioByComm[g].byName[r.name].durNs += r.dur || 0;
    if (r.ret > 0 && (r.name.includes("read") || r.name.includes("write") || r.name.includes("pread") || r.name.includes("pwrite") || r.name === "sendfile")) {
      ioByComm[g].byName[r.name].bytes += r.ret;
    }
    const path = fdPath.get(`${r.tgid}:${r.a0}`) || (mysqlClientFds.has(`${r.tid}:${r.a0}`) ? "mysql-tcp:3306" : "fd:" + r.a0);
    const interesting = /ibdata|ib_logfile|\.ibd|mysqld\.sock|aria_log|ibtmp|undo/i.test(path) || r.name === "fsync" || r.name === "fdatasync" || r.name.includes("pread") || r.name.includes("pwrite") || r.name === "read" || r.name === "write" || r.name === "lseek" || r.name === "openat";
    if (g === "mysqld" && interesting) {
      const pk = path;
      ioByPath[pk] ??= { path: pk, n: 0, byName: {} };
      ioByPath[pk].n++;
      ioByPath[pk].byName[r.name] ??= { n: 0, bytes: 0, durNs: 0 };
      ioByPath[pk].byName[r.name].n++;
      ioByPath[pk].byName[r.name].durNs += r.dur || 0;
      if (r.ret > 0) ioByPath[pk].byName[r.name].bytes += r.ret;
    }
  }

  const faultsByComm = {};
  for (const f of dec.faults.filter((x) => !tStart || x.ts >= tStart)) {
    const g = commGroup(f.comm);
    faultsByComm[g] ??= { n: 0, major: 0, durNs: 0 };
    faultsByComm[g].n++;
    faultsByComm[g].durNs += f.dur || 0;
    if (f.flags & 0x10) faultsByComm[g].major++;
  }
  const samplesByComm = {};
  for (const s of dec.samples.filter((x) => !tStart || x.ts >= tStart)) {
    const g = commGroup(s.comm);
    samplesByComm[g] ??= 0;
    samplesByComm[g]++;
  }

  // mysqld threads in window
  const recsWin = dec.recs.filter((r) => !tStart || r.ts >= tStart);
  const mysqldTids = new Set(recsWin.filter((r) => commGroup(r.comm) === "mysqld").map((r) => r.tid));
  const phpTids = new Set(recsWin.filter((r) => commGroup(r.comm) === "php-fpm").map((r) => r.tid));
  const nginxTids = new Set(recsWin.filter((r) => commGroup(r.comm) === "nginx").map((r) => r.tid));

  // Correlate mysqld IO around each query: [q.ts, next.ts)
  const qIo = [];
  for (let i = 0; i < dec.queries.length; i++) {
    const q = dec.queries[i];
    const t0 = q.ts, t1 = dec.queries[i + 1]?.ts ?? (t0 + (q.rttNs || q.durNs || 0) + 2e6);
    const during = sys.filter((r) => commGroup(r.comm) === "mysqld" && r.ts >= t0 && r.ts < t1 && (r.name.includes("pread") || r.name.includes("pwrite") || r.name === "fsync" || r.name === "fdatasync" || r.name === "read" || r.name === "write" || r.name === "lseek"));
    const summary = {};
    for (const r of during) {
      const path = fdPath.get(`${r.tgid}:${r.a0}`) || ("fd:" + r.a0);
      summary[r.name] ??= { n: 0, bytes: 0 };
      summary[r.name].n++;
      if (r.ret > 0) summary[r.name].bytes += r.ret;
      summary._paths = summary._paths || new Set();
      summary._paths.add(path);
    }
    qIo.push({
      n: q.n, kind: q.kind, sql: q.sql.slice(0, 120), rttMs: q.rttMs,
      mysqldIo: Object.fromEntries(Object.entries(summary).filter(([k]) => k !== "_paths").map(([k, v]) => [k, v])),
      paths: summary._paths ? [...summary._paths] : [],
    });
  }

  const pstmts = parsePsStmts(postParts.pstmts);
  const pstages = parseStages(postParts.pstages);
  const pOn = /performance_schema\tON/i.test(postParts.pstatus) || pstmts.length > 0;

  // Match P_S rows to queries by normalized SQL
  const psBySql = new Map();
  for (const p of pstmts) {
    const k = normSql(p.sql || p.digest);
    if (!psBySql.has(k)) psBySql.set(k, []);
    psBySql.get(k).push(p);
  }
  const qWithPs = dec.queries.map((q) => {
    const list = psBySql.get(normSql(q.sql)) || [];
    const p = list.shift();
    return p ? { n: q.n, sql: q.sql, rows_examined: p.rows_examined, rows_sent: p.rows_sent, tmp_tables: p.tmp_tables, tmp_disk: p.tmp_disk, timer_ms: p.timer_ps ? Number(p.timer_ps) / 1e9 / 1e3 : null, event_name: p.event_name } : { n: q.n, sql: q.sql, ps: "no match" };
  });

  const innodb = postParts.innodb.trim();
  const bufPool = {};
  const mHit = innodb.match(/Buffer pool hit rate\s+([^\n]+)/);
  if (mHit) bufPool.hitRate = mHit[1].trim();
  const mReads = innodb.match(/Pages read\s+(\d+),\s*created\s+(\d+),\s*written\s+(\d+)/);
  if (mReads) bufPool.pagesRead = +mReads[1], bufPool.pagesCreated = +mReads[2], bufPool.pagesWritten = +mReads[3];

  const report = {
    local: true,
    label,
    http: { status: dump.status, wallMs: dump.wallMs, bodyBytes: dump.bodyBytes, bodyHead: (dump.bodyHead || "").slice(0, 200) },
    completeness: {
      kotelQueries: kotelList.length,
      generalLogWpSql: logList.length,
      generalLogWpAll: wpLogAll.length,
      generalLogOther: otherLog.length,
      matches,
      mismatches: mismatches.length,
      mismatchDetail: mismatches,
      statusDeltasRaw: deltas,
      questionsAdj,
      connectionsAdj,
      adminSubtract: { questions: 2, connections: 1, note: "post admin: SET sql_log_off + SHOW GLOBAL STATUS; Connections includes that admin connect" },
      preRc: dump.pre?.rc, postRc: dump.post?.rc,
    },
    gaps: {
      unixSocks: unix.length,
      unixOps: unix.reduce((m, s) => (m[s.op] = (m[s.op] || 0) + 1, m), {}),
      inet3306: inet3306.length,
      otherInet: otherInet.map((s) => ({ op: s.op, l: `${s.laddr}:${s.lport}`, r: `${s.raddr}:${s.rport}`, comm: s.comm, family: s.family })),
      http80: http80.length,
      sysOnMysqlFd: writeLike.map((r) => r.name).reduce((m, n) => (m[n] = (m[n] || 0) + 1, m), {}),
      writevSendmsgSendtoSendfileOnMysqlFd: writevSend.length,
      writevSendDetail: writevSend.slice(0, 20).map((r) => ({ name: r.name, ret: r.ret, tid: r.tid, fd: r.a0, comm: r.comm })),
      sockWritesMissingPayload: writesMissingPayload.length,
      sockWritesNoCopyFromUser: writesZeroCopy.length,
      copiesDropped: dump.copiesDropped,
      firstRecordTs: tMin,
      firstHttp: firstHttp ? { op: firstHttp.op, ts: firstHttp.ts, relMs: (firstHttp.ts - tMin) / 1e6, lport: firstHttp.lport, rport: firstHttp.rport, comm: firstHttp.comm } : null,
      firstAccept: firstAccept ? { op: firstAccept.op, ts: firstAccept.ts, relMs: (firstAccept.ts - tMin) / 1e6, lport: firstAccept.lport, comm: firstAccept.comm } : null,
      firstHttpRead: firstHttpRead ? { ts: firstHttpRead.ts, relMs: (firstHttpRead.ts - tMin) / 1e6, comm: firstHttpRead.comm } : null,
      firstMysqlWrite: firstMysql ? { ts: firstMysql.ts, relMs: (firstMysql.ts - tMin) / 1e6, comm: firstMysql.comm } : null,
      mysqlBeforeHttp: !!mysqlBeforeHttp,
      recordsBeforeHttpMs: firstHttp ? (firstHttp.ts - tMin) / 1e6 : null,
    },
    internals: {
      performanceSchema: pOn,
      pstatus: postParts.pstatus.trim(),
      pstmts: pstmts.length,
      pstages: pstages.length,
      perQueryPs: qWithPs,
      innodbBufferPool: bufPool,
      innodbStatusHead: innodb.slice(0, 4000),
      bufferPoolCounters: {
        pre: { read_requests: preSt.Innodb_buffer_pool_read_requests, reads: preSt.Innodb_buffer_pool_reads, data_reads: preSt.Innodb_data_reads, data_writes: preSt.Innodb_data_writes, log_writes: preSt.Innodb_log_writes, os_log_fsyncs: preSt.Innodb_os_log_fsyncs, rows_read: preSt.Innodb_rows_read },
        post: { read_requests: statusPost.Innodb_buffer_pool_read_requests, reads: statusPost.Innodb_buffer_pool_reads, data_reads: statusPost.Innodb_data_reads, data_writes: statusPost.Innodb_data_writes, log_writes: statusPost.Innodb_log_writes, os_log_fsyncs: statusPost.Innodb_os_log_fsyncs, rows_read: statusPost.Innodb_rows_read },
        delta: {
          read_requests: deltas.Innodb_buffer_pool_read_requests,
          reads: deltas.Innodb_buffer_pool_reads,
          data_reads: deltas.Innodb_data_reads,
          data_writes: deltas.Innodb_data_writes,
          log_writes: deltas.Innodb_log_writes,
          os_log_fsyncs: deltas.Innodb_os_log_fsyncs,
          rows_read: deltas.Innodb_rows_read,
          rows_inserted: deltas.Innodb_rows_inserted,
          tmp_tables: deltas.Created_tmp_tables,
          tmp_disk: deltas.Created_tmp_disk_tables,
        },
      },
      kwtel: {
        records: dec.recs.length,
        faults: dec.faults.length,
        samples: dec.samples.length,
        threads: { mysqld: mysqldTids.size, phpFpm: phpTids.size, nginx: nginxTids.size },
        samplesByComm,
        faultsByComm,
        ioByComm,
        mysqldIoByPath: ioByPath,
        perQueryMysqldIo: qIo,
      },
      osPre: dump.pre?.os || "",
      osPost: dump.post?.os || "",
    },
    kotelQueries: kotelList,
    generalLogWp: logList,
    generalLogOther: otherLog.slice(0, 50),
  };
  return report;
}

function fmtIo(byName) {
  if (!byName) return "(none)";
  return Object.entries(byName).map(([n, v]) => `${n}×${v.n}${v.bytes ? ` ${v.bytes}B` : ""}`).join(", ");
}

function markdown(report) {
  const c = report.completeness, g = report.gaps, inn = report.internals;
  const lines = [];
  lines.push(`# Completeness + MariaDB internals — ${report.label}`);
  lines.push("");
  lines.push("_Local miniflare / `cf dev` only. Not a production measurement._");
  lines.push("");
  lines.push("## Completeness");
  lines.push("");
  lines.push(`HTTP ${report.http.status} in ${report.http.wallMs} ms wall, ${report.http.bodyBytes} byte body.`);
  lines.push("");
  lines.push(`| source | count |`);
  lines.push(`|---|---|`);
  lines.push(`| kotel (COM_QUERY + COM_INIT_DB + prepares) | ${c.kotelQueries} |`);
  lines.push(`| general_log (wp@127.0.0.1 Query/Init DB/Prepare/Execute) | ${c.generalLogWpSql} |`);
  lines.push(`| general_log wp rows (all command types) | ${c.generalLogWpAll} |`);
  lines.push(`| general_log non-wp rows | ${c.generalLogOther} |`);
  lines.push(`| ordered text matches | ${c.matches} |`);
  lines.push(`| mismatches | ${c.mismatches} |`);
  lines.push(`| Questions delta (raw) | ${c.statusDeltasRaw.Questions ?? "n/a"} |`);
  lines.push(`| Questions delta (minus 2 post-admin stmts) | ${c.questionsAdj} |`);
  lines.push(`| Com_select delta | ${c.statusDeltasRaw.Com_select ?? "n/a"} |`);
  lines.push(`| Com_set_option delta | ${c.statusDeltasRaw.Com_set_option ?? "n/a"} |`);
  lines.push(`| Com_init_db / Com_change_db delta | ${c.statusDeltasRaw.Com_init_db ?? "n/a"} / ${c.statusDeltasRaw.Com_change_db ?? "n/a"} |`);
  lines.push(`| Connections delta (raw / minus 1 admin) | ${c.statusDeltasRaw.Connections ?? "n/a"} / ${c.connectionsAdj} |`);
  lines.push("");
  if (c.mismatchDetail.length) {
    lines.push("### Mismatches");
    lines.push("");
    for (const m of c.mismatchDetail) {
      lines.push(`- #${m.i} ${m.reason}`);
      if (m.kotel) lines.push(`  - kotel: ${m.kotel.kind || ""} ${normSql(m.kotel.sql || "").slice(0, 200)}`);
      if (m.general_log) lines.push(`  - general_log: ${m.general_log.kind || ""} ${normSql(m.general_log.sql || "").slice(0, 200)}`);
    }
    lines.push("");
  } else {
    lines.push("All ordered query texts matched between kotel and general_log for the wp connection.");
    lines.push("");
  }
  lines.push("### Gaps checked");
  lines.push("");
  lines.push(`- AF_UNIX SOCK records in the window: ${g.unixSocks}${g.unixSocks ? ` (${JSON.stringify(g.unixByCommOp || g.unixOps)})` : " (none)"}; AF_UNIX involving mysqld: ${g.unixToMysqld || 0} (WP uses TCP 127.0.0.1:3306; remaining UNIX is nginx↔php-fpm FastCGI)`);
  lines.push(`- INET SOCK on :3306: ${g.inet3306}`);
  lines.push(`- Other INET SOCK (not :80 / :3306): ${g.otherInet.length}${g.otherInet.length ? " — " + g.otherInet.slice(0, 8).map((s) => `${s.comm} ${s.op} ${s.l}→${s.r}`).join("; ") : ""}`);
  lines.push(`- write/writev/sendto/sendmsg/sendfile on mysql client fds: ${JSON.stringify(g.sysOnMysqlFd)}`);
  lines.push(`- writev/sendmsg/sendto/sendfile SYS on mysql client fds: ${g.writevSendmsgSendtoSendfileOnMysqlFd} (php-fpm uses sendto for the MySQL wire writes)`);
  lines.push(`- raw_copy_from_user coverage of those writes: SOCK WRITE rport=3306 with no copy payload: ${g.sockWritesNoCopyFromUser}; payload length ≠ ret: ${g.sockWritesMissingPayload}; copiesDropped: ${g.copiesDropped}. A zero here means sendto still went through raw_copy_from_user (no copy_from_iter / sendfile bypass observed).`);
  lines.push(`- First record → first :80 SOCK: ${g.recordsBeforeHttpMs == null ? "no :80 SOCK seen" : g.recordsBeforeHttpMs.toFixed(3) + " ms"} (${g.firstHttp ? g.firstHttp.op + " " + g.firstHttp.comm : "n/a"})`);
  lines.push(`- First ACCEPT: ${g.firstAccept ? g.firstAccept.comm + " +" + g.firstAccept.relMs.toFixed(3) + " ms lport=" + g.firstAccept.lport : "none in window"}`);
  lines.push(`- First mysql client WRITE: ${g.firstMysqlWrite ? g.firstMysqlWrite.comm + " +" + g.firstMysqlWrite.relMs.toFixed(3) + " ms" : "n/a"}`);
  lines.push(`- MySQL write before HTTP: ${g.mysqlBeforeHttp}`);
  lines.push("");
  lines.push("## MariaDB internal state (same render)");
  lines.push("");
  lines.push("### SQL-side");
  lines.push("");
  lines.push(`performance_schema: ${inn.performanceSchema ? "ON" : "OFF or unavailable"}`);
  if (inn.pstatus) lines.push("```\n" + inn.pstatus.trim() + "\n```");
  lines.push("");
  lines.push("Buffer pool / InnoDB counters (pre → post, delta):");
  lines.push("");
  const d = inn.bufferPoolCounters.delta;
  lines.push(`- Innodb_buffer_pool_read_requests: ${d.read_requests}`);
  lines.push(`- Innodb_buffer_pool_reads (disk): ${d.reads}`);
  const req = d.read_requests, rd = d.reads;
  if (req > 0) lines.push(`- implied hit rate this window: ${(((req - (rd || 0)) / req) * 100).toFixed(2)}%`);
  lines.push(`- Innodb_data_reads / writes: ${d.data_reads} / ${d.data_writes}`);
  lines.push(`- Innodb_log_writes / Innodb_os_log_fsyncs: ${d.log_writes} / ${d.os_log_fsyncs}`);
  lines.push(`- Innodb_rows_read / inserted: ${d.rows_read} / ${d.rows_inserted}`);
  lines.push(`- Created_tmp_tables / disk: ${d.tmp_tables} / ${d.tmp_disk}`);
  if (inn.innodbBufferPool.hitRate) lines.push(`- SHOW ENGINE INNODB STATUS buffer pool hit rate: ${inn.innodbBufferPool.hitRate}`);
  if (inn.innodbBufferPool.pagesRead != null) lines.push(`- InnoDB pages read/created/written (cumulative in status): ${inn.innodbBufferPool.pagesRead}/${inn.innodbBufferPool.pagesCreated}/${inn.innodbBufferPool.pagesWritten}`);
  lines.push("");
  if (inn.performanceSchema && inn.perQueryPs.some((x) => x.rows_examined != null)) {
    lines.push("Per-query performance_schema (history_long), correlated by SQL text:");
    lines.push("");
    lines.push("| # | rows_examined | rows_sent | tmp | tmp_disk | timer_ms | sql |");
    lines.push("|---:|---:|---:|---:|---:|---:|---|");
    for (const q of inn.perQueryPs) {
      if (q.ps === "no match") lines.push(`| ${q.n} | — | — | — | — | — | ${(normSql(q.sql).slice(0, 80))} |`);
      else lines.push(`| ${q.n} | ${q.rows_examined} | ${q.rows_sent} | ${q.tmp_tables} | ${q.tmp_disk} | ${q.timer_ms == null ? "—" : q.timer_ms.toFixed(3)} | ${normSql(q.sql).slice(0, 80)} |`);
    }
    lines.push("");
  } else if (!inn.performanceSchema) {
    lines.push("performance_schema was not available in this 96 MiB guest (see try log); InnoDB / buffer pool and kwtel still collected.");
    lines.push("");
  }
  lines.push("### Kernel-side (kwtel only)");
  lines.push("");
  const k = inn.kwtel;
  lines.push(`kwtel records in window: ${k.records} SYS+SOCK, ${k.faults} FAULT, ${k.samples} kprof SAMPLE/SAMPLE_REF.`);
  lines.push(`Threads seen: mysqld ${k.threads.mysqld}, php-fpm ${k.threads.phpFpm}, nginx ${k.threads.nginx}.`);
  lines.push("");
  lines.push("kprof samples by comm group (KPROF_PERIOD=1000000 user instructions/sample):");
  lines.push("");
  for (const [gname, n] of Object.entries(k.samplesByComm).sort((a, b) => b[1] - a[1])) lines.push(`- ${gname}: ${n}`);
  if (!Object.keys(k.samplesByComm).length) lines.push("- (no samples in this window)");
  lines.push("");
  lines.push("Page faults by comm group:");
  lines.push("");
  for (const [gname, v] of Object.entries(k.faultsByComm).sort((a, b) => b[1].n - a[1].n)) lines.push(`- ${gname}: ${v.n} faults (${v.major} major), ${(v.durNs / 1e6).toFixed(3)} ms total fault dur`);
  if (!Object.keys(k.faultsByComm).length) lines.push("- (no FAULT records)");
  lines.push("");
  lines.push("Syscall tallies by comm group (selected):");
  lines.push("");
  for (const gname of ["mysqld", "php-fpm", "nginx", "unknown"]) {
    const v = k.ioByComm[gname];
    if (!v) continue;
    lines.push(`- ${gname}: ${v.n} recorded SYS, ${(v.durNs / 1e6).toFixed(3)} ms dur — ${fmtIo(v.byName)}`);
  }
  lines.push("");
  lines.push("mysqld pread/pwrite/fsync attributed to paths (openat pathname from copy_from_user in the same syscall window; unmapped fds stay as fd:N):");
  lines.push("");
  const paths = Object.values(k.mysqldIoByPath);
  if (!paths.length) lines.push("- (none attributed)");
  for (const p of paths.sort((a, b) => b.n - a.n)) lines.push(`- ${p.path}: ${fmtIo(p.byName)}`);
  lines.push("");
  lines.push("Per-query mysqld IO in [query, next query) (kwtel):");
  lines.push("");
  for (const q of k.perQueryMysqldIo) {
    const io = fmtIo(q.mysqldIo);
    if (io === "(none)") continue;
    lines.push(`- #${q.n} rtt=${q.rttMs == null ? "?" : q.rttMs.toFixed(2)} ms ${io} paths=${q.paths.join(",") || "—"} :: ${normSql(q.sql).slice(0, 90)}`);
  }
  lines.push("");
  if (inn.osPost) {
    lines.push("Guest memory / processes after the render:");
    lines.push("");
    lines.push("```");
    lines.push(inn.osPost.trim().slice(0, 2500));
    lines.push("```");
    lines.push("");
  }
  return lines.join("\n");
}

export { analyze, markdown, normSql };

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
const src = process.argv[2];
const outDir = process.argv[3] || (src ? dirname(src) : ".");
const label = process.argv[4] || "run";
if (!src) { console.error("usage: analyze-verify.mjs dump.json [outDir] [label]"); process.exit(2); }
const dump = JSON.parse(readFileSync(src, "utf8"));
const report = analyze(dump, label);
mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}/verify.json`, JSON.stringify(report, null, 2));
writeFileSync(`${outDir}/verify.md`, markdown(report));
writeFileSync(`${outDir}/pre.sql.txt`, dump.pre?.out || "");
writeFileSync(`${outDir}/post.sql.txt`, dump.post?.out || "");
console.log(`${label}: kotel=${report.completeness.kotelQueries} genlog=${report.completeness.generalLogWpSql} match=${report.completeness.matches} mismatch=${report.completeness.mismatches} Qadj=${report.completeness.questionsAdj} P_S=${report.internals.performanceSchema}`);
}
