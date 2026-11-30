# Durable Redis-as-a-service on unkernel-worker

Redis 8.8.0 inside a Linux guest (WASM kernel) in a Cloudflare Durable Object.

**Production** Worker: `unkernel-redis-poc` at https://unkernel-redis-poc.ivar.workers.dev  
Guest 96 MiB, `maxmemory 64mb`, DO `run-redis96`. HTTP JSON (`POST /vm/redis96/redis/cmd`) and a browser terminal (`/?vm=redis96`) are live. Public inbound Redis TCP needs the zone’s one Worker-origin Spectrum slot (see below). Ports **8787** and **8788** and the `unkernel` Worker are not touched.

Measured production numbers, including failures, are in [`out/prod/REPORT.md`](out/prod/REPORT.md). Compact table (29 Nov 2026, America/New_York):

| Test | Production result |
|---|---|
| HTTP warm SET / GET (n=100) | SET p50 68.8 ms p99 151.0 ms, 15.28/s; GET p50 68.3 ms p99 134.0 ms |
| 10k RAM-snapshot resume | Snap 692 ms (34.5 MB); restore 237 ms; keys + fresh client ok |
| 10k AOF replay | Boot+PING 2,356 ms, `fromSnapshot` false; keys + fresh client ok |
| 100k RAM-snapshot resume | Snap 870 ms (45.9 MB); **`POST /restore` HTTP 1101**; later `/cmd` verified all 100k keys |
| 100k AOF replay | Boot+PING 9,748 ms, `fromSnapshot` false; keys + fresh client ok |
| 1M keys | **Skipped** — 100k used ~7.0 MiB; 10× projects ~70 MiB, over the 64 MB cap |
| Mid-write crash (20k issued, dispose, no sync) | `always`: acked 404 / surviving 1,957. `everysec`: acked 15,109 / surviving 0. `no`: acked 14,600 / surviving 0 |
| Public TCP (Spectrum swap, 483.2 s, then SSH restored) | Warm PONG 68.5 ms; cold PONG 10,198.7 ms; connect PING n=30 p50 68.25 ms p99 257.06 ms; unauth `NOAUTH`. **`redis-benchmark` n=20k did not finish** inside the window (c=1 P=1 SET timed out at 240 s, &lt;83 req/s implied). Banner `SSH-2.0-sshw_0.1` after restore |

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
- **`redis-benchmark` n=20k did not complete** in that &lt;10 minute window at c=1. Production per-command latency is ~60–70 ms (similar to HTTP `/cmd`), so 20k un-pipelined requests need many minutes.
- **`POST /vm/redis96/redis/restore` returned 1101** after a successful 100k RAM snapshot. Data was verified on a later `/cmd`; the RPC itself failed.
- **TCP AUTH is required in production** (`requirepass`). Local miniflare originally had no TCP auth; the guest still uses `/data/redis/requirepass`.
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
