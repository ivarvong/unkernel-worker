#!/usr/bin/env node
// Decode a /vm/<id>/kotel dump: kwtel SYS/SOCK records and the kernel's DATA records
// (kwtel v2 data_cap: the first bytes of each socket read and write) → ordered MySQL
// COM_QUERY (and friends) for one WordPress GET.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const TEL = {
  PAD: 0, SAMPLE: 1, SWITCH: 2, EXEC: 3, MMAP: 4, SYS: 5, FAULT: 6, VM: 7, SOCK: 8, BLK: 9,
  CLONE: 10, EXIT: 11, COUNTERS: 12, BOOT: 13, DATA: 14, PATH: 15, STACK: 100, SAMPLE_REF: 101,
};
const SOCK_OP = { 1: "ACCEPT", 2: "CONNECT", 3: "READ", 4: "WRITE", 5: "CLOSE", 6: "SHUTDOWN" };
const AF = { 1: "UNIX", 2: "INET", 10: "INET6" };
const SYS = {
  17: "getcwd", 21: "epoll_ctl", 22: "epoll_pwait", 25: "fcntl", 29: "ioctl",
  48: "faccessat", 49: "chdir", 56: "openat", 57: "close", 61: "waitid", 62: "lseek",
  63: "read", 64: "write", 65: "readv", 66: "writev", 67: "pread64", 68: "pwrite64",
  69: "preadv", 70: "pwritev", 71: "sendfile", 73: "getdents64", 79: "newfstatat", 80: "fstat",
  82: "fsync", 83: "fdatasync", 96: "set_tid_address", 98: "futex", 103: "statfs",
  134: "rt_sigprocmask", 135: "rt_sigtimedwait", 167: "prctl", 172: "gettid?", 178: "gettid",
  198: "socket", 204: "listen", 205: "getsockname", 208: "setsockopt", 209: "getsockopt",
  215: "clock_gettime", 220: "clone", 222: "mmap", 278: "getrandom",
  203: "connect", 202: "accept", 206: "sendto", 207: "recvfrom",
  210: "shutdown", 211: "sendmsg", 212: "recvmsg", 242: "accept4", 269: "sendmmsg",
  286: "preadv2", 287: "pwritev2", 437: "openat2",
};
const COM = {
  0x01: "COM_QUIT", 0x02: "COM_INIT_DB", 0x03: "COM_QUERY", 0x04: "COM_FIELD_LIST",
  0x07: "COM_STATISTICS", 0x08: "COM_PROCESS_INFO", 0x09: "COM_PROCESS_KILL",
  0x0a: "COM_DEBUG", 0x0b: "COM_PING", 0x0c: "COM_CHANGE_USER", 0x0d: "COM_BINLOG_DUMP",
  0x0e: "COM_TABLE_DUMP", 0x0f: "COM_CONNECT_OUT", 0x10: "COM_REGISTER_SLAVE",
  0x11: "COM_STMT_PREPARE", 0x12: "COM_STMT_EXECUTE", 0x13: "COM_STMT_SEND_LONG_DATA",
  0x14: "COM_STMT_CLOSE", 0x15: "COM_STMT_RESET", 0x16: "COM_SET_OPTION",
  0x17: "COM_STMT_FETCH", 0x19: "COM_RESET_CONNECTION",
};
const HDR = 16;

export function cstr(u8, off, n) {
  let e = off;
  while (e < off + n && u8[e]) e++;
  return new TextDecoder().decode(u8.subarray(off, e));
}
export function ipv4(n) {
  // stored in network order as a u32 little-read from memory (sk_daddr is __be32)
  const b = n >>> 0;
  return `${b & 255}.${(b >>> 8) & 255}.${(b >>> 16) & 255}.${(b >>> 24) & 255}`;
}

