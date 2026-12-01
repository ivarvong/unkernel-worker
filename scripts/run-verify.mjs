#!/usr/bin/env node
// Drive 3 warm + 1 cold kotel-verify captures against the local web kernel.
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { analyze, markdown } from "./analyze-verify.mjs";

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = process.env.ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "..");
const url = process.env.URL;
const token = process.env.RUN_TOKEN;
if (!url || !token) { console.error("set URL and RUN_TOKEN"); process.exit(2); }
const vm = process.argv[2] || "wp1";
const outRoot = process.argv[3] || `${root}/out/verify`;
const auth = { authorization: `Bearer ${token}` };
const path = "/?p=4";

function log(...a) { console.error(new Date().toISOString(), ...a); }

async function guestExec(cmd, timeoutMs = 60000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs + 15000);
  try {
    const r = await fetch(`${url}/vm/${vm}/guest-exec`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ cmd, timeoutMs }),
      signal: ac.signal,
    });
    const txt = await r.text();
    let j;
    try { j = JSON.parse(txt); } catch { j = { rc: -2, out: txt.slice(0, 4000), http: r.status }; }
    j.http = r.status;
    return j;
  } finally { clearTimeout(t); }
}

async function kotelVerify(timeoutMs = 180000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`${url}/vm/${vm}/kotel-verify?path=${encodeURIComponent(path)}`, {
      method: "POST", headers: auth, signal: ac.signal,
    });
    const txt = await r.text();
    if (!r.ok) return { _error: true, status: r.status, body: txt.slice(0, 4000) };
    return JSON.parse(txt);
  } finally { clearTimeout(t); }
}

function saveDump(dir, dump) {
  mkdirSync(dir, { recursive: true });
  // The dump: kwtel log (with DATA records) + the general_log / STATUS snapshots
  writeFileSync(`${dir}/dump.json`, JSON.stringify(dump));
  const report = analyze(dump, dir.split("/").pop());
  writeFileSync(`${dir}/verify.json`, JSON.stringify(report, null, 2));
  writeFileSync(`${dir}/verify.md`, markdown(report));
  writeFileSync(`${dir}/pre.sql.txt`, dump.pre?.out || "");
  writeFileSync(`${dir}/post.sql.txt`, dump.post?.out || "");
  if (dump.pre?.os) writeFileSync(`${dir}/pre.os.txt`, dump.pre.os);
  if (dump.post?.os) writeFileSync(`${dir}/post.os.txt`, dump.post.os);
  return report;
}

const TRY_PS = `set -e
cp -a /data/web/my.cnf /data/web/my.cnf.bak-ps || true
# Enable a small performance_schema footprint if this 96 MiB guest can take it.
sed -i 's/performance_schema=OFF/performance_schema=ON/' /data/web/my.cnf
if ! grep -q performance_schema_events_statements_history_long_size /data/web/my.cnf; then
  cat >> /data/web/my.cnf << 'CNF'
performance_schema_consumer_events_statements_current=ON
performance_schema_consumer_events_statements_history=ON
performance_schema_consumer_events_statements_history_long=ON
performance_schema_consumer_events_stages_current=ON
performance_schema_consumer_events_stages_history=ON
performance_schema_consumer_events_stages_history_long=ON
performance_schema_events_statements_history_size=10
performance_schema_events_statements_history_long_size=200
performance_schema_events_stages_history_size=10
performance_schema_events_stages_history_long_size=200
performance_schema_max_sql_text_length=2048
performance_schema_max_thread_instances=32
performance_schema_max_table_handles=64
performance_schema_max_table_instances=64
CNF
fi
echo "--- my.cnf ---"
cat /data/web/my.cnf
echo "---FREE before restart---"
free -m
mysqladmin --socket=/run/mysqld/mysqld.sock -u root shutdown || true
for i in $(seq 1 20); do mysqladmin --socket=/run/mysqld/mysqld.sock ping >/dev/null 2>&1 || break; sleep 0.25; done
mysqld --defaults-file=/data/web/my.cnf --user=mysql >>/data/log/mysql.log 2>&1 &
ok=0
for i in $(seq 1 40); do
  if mysqladmin --socket=/run/mysqld/mysqld.sock ping >/dev/null 2>&1; then ok=1; break; fi
  sleep 0.5
done
echo "---FREE after restart---"
free -m
if [ "$ok" != 1 ]; then
  echo "P_S START FAILED"
  tail -n 80 /data/log/mysql.log || true
  cp -a /data/web/my.cnf.bak-ps /data/web/my.cnf || true
  mysqld --defaults-file=/data/web/my.cnf --user=mysql >>/data/log/mysql.log 2>&1 &
  for i in $(seq 1 40); do mysqladmin --socket=/run/mysqld/mysqld.sock ping >/dev/null 2>&1 && break; sleep 0.5; done
  exit 2
fi
mysql --socket=/run/mysqld/mysqld.sock -u root --batch -e "SHOW VARIABLES WHERE Variable_name IN ('performance_schema','performance_schema_events_statements_history_long_size');"
mysql --socket=/run/mysqld/mysqld.sock -u root --batch -e "UPDATE performance_schema.setup_consumers SET ENABLED='YES' WHERE NAME LIKE '%history%'; UPDATE performance_schema.setup_instruments SET ENABLED='YES', TIMED='YES' WHERE NAME LIKE 'statement/%' OR NAME LIKE 'stage/%'; SELECT NAME,ENABLED FROM performance_schema.setup_consumers;" || true
echo "P_S START OK"
`;

