# Durable Redis-as-a-service on unkernel-worker

Redis 8.8.0 inside a Linux guest (WASM kernel) in a Cloudflare Durable Object.

**Production** Worker: `unkernel-redis-poc` at https://unkernel-redis-poc.ivar.workers.dev  
Guest 96 MiB, `maxmemory 64mb`, DO `run-redis96`. HTTP JSON (`POST /vm/redis96/redis/cmd`) and a browser terminal (`/?vm=redis96`) are live. Public inbound Redis TCP needs the zone’s one Worker-origin Spectrum slot (see below). Ports **8787** and **8788** and the `unkernel` Worker are not touched.

Measured production numbers, including failures, are in [`out/prod/REPORT.md`](out/prod/REPORT.md). Compact table after the TCP-throughput pass (29 Nov 2026, America/New_York):

| Test | Production result |
|---|---|
| In-DO keepalive SET/GET n=2000 P=1, `appendfsync always` (the live RAM snapshot) | SET **22.6 req/s**, p50 44 ms; GET **5,797 req/s** |
| In-DO keepalive SET/GET n=2000 P=1, after `appendfsync no` | SET **3,372.7 req/s**, p50 0–1 ms; GET **3,913.9 req/s** |
| Public TCP connect PING n=30 | p50 **62.55 ms**, p99 291.8 ms, 30/30 PONG (latest window) |
| Cold start, first HTTP `/cmd` PING after deploy / evict | Before: TCP **24,744 ms**, HTTP `connectMs` **18,817 ms** (Linux boot + AOF; snapshot skipped after `/stop` without a checkpoint). After: **`fromSnapshot: true`**, boot **92–186 ms** (R2 image ~90–185 ms), client wall **685–1,258 ms**. DBSIZE 102,052 → 102,053 and a marker key survived `/stop`+evict. Spectrum skipped. |
| Public TCP `redis-benchmark` n=2,000, all 12 combos | c=1 P=1 SET **84.37 req/s**, p50 **11.191 ms** (unchanged vs 84.35 / 11.351 before redisPump). c=1 P=1 GET 36.28 req/s. c=1 P=16 SET/GET **990 / 1,153 req/s**. c=16 P=1 **859 / 970**. c=16 P=16 **4,435 / 7,194**. c=50 P=1 **1,393 / 1,668**. c=50 P=16 **4,902 / 6,601**. See `docs/redis-prod/REPORT.md` |
| SSH restore | Banner **`SSH-2.0-sshw_0.1`** on 172.65.116.160:22 at 11:04:42 PM EST |

A README-sized evidence table (change, before/after, kept) is in `out/prod/REPORT.md`.

The terminal attaches to the **same 96 MiB web kernel** as Redis. Two 96 MiB kernels cannot coexist in the 110 MiB isolate budget. `/?vm=redis96` is kept across the one-time sign-in redirect.

## Quick local demo

```bash
export PATH=/home/box/.local/node24/bin:$PATH
# tokens in tokens.env (not committed)
./scripts/start-dev.sh          # 127.0.0.1:8789 + TCP :16379 and :16380
./scripts/demo.sh               # PING / SET / GET
```

```bash
redis-cli -h 127.0.0.1 -p 16379 ping
redis-cli -h 127.0.0.1 -p 16379 set hello world
redis-cli -h 127.0.0.1 -p 16379 get hello
```

Local-only TCP benchmarks (miniflare, not production) remain in the sections below and in `out/06-tcp-bench.json`.

## Architecture

```
redis-cli  -->  public Spectrum tcp/6379  (only while the one Pro slot is swapped)
            or  127.0.0.1:16379 (local wrangler)
                 \  Worker connect()  +  requirepass AUTH
                  \ stub.connect(vm:6379)  -->  VM Durable Object (run-<id>)
                   \  boots or restores a Linux guest (96 MiB)
                    \  vm.connect(6379)
                     \  redis-server on the guest's loopback
                        data disk = this DO's SQLite (4 KiB CoW blocks)
```

HTTP control plane (Bearer `RUN_TOKEN`; never log secrets):

- `GET  /vm/<id>/redis` — kernel up? snapshot present?
- `POST /vm/<id>/redis/cmd` — body `{"args":["PING"]}`
- `POST /vm/<id>/redis/load` — in-guest pipe load
- `POST /vm/<id>/redis/snapshot` — `{"hold":"continue"|"stop"}`
- `POST /vm/<id>/redis/restore` — stop if needed, boot from the RAM snapshot
- `POST /vm/<id>/redis/stop` — `stop.sh+sync`; optional `dropSnapshot`
- `POST /vm/<id>/redis/drop-snap`, `/fsync`, `/crash`, `/flood-crash`
- `POST /terminal/code` — 10-minute one-time sign-in URL including `?vm=redis96`

- **One tenant = one Durable Object** (`run-redis96`, …), each with its own SQLite disk and kernel.
- **Durability is the DO SQLite block store, not “RAM lives in the DO.”** Guest RAM is gone if the isolate is evicted. Redis AOF (`appendfsync everysec` by default) plus optional **RAM snapshots** are how data comes back.
- A **20 s keepalive alarm** flushes the disk and keeps the isolate scheduled. After **5 minutes** idle, a RAM snapshot is taken when possible and the kernel is stopped. The next request restores the snapshot or cold-boots `/data/web/start.sh` (AOF replay).

## Local TCP and crash numbers (miniflare, not production)

Warm new-connection `PING` on 127.0.0.1:16379: p50 **7 ms**, p90 **8 ms**, p99 **9 ms**.

