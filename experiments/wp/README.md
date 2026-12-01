# wp-bench: WordPress in unkernel as a storage and memory benchmark workload

WordPress 7.1.5 on Alpine 3.24 (nginx, php84-fpm with OPcache, MariaDB 11.8) in the guest. Content is
seeded deterministically. A load generator inside the guest drives 127.0.0.1:80, so no inbound
networking is needed. Everything lives under `/data/wp` on the data disk. Built and measured locally
under `cf dev` only (2026-11-29, wp agent).

## Files

| File | Where it runs | What it does |
|---|---|---|
| `guest/wp-golden.sh` | guest, root | Fresh VM to golden: apk, downloads (sha256-pinned), MariaDB/PHP/nginx config, `wp core install`, seed, clean stop, delete the downloads and the build swapfile, `fstrim`. Writes `/data/wp/golden.json` and prints it. |
| `guest/wp-bench.sh` | guest, root | One benchmark point: `wp-start.sh`, `bench-client.php` (warm-up, then measured), `wp-stop.sh`. Prints one JSON line. |
| `guest/wp-start.sh` | guest, root | Writes the configs for this boot from the knobs and starts the stack. Creates the swapfile if `WP_SWAP` is set. |
| `guest/wp-stop.sh` | guest, root | Clean stop: nginx, php-fpm, `mariadb-admin shutdown`, `sync`. |
| `guest/bench-client.php` | guest | Load generator and probes: one PHP process with non-blocking sockets, C requests in flight. |
| `guest/wp-serve.sh` | guest, root | Serving VM: forwarded-header mu-plugin, `wp-start.sh` with swap, OPcache pre-warm. Leaves the stack running. |
| `guest/object-cache-apcu.php` | guest | Minimal APCu persistent object cache drop-in (`WP_OBJCACHE=apcu`). |
| `guest/seed.php` | guest (wp-cli `eval-file`) | Deterministic posts, comments, users, terms, plus the URL lists the bench reads. |
| `host/wp-run.sh` | host | Builds the `/run/` body (`wp-run.sh body …`), or POSTs it and extracts the guest JSON. |
| `host/sweep-local.sh`, `host/table.py`, `host/exp*.sh`, `host/perf-table.py`, `host/dev.sh`, `host/c.sh`, `host/local-worker-edits.ts` | host | My local sweeps (golden import per point via a local-only route, described in local-worker-edits.ts), the result tables, and the local dev helpers. The local tree they ran on was deleted (disk space). |
| `inbound-http.md` | | Design note for browsing WordPress through the Worker (not implemented). |

## Harness contract

Everything goes through `POST /run/<vm>` with `{memoryMiB, timeoutSec, outMax, cmds}`. **`outMax` must
be set** (wp-run.sh uses 65536): the 2000-byte default cuts the JSON. Chunks' tree accepts `outMax`.
Both bodies start with one command that unpacks the six guest files into `/data/wp/bin` (a base64 tar,
about 20 KB). That way a golden made with older files gets the current bench files at each point.

### 1. Golden build (once)

```sh
host/wp-run.sh body golden --mem 112 --posts 1000 --seed 1 > golden-body.json
# POST golden-body.json to /run/<fresh vm>; or: TOKEN_FILE=... BASE=... host/wp-run.sh golden <vm>
```

- Needs a fresh VM: it refuses if `/data/wp/golden.json` exists.
- Egress: dl-cdn.alpinelinux.org (main and community) and codeload.github.com. Both are on the strict
  default list.
  - WordPress comes from the GitHub mirror tarball. wordpress.org is not on the egress list.
  - wp-cli comes from the `wp-cli/builds` repo at a fixed commit. The release asset redirects to
    release-assets.githubusercontent.com, which is not on the list either.
- The build uses a 512M swapfile (`WP_BUILD_SWAP`), deleted and trimmed at the end, so the golden has
  no swapfile.
- Success: the last line of the last command's output is the golden.json (`{"name":"wp-7.1.5-p1000-s1",…}`),
  exit code 0, and the reply has `done:true` and `synced:true`.
- Then export that VM's data disk as your golden.
- Measured locally: 657 s; 106,778 blocks (417 MiB raw, 117 MB packed); 675,907 rows written by the build run.

### 2. Per-point setup

Import the golden into the point's VM. Nothing else is needed.

- `wp-start.sh` makes the swapfile at the start of each run (`fallocate`, so no rows until pages are
  swapped out) and turns on zswap.