export function parseKwtel(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const recs = [];
  const faults = [];
  const samples = [];
  const comms = new Map(); // tid -> comm
  const lastSock = new Map(); // tid -> its last SOCK record (a DATA record follows it)
  const lastSys = new Map(); // tid -> its last SYS record (a PATH record follows it)
  let dataRecs = 0, dataTruncated = 0;
  for (let p = 0; p + HDR <= buf.length; ) {
    const type = dv.getUint16(p, true);
    const len = dv.getUint16(p + 2, true);
    if (len < HDR || p + len > buf.length) break;
    const tid = dv.getUint32(p + 4, true);
    const ts = Number(dv.getBigUint64(p + 8, true));
    const b = p + HDR;
    if (type === TEL.DATA) {
      // struct kw_tel_data: sk u64, tgid u32, fd u32, ret s64, op u16, caplen u16, nr u32, then caplen bytes.
      dataRecs++;
      const s = lastSock.get(tid);
      const sk = dv.getBigUint64(b, true).toString(16);
      const ret = Number(dv.getBigInt64(b + 16, true));
      const caplen = dv.getUint16(b + 26, true);
      if (s && s.sk === sk && !s.payload) {
        // Pad a capped head with zeros to the bytes the call moved, so MySQL packet framing stays aligned.
        const payload = Buffer.alloc(Math.max(ret, caplen));
        payload.set(buf.subarray(b + 32, b + 32 + caplen));
        s.payload = payload;
        s.truncated = caplen < ret;
        if (s.truncated) dataTruncated++;
      }
      lastSock.delete(tid);
    } else if (type === TEL.PATH) {
      const s = lastSys.get(tid);
      if (s && s.ts === ts) s.path = new TextDecoder().decode(buf.subarray(b + 16, b + 16 + dv.getUint32(b + 12, true)));
      lastSys.delete(tid);
    } else if (type === TEL.SWITCH) {
      const next = dv.getUint32(b, true);
      comms.set(next, cstr(buf, b + 32, 16));
    } else if (type === TEL.EXEC) {
      comms.set(tid, cstr(buf, b + 8, 16));
    } else if (type === TEL.SYS) {
      lastSys.set(tid, recs[recs.push({
        kind: "SYS", ts, tid, tgid: dv.getUint32(b + 4, true),
        nr: dv.getUint32(b, true), name: SYS[dv.getUint32(b, true)] ?? `sys_${dv.getUint32(b, true)}`,
        ret: Number(dv.getBigInt64(b + 8, true)),
        dur: Number(dv.getBigUint64(b + 16, true)),
        a0: Number(dv.getBigUint64(b + 24, true)),
        a2: Number(dv.getBigUint64(b + 32, true)),
      }) - 1]);
    } else if (type === TEL.SOCK) {
      lastSock.set(tid, recs[recs.push({
        kind: "SOCK", ts, tid,
        op: SOCK_OP[dv.getUint16(b, true)] ?? String(dv.getUint16(b, true)),
        opId: dv.getUint16(b, true),
        family: AF[dv.getUint16(b + 2, true)] ?? String(dv.getUint16(b + 2, true)),
        familyId: dv.getUint16(b + 2, true),
        fd: dv.getUint32(b + 4, true),
        ret: Number(dv.getBigInt64(b + 8, true)),
        dur: Number(dv.getBigUint64(b + 16, true)),
        sk: dv.getBigUint64(b + 24, true).toString(16),
        peer: dv.getBigUint64(b + 32, true).toString(16),
        ino: Number(dv.getBigUint64(b + 40, true)),
        laddr: ipv4(dv.getUint32(b + 48, true)),
        raddr: ipv4(dv.getUint32(b + 52, true)),
        lport: dv.getUint16(b + 56, true),
        rport: dv.getUint16(b + 58, true),
        tgid: dv.getUint32(b + 60, true),
      }) - 1]);
    } else if (type === TEL.FAULT) {
      faults.push({
        kind: "FAULT", ts, tid,
        addr: Number(dv.getBigUint64(b, true)),
        dur: Number(dv.getBigUint64(b + 8, true)),
        pc: Number(dv.getBigUint64(b + 16, true)),
        flags: dv.getUint32(b + 24, true),
        tgid: dv.getUint32(b + 28, true),
      });
    } else if (type === TEL.SAMPLE || type === TEL.SAMPLE_REF) {
      samples.push({
        kind: type === TEL.SAMPLE ? "SAMPLE" : "SAMPLE_REF",
        ts, tid, tgid: dv.getUint32(b, true),
      });
    }
    p += len;
  }
  for (const r of recs) r.comm = comms.get(r.tid) || comms.get(r.tgid) || "?";
  for (const r of faults) r.comm = comms.get(r.tid) || comms.get(r.tgid) || "?";
  for (const r of samples) r.comm = comms.get(r.tid) || comms.get(r.tgid) || "?";
  return { recs, comms, faults, samples, dataRecs, dataTruncated };
}