Throughput, n=50k, host wall clock (workerd ~90–100% CPU — guest WASM + byte pump on one thread):

| c | P | SET ops/s | GET ops/s | SET p50 (batch) | notes |
|---:|---:|---:|---:|---:|---|
| 1 | 1 | 1707 | 2399 | 0.46 ms / cmd | ~58% of in-guest c1P1 (2916 / 4130) |
| 1 | 16 | 6907 | 13610 | 2.1 ms / pipeline | pipeline hides a lot of bridge RTT |
| 16 | 1 | 2520 | 3480 | 5.8 ms | more clients help a little |
| 50 | 16 | 9014 | 19210 | 82 ms | CPU saturated; latency is queuing |

See `out/06-tcp-bench.json` for the full matrix including P=64.

### Idle / eviction (local)

Without a keepalive, **~180 s of no traffic** lost the in-memory kernel (miniflare recycled the DO). After a **process restart**, boot from the persisted disk worked: first PING **1.5 s** when the AOF was tiny.

### Mid-write crash durability (local SIGKILL of 8789, 160 acked SETs)

| appendfsync | acked | survived | acked-but-lost | recover to PONG |
|---|---:|---:|---:|---:|
| always | 160 | 160 | **0** | ~36 s |
| everysec | 160 | 32 | **128** | ~37 s |
| no | 160 | 0 | **160** | ~36 s |

Production mid-write numbers (DO `dispose`, no sync) are in the table at the top and in `out/prod/REPORT.md`. They are harsher than this local SIGKILL series, especially `everysec`.

## Honest limitations

- **Public TCP shares one Spectrum slot** with `ssh.softref.com` tcp/22 on the only Pro zone. Creating a second Worker-origin TCP app returns **11034**. Real TCP benches require a time-boxed reversible swap; SSH is restored afterward and was verified (`SSH-2.0-sshw_0.1`).
- **Cold start is a RAM-snapshot resume, not Linux boot + AOF.** `#webStop` now checkpoints on every graceful stop (not only idle). First `/cmd` PING after deploy or `/stop`+180 s evict is **92–186 ms** in-isolate (was 18.8–24.7 s). Image fetch is ~0.1–0.2 s; the old 24 s was a stale snapshot (`gen` mismatch) plus `start.sh`/AOF.
- **Public c=1 P=1 SET is still ~84 req/s (p50 ~11 ms) after replacing `pipeTo(stub.connect())` with `redisPump` stream RPC.** Hop-bench shows the ~10 ms is Worker↔DO request-reply (in-DO stages 0 ms), the same floor on both hops. P=16 or c=16 amortizes it (~1–7k req/s). n=2,000 finished for every SET/GET × c=1/16/50 × P=1/16 combo. In-DO SET is **4,255 req/s**. New-connection PING p50 is **62.6 ms**. Socket-as-RPC stays reverted. SSH was restored after the Spectrum window (banner `SSH-2.0-sshw_0.1` at 172.65.116.160:22, 12:01:14 AM EST).
- A RAM snapshot taken under **`appendfsync always`** pins every SET to a SQLite fsync (~44 ms). The product default is now `appendfsync no` (RAM + snapshot on stop/resume). start.sh applies the mode file on cold boot and on snapshot resume.
- **`POST /vm/redis96/redis/restore` no longer returns 1101** after a `hold=stop` 100k snapshot (HTTP 200, 84 ms, data + fresh client verified). The earlier 1101 was `#webStop`/`stop.sh` on an already-stopped kernel; that call was deleted.
- **TCP AUTH is required in production** (`requirepass`). Local miniflare originally had no TCP auth; the guest still uses `/data/redis/requirepass`.
- **`appendfsync no` plus an abrupt DO dispose** can leave a truncated Redis 8 multi-part AOF that refuses to start until `redis-check-aof --fix`. That is expected for `no`, not a durable mode.
- **One thread.** Throughput tops out when the isolate is busy. Guest RAM ≤ 128 MiB (default 96). Isolate budget is ~110 MiB; two 96 MiB kernels cannot share one isolate.
- **Guest clock / `Date.now()`** can stall if `ioPulse` is off. Time production from the host (HTTP `/cmd` or `redis-cli` / `redis-benchmark` against the Spectrum IP, resolved via DoH — box stub DNS is not the public Internet).
- Git worktree: `worker/unkernel` is a symlink to the main checkout; `git status` without `--ignore-submodules` may error.

## Deploy notes

The production Worker is **only** `unkernel-redis-poc` (config `worker/cloudflare.config.ts`, `name: "unkernel-redis-poc"`). `/workspace/unkernel-worker/cloudflare.config.ts` remains `name: "unkernel"`. Own DO namespaces and R2 bucket `unkernel-redis-poc-golden`. Deploy with official `cf` and `env -u RUN_TOKEN -u VM_TOKEN -u REDIS_REQUIREPASS` so process env cannot override `--secrets-file`. Do not deploy `KPROF_LOCAL`. Secrets stay 0600 under `secrets/` and are not committed.

## Layout

- `worker/` — git worktree, branch `poc-redis` (off `main` @ `bd6faac`)
- `scripts/` — local demo plus production drivers (`prod_snap_aof_durability.py`, `prod_tcp_swap_run.py`, `spectrum_restore.sh`)
- `out/prod/` — production JSON + `REPORT.md`
- `secrets/` — 0600, not committed
- `REPRO.md` — lab notes from the first local measurement passes