- Re-import before **every** point. The bench's comment POSTs add rows (10% of requests), so a reused
  disk drifts.

### 3. Bench command

```sh
host/wp-run.sh body bench --mem 96 --swap 1024M --conc 2 --n 100 --warm 20 --seed 1 > body.json
```

- Options and their defaults:
  - `--mem` 96
  - `--swap` 0 (Ivar's sweep uses 1024M)
  - `--zswap` 1 (lz4, `max_pool_percent` 20)
  - `--conc` 1
  - `--n` 200
  - `--warm` 20
  - `--seed` 1
  - `--fpm` 2 (php-fpm children)
  - `--bp` 16M (`innodb_buffer_pool_size`)
  - `--flush` 1 (`innodb_flush_log_at_trx_commit`)
  - `--opcache` 1
  - `--jit` off
  - `--label` (default `m<mem>-s<swap>-c<conc>-n<n>`)
- The guest command it wraps is
  `sudo env WP_SWAP=… WP_ZSWAP=… WP_FPM=… WP_BP=… WP_FLUSH=… WP_OPCACHE=… WP_JIT=… /data/wp/bin/wp-bench.sh --n N --warm W --conc C --seed S --label L`.
  Its stderr goes to `/tmp/wp-bench.err`, so stdout is only the JSON line.
- Result: the last line of the last command's output that starts with `{"bench"`.
  - The exit code is 0 when the point ran. Request errors are counted inside the JSON.
  - It prints `{"bench":…,"error":"stack did not start"}` with exit 1, or `"client exited N"`, when the
    point could not run (for example an OOM kill).
  - On failure, look for `Out of memory` in the reply's `console`.
- Time: about 5 min per point locally at n=100. Warm-up is 1-2 min of that, because the first request
  compiles WordPress into OPcache in 13-20 s. Use `timeoutSec` ≥ 1800.

## Request mix

The mix is fixed and seeded. The sequence is a pure function of `--seed` and the golden's URL lists.
The PRNG is Park-Miller (48271, 2^31-1).

| type | share | request |
|---|---|---|
| home | 20% | `/` (3 in 4) or `/page/2..6/` |
| post | 40% | the permalink of a seeded post (`/YYYY/MM/slug/`) |
| category | 10% | one of the 12 category archives |
| search | 10% | `/?s=<word>` from 20 fixed words |
| rest | 10% | `/wp-json/wp/v2/posts?per_page=10&page=1..20`, or `/wp-json/wp/v2/posts/<id>` |
| comment | 10% | `POST /wp-comments-post.php` with a unique author and body. It is held for moderation (a DB write; later pages are unchanged). Expected status 302. |

- One request per connection, `Connection: close`.
- An error is any status other than 200 (302 or 200 for comments), or a timeout (300 s).
- A mu-plugin turns off the comment flood check, since all comments come from 127.0.0.1.
- wp-config.php sets `DISABLE_WP_CRON`, `WP_HTTP_BLOCK_EXTERNAL` and `AUTOMATIC_UPDATER_DISABLED`, and
  fixed salts. That removes cron loopbacks and outbound calls.

## Output schema (one JSON line, `version: 1`)

wp-run.sh adds a `host` object to the guest's line.

```
bench "wp-bench", version 1, label
params        {n, warm, conc, seed, mix{type: percent}}
run           {startSec, knobs{bp, fpm, opcache, jit, flush, swap, zswap}, golden{…golden.json…}}
guest         {memTotalMiB, swapTotalMiB, zswap "Y"/"N", nproc}
warmup        {requests, seconds, rps, errors, codes{status: count}, latencyMs{mean,p50,p95,p99,max}}
measured      {requests, seconds, rps, errors, codes, latencyMs{mean,p50,p95,p99,max},
               byType{type: {codes, n, p50, p95, mean}}}
cpu           {userPct, systemPct, iowaitPct, idlePct}          whole guest, /proc/stat, measured phase
perRequestMs  {wall, php, mariadb, nginx, client, other, iowait, idle}
                 CPU ms per measured request by process group (/proc/<pid>/stat utime+stime);
                 iowait and idle from /proc/stat
clientOverheadPct   client CPU as % of busy guest CPU
swap          {pswpin, pswpout, zswpin, zswpout, zswpwb, pgmajfault, peakSwapUsedMiB}  deltas over the
                 measured phase (pages; pswp* = swap device I/O, zswpwb = zswap writebacks to disk)
memory        {minAvailableMiB (sampled ~1/s), endAvailableMiB, endSwapUsedMiB, rssMiB{php,mariadb,nginx}}
disk          {wda|wdb: {rd_ios, rd_sect, wr_ios, wr_sect, io_ms, flush_ios}}   /proc/diskstats deltas;
                 wdb is the /data disk (512-byte sectors)
db            {status{Questions, Com_*, Handler_write/update/delete, Innodb_data_*, Innodb_os_log_written,
                 Innodb_buffer_pool_reads/read_requests, Innodb_pages_written, Innodb_data_fsyncs, …},
               writeStatementsPer100, handlerRowWritesPer100, size{mb, tableRowsEst, posts, comments}}
phasesSec     {start, client (warm-up + measured), stop}
host          {vm, done, error, memoryMiB, bootMs, elapsedMs, cmdMs, code, mips, rowsWritten (SQLite rows
               for the whole run: start, warm-up, measured, stop), rowsRead, synced, disk{…CowDisk stats…}}
```

- `host.rowsWritten` covers the whole `/run/`, not only the measured phase. For SQLite rows per
  measured request, subtract a run with `--n 0` at the same knobs. `disk.wdb.wr_sect` is the guest-side
  view of the measured phase alone.
- Innodb_rows_* do not exist in MariaDB 11.8, so DB row writes are counted with `Handler_*`, which
  includes internal temporary tables.

## Results (local, 2026-11-29)

All points: golden `wp-7.1.5-p1000-s1` imported fresh, 1 GiB swapfile on /data, zswap lz4 at 20%,
100 measured requests after 20 warm-up, seed 1, php-fpm 2 children, buffer pool 16M, durable redo
(`flush=1`), OPcache on. Local `cf dev` on an M3 Max that other agents were also using.

| guest | conc | req/s | p50 s | p95 s | p99 s | err | wall ms/req | PHP | MariaDB | iowait | client | swap-in pg/req | swap-out pg/req | zswap stores/req | zswap writebacks/req | min avail MiB | SQLite rows/req (whole run) | guest Minsn/req |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 64 MiB | 1 | 0.32 | 2.91 | 6.64 | 7.25 | 0 | 3166 | 1376 | 611 | 1304 | 95 | 966 | 144 | 7216 | 123 | 5.9 | 1,044 | 410 |
| 64 MiB | 2 | 0.33 | 6.00 | 9.28 | 10.86 | 0 | 3073 | 1337 | 653 | 1252 | 77 | 1173 | 171 | 7617 | 145 | 4.9 | 1,154 | 346 |
| 96 MiB | 1 | 0.48 | 2.27 | 2.90 | 3.04 | 0 | 2097 | 1900 | 173 | 15 | 8 | 0 | 0 | 7.3 | 0 | 13.3 | 71 | 318 |
| 96 MiB | 2 | 0.46 | 4.65 | 5.81 | 6.59 | 0 | 2177 | 1976 | 181 | 3 | 8 | 0 | 0 | 10.6 | 0 | 12.6 | 72 | 338 |
| 112 MiB | 1 | lost: `cf dev` hot-reloaded mid-run (see below) | | | | | | | | | | | | | | | | |
| 112 MiB | 2 | 0.34 | 4.83 | 13.29 | 14.77 | 0 | 2931 | 2678 | 232 | 1 | 11 | 0 | 0 | 3.9 | 0 | 20.0 | 70 | 353 |
| 112 MiB | none (reference) | OOM: mariadbd killed on the first request | | | | | | | | | | | | | | | | |

- PHP, MariaDB, iowait and client are ms per measured request (CPU by process group; iowait from
  /proc/stat). The guest has one CPU and is 99.7-99.8% busy at every point.
- Guest Minsn/req is the guest instruction count of the whole bench command (start, warm-up,
  measured, stop) divided by 120 requests. It is the stable work measure: 318-353 M per request at
  96 and 112 MiB, 410 M at 64 MiB c1, where swapping and zswap compression add work.
- **Where the time goes.**
  - 96 and 112 MiB are CPU-bound in PHP: 1.9-2.7 s of CPU per request, MariaDB 0.17-0.23 s,
    iowait about 0.
  - 64 MiB is bound by swap. About 40% of each request's wall time is iowait (1.3 s), and MariaDB
    triples to 0.6 s because its pages get swapped out.
  - Swap traffic is 966-1173 pages in and 144-171 pages out per request. zswap absorbs most of the
    outs: it stores about 7,200 pages per request and writes back about 130.
- **Concurrency.** Concurrency 2 doubles latency and adds no throughput. One CPU is saturated at
  concurrency 1, so the concurrency-4 points were cut (coordinator's call).
- **Rows written.**
  - Real DB writes are 10 statements and 10 Handler row writes per 100 requests (the comment POSTs).
  - SQLite rows are about 70 per request at 96 and 112 MiB: InnoDB pages, redo and ext4 journal
    behind the writes, plus logs, the swapfile allocation and boot.
  - At 64 MiB they are about 1,050-1,150 rows per request. That is 15x more, almost all swap.
- **Noise.** Throughput between points is only roughly comparable. The Mac was shared, and guest MIPS
  over a command ranged 98-141 (the 112/c2 point shows 35% more PHP ms for the same instruction count).
  Compare instruction counts, swap pages and rows, which do not depend on host speed. For timing,
  chunks should run points one at a time on an idle host and repeat them.
- **Golden build.** 657 s locally at 112 MiB (apk 54, download 121, install 169, seed 292, finish 3).
  - The phased rehearsal for production on wp-gold2: apk 51 s and download 125 s as two /run/s; the
    build phase as a job, see the notebook.
  - Golden size: 106,778 blocks, 417 MiB raw, 117 MB packed. It holds 1000 posts, 2940 comments,
    6 users, 43 terms and 2 pages; the DB is 5.6 MiB, www 110 MB, mysql 79 MB.
- Raw replies and JSON are in results/s3/. results/s1/ is the 112 MiB no-swap OOM point.

## Production recipe (CPU limit 300 s per invocation)

1. `wp-run.sh body golden --phase apk`, then `wp-run.sh body golden --phase download`. Send each as a
   `/run/<vm>` on a fresh VM (both phases need the network, so neither can run as a job).
2. `wp-run.sh body job-golden` as `POST /job/<vm>`: install, seed and finish, with
   `budgetMs` 240000 and `maxHops` 30. It uses no network, so it survives the job's save-and-resume hops.
3. Export that VM's disk to R2 as `wp-7.1.5-p1000-s1`.
4. Serving VM: import the golden, then `wp-run.sh body serve --mem 96`. This runs `wp-serve.sh`:
   - It installs a mu-plugin that builds absolute URLs from `X-Forwarded-Host`, `X-Forwarded-Proto`
     and `X-Forwarded-Prefix`. The inbound proxy must send them, with the prefix
     `/vm/<id>/http`, and strip the prefix from the path.
   - It starts the stack with a 1 GiB swapfile and requests 7 local URLs to warm OPcache.
   - It leaves the stack running, so in a `/run/` it ends with the kernel. The long-lived web kernel
     of the inbound route should run it once after boot.

## What did not work, and caveats

- **No swap does not fit.** At 112 MiB (MemTotal 100 MiB), MariaDB was OOM-killed on the first request.
  - MariaDB 11.8's idle anon RSS is about 45 MB whatever `innodb_buffer_pool_size` (8, 16 or 32 M) or
    `innodb_buffer_pool_size_max`. A fixed 14.5 MB anonymous block and an 8.7 MB heap are most of it
    (smaps).
  - On top of that, OPcache shared memory is about 20 MB and each FPM child about 10 MB anon.
  - So every point runs with swap.
- mirror.unkernel.dev now answers 403 "Origin not allowed". My copy fetches alpine.erofs from github.com
  directly, as chunks' tree does.
- wp-cli `post generate` cannot vary dates or content per post, so posts and comments come from
  `seed.php` (`wp_insert_post` and `wp_insert_comment`, term counting deferred). Users and terms come
  from the same file.
- Alpine package versions float within v3.24. golden.json records what was installed.
- One point (112 MiB, concurrency 1) was lost. `cf dev` hot-reloaded mid-run because several agents'
  local copies register the same worker name `unkernel-dev` in the shared wrangler dev registry. The
  fix is `WRANGLER_REGISTRY_PATH=<private dir>` on `cf dev`; tools/dev.sh now sets it.
  An orphan DO run from a cancelled sweep overlapped the start of the 64/c1 point. Coordinator call:
  no re-runs.
- The guest clock is accurate locally (workerd's clock advances). In production it stands still during
  CPU bursts, so the in-guest latency numbers would need the host's timing there.

## PHP performance experiments (local, 2026-11-29)

Setup:
- 96 MiB guest unless noted, concurrency 1, 100 measured requests, 1 GiB swap plus zswap, a fresh golden import per point.
- Start, warm-up (20 requests) and the measured phase ran as separate `/run/` commands (`host/exp.sh`), so "M insn/req" is the exact guest instruction count of the measured phase.
- Raw data: `results/perf/`. Table: `host/perf-table.py results/perf`.

| point | req/s | p50 | p99 | M insn/req | PHP ms/req | MariaDB ms/req | DB queries/req | notes |
|---|---|---|---|---|---|---|---|---|
| base | 0.48 | 2.27 s | 2.97 s | 286 | 1891 | 172 | 35 | |
| JIT tracing, 32M | 0.32 | 3.25 s | 4.42 s | 426 | 2337 | 303 | 35 | emits code (0.7 MiB used); zswap thrash, 19% iowait |
| JIT function, 32M | 0.40 | 2.61 s | 3.63 s | 252 | 1582 | 326 | 35 | buffer full; zswap thrash, 29% iowait |
| JIT function, 12M | 0.40 | 2.47 s | 6.29 s | 259 | 1877 | 285 | 35 | buffer full; 21% iowait |
| base, 128 MiB | 0.49 | 2.22 s | 2.94 s | 286 | 1853 | 165 | 35 | |
| JIT function, 32M, 128 MiB | 0.48 | 2.29 s | 2.99 s | 252 | 1886 | 184 | 35 | no swap pressure; guest MIPS 120 vs 140 |
| APCu object cache | 0.50 | 2.18 s | 2.85 s | 275 | 1912 | 82 | 13.1 | APCu 2,034 entries, 1.5 MB |
| page cache, standard mix | 0.61 | 2.19 s | 3.13 s | 218 | 1423 | 153 | 28 | 22 HIT @6.6 ms, 62 MISS @2.33 s, 6 EXPIRED |
| page cache + APCu | 0.65 | 2.07 s | 2.96 s | 210 | 1396 | 86 | 11.7 | same hits as page cache alone |
| base, hot set (`--hot 20`) | 0.49 | 2.26 s | 2.95 s | 285 | 1861 | 171 | 34.6 | |
| page cache, hot set, 300 s TTL | **1.47** | **7.4 ms** | 2.86 s | 96 | 593 | 66 | 13 | 60 HIT @6.5 ms, 30 MISS @2.20 s |

**JIT: no gain, in either mode.**
- Tracing mode executes more instructions than the baseline.
- Function mode cuts instructions by 12%, but:
  - at 96 MiB its buffer pushes the guest into zswap thrashing;
  - at 128 MiB, with no swap pressure, it saves the instructions but not the time. PHP ms are equal to the baseline, and guest MIPS fall from 140 to 120: under kwemu, JIT-written code runs slower per instruction.
- Every JIT point ran with 0 errors, no PHP fatals and no segfaults.

**APCu object cache: a database win, not a page win.**
- DB queries per request go from 35 to 13, and MariaDB time halves.
- PHP time is unchanged, so throughput rises only 4%.

**Full-page cache: the one clear win.**
- A hit costs 6.5 ms against 2.2-2.3 s for a miss, about 350x faster.
- With the standard mix (random posts out of 1000) only 22% of requests hit.
- On a hot set of 20 posts, 5 categories and 5 search words, 60 of the 90 cacheable requests hit (67%; the other 10 of the 100 are comment POSTs, never cached). Throughput is 3x, p50 is 7.4 ms, and instructions per request fall to a third.

**Recommendation for the serving VM.**
- Turn the page cache on for wpsite: `WP_PAGECACHE=1 WP_PAGECACHE_TTL=300s`.
- APCu is optional: it needs `apk add php84-pecl-apcu` on the disk.
- Leave the JIT off.

**Page-cache caveats.**
- Anonymous visitors can see a page up to the TTL old, including new comments. The bench's comments are held for moderation, so they don't show anyway.
- Any request with a cookie bypasses the cache: logged-in users, and commenters, who get a comment-author cookie.
- The cache key is method + Host + URI. If one VM is served under two different X-Forwarded-Host or Prefix values, add `$http_x_forwarded_host$http_x_forwarded_prefix` to `fastcgi_cache_key` (not done, untested). Through the Worker these are constant per VM.