const REVERT_PS = `set +e
if [ -f /data/web/my.cnf.bak-ps ]; then cp -a /data/web/my.cnf.bak-ps /data/web/my.cnf; fi
# Leave the running server as-is (P_S on or off for this boot). Next start.sh uses reverted my.cnf.
echo "my.cnf reverted for future boots"
`;

const WARM = `curl -sS -o /tmp/warm.out -w '%{http_code} %{size_download}\\n' -H 'Host: localhost' 'http://127.0.0.1/?p=4' || wget -q -O /tmp/warm.out 'http://127.0.0.1/?p=4'; wc -c /tmp/warm.out; grep -o '<title>[^<]*' /tmp/warm.out || true`;

const COLD = `set +e
killall php-fpm83 php-fpm 2>/dev/null
sleep 0.4
php-fpm83
sleep 0.3
# object cache flush if wp-cli is present; default WP has no persistent object cache
if [ -x /data/web/wp ]; then php /data/web/wp --path=/data/www --allow-root cache flush || true; fi
ps -o pid,comm,args | grep -E 'php|nginx|mysql' | grep -v grep
echo COLD_READY
`;

mkdirSync(outRoot, { recursive: true });
const notes = [];

log("boot/warm: guest-exec curl /?p=4 (starts web kernel if needed)");
const boot = await guestExec(WARM, 180000);
log("boot rc", boot.rc, "http", boot.http, (boot.out || "").slice(0, 300));
writeFileSync(`${outRoot}/boot.txt`, JSON.stringify({ rc: boot.rc, http: boot.http, out: boot.out }, null, 2));
if (boot.http === 504 || boot.rc === -1) {
  log("retry warm after boot");
  const boot2 = await guestExec(WARM, 60000);
  log("warm2", boot2.rc, (boot2.out || "").slice(0, 200));
  writeFileSync(`${outRoot}/boot2.txt`, JSON.stringify({ rc: boot2.rc, out: boot2.out }, null, 2));
}

log("second warm (opcode cache)");
const warm2 = await guestExec(WARM, 60000);
log("warm2 rc", warm2.rc, (warm2.out || "").slice(0, 200));

// SKIP_PS=1: leave performance_schema off (a failed P_S start restarts mysqld, and WordPress answers 500 until php-fpm reconnects).
const skipPs = process.env.SKIP_PS === "1";
log(skipPs ? "performance_schema: skipped (SKIP_PS=1)" : "try performance_schema in 96 MiB guest");
const psTry = skipPs ? { rc: 0, out: "skipped" } : await guestExec(TRY_PS, 120000);
writeFileSync(`${outRoot}/ps-try.txt`, psTry.out || "");
const psOk = (psTry.out || "").includes("P_S START OK") && /performance_schema\s+ON/i.test(psTry.out || "");
log("P_S", psOk ? "ON" : "failed/off", "rc", psTry.rc, (psTry.out || "").slice(-400));
notes.push(psOk ? "performance_schema enabled for this boot" : "performance_schema not enabled (see ps-try.txt)");

if (psOk) {
  // re-warm after mysqld restart
  const w = await guestExec(WARM, 60000);
  log("re-warm after P_S", w.rc, (w.out || "").slice(0, 150));
}

