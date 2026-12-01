# FastAPI + Python 3 + Postgres as an HTTP API in a Durable Object

A FastAPI app (uvicorn, asyncpg) and PostgreSQL 18 run inside the Linux guest (aarch64 Alpine 3.24 on the WASM
kernel, kwemu interpreter, JIT off) of one Durable Object, served over HTTP by the Worker. Same pattern as the Redis
PoC ([../redis-poc.md](../redis-poc.md)): plain, RAM plus a snapshot on stop and resume, no crash-durability promise.

All numbers below were measured on **Tuesday, December 1, 2026, 8:30–9:15 AM EST (America/New_York)**. "Local" is
`cf dev` (workerd/miniflare) on the box (8 vCPU, shared with other work, load average ~3). "Prod" is the Worker
`unkernel-redis-poc` (version `f2520a13-d6f8-45ef-8b9b-ea4f16299246` for the measurements), driven from the same box
over the Internet (then redeployed from merged main as version `07ee35b4-568c-406a-8d90-b23371b6af62` at 9:15 AM EST;
the first request after that deploy restored the snapshot in 1.24 s and Redis still answered PONG). "Native" is the same Alpine 3.24 packages (x86_64) in a chroot on the box. Raw JSON is in [data/](data/).

## Public URLs (no auth)

https://unkernel-redis-poc.ivar.workers.dev/vm/fastapi/http/ (index), `/docs` (Swagger UI), `/redoc`,
`/openapi.json`, `/health`, `/items?limit=N` (N capped at 100), `/items/{id}`, `POST /items`
(`{"name": "...", "price": 1.5}`, body ≤ 4 KiB with a Content-Length, name 1–200 chars).

`PUBLIC_HTTP` in `src/index.ts` is an explicit per-VM allowlist of method + path for `/vm/fastapi/http/` only;
a request without credentials that doesn't match it gets 401 as before. Credentials, cookies and `traceparent` are
dropped from public requests. Per-IP limits (Workers rate-limit bindings `PUBLIC_RL` 60 per 10 s, `PUBLIC_POST_RL`
10 POSTs per 10 s) answer 429. `/_sys`, other VMs, `/vm/*/web`, `/vm/*/redis`, stop/snapshot/restore/telemetry,
`/run` and `/job` still need RUN_TOKEN. FastAPI's `root_path` comes from the `X-Forwarded-Prefix` the DO sets, so
`/docs` loads `/vm/fastapi/http/openapi.json`.

