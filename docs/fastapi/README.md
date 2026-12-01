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
- **Redis c=1 floor (~84 req/s, ~11 ms/op, LD-3)**: the same hop. Its hop-bench put ~10 ms in Worker↔DO
  request-reply with 0 ms in the DO ([../redis-prod/REPORT.md](../redis-prod/REPORT.md)); that matches the
  near-colo ping here (IAD min 7 ms). Pipelining or concurrency amortizes it; the bridge fix does not apply (Redis
  uses `redisPump`, not kwtty CONNECT).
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