const runs = [];
for (const name of ["warm1", "warm2", "warm3"]) {
  log("kotel-verify", name);
  const dump = await kotelVerify();
  if (dump._error) {
    log("FAIL", name, dump);
    writeFileSync(`${outRoot}/${name}-error.txt`, JSON.stringify(dump, null, 2));
    runs.push({ name, error: dump });
    continue;
  }
  const dir = `${outRoot}/${name}`;
  const report = saveDump(dir, dump);
  log(name, `kotel=${report.completeness.kotelQueries} genlog=${report.completeness.generalLogWpSql} match=${report.completeness.matches} mismatch=${report.completeness.mismatches} Qadj=${report.completeness.questionsAdj} HTTP ${dump.status} ${dump.wallMs}ms`);
  runs.push({ name, completeness: report.completeness, http: report.http, internals: { performanceSchema: report.internals.performanceSchema, threads: report.internals.kwtel.threads, samplesByComm: report.internals.kwtel.samplesByComm, buffer: report.internals.bufferPoolCounters.delta, gaps: report.gaps } });
}

log("cold: php-fpm restart + wp cache flush");
const coldPrep = await guestExec(COLD, 30000);
writeFileSync(`${outRoot}/cold-prep.txt`, coldPrep.out || "");
log("cold prep", coldPrep.rc, (coldPrep.out || "").slice(0, 250));
log("kotel-verify cold1");
const coldDump = await kotelVerify();
if (coldDump._error) {
  log("FAIL cold1", coldDump);
  writeFileSync(`${outRoot}/cold1-error.txt`, JSON.stringify(coldDump, null, 2));
  runs.push({ name: "cold1", error: coldDump });
} else {
  const report = saveDump(`${outRoot}/cold1`, coldDump);
  log("cold1", `kotel=${report.completeness.kotelQueries} genlog=${report.completeness.generalLogWpSql} match=${report.completeness.matches} mismatch=${report.completeness.mismatches} Qadj=${report.completeness.questionsAdj} HTTP ${coldDump.status} ${coldDump.wallMs}ms`);
  runs.push({ name: "cold1", completeness: report.completeness, http: report.http, internals: { performanceSchema: report.internals.performanceSchema, threads: report.internals.kwtel.threads, samplesByComm: report.internals.kwtel.samplesByComm, buffer: report.internals.bufferPoolCounters.delta, gaps: report.gaps } });
}

// Revert my.cnf so a later start.sh keeps the documented P_S=OFF default.
const rev = await guestExec(REVERT_PS, 15000);
writeFileSync(`${outRoot}/ps-revert.txt`, rev.out || "");

const summary = { local: true, when: new Date().toISOString(), path, psOk, notes, runs };
writeFileSync(`${outRoot}/summary.json`, JSON.stringify(summary, null, 2));

const md = [];
md.push("# kotel completeness vs MariaDB general_log (local)");
md.push("");
md.push("_Local miniflare / `cf dev` only. One warmed GET of `/?p=4` per run, kotel and general_log taken together. Admin used `sql_log_off=1` so it is not logged; Questions/Connections deltas subtract the post-admin SET + SHOW (2) and the post-admin connection (1)._");
md.push("");
md.push(`performance_schema attempt: ${psOk ? "ON for these runs (small history_long buffers in 96 MiB guest)" : "not enabled; see out/verify/ps-try.txt"}.`);
md.push("");
md.push("## Counts per run");
md.push("");
md.push("| run | HTTP | wall ms | kotel | general_log wp SQL | matches | mismatches | Questions adj | Com_select Δ | Connections adj |");
md.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const r of runs) {
  if (r.error) { md.push(`| ${r.name} | ERROR | | | | | | | | |`); continue; }
  const c = r.completeness;
  md.push(`| ${r.name} | ${r.http.status} | ${r.http.wallMs} | ${c.kotelQueries} | ${c.generalLogWpSql} | ${c.matches} | ${c.mismatches} | ${c.questionsAdj} | ${c.statusDeltasRaw.Com_select ?? ""} | ${c.connectionsAdj} |`);
}
md.push("");
md.push("Per-run details (mismatches, gaps, InnoDB, kwtel mysqld/php/nginx) are in `out/verify/<run>/verify.md`.");
md.push("");
writeFileSync(`${outRoot}/SUMMARY.md`, md.join("\n"));
log("done, summary at", `${outRoot}/SUMMARY.md`);
console.log(JSON.stringify(summary, null, 2));