**Live traces:** https://unkernel-redis-poc.ivar.workers.dev/vm/fastapi/traces (the most recent public requests,
click a row for its waterfall; `?live=1` refreshes every 10 s) and a permalink per request,
`/vm/fastapi/traces/<traceId>`, which every public response names in its `x-trace-url` header. See
[otel/README.md](otel/README.md#public-traces).

## What runs

| | version |
|---|---|
| Python | 3.14.10 (`python3`) |
| FastAPI / uvicorn / asyncpg | 0.136.1 / 0.44.0 (`--loop uvloop --http httptools`, 1 worker) / 0.31.0 (pool 1–4) |
| PostgreSQL | 18.7 (`postgresql18`), Unix socket only |
| Guest | 96 MiB RAM, 1 GiB swapfile on `/data` with zswap (lz4, 10%) in front ([../swap.md](../swap.md)) |

All from Alpine `apk` (`py3-fastapi uvicorn py3-asyncpg py3-uvloop py3-httptools`); no pip.

Routes, behind `Authorization: Bearer <RUN_TOKEN>` (or the `/vm/<id>/http` view-key cookie), VM id `fastapi`:

- `GET /vm/fastapi/http/health` → `{"ok":true}`
- `GET /vm/fastapi/http/items/{id}` (404 if missing), `GET /vm/fastapi/http/items?limit=10`, `POST /vm/fastapi/http/items` `{"name":..,"price":..}` → 201
- `GET /vm/fastapi/http/_sys` → guest meminfo, per-process RSS/swap, vmstat
- `GET /vm/fastapi/web` → web-kernel status, this object's SQLite rows written, data-disk store counters
- `POST /vm/fastapi/web/stop` (RAM snapshot, then stop), `/web/snapshot` (`{"hold":"continue"|"stop"}`), `/web/restore`

`/vm/<id>/http/*` is the existing generic guest-HTTP proxy (`VM.#webFetch` → `vm.fetch()` to guest 127.0.0.1:80 over kwtty).

## Disk layout: everything on the persistent data disk

```
/data                      ext4 "kwdata" (noatime, commit=1), its 4 KiB blocks in this DO's SQLite (store.ts, "log" layout)
├── distros/alpine/upper   overlay upper of / : the apk-installed postgresql18, python3, py3-* packages
├── pg/                    PGDATA (initdb -E UTF8 --locale=C), postgresql.conf + guest/fastapi/pg.conf
├── app/                   app.py, start.sh, stop.sh, pg.conf, provision.sh, logs
├── web/start.sh, stop.sh  what the web kernel runs at boot and on resume (copies of app/)
└── swapfile               1 GiB, fallocated (rows only once a slot is written), zswap in front
```

So the packages, the database, the app and the swap all live in the same DO SQLite database. A RAM snapshot
(`redissnap` table, 1 MiB rows) is sealed together with the disk generation; a restore is refused if the disk moved on.

Postgres is sized for the 96 MiB guest: `shared_buffers=12MB`, `max_connections=12`, `work_mem=1MB`,
`wal_level=minimal`, no parallel workers, `jit=off`, `huge_pages=off`, `dynamic_shared_memory_type=mmap`.

## Boot, snapshot, cold start

| step | native | local VM | prod VM |
|---|---:|---:|---:|
| provision (`apk add`, `initdb`, create role/db, import check) | 3.4 s | 81 s (1 job hop) | 128 s (1 job hop) |
| of which `apk add` | 2.0 s | 42 s | 64 s |
| boot from scratch to first `200 /health` (kernel, swap, Postgres start, uvicorn + imports) | 0.64 s (start only) | 17.7–20.0 s | 23.6–24.5 s |
| RAM snapshot on stop (`POST /web/stop`) | – | 0.37 s, 85 rows, 87.7–88.3 MB | 2.1 s wall, 82 rows, 85.3 MB |
| **cold start from snapshot to first 200** (client wall) | – | 0.34–0.85 s; 0.64 s from a fresh workerd process | **0.70–0.97 s**; 1.24 s in a fresh isolate after a deploy |
| in-DO restore (`boot.totalMs`) | – | 301–811 ms | 91–131 ms (prod timers move only at I/O, so this is a floor) |

The snapshot is 96 MiB of guest RAM minus free pages, stored raw (no compression package). Data written before a
stop survived every restore (ids kept counting: 1901, 1902, 1903 across three prod stop/restore cycles).

After a `/job` wrote to the disk, the snapshot was correctly skipped (`gen-mismatch snap=6 disk=7`) and the guest
cold-booted; Postgres ran crash recovery from the disk (it was never shut down, only snapshotted) and the last row
(id 1903) was there. That is the not-crash-durable path working as intended.

Snapshots need a moment with no block I/O in flight. Redis was always idle enough; Postgres (WAL writer, swap
writeback) was not, and the first `/web/stop` fell back to `stop.sh` with "block requests in flight". `#redisCheckpoint`
now retries that refusal up to 8 times (100 ms × attempt); every stop after the change snapshotted.

## Throughput and latency

300–2000 requests per cell, keep-alive, `scripts/fastapi-bench.mjs`. `get` picks a random id in 1..1000 of ~2,500 rows.
Local and prod rows are with `synchronous_commit=on` (the first run); see the next section for `off`.

| endpoint | c | native req/s | native p50 / p99 ms | local req/s | local p50 / p99 ms | prod req/s | prod p50 / p99 ms | local vs native (req/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| GET /health | 1 | 3,437 | 0.18 / 1.26 | 50.6 | 19.1 / 38.0 | 11.4 | 63.9 / 443 | 68× |
| GET /health | 8 | 6,098 | 0.72 / 5.1 | 67.0 | 118 / 219 | 38.1 | 162 / 817 | 91× |
| GET /health | 16 | 6,185 | 1.71 / 10.1 | 71.3 | 220 / 367 | 43.2 | 328 / 1,362 | 87× |
| GET /items/{id} | 1 | 1,461 | 0.57 / 1.95 | 29.6 | 31.6 / 95.8 | 9.5 | 94.7 / 322 | 49× |
| GET /items/{id} | 8 | 3,978 | 1.68 / 5.31 | 41.2 | 193 / 324 | 26.5 | 281 / 864 | 97× |
| GET /items/{id} | 16 | 3,276 | 3.95 / 18.1 | 40.4 | 390 / 569 | 21.3 | 391 / 1,328 | 81× |
| POST /items | 1 | 872 | 1.02 / 2.46 | 25.4 | 38.4 / 58.6 | 7.7 | 117 / 378 | 34× |
| POST /items | 8 | 2,815 | 2.49 / 7.89 | 35.1 | 223 / 348 | 22.0 | 350 / 631 | 80× |
| POST /items | 16 | 3,184 | 4.25 / 17.0 | 35.0 | 456 / 834 | 24.1 | 632 / 1,269 | 91× |
| GET /items?limit=10 | 1 | 1,097 | 0.81 / 2.07 | 18.2* | 48.1 / 77.5 | 6.7 | 138 / 281 | 60× |
| GET /items?limit=10 | 8 | 2,438 | 2.69 / 10.0 | 24.4* | 318 / 595 | 23.4 | 298 / 736 | 100× |
| GET /items?limit=10 | 16 | 2,705 | 5.10 / 18.4 | 24.6* | 512 / 2,052 | 24.7 | 640 / 1,184 | 110× |

\* local list rows ran later with kprof telemetry on (1 sample per 100k user instructions), so slightly pessimistic.

- The guest is one CPU running interpreted aarch64: throughput saturates at c≈8 (~35–70 req/s local, ~22–43 prod) and
  more clients only add queueing latency.
- Prod c=1 includes the box→edge→DO round trip: `GET /vm/fastapi/web` (Worker + DO, no guest) is p50 **39.9 ms**,
  p90 205 ms from the box ([data/prod-floor.json](data/prod-floor.json)). So prod `/health` at c=1 is ~24 ms of guest
  and bridge on top of the network.
- One 502 in ~7,300 prod requests (POST c=16, sync-off run 1); see "One request, hop by hop" below.

## One request, hop by hop

Tue Dec 1, 2026 (EST), kernel `worker-kernel-0ae94b94`. Each request traced end to end with OpenTelemetry, client →
Worker → DO → bridge → guest kernel (kotel) → uvicorn → Postgres on one clock: waterfalls, OTLP JSON, method and
clock error in [otel/README.md](otel/README.md).

**What the traces showed.** Every `/vm/<id>/http` request opened a new kwtty CONNECT session over vsock, then a guest
TCP connect, accept and close (`Connection: close`): ~4.1–4.9 ms of bridge setup before the first request byte, plus
the teardown. In the DO the guest is not idle waiting on the host much; idle is between requests. In prod the biggest
wait is not in the DO at all: the Worker↔DO round trip, 37–42 ms p50 for a trivial RPC, more than the DO's own time.

**Fix (structural): keep-alive bridge.** `src/guest-http.ts` keeps HTTP/1.1 connections to uvicorn open
(idle ≤ 4 s, under uvicorn's 5 s keep-alive; at most 16), streams responses by content-length or chunked, and retries
once on a reused connection that closed before a byte came back. Streaming request bodies, `x-uk-pool: 0` or
`WEB_POOL=0` use the old path. 0 errors and 0 retries in the runs below (271 reuses in prod).

With uvicorn's default 5 s keep-alive (and the pool's 4 s idle under it), a request after ~5 s of idle paid a new
kwtty CONNECT (p50 4.35 ms in 6/6 after-idle prod traces, [t100u report](data/traces/t100u/REPORT.md)). A 3 s
heartbeat papered over that for a day; since t104u the cause is fixed instead: uvicorn runs with
`--timeout-keep-alive 600`, the pool keeps idle connections for 330 s (`POOL_IDLE_MS`, above the 5-minute VM idle
stop), and one connection is opened at boot or restore (`GuestHttpPool.prewarm`). The host closes its connections
before a RAM snapshot so a restored guest holds no orphaned sockets.

Local, kotel on, p50 of 30 at c=1 (ms; DO and guest rows on the DO clock, workerd's 1 ms timer):

| hop | health old | health new | get old | get new | post old | post new |
|---|---:|---:|---:|---:|---:|---:|
| client total | 24.6 | 22.1 | 36.0 | 29.9 | 40.0 | 33.1 |
| Worker: arrival → DO response head | 17 | 14 | 28 | 23 | 30 | 25 |
| DO total | 16.0 | 12.0 | 27.0 | 21.0 | 30.9 | 25.0 |
| bridge: kwtty CONNECT + TCP connect | 4.5 | 0 | 4.9 | 0 | 4.2 | 0 |
| bridge: write request | 1.0 | 1.1 | 1.0 | 1.1 | 1.0 | 1.1 |
| guest: request written → asgi start | 2.3 | 3.3 | 2.2 | 4.0 | 1.7 | 3.8 |
| guest: FastAPI (asgi → response start) | 3.8 | 4.1 | 14.0 | 12.8 | 16.6 | 16.0 |
| guest: response start → first byte at DO | 2.1 | 2.3 | 2.0 | 2.2 | 2.4 | 2.9 |

The guest wake-up rows (written → asgi, response → DO) are 2–4 ms either way, within the ±1.1–1.7 ms Python clock
bracket; keep-alive moves some wake-up into uvicorn's epoll (it was idle) but removes 4–5 ms of setup and the close.

Local A/B, same tree, interleaved, 3 repeats × 300 requests, kotel off (`scripts/fastapi-ab.sh`,
[data/ab/local.jsonl](data/ab/local.jsonl)):

| case | c | old req/s | new req/s | old p50 ms | new p50 ms |
|---|---:|---:|---:|---:|---:|
| GET /health | 1 | 44.3 | 45.8 | 21.42 | 17.73 (−17%) |
| POST /items | 1 | 22.8 | 27.9 (+22%) | 41.79 | 34.54 (−17%) |
| POST /items | 8 | 29.9 | 35.5 (+19%) | 254.97 | 223.48 (−12%) |

(Medians of the 3 repeats. The same A/B before rebasing onto kotel, [data/ab/local-pre-rebase.jsonl](data/ab/local-pre-rebase.jsonl):
health 51.9 → 60.2 req/s, POST c=1 27.7 → 32.4, POST c=8 35.3 → 42.7.)

Prod (`unkernel-redis-poc` version `15a4e152`), kotel off, 3 interleaved repeats × 30 requests at c=1 per arm
(`docs/fastapi/otel/prod-notel/`); median of the repeats' p50 [min..max], ms, Worker clock unless noted:

| hop | health old | health new | get old | get new | post old | post new |
|---|---:|---:|---:|---:|---:|---:|
| Worker: arrival → DO response head | 56 [39..100] | 58 [34..98] | 115 [79..120] | 69 [57..112] | 118 [60..120] | 70 [64..113] |
| Worker↔DO trivial RPC (ping, just before) | 40 [26..87] | 41 [24..81] | 85 [43..87] | 42 [38..73] | 80 [25..85] | 37 [25..82] |
| DO time to response head (above − ping) | 12 [12..17] | 14 [7..17] | 31 [26..34] | 26 [20..27] | 37 [33..38] | 30 [28..33] |
| DO total (guest clock, not wall) | 9.0 | 7.0 | 11.8 | 6.2 | 12.1 | 6.0 |
| bridge connect (guest clock) | 4.1 | 0 | 4.1 | 0 | 4.1 | 0 |

- In prod the DO's time to response head drops 5–7 ms for get and post (health: no change beyond noise). The
  DO's clock stands still while it computes, so its own rows are guest-clock (vclock) time, not wall time.
- **The biggest prod wait is the Worker↔DO hop, set by which colo the request enters.** Ping p50 by ingress colo
  (this box's requests landed in four): IAD 25 ms (min 7, n=165), DFW 41 (n=135), SEA 75 (n=60), LAX 84 (n=180).
  The DO lives near IAD; the code can't move an existing DO. The client totals from this box (100–300 ms) are
  mostly box→edge network today and too noisy for a client-side prod A/B ([data/ab/prod.jsonl](data/ab/prod.jsonl)).
- **Redis c=1 floor (LD-3):** the same Worker↔DO hop. A Worker-clock bench (`POST /vm/redis96/redis/wbench`,
  1:58–2:02 PM EST, version `1498bea5-3a8c-4894-91df-bb8852532224`) split it by ingress colo. The Redis DO is in
  **EWR** (the FastAPI DO is in IAD). In-DO bridge write/wake and guest Redis were found to be under 1 ms (the DO
  timer's resolution); the per-command floor equals a trivial `redisTick` RPC. Median Worker-clock PING p50:
  IAD 21 ms (~47 req/s), DFW 43.5 ms (~23 req/s), ARN 99 ms (~10 req/s), MAD 99.5 ms (~10 req/s). No EWR entry
  colo was observed this pass. Pipeline coalesce (P=16) and redisCmd socket reuse were kept; production hop
  traces were turned off (no p50 win). Details: [../redis-prod/REPORT.md](../redis-prod/REPORT.md).
- **The 502**: not reproduced: 0 errors in 3,600 prod A/B requests this morning (version `9e7ef994`, [data/ab/prod.jsonl](data/ab/prod.jsonl)) and ~950 traced ones since this deploy. Locally a 502 came from `ensureWeb` failing
  in a cold boot (`guest boot failed: alpine.erofs … -> 618`, the base image fetch); the earlier prod 502 was likely the
  same class (boot/eviction during the c=16 run), not the request path. Unconfirmed.
- The kernel change invalidated the RAM snapshots (`snapshot: saved by another kernel build`): fastapi and redis96
  cold-booted once (~23–25 s). Redis came back from its AOF: PING → PONG, DBSIZE 102,053.

## Guest memory (prod, warm, after the matrix)

| | |
|---|---|
| MemTotal / MemAvailable | 83.6 MiB / 15.4 MiB |
| python3 (uvicorn) RSS / swapped | 17.9 MiB / 25.3 MiB |
| postgres (10 processes) RSS sum / swapped | 77.2 MiB (shared buffers counted per process) / 21.6 MiB |
| swap used | 34.6 MiB of 1 GiB; zswap pool 6.8 MiB holding 14.3 MiB |
| pswpout / pswpin since boot | 4,190 / 209 pages |

Local after warm-up: python3 RSS 34.5 MiB + 10.6 MiB swapped, swap used 19.3 MiB (16 MiB of it in zswap).
The working set fits; the cold half of Python and the idle Postgres processes sit in zswap and the swapfile.

## Where a request's time goes (local, kprof + guest /proc)

kprof (forced kwtel telemetry, `KPROF_PERIOD=100000`: one sample per 100k **user** instructions, exact user stacks
from kwemu), 300 requests at c=1 each. [data/prof/](data/prof/) has the folded stacks; `scripts/fastapi-prof-summary.py`.

| request | user instructions / request | python3 | postgres | top frame |
|---|---:|---:|---:|---|
| GET /health | ~0.55 M | 99.3% | 0% | `_PyEval_EvalFrameDefault` 29% |
| GET /items/{id} | ~1.07 M | 90.7% | 8.9% | `_PyEval_EvalFrameDefault` 28%; pg `base_yyparse` 0.6% |
| POST /items | ~1.24 M | 88.2% | 11.5% | `_PyEval_EvalFrameDefault` 27%; pg `AllocSetAlloc` 0.6% |

Guest CPU ticks (HZ=100, `/proc/stat` and `/proc/<pid>/stat` around the same runs, `scripts/fastapi-cpu-split.mjs`), per request:

| request (c=1, local p50) | python3 user | postgres user | kernel threads (kworker, ksoftirqd, kwtty) | guest idle |
|---|---:|---:|---:|---:|
| GET /health (18.3 ms) | 6.8 ms | 0 | 2.4 ms | 14.1 ms |
| GET /items/{id} (29.2 ms) | 14.9 ms | 2.5 ms | 2.5 ms | 13.4 ms |
| POST /items (35.6 ms) | 15.9 ms | 4.2 ms | 2.5 ms | 20.5 ms |

So: Python is the guest's cost (FastAPI + pydantic + uvicorn run ~0.5 M interpreted instructions even for `/health`);
Postgres is 9–12% of user instructions; the guest kernel is small. About half of each local request the guest is idle,
waiting on the host (Worker → DO → kwtty bridge, and for POST the SQLite commit of the WAL flush). The guest clock is the
host's vclock, so tick shares are approximate.

## Write amplification: POST /items down to DO SQLite

Local, `scripts/fastapi-wamp.mjs` (pg_stat_wal + pg_stat_io, guest `/proc/diskstats` of the data disk, and the store
counters), per POST, 300 requests at c=1 and 600 at c=8:

| mode | c | req/s | p50 ms | WAL record bytes | WAL bytes written | WAL fsyncs | guest disk bytes | guest disk flushes | **SQLite rows** | **SQLite bytes** |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `synchronous_commit=on` (PG default) | 1 | 24.2 | 40.2 | 198 | 8,383 | 1.00 | 9,994 | 1.06 | **1.04** | 7,874 |
| `synchronous_commit=off` | 1 | 27.4 | 35.5 | 183 | 1,475 | 0.18 | 17,176† | 0.24 | **0.24** | 16,592† |
| `fsync=off` + sync off | 1 | 28.6 | 33.8 | 207 | 1,420 | 0 | 1,625 | 0.06 | **0.06** | 1,544 |
| `synchronous_commit=on` | 8 | 33.4 | 231 | 191 | 6,048 | 0.71 | 7,332 | 0.79 | **0.78** | 5,673 |
| `synchronous_commit=off` | 8 | 34.2 | 233 | 199 | 1,311 | 0.16 | 1,898 | 0.17 | **0.16** | 1,661 |
| `fsync=off` + sync off | 8 | 33.6 | 239 | 198 | 1,201 | 0 | 1,304 | 0.05 | **0.05** | 1,189 |

† a background checkpoint/bgwriter flush landed in that window.

The chain at `synchronous_commit=on`: ~200 B of WAL records → one 8 KiB WAL page write + `fdatasync` per commit →
~2.2 guest block writes and one flush → one CowDisk save → **one SQLite row (a log segment of ~2 dirty 4 KiB blocks,
~7.9 KB)**. That is ~40× from logical WAL bytes to SQLite bytes, but only one billed row per POST.

Prod (`scripts/fastapi-matrix.mjs`, store counters only; no guest exec in prod), per POST:

| prod mode | c | req/s | p50 / p99 ms | SQLite rows / POST | SQLite bytes / POST |
|---|---:|---:|---:|---:|---:|
| `synchronous_commit=on` | 1 | 7.7 | 117 / 378 | 1.20 | 9,815 |
| `synchronous_commit=off` (2 runs) | 1 | 10.7 / 8.5 | 79 / 99 (p50) | 0.47 / 0.59 | 4,661 / 5,632 |
| `synchronous_commit=on` | 8 | 22.0 | 350 / 631 | 0.65 | 4,962 |
| `synchronous_commit=off` (2 runs) | 8 | 24.7 / 23.5 | 286 / 315 (p50) | 0.21 / 0.11 | 30,572† / 1,353 |
| `synchronous_commit=on` | 16 | 24.1 | 632 / 1,269 | 0.53 | 16,975† |
| `synchronous_commit=off` | 16 | 33.0 | 456 / 980 | 0.08 | 984 |

**Kept: `synchronous_commit=off`, `fsync=on`** (guest/fastapi/pg.conf; prod's `fastapi` VM runs it). A commit returns
before its WAL flush; the WAL writer flushes within ~600 ms. A crash (DO reset without a stop) can lose the last
acked commits but cannot corrupt the database. In prod it cut SQLite rows per POST by 2–6× and p50 at c=1 by ~20–30%
(117 → 79–99 ms): each synchronous commit is a SQLite commit on the request path. `fsync=off` saves another ~4× rows,
but a crash can then leave a database that does not start, worse than losing a second of writes; not kept.

Cost at Durable Objects SQLite pricing ($1.00 per million rows written after 50 M/month included): ~$1.20 per million
POSTs at c=1 with sync on, ~$0.50 with sync off, and ~$0.10–0.20 at c=8. A RAM checkpoint writes 82 snapshot rows
(85 MB) plus 82 deletes of the previous one (deletes count as writes): ~165 rows, $0.000165 per stop. Storage
($0.20/GB-month): the prod object's SQLite is 375 MB (packages, PGDATA, swap slots, 84 MB snapshot) ≈ $0.075/month. The bigger bill is duration while the kernel
is up (128 MB isolate × wall time, $12.50 per million GB-s ≈ $0.0056 per hour); the 5-minute idle stop bounds it.

## A/B 1 (cost): disk block granularity in SQLite

`DISK_LAYOUT` / `disk.layout` is fixed when a disk is created, so each layout is its own provisioned VM (local;
`fastapi` = `log`, `fastapi-c64`, `fastapi-log4`), same app and seed, POST c=1, n=300:

| layout | what a save writes | sync on: rows / bytes per POST | sync off: rows / bytes per POST |
|---|---|---:|---:|
| `log` (default: append-only segments of the dirty blocks, ≤1 MiB) | only the dirty 4 KiB blocks | **1.04 / 7,874** | 0.24 / 16,592† |
| `log4` (≤4 MiB segments) | only the dirty blocks | 1.04 / 7,860 | 0.22 / 2,214 |
| `c64` (in place, 64 KiB chunks) | whole chunks, read-modify-write | 1.62 / 69,523 | 0.36 / 15,264 |

Bigger rows do not help this workload: a POST dirties ~2.4 blocks, so the log layout already writes one small row per
flush, and a bigger segment cap only matters for bulk writes. In-place chunks rewrite the whole 64 KiB chunk for a few
blocks (8.8× the bytes) and touch more chunks (1.6 rows). **Kept: `log` (no change).** The lever that matters is the
number of flushes (previous section), not the row size. For checkpoints, the snapshot rows are already 1 MiB; 2 MiB
would exceed the 2 MB row limit, and even ~1.9 MB rows would save ~40 rows ($0.00004) per stop: not worth code.

## A/B 2 (perf): guest huge pages — not possible on this kernel

The guest kernel has no huge pages to turn on: there is no `/sys/kernel/mm/transparent_hugepage` and no
`/sys/kernel/mm/hugepages` (so neither THP `always`/`madvise` nor hugetlbfs + Postgres `huge_pages=on`). That is by
design of the Wasm arch: its page tables are walked by kwemu and "leaves are only honoured at the last level (no huge
pages)" (`kernel/patches/linux/wasm-add-the-Wasm-WebAssembly-architecture.patch`, `pte_huge()` returns 0), and kwemu's
soft TLB is 4 KiB-granular (1024-entry direct-mapped data TLBs, 512-entry exec TLB, `src/emu/kwemu.zig`). KWEMU_STATS
TLB counters need the `kernel/build.sh stats` kernel and are read through the JIT emit buffer, which a JIT-off kernel
never allocates. No A/B was run and nothing was changed. Doing it means 2 MiB leaves in the arch page tables, the walker
and the TLB fill (plus `CONFIG_TRANSPARENT_HUGEPAGE`), and a stats readout that does not need the JIT.

## Speed (Tuesday, December 1, 2026, 12:10 PM–1:15 PM EST)

What changed, in order of what it bought, each A/B'd in the same process (header `x-bench-arm`) and kept only if it
won:

1. **orjson responses + no asyncpg reset on release** (PR #27). FastAPI's `jsonable_encoder` walk is replaced by
   `orjson.dumps` (Alpine `py3-orjson` 3.11.9); asyncpg's pool ran `pg_advisory_unlock_all; CLOSE ALL; UNLISTEN *;
   RESET ALL` on every release, one extra round trip to Postgres per request; the app sets no session state, so the
   pool's `reset` is a no-op (open transactions are still rolled back). Arm `x-bench-arm: old` is the code before.
2. **ASGI fast path** (PR #32). `GET /health`, `GET /items/{id}` and `POST /items` are answered straight from ASGI on
   their success path, without FastAPI's middleware stack, routing, dependency solving and response building. Anything
   else (a bad or missing id, an invalid body, another content type, a query string, `/docs`) goes to FastAPI, so error
   bodies and validation messages are FastAPI's own; POST bodies go through the same pydantic model
   (`model_validate_json`). Arm `nofast` turns it off.
3. **One persistent Postgres connection** for the hot queries (PR #32), queries queued on a lock, reconnect once if
   Postgres drops it; asyncpg's prepared-statement cache already applies (each query is one Bind/Execute round trip).
   Arm `pool` uses the pool instead. Each request is already one query, so there is nothing to merge.
4. uvloop + httptools + `--no-access-log` were already on (`start.sh`); Python 3.14, pydantic 2.12.5, FastAPI 0.136.1.

The A/B arms (`x-bench-arm: old|nofast|pool`, the second pool, `PG_ONE_CON`) were deleted on December 1, 2026
(t104u) after one last prod check on the Worker's clock at c=8, 3 repeats × 160, mostly DFW: the fast path is
+36–54% req/s over FastAPI alone (health 88–101 vs 63–87, get 60–80 vs 43–50, post 52–58 vs 37–42), so it stays.
`app.py` now writes the domain (SQL and JSON) once; FastAPI and the fast path are two adapters over it, and the fast
path's routes are one declared table (`FAST_ROUTES`). `guest/fastapi/test_app.py` checks that both adapters answer
the same bytes and that everything else falls through to FastAPI's errors.

Not kept: **deferring the disk save** (PRs #27, #29, #30). A guest disk flush could wait (until no guest HTTP request
is in flight, 2 more finish, or 100 ms) before its DO SQLite save, so the save's write doesn't hold a response at the
output gate. It was within noise locally and in prod (table below), so the code was deleted (December 1, 2026, t104u);
`DISK_DEFER`, `x-uk-defer` and `/web/defer` no longer exist.

### Prod, Worker's clock (no client network)

`POST /vm/fastapi/web/bench` (admin; `BenchSpec` in `src/web-admin.ts`: `{kind: health|get|post, c, n}` for load,
`{kind: health|get, n, idleMs}` for after-idle; both report the guest pool's opened/reused deltas) sends n requests at concurrency c from the Worker to the DO's `/http` and times
them on the Worker's clock (it advances at every response), so the box's Internet path is out of the numbers; the
Worker <-> DO round trip is in them (the bench Worker runs in the colo nearest the caller, the DO where it was
created; that round trip moved between ~40 and ~100 ms during the runs, which dominates c=1). c=8 req/s is the
number to read. Version `d5d8f600-235e-4213-8fd6-dda712ddfbc1`, 12:59 PM–1:10 PM EST, 3 repeats × 100 requests,
arms interleaved ([data](data/speed/prod-py-wbench.jsonl)). old = before PR #27; nofast = #27 + one connection;
pool = #27 + fast path; new = all.

| case | c | old p50 ms | nofast p50 ms | pool p50 ms | new p50 ms | old req/s | nofast req/s | pool req/s | new req/s | non-2xx |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| health | 1 | 104 | 105 | 90 | 108 | 9.5 | 9.4 (-1%) | 11 (+16%) | 9.2 (-3%) | 0 |
| get | 1 | 44 | 54 | 55 | 56 | 21.5 | 17.6 (-18%) | 17.8 (-17%) | 17.5 (-19%) | 0 |
| post | 1 | 120 | 109 | 59 | 55 | 7.9 | 9 (+14%) | 16.2 (+105%) | 17.6 (+123%) | 0 |
| health | 8 | 114 | 114 | 72 | 73 | 64.7 | 62.1 (-4%) | 106.8 (+65%) | 104.4 (+61%) | 0 |
| get | 8 | 202 | 123 | 187 | 112 | 36.3 | 62.2 (+71%) | 39.3 (+8%) | 63.3 (+74%) | 0 |
| post | 8 | 237 | 157 | 137 | 126 | 30 | 45.3 (+51%) | 53.1 (+77%) | 59.5 (+98%) | 0 |

3 repeats, medians; n per run 100.

### Local, Worker's clock

Same bench on `cf dev` (Worker and DO in one process, so no Worker <-> DO network), 1:12 PM EST, 1 repeat × 100
([data](data/speed/local-py-wbench.jsonl)):

| case | c | old p50 ms | nofast p50 ms | pool p50 ms | new p50 ms | old req/s | nofast req/s | pool req/s | new req/s | non-2xx |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| health | 1 | 12 | 10 | 7 | 6 | 82.2 | 92.9 (+13%) | 134 (+63%) | 152.9 (+86%) | 0 |
| get | 1 | 20 | 14 | 12 | 10 | 47.8 | 67.3 (+41%) | 82.5 (+73%) | 95.1 (+99%) | 0 |
| post | 1 | 22 | 17 | 14 | 12 | 44 | 55.6 (+26%) | 70.3 (+60%) | 78.7 (+79%) | 0 |
| health | 8 | 64 | 58 | 34 | 31 | 120.3 | 136.6 (+14%) | 231.5 (+92%) | 248.1 (+106%) | 0 |
| get | 8 | 155 | 111 | 77 | 61 | 48.1 | 74.6 (+55%) | 92.2 (+92%) | 122.2 (+154%) | 0 |
| post | 8 | 155 | 124 | 97 | 86 | 50.6 | 64.7 (+28%) | 79.2 (+57%) | 93.7 (+85%) | 0 |

1 repeats, medians; n per run 100.

Where the local time went before (traced, c=1, median): uvicorn parse to ASGI 2.6–4.6 ms, FastAPI around the handler
3–5 ms, the pg span 5.3 ms (get) / 6.2 ms (post), response start to first byte at the DO 2.3–2.9 ms. Python, not
Postgres, was the main guest cost (Postgres CPU 2.5–4.2 ms per request in kprof).

Earlier client-side local A/B of step 1 and the deferral (`scripts/fastapi-ab4.sh`, removed since; in git history before 3e167e0, 3 repeats × 200, 12:00 PM EST;
base = old app + no deferral) ([data](data/speed/local.jsonl)):

| case | c | base req/s | defer req/s | app req/s | both req/s | base p50 ms | defer p50 ms | app p50 ms | both p50 ms | errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| health | 1 | 62.5 | 60.4 (-3%) | 60.6 (-3%) | 64.4 (+3%) | 15.0 | 15.6 (+4%) | 15.2 (+1%) | 15.0 (-0%) | 0 |
| get | 1 | 37.0 | 37.5 (+1%) | 43.3 (+17%) | 44.7 (+21%) | 25.9 | 25.7 (-1%) | 21.4 (-17%) | 21.5 (-17%) | 0 |
| post | 1 | 32.8 | 33.2 (+1%) | 38.6 (+18%) | 37.3 (+14%) | 29.5 | 28.9 (-2%) | 24.8 (-16%) | 25.6 (-13%) | 0 |
| health | 8 | 88.9 | 91.5 (+3%) | 96.7 (+9%) | 97.7 (+10%) | 92.4 | 90.5 (-2%) | 87.1 (-6%) | 87.3 (-6%) | 0 |
| get | 8 | 47.5 | 47.5 | 58.2 (+23%) | 61.4 (+29%) | 155.5 | 167.1 (+7%) | 139.3 (-10%) | 134.5 (-13%) | 0 |
| post | 8 | 43.1 | 43.6 (+1%) | 52.1 (+21%) | 51.8 (+20%) | 187.0 | 173.2 (-7%) | 159.3 (-15%) | 155.0 (-17%) | 0 |

3 repeats, medians of repeats; n per run 200.

A first client-side prod run from the box (1 repeat × 80, 12:15 PM EST, deferral still on by default then) is in
[prod.jsonl](data/speed/prod.jsonl); the box's Internet path (~40–270 ms round trips) swamps it, which is why the
Worker-side bench above exists.

### Disk-save deferral, prod (not kept)

Worker's clock, 3 repeats × 100, `x-uk-defer: 0` vs `1`, 12:45 PM EST ([data](data/speed/prod-defer-wbench.jsonl);
an in-DO run with traced requests is in [prod-defer-do.jsonl](data/speed/prod-defer-do.jsonl), same answer):

| case | c | off p50 ms | on p50 ms | off req/s | on req/s | non-2xx |
|---|---:|---:|---:|---:|---:|---:|
| post | 1 | 109 | 105 | 9 | 9 (+0%) | 0 |
| post | 8 | 193 | 188 | 38 | 38.6 (+2%) | 0 |
| get | 8 | 259 | 267 | 29.4 | 28.5 (-3%) | 0 |

3 repeats, medians; n per run 100.

Why it doesn't pay: in steady state most requests have no disk save in their DO window at all (median 0 ms of
`storage.sync` per request; mean 2–8 ms, except 19–50 ms in the first repeat right after a snapshot restore; the ~20 ms save on some POST traces is the WAL writer's periodic flush
landing in that request). The flush is asynchronous in the guest (only the flushing task waits), so it rarely sits on
a response path to begin with.

### Durability

Unchanged by all of the above: Postgres runs `fsync=on`, `full_page_writes=on`, `synchronous_commit=off`. A commit is
acknowledged before its WAL is flushed; the WAL writer flushes within ~3 × `wal_writer_delay` (≈ 600 ms), and a guest
flush completes only once its DO SQLite save is durable, so a crash of the DO can lose roughly the last 600 ms of
acknowledged writes and never corrupts the database (WAL ordering holds).

### Tracing cost

Public requests are traced always (`PUBLIC_TRACE_SAMPLE`, default 1): locally, sampling 0 vs 1, guest spans off, and
the Worker report off were all within ~±1 ms of each other ([data](data/speed/trace-overhead-local.jsonl)). The guest
kernel lane (kotel, from kwtel records) costs more: locally health 16.5 → 18.2 ms (+10%), get 23.6 → 26.0 ms (+10%),
post 29.2 → 29.3 ms ([data](data/speed/kotel-overhead-local.jsonl)), and kwtel's ring can only be armed at boot, not
per request, so it can't be sampled. It is off for `fastapi` (`POST /vm/fastapi/web/telemetry {"on":false}`); the
guest kernel lane on the public pages then shows the guest's idle periods only.

## Nearby Durable Object (fastapi-enam)

**Removed (t104u, December 1, 2026).** No placement win (below), so `fastapi-enam` was taken off `PUBLIC_HTTP`
and its Durable Object storage deleted with `DELETE /vm/fastapi-enam/web {"confirm":"fastapi-enam"}` (refused for a
public VM). `VM_HINTS`, `/web/where`, `/web/export` and `/web/import` no longer exist; the bench reports the DO's colo
(`doColo`) and the ping. The record below is kept as it was measured.

The 40–100 ms left in earlier Worker-side benches was the **Worker <-> DO round trip**, not guest time. Diagnosis
(1:27–1:30 PM EST, Tuesday December 1, 2026, America/New_York):

- The **fastapi DO is in IAD** (Ashburn). Confirmed two ways: a `/cdn-cgi/trace` fetch from inside the DO
  (`GET /vm/fastapi/web/where`), and the ping vs the Worker's entry colo (`request.cf.colo`).
- The **Worker's entry colo for this box flaps** (Cloudflare anycast on the box's IPv6 egress): in one afternoon,
  IAD, EWR, ATL, DFW and CDG. Earlier traced benches: IAD ping p50 7 ms, EWR 15–17 ms, DFW 39 ms, CDG 92 ms.
  The 40–100 ms was the box entering DFW or CDG, then the Worker in that colo calling a DO in IAD — not the DO
  sitting far from NYC. A caller who consistently enters EWR (typical for NYC) already sees ~15–25 ms.
- A second VM, `fastapi-enam`, was first created with `locationHint: "enam"` and restored from a **point-in-time
  copy** of fastapi's data disk (Postgres stopped, then `POST /vm/fastapi/web/export` to the existing
  `unkernel-redis-poc-golden` bucket, then `POST /vm/fastapi-enam/web/import` with an eager copy). It is a copy,
  not shared and not replicated: writes after 1:27 PM EST diverge. The hint is only honoured on the object's
  first `get()`.
- **The new DO also landed in IAD** (cdn-cgi/trace and pings match IAD, not EWR). `enam` is a region, not a city;
  IAD is already the Eastern North America site. There is no location hint that pins a DO to EWR.

Worker <-> DO ping (same afternoon, `/web/where` plus the benches; both DOs in IAD):

| Worker colo | fastapi p50 (n) | fastapi-enam p50 (n) |
|---|---|---|
| EWR | 17 ms (n=10) | 16 ms (n=13) |
| ATL | 30 ms (n=9) | 20 ms (n=6) |
| DFW | 40 ms (n=11) | 35 ms (n=11) |

Worker-clock A/B, 3 repeats × 100, 1:30–1:33 PM EST, version `1e5d84e4-bbd0-4719-964d-5ef7e1841b7a`
([data](data/speed/prod-enam-wbench.jsonl)). Medians move with the Worker's entry colo, not with the VM:
when a repeat of both arms entered the same colo, p50 matched (POST c=1 ATL: 40 vs 39 ms, ping 16 ms both).
No clear placement win, so **public traffic stays on `/vm/fastapi`**. A Durable Object cannot follow each
caller; one writer in one colo is the source of truth, and a DO per region would be separate Postgres copies
that diverge.

## Workers Cache (request collapsing, no stale reads)

Public GET/HEAD of `/health`, `/items/{id}`, `/items?limit=`, `/docs` and `/openapi.json` on `/vm/fastapi/http/`
go through a named Worker entrypoint, `PublicFastApi`, with
[Workers Caching](https://developers.cloudflare.com/workers/cache/) enabled. The default entrypoint has
caching off, so Redis, admin routes, POSTs, `/`, `/redoc` and anything authenticated always run.

**Why not `caches.default`:** the Cache API does not [collapse concurrent requests](https://developers.cloudflare.com/workers/cache/#request-collapsing)
(every request still runs the Worker) and is a no-op on `*.workers.dev`. **Why not `fetch(..., { cf: { cacheTtl: 0, cacheEverything: true } })`:**
that is subrequest / zone-cache control on an outbound `fetch`, not caching of this Worker's own response, and a TTL of 0 still would not
put a lock in front of the default entrypoint. Workers Caching sits in front of `PublicFastApi` and, when many
requests for the same cache key arrive at one colo with no fresh entry, runs that entrypoint **once** and
streams the response to every waiter.

**Freshness:** successful data responses (`/health`, `/items/{id}`, `/items?limit=`) carry
`Cache-Control: public, max-age=0, must-revalidate`. The stored entry is stale the moment it is written, so a
later request is never served that leftover body — the Worker (and the DO) run again. `must-revalidate` also
turns off Cloudflare's default stale-if-error (otherwise a Worker 5xx could have served the previous body
indefinitely). `/docs` and `/openapi.json` are static and now carry `Cache-Control: public, max-age=300` (a
later request at the same colo can HIT and skip the origin; see [data/traces/t100u/REPORT.md](data/traces/t100u/REPORT.md)).
Errors, 429s and non-2xx are `Cache-Control: no-store` and do not collapse. Authenticated requests never enter
`PublicFastApi`. `Set-Cookie` is stripped. POSTs are uncached and there is no purge-on-POST: with max-age=0
on data routes there is nothing fresh to purge. Collapsing is per cache key (the full URL, so each `?limit=`
is distinct) and per colo; two colos that miss at once each run the DO once.

`x-cache` is `HIT` only if `Cf-Cache-Status` is HIT (a leftover fresh body — not expected with max-age=0).
A fill, a revalidation, and the waiters of a collapsed burst all see `MISS` (or EXPIRED / REVALIDATED) and
share the origin request's `x-trace-url`. Serial requests each get their own trace.

**Freshness check, production, 1:49 PM EST:** five serial public `GET`s of `/health` and of `/items/1` were all
`Cf-Cache-Status: EXPIRED`, `x-cache: MISS`, `Cache-Control: public, max-age=0, must-revalidate`, and each had
its own `x-trace-url` (no HIT, no reused body).

Worker-clock A/B, production `unkernel-redis-poc` version `f64e83f0-357a-4a2f-ac6c-200f329af12c` (PR #38,
`774d3b865d2988485d873af9bec45c00230b828a`), 1:48–1:49 PM EST, `POST /vm/fastapi/web/bench` with
`{sameUrl, collapse}` (that bench mode was removed in t104u; the data stays), c=8, n=96, same URL (`/health` or `/items/1`). off = `cache: "no-store"` (each request is
its own origin fetch); on = Workers Caching collapse. `originHits` is the DO's `httpOrigin` delta. Collapsing is
per colo; the Worker entry colo flaps (DO stays IAD). All 96/96 were HTTP 200.
([data](data/speed/prod-collapse-wbench.jsonl))

| case | rep | worker colo | off origin / n | on origin / n | off p50 ms | on p50 ms | off req/s | on req/s |
|---|---|---|---|---|---|---|---|---|
| health | 1 | DFW / DFW | 96 / 96 | 12 / 96 | 127 | 166 | 59.3 | 46.6 |
| health | 2 | EWR / DFW | 96 / 96 | 12 / 96 | 96 | 170 | 67.8 | 45.2 |
| health | 3 | DFW / DFW | 96 / 96 | 12 / 96 | 108 | 166 | 61.6 | 47.1 |
| get | 1 | DFW / EWR | 96 / 96 | 12 / 96 | 158 | 78 | 41.7 | 96.7 |
| get | 2 | EWR / DFW | 96 / 96 | 12 / 96 | 127 | 157 | 50.2 | 50.0 |
| get | 3 | DFW / EWR | 96 / 96 | 12 / 96 | 157 | 74 | 48.3 | 106 |

`on` origin hits were exactly n/c = 12 every time (`originPerReq` 0.125); `off` was 96 (`originPerReq` 1).
`Cf-Cache-Status` was DYNAMIC on `off` and EXPIRED on `on`; `x-cache` was MISS on every request (max-age=0,
never a HIT). p50 / req/s move with the entry colo (EWR is closer to IAD than DFW). In the two health repeats
where both arms entered DFW, collapse had a higher p50 (166 vs 108–127 ms: waiters wait on the single fill)
and a slightly better p99 (208–242 vs 286–296 ms). get p50 looked faster on collapse only when that arm
entered EWR.

Client-side, same box, public URLs (no auth), c=8, n=96, 1:49–1:50 PM EST. Unique `x-trace-url`s stand in for
origin hits (collapsed waiters share a trace). The unique-query arm (`?_=i`) is a distinct cache key per
request, so it does not collapse. The box anycast flaps across EWR, DFW, IAD (and once ATL), so same-URL
collapse is weaker than the Worker-clock 1/8 — each colo collapses only its own waiters.
([data](data/speed/prod-collapse-client.jsonl))

| case | rep | unique-query traces / n | collapse traces / n | unique-query p50 ms | collapse p50 ms | unique-query req/s | collapse req/s |
|---|---|---|---|---|---|---|---|
| health | 1 | 96 / 96 | 39 / 96 | 418 | 348 | 16.8 | 23.7 |
| health | 2 | 96 / 96 | 40 / 96 | 370 | 251 | 21.6 | 28.5 |
| health | 3 | 96 / 96 | 41 / 96 | 242 | 225 | 30.7 | 31.6 |
| get | 1 | 96 / 96 | 36 / 96 | 405 | 319 | 20.2 | 23.3 |
| get | 2 | 96 / 96 | 38 / 96 | 297 | 226 | 24.5 | 31.7 |
| get | 3 | 96 / 96 | 38 / 96 | 259 | 214 | 27.5 | 30.7 |

fastapi-enam was deleted in t104u (see "Nearby Durable Object").

## After-idle CONNECT, `/docs` TTL, R2, hugepages (t100u)

Tuesday, December 1, 2026, afternoon ET. 83 unique public traces plus a Worker-clock A/B. Full stage table,
round-trip counts, verdicts, and numbers: [data/traces/t100u/REPORT.md](data/traces/t100u/REPORT.md).

**Fewer round trips.** Public `webPing` was already off (0/83). The leftover RT was the after-idle kwtty
CONNECT (p50 4.35 ms). Prod kept the guest HTTP bridge warm with a 3 s heartbeat (replaced in t104u by a 600 s uvicorn keep-alive; see "One request, hop by hop"). Worker-clock
A/B, 3 repeats, n=6, idleMs=5200, DO IAD: every `off` run opened 6 connections; every `on` run opened 0 and
reused 13. Matched DFW Worker p50 was flat (~51–53 ms) because the Worker→DO RPC dominates; the reconnect is
still gone. Kept. Waterfalls (also written to `/workspace/`):
[after-idle GET](data/traces/t100u/t100u-waterfall-after-idle-get.png),
[warm POST](data/traces/t100u/t100u-waterfall-warm-post.png).

**R2.** Warm requests do not touch R2. A snapshot restore after deploy reported `boot.totalMs=117` with every
sub-counter also 117 (cannot split R2 vs SQLite vs restore). The triggering `/health` was 1633 ms client,
mostly Worker/isolate and Worker→DO. No restore-path change.

**Hugepages.** No page-fault, TLB, or THP spans in the 83 traces (kotel off; guest idle is timer / host wake
only). No hugepage work.

**Workers Cache.** `/docs` and `/openapi.json` now have `max-age=300`. First `/docs` per colo was MISS (ATL
674.6 ms client, DFW 619.8 ms); subsequent HITs (n=22) p50 250.5 ms client, and they skip the origin (no new
traces). Client HIT time from this box is still mostly box-to-edge RTT. Data routes stay `max-age=0,
must-revalidate`. Kept.

Shipped in PRs #43 and #44 on `unkernel-redis-poc` only, Version ID `8b219ccb-f05b-48dc-bacc-5f96fcebc59f`.

## Reproduce

```bash
export PATH=/home/box/.local/node24/bin:$PATH
./scripts/start-dev.sh                                   # local cf dev (dev/cloudflare.config.ts), never 8787-8792
export URL=http://127.0.0.1:$(cat dev/port) RUN_TOKEN=... # from dev/.dev.vars, not printed
node scripts/fastapi-provision.mjs fastapi               # [layout] for a new disk, e.g. c64
curl -H "authorization: Bearer $RUN_TOKEN" $URL/vm/fastapi/http/health
node scripts/fastapi-matrix.mjs fastapi 300 health,get,post,list 1,8,16
node scripts/fastapi-wamp.mjs fastapi 300 1 on off nofsync   # local only (guest-exec)
node scripts/fastapi-cpu-split.mjs fastapi 300 health get post  # local only
curl -H "authorization: Bearer $RUN_TOKEN" "$URL/vm/fastapi/prof.folded?sec=10" > p.folded  # KPROF_PERIOD set locally
scripts/fastapi-native.sh /tmp/fastapi-native setup && scripts/fastapi-native.sh /tmp/fastapi-native start  # :18080
scripts/fastapi-ab.sh fastapi out.jsonl 3 300 && python3 scripts/fastapi-ab-summary.py out.jsonl  # keep-alive vs CONNECT
curl -X POST -H "authorization: Bearer $RUN_TOKEN" -d '{"on":true}' $URL/vm/fastapi/web/telemetry  # kotel on (cold boot)
node scripts/otel-collect.mjs fastapi out/keepalive local 30 health,get,post 1   # 0: CONNECT per request
node scripts/otel-render.ts out/keepalive/post.otlp.json post.png "title"      # MPL=/workspace/mpl
python3 scripts/otel-ab-table.py out/*/summary.json
```

## Gaps

- No crash-durability promise: a DO reset without a stop loses the RAM state; the next boot cold-boots from the disk
  and Postgres recovers to its last flushed WAL (up to ~600 ms of acked POSTs can be lost with `synchronous_commit=off`).
- Throughput is one interpreted CPU: ~35–70 req/s local, ~22–43 req/s prod at saturation; 34–110× below native.
- Prod has no kprof (no `KPROF_PERIOD` deployed) and no guest exec; the profile and WAL-level numbers are local.
- The snapshot is 85 MB raw per VM; compressing it would need `CompressionStream` (built in), not tried.