export function mysqlPackets(buf) {
  const out = [];
  let i = 0;
  while (i + 4 <= buf.length) {
    const len = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16);
    const seq = buf[i + 3];
    if (i + 4 + len > buf.length) {
      out.push({ seq, incomplete: true, have: buf.length - i, want: 4 + len });
      break;
    }
    out.push({ seq, payload: buf.subarray(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  return out;
}

export function decodeCommand(payload) {
  if (!payload || !payload.length) return { kind: "empty" };
  const cmd = payload[0];
  const name = COM[cmd] ?? `COM_0x${cmd.toString(16)}`;
  if (cmd === 0x03 || cmd === 0x02) {
    return { kind: name, sql: new TextDecoder("utf-8", { fatal: false }).decode(payload.subarray(1)) };
  }
  if (cmd === 0x11) {
    return { kind: name, sql: new TextDecoder("utf-8", { fatal: false }).decode(payload.subarray(1)) };
  }
  if (cmd === 0x12) {
    // COM_STMT_EXECUTE: stmt-id u32 le, flags, iteration, then params
    const id = payload.length >= 5 ? (payload[1] | (payload[2] << 8) | (payload[3] << 16) | (payload[4] << 24)) >>> 0 : null;
    return { kind: name, stmtId: id, hex: Buffer.from(payload).toString("hex") };
  }
  if (cmd === 0x16) {
    const v = payload.length >= 3 ? payload[1] | (payload[2] << 8) : null;
    return { kind: name, option: v };
  }
  if (cmd === 0x01 || cmd === 0x0b || cmd === 0x19 || cmd === 0x14) return { kind: name };
  // handshake response (seq often 1) starts with capability flags, not a COM_*
  return { kind: name, hex: Buffer.from(payload.subarray(0, 32)).toString("hex"), len: payload.length };
}

export function isMysqlClientWrite(s) {
  // Client → mysqld only. lport===3306 would be the server writing result sets,
  // which must not be parsed as COM_QUERY.
  return s.kind === "SOCK" && s.op === "WRITE" && s.ret > 0 && s.rport === 3306;
}
export function isMysqlClientRead(s) {
  return s.kind === "SOCK" && s.op === "READ" && s.ret > 0 && s.rport === 3306;
}

function main() {
  const src = process.argv[2];
  const outDir = process.argv[3] || dirname(src);
  if (!src) { console.error("usage: decode-kotel.mjs dump.json [outDir]"); process.exit(2); }
  const dump = JSON.parse(readFileSync(src, "utf8"));
  const log = Buffer.from(dump.log, "base64");
  const { recs, comms, dataRecs, dataTruncated } = parseKwtel(log);
  const socks = recs.filter((r) => r.kind === "SOCK");
  const mysqlSocks = socks.filter((s) => s.rport === 3306 || s.lport === 3306);
  const writes = socks.filter(isMysqlClientWrite).sort((a, b) => a.ts - b.ts);

  // Reassemble per socket identity (sk) in time order, parse packets.
  const bySk = new Map();
  for (const w of writes) {
    const k = w.sk;
    if (!bySk.has(k)) bySk.set(k, { sk: k, comm: w.comm, laddr: w.laddr, lport: w.lport, raddr: w.raddr, rport: w.rport, writes: [] });
    bySk.get(k).writes.push(w);
  }

  const queries = [];
  const streams = [];
  for (const st of bySk.values()) {
    const buf = Buffer.concat(st.writes.map((w) => w.payload ?? Buffer.alloc(0)));
    const packets = mysqlPackets(buf);
    const decoded = [];
    // Walk writes to attribute timestamps: consume packets from the concatenated
    // buffer, assign ts of the write that contained the packet's first byte.
    let offset = 0;
    const writeSpans = [];
    let off = 0;
    for (const w of st.writes) {
      const n = (w.payload ?? Buffer.alloc(0)).length;
      writeSpans.push({ t0: w.ts, t1: w.ts + w.dur, dur: w.dur, comm: w.comm, tid: w.tid, from: off, to: off + n });
      off += n;
    }
    const tsAt = (byteOff) => {
      const s = writeSpans.find((x) => byteOff >= x.from && byteOff < x.to) || writeSpans.at(-1);
      return s;
    };
    let cursor = 0;
    for (const pkt of packets) {
      if (pkt.incomplete) { decoded.push({ ...pkt, ts: tsAt(cursor)?.t0 }); break; }
      const span = tsAt(cursor);
      const d = decodeCommand(pkt.payload);
      decoded.push({ ...d, seq: pkt.seq, bytes: pkt.payload.length, ts: span?.t0, durNs: span?.dur, comm: span?.comm, tid: span?.tid });
      cursor += 4 + pkt.payload.length;
    }
    streams.push({ ...st, bytes: buf.length, writes: st.writes.length, packets: decoded.length, decoded });
    for (const d of decoded) {
      if (d.kind === "COM_QUERY" || d.kind === "COM_INIT_DB" || d.kind === "COM_STMT_PREPARE") {
        queries.push({
          n: 0,
          kind: d.kind,
          sql: d.sql ?? "",
          ts: d.ts,
          durNs: d.durNs,
          comm: d.comm,
          tid: d.tid,
          bytes: d.bytes,
        });
      } else if (d.kind === "COM_STMT_EXECUTE") {
        queries.push({ n: 0, kind: d.kind, sql: `/* EXECUTE stmt_id=${d.stmtId} */`, ts: d.ts, durNs: d.durNs, comm: d.comm, tid: d.tid, bytes: d.bytes });
      }
    }
  }
  queries.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  queries.forEach((q, i) => { q.n = i + 1; q.tRelMs = queries[0]?.ts ? (q.ts - queries[0].ts) / 1e6 : 0; q.durMs = (q.durNs ?? 0) / 1e6; });

  // DB time: sum of write syscall durations for query packets, plus if possible
  // the time until the following READ on the same socket (result). We report
  // both the write-dur sum (lower bound, often tiny) and write-to-next-read.
  const reads = socks.filter(isMysqlClientRead).sort((a, b) => a.ts - b.ts);
  let rttSum = 0, rttN = 0;
  for (const q of queries) {
    const rd = reads.find((r) => r.sk === streams.find((s) => s.decoded.some((d) => d.ts === q.ts))?.sk && r.ts >= (q.ts ?? 0));
    // simpler: first READ after this query ts on any mysql sock of same tid
    const rd2 = reads.find((r) => r.tid === q.tid && r.ts >= (q.ts ?? 0));
    const rdU = rd2;
    if (rdU) {
      q.rttNs = (rdU.ts + rdU.dur) - q.ts;
      q.rttMs = q.rttNs / 1e6;
      rttSum += q.rttNs; rttN++;
    }
  }

  const report = {
    local: true,
    source: src,
    http: { status: dump.status, wallMs: dump.wallMs, bodyBytes: dump.bodyBytes, bodyHead: dump.bodyHead },
    kwtel: {
      logBytes: log.length,
      records: recs.length,
      sock: socks.length,
      mysqlSock: mysqlSocks.length,
      mysqlWrites: writes.length,
      dataRecords: dataRecs,
      dataTruncated,
      writesWithoutData: writes.filter((w) => !w.payload).length,
      stats: dump.stats,
    },
    streams: streams.map((s) => ({ sk: s.sk, comm: s.comm, endpoint: `${s.laddr}:${s.lport}->${s.raddr}:${s.rport}`, writes: s.writes, bytes: s.bytes, packets: s.packets })),
    count: queries.length,
    totalWriteDurMs: queries.reduce((a, q) => a + (q.durMs ?? 0), 0),
    totalRttMs: rttSum / 1e6,
    rttQueries: rttN,
    queries,
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(`${outDir}/queries.json`, JSON.stringify(report, null, 2));
  const text = [
    `# WordPress post-render SQL (local, kwtel/kotel only)`,
    ``,
    `HTTP ${dump.status} in ${dump.wallMs} ms, body ${dump.bodyBytes} bytes.`,
    `kwtel records: ${recs.length} (SOCK ${socks.length}, MySQL SOCK ${mysqlSocks.length}, writes ${writes.length}).`,
    `DATA records: ${dataRecs} (capped heads: ${dataTruncated}; MySQL writes without one: ${report.kwtel.writesWithoutData}).`,
    `Queries: ${queries.length}. Sum of write syscall durs: ${report.totalWriteDurMs.toFixed(3)} ms. Sum of write-to-result-read: ${report.totalRttMs.toFixed(3)} ms (${rttN} queries).`,
    ``,
    ...queries.map((q) => `${String(q.n).padStart(3, " ")}. [${(q.tRelMs).toFixed(2)} ms, syscall ${q.durMs.toFixed(3)} ms${q.rttMs != null ? `, rtt ${q.rttMs.toFixed(3)} ms` : ""}] ${q.kind}\n${q.sql}`),
    ``,
  ].join("\n");
  writeFileSync(`${outDir}/queries.txt`, text);
  // slim csv for the timeline
  writeFileSync(`${outDir}/queries.csv`, ["n,tRelMs,durMs,rttMs,kind,sql", ...queries.map((q) => `${q.n},${q.tRelMs},${q.durMs},${q.rttMs ?? ""},${q.kind},"${(q.sql || "").replaceAll('"', '""')}"`)].join("\n"));
  console.log(text);
  console.log(`wrote ${outDir}/queries.json ${outDir}/queries.txt ${outDir}/queries.csv`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
