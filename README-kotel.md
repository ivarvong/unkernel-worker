# WordPress post-render SQL via kwtel (kotel)

Local only. No deployed Worker was touched. The dev server uses a free port, never 8787–8792, 16379, or 16380.

## Now: native capture (kwtel v2)

Since [unkernel#1](https://github.com/ivarvong/unkernel/pull/1) the kernel copies the payloads itself: with
`KOTEL=1` on a kwtel v2 kernel, the host sets `kw_tel.data_cap` (`KOTEL_DATA_CAP`, default 1024, max 4096) and
every SOCK record of a socket read or write is followed by a DATA record with its first bytes.
`scripts/decode-kotel.mjs` attaches each DATA record to its SOCK record (same thread, same `sk`) and reassembles
the MySQL stream from those. The offline wasm wrap of `raw_copy_from_user` (`scripts/patch-kwtel-copy.mjs`) and
its host hook are gone; the sections below from 2026-11-30 were captured with them.

Re-verified 2026-12-01 (local `cf dev` on the box, America/New_York; `KOTEL=1`, `KOTEL_DATA_CAP=4096`, the kernel
bundle `worker-kernel-0ae94b94`), `SKIP_PS=1 node scripts/run-verify.mjs wp1 <out>`:

| series | runs | kotel SQL | general_log WP SQL | ordered matches | mismatches | MySQL writes without DATA |
|---|---|---:|---:|---:|---:|---:|
| 1 | warm1-3, cold1 | 34 each | 34 each | 34 each | 0 | 0 |
| 2 | warm1-3, cold1 | 34 each | 34 each | 34 each | 0 | 0 |
| earlier run | cold1 | 34 | 34 | 34 | 0 | 0 |

Warm renders took 2.8–3.3 s wall, cold (php-fpm restarted) 14.5–14.8 s. Ring drops 0. (Three more warm
captures in that earlier run got HTTP 500 and no SQL: the performance_schema attempt had restarted mysqld, and
WordPress could not reach it until php-fpm restarted. `SKIP_PS=1` skips that attempt.)

The same kernel also exports live traces: 20 renders sent to `tools/kotel/otlp-recv.mjs` gave 20 traces, 830
spans, all valid OTLP JSON, and 34 SQL spans in every trace (30 SELECT, 3 SET, 1 USE).

## What kotel is

"kotel" here is **kwtel**: the guest kernel's forced telemetry
(`unkernel/kernel/patches/linux/wasm-kwtel-forced-telemetry-for-the-host.patch`,
host drain in `unkernel/js/core/telemetry.ts`). Once the host arms `kw_tel`
before boot (`KPROF_PERIOD` in the Worker), the kernel records into a 1 MiB
ring: samples, task switch/exec, **system calls** (number, a0, a2, ret, duration),
**sockets** (op, fd, family, addresses, ports, sk, ret, duration), faults, and
block requests. Guest user space cannot see or disable it.

kwtel as shipped does **not** record `write`/`sendto` payloads. The SOCK
record has metadata only. To recover SQL, this worktree adds a small host-side
capture of `raw_copy_from_user` destinations (the kernel buffer already holds
the user bytes when the call returns).

## What was added on 2026-11-30 (the wrap and its hook were removed on 2026-12-01, see above)

1. **Offline wasm patch** `scripts/patch-kwtel-copy.mjs` — applied to
   `src/unkernel.wasm` *before* `cf dev` (workerd cannot compile wasm from
   bytes at runtime). It wraps `raw_copy_from_user`: after the original
   function returns, it stashes `(to, n, remaining)` in exported globals
   (`kw_tel_cfu_*`) and calls the existing `wasm_tel_clock` import.
2. **Host hook** in `unkernel/js/core/kernel.ts` / `telemetry.ts` —
   `wasm_tel_clock` reads those globals and copies `memory[to .. to+n-remaining]`.
3. **Local route** `POST /vm/<id>/kotel?path=/...` (`KOTEL_LOCAL=1`) — clears
   the kwtel log, issues one inbound HTTP GET to the guest, drains, and
   returns the log plus payloads.
4. **Decoder** `scripts/decode-kotel.mjs` — walks kwtel SOCK WRITE records
   with `rport=3306` (client → mysqld only), attaches payloads from the same
   guest-clock window, reassembles the MySQL wire stream, and emits COM_QUERY
   / COM_INIT_DB (and prepared-statement commands if any).

No WordPress `SAVEQUERIES`, no MySQL general log, no in-guest strace.

## Guest stack (local)

- Alpine 3.24.4, unkernel kernel 7.3.4+, guest 96 MiB + 1 GiB swap
- nginx 1.30.8, php-fpm 8.3.37 (2 static children, OPcache), MariaDB 11.8.10
- WordPress (latest tarball at install time) at `/data/www`, one post
  `/?p=4` ("Kotel Post"), theme Twenty Twenty-Five
- PHP connects over **TCP 127.0.0.1:3306** (not a unix socket), so SOCK
  records carry the MySQL port

## Result (local, one warmed GET of `/?p=4`)

Captured 2026-11-30 10:06 AM America/New_York.

- HTTP 200 in **2637 ms** wall, 66 638 byte HTML, title "Kotel Post – Kotel"
- **34** SQL commands: 33 `COM_QUERY` + 1 `COM_INIT_DB`
- One connection: `php-fpm83` `127.0.0.1:60344 → 127.0.0.1:3306`
- Guest-clock span from first to last query: **2074 ms**
- Sum of write-syscall durations: **6.96 ms**
- Sum of write-to-result-read (best available DB time): **177.5 ms** (32 of 34 queries; queries 3 and 5 did not get a distinct following READ)
- kwtel window: 1943 records kept, 36 client MySQL writes, 358 `copy_from_user` payloads, ring `dropped: 0`

The numbered SQL text is in `docs/kotel/queries.txt` (and `queries.json`).
Timeline: `docs/kotel/kotel-render.png` and `docs/kotel/kotel-render-zoom300ms.png` (also `docs/kotel/timeline.png`).

## Repro

```sh
# 1. The pinned kernel (kwtel v2): ./fetch-kernel.sh. In the dev config: KOTEL=1, KOTEL_LOCAL=1, KPROF_PERIOD.

# 2. Start local cf dev (writes the port to dev/port; tokens stay in dev/.dev.vars)
./scripts/start-dev.sh

# 3. Install WordPress on VM wp1 (once). Community apk repo + packages, then MariaDB + WP:
set -a; . scripts/env.sh; set +a   # sets URL and RUN_TOKEN from dev/.dev.vars, does not print them
node scripts/run-cmds.mjs job wp1 112 --file guest/setup.sh
# If packages are already installed and only WP setup is needed:
# node scripts/run-cmds.mjs job wp1 112 --file guest/setup-rest.sh

# 4. Warm, then one traced GET, decode, timeline:
node scripts/capture-render.mjs wp1 out/render
```

`capture-render.mjs` reads `/data/web/post-path`, warms the post twice
(not traced; those requests may 301 if the Host header is not `127.0.0.1`,
because siteurl is `http://127.0.0.1/`), then `POST /vm/wp1/kotel?path=/?p=4`
which uses Host `localhost`/`127.0.0.1` and is the traced render.

## File paths

| path | what |
| --- | --- |
| `docs/kotel/queries.txt` | numbered SQL, full text |
| `docs/kotel/queries.json` | same plus timings and kwtel stats |
| `docs/kotel/queries.csv` | table for the timeline |
| `docs/kotel/timeline.png` | query timeline |
| `out/render/kotel-dump.json` (local, not committed; ~850 KB raw dump) | raw kwtel log + payloads from the traced GET |
| `guest/setup.sh` | Alpine community repo, nginx, php83-fpm, MariaDB, WordPress |
| `guest/start.sh` | started by the Worker web kernel (`/data/web/start.sh`) |
| `scripts/decode-kotel.mjs` | MySQL wire decode |
| `scripts/capture-render.mjs` | warm + kotel + decode |
| `dev/.dev.vars` | local tokens (not printed) |

SAVEQUERIES was not used, even as a cross-check.

## Completeness vs MariaDB general_log (local)

Question: how do we know the kotel list is all of the queries?

In one render of `/?p=4` (same warm state as the original list),
`POST /vm/wp1/kotel-verify?path=/?p=4` now does, on the **running web kernel**
(no `/run`, which would stop it):

1. On a separate root admin connection: `SET sql_log_off=1` (so admin is not
   mixed into the WP log and does not change what WP sends),
   `SET GLOBAL log_output=TABLE`, `general_log=ON`, `TRUNCATE mysql.general_log`,
   snapshot `SHOW GLOBAL STATUS` (Questions, Com_*, Connections, InnoDB, tmp tables).
2. `t.clear()`, the same inbound GET, `t.drain()`, then snapshot the kwtel log
   **before** the post-SQL admin work (so admin syscalls are not in the window).
3. Post snapshot: STATUS, `general_log` for the render, InnoDB counters.
4. Decode kotel as before and diff against `general_log` rows for `wp@127.0.0.1`
   (`Query` / `Init DB`) in order.

Admin `Questions` / `Connections` deltas subtract the post-admin `SET sql_log_off`
+ `SHOW GLOBAL STATUS` (2) and the post-admin connection (1). The post-admin
`SET sql_log_off=1` itself is visible in `general_log` (it is logged, then
logging turns off); it is not a WP statement.

### Counts (local, 2026-11-30, America/New_York)

First series (performance_schema OFF), ~10:20 AM:

| run | HTTP | wall ms | kotel | general_log wp SQL | ordered matches | mismatches | Questions adj | Com_select Δ | Com_change_db Δ | Connections adj |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| warm1 | 200 | 2742 | 34 | 34 | 34 | 0 | 36 | 30 | 1 | 1 |
| warm2 | 200 | 2684 | 34 | 34 | 34 | 0 | 36 | 30 | 1 | 1 |
| warm3 | 200 | 2628 | 34 | 34 | 34 | 0 | 36 | 30 | 1 | 1 |
| cold1* | 200 | 2463 | 34 | 34 | 34 | 0 | 36 | 30 | 1 | 1 |

\*The first `cold1` did **not** restart php-fpm (guest-exec quoting bug). It is
another warm render. The real cold run is `ps-cold` below.

Second series (performance_schema ON on the already-running mysqld), ~10:31 AM:

| run | HTTP | wall ms | kotel | general_log wp SQL | matches | mismatches | Questions adj | Com_select Δ | Connections adj |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| ps-warm | 200 | 2872 | 34 | 34 | 34 | 0 | 37 | 30 | 1 |
| ps-cold | 200 | 14489 | 34 | 34 | 34 | 0 | 37 | 30 | 1 |

`ps-cold` restarted php-fpm and ran `wp cache flush` (success). Same 34 SQL
texts in the same order; wall time jumped 2.9 s → 14.5 s (cold opcode cache).

Every run: **34/34 ordered SQL texts matched**. `Com_select` Δ = 30 is exactly
the SELECTs in the list (the other 4 commands are 2× `SET NAMES`, 1× `SET
SESSION sql_mode`, 1× `COM_INIT_DB`). `Com_change_db` Δ = 1 matches `COM_INIT_DB`.
`Connections` adj = 1: php-fpm opens one new TCP session per render.

`Questions` adj is 36 (P_S off) or 37 (P_S on), two or three above the 34 SQL
commands. kotel also sees two non-SQL client packets on that session: a first
handshake-class write (`COM_0x85`) and a final `COM_QUIT`. Those are not in
the SQL list and are the best explanation of the leftover Questions.
`Com_set_option` Δ was 4 in every run; no `COM_SET_OPTION` (0x16) packet was
in the kotel stream (one packet per `sendto`). That STATUS counter is **not**
fully explained by the wire decode.

`general_log` always also has the WP `Connect` + `Quit` (36 wp rows = 1
Connect + 34 SQL + 1 Quit) and two root rows (post-admin Connect +
`SET sql_log_off=1`).

Artifacts: `out/verify/{warm1,warm2,warm3,cold1}/` and
`out/verify2/ (local, not committed){ps-warm,ps-cold}/`.

### Gaps checked (same renders)

- **AF_UNIX:** 32–33 SOCK records, all `nginx` ↔ `php-fpm83` (FastCGI). **0**
  AF_UNIX involving mysqld. WP uses TCP `127.0.0.1:3306` only.
- **Other INET:** none besides `:80` and `:3306`.
- **Write path:** all 36 client MySQL writes are `sendto` (not `write` /
  `writev` / `sendmsg` / `sendfile`). Every `SOCK WRITE rport=3306` had a
  `raw_copy_from_user` payload whose length equals `ret`. `copiesDropped = 0`.
  So `sendto` still goes through `raw_copy_from_user` here; no `copy_from_iter`
  / zero-copy bypass was observed for these queries.
- **Window start:** sparse kwtel records exist ~4–16 s before the first `:80`
  SOCK (`kwtty` CONNECT, then nginx ACCEPT). Internals below are counted from
  that first `:80` event. The first mysql client WRITE is ~30–150 ms after
  ACCEPT. MySQL writes never precede HTTP.
- Enabling `general_log=TABLE` does not change the SQL WP sends (stable 34).

## MariaDB internal state (same render, local)

### SQL-side

`performance_schema` is **feasible in this 96 MiB guest**, but startup is
tight: with P_S=ON, mysqld needed ~82 s to become ready (a 20 s wait was too
short and a second mysqld then failed to lock `ibdata1` / Aria). After it
was up, WP still rendered, mysqld RSS ~16 MiB, `free` still showed swap in
use. `my.cnf` was reverted to `performance_schema=OFF` for later `start.sh`
boots; the captures below used the already-running P_S=ON server.

P_S consumers `events_statements_history_long` and `events_stages_history_long`
were enabled. history_long held 132 rows (includes earlier work on that
mysqld). 20 of 34 WP statements text-matched `SQL_TEXT` (the misses are mostly
multiline `wp_posts` queries and `COM_INIT_DB` — whitespace / backticks in
P_S text). Examples from `ps-warm` (timer is `TIMER_WAIT` in ms):

| # | rows_examined | rows_sent | tmp | timer_ms | sql |
|---:|---:|---:|---:|---:|---|
| 6 | 127 | 118 | 0 | 0.024 | autoload `wp_options` |
| 7 | 0 | 0 | 0 | 0.048 | `WPLANG` |
| 10–13 (matched ones) | 1–2 | 1–2 | 0 | ~0.006–0.009 | terms / postmeta for post 4 |

`Created_tmp_tables` Δ = 3 (P_S off series) or 4 (P_S on); tmp disk = 0.

Buffer pool / InnoDB **counters for the same render** (MariaDB 11.8 names;
there is no `Innodb_os_log_fsyncs` or `Innodb_rows_read`):

| counter | Δ warm1 (P_S off) | Δ ps-warm | Δ ps-cold |
|---|---:|---:|---:|
| Innodb_buffer_pool_read_requests | 90 | 90 | 90 |
| Innodb_buffer_pool_reads (disk) | 0 | 0 | 0 |
| implied hit rate this window | 100% | 100% | 100% |
| Innodb_data_reads / writes / fsyncs | 0 / 0 / n/a | 0 / 0 / 0 | 0 / 0 / 0 |
| Innodb_pages_read / written | n/a | 0 / 0 | 0 / 0 |
| Innodb_log_writes / os_log_written | 0 / n/a | 0 / 0 | 0 / 0 |

The warmed render is satisfied entirely from the 16 MiB buffer pool (72
pages filled of 1014). `SHOW ENGINE INNODB STATUS` in the in-window post
script failed (`SHOW ENGINE INNODB STATUS` was missing a semicolon and was
glued to the next `SELECT`). A **post-hoc** `SHOW ENGINE INNODB STATUS` on
the same boot after the captures is in
`out/verify2/ (local, not committed)innodb-status-after-captures.txt` (10:31 AM America/New_York):
250 cumulative OS file reads, 131 writes, 1 fsync, 72 database pages, 942
free, 0 dirty, “No buffer pool page gets since the last printout” (the
render’s 90 logical reads had already aged out of the per-second window).

### Kernel-side (kwtel only, from first `:80` SOCK)

MariaDB user threads appear as `one_connection` (plus `statement_timer`,
`ib_tpool_worker`); those are grouped as mysqld.

php-fpm uses `sendto`/`recvfrom` for the MySQL session; mysqld uses `read` /
`write` / `lseek` / `fdatasync` rather than `pread64`/`pwrite64` in this
window. InnoDB files were already open (no `ibdata` / `*.ibd` /
`ib_logfile` path strings in `copy_from_user` during the render). `fdatasync`
ran twice on fd 62. Path attribution by openat therefore mostly stays as
`fd:N`.

| run | kprof samples (1e6 user insns) | FAULT (major) | mysqld SYS (noted) |
|---|---|---|---|
| warm1 (P_S off) | php-fpm 262, mysqld 7 | php-fpm 3034 (795 maj), mysqld 226 (76), nginx 55 (39) | sendto×39, recvfrom×99, read×39 99 KiB, write×37 8 KiB, fdatasync×2, openat×4 |
| ps-warm | php-fpm 265, mysqld 4 | php-fpm 4720 (2026 maj), mysqld 595 (353), nginx 83 (58) | similar mix |
| ps-cold | php-fpm 1904, mysqld 11 | php-fpm 10317 (1051 maj), mysqld 727 (476), nginx 182 (135) | cold PHP + paging; guest already using swap |

The major-fault counts are real: the 96 MiB guest is tight (`free` ~84 MiB
total, tens of MiB swap in use). They are not evidence of InnoDB disk reads
(STATUS disk reads were 0).

Repro for a verify render (web kernel already running, `KOTEL_LOCAL=1`):

```sh
set -a; . scripts/env.sh; set +a
node scripts/run-verify.mjs wp1 out/verify
# or decode one dump:
node scripts/analyze-verify.mjs out/verify/warm1/dump.json out/verify/warm1 warm1
```

Local routes added: `POST /vm/<id>/kotel-verify?path=...` and
`POST /vm/<id>/guest-exec` (both require `KOTEL_LOCAL=1` and `RUN_TOKEN`).
