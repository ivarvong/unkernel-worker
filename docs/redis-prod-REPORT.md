# Production report — unkernel-redis-poc

Labeled **production**. Worker `unkernel-redis-poc` at `https://unkernel-redis-poc.ivar.workers.dev`. Guest Redis 8.8.0 in a 96 MiB unkernel, `maxmemory 64mb`, Durable Object `run-redis96`. Times are America/New_York (EST). No secret values.

Current Worker version: `90b2fa0a-31b1-4879-827d-0e275d6cfa6e` (RAM snapshot on every graceful stop + boot stage timings). SSH was not swapped this pass; banner **`SSH-2.0-sshw_0.1`** on **172.65.116.160:22** rechecked **08:51:08 AM EST**.

## Compact table (cold start, 8:42–8:51 AM EST)

| Test | Result |
|---|---|
| Before: first TCP PING after `/stop` (`stop.sh+sync`, no snapshot) + evict (12:00 AM EST, version `60174e0c`) | **24,744 ms** |
| Before: first HTTP `/cmd` PING after the same class of evict (11:56 PM EST) | `connectMs` **18,817 ms** |
| Split of that 24 s path (production `[web]` logs + this morning's staged clocks) | Image fetch (`alpine.erofs` 3.9 MB from R2): **~80–500 ms** (typically 100–200). Not the long pole. When a valid RAM snapshot is used, restore + start.sh is **~1 ms** on top of the image. The 24 s is **Linux boot + start.sh + AOF** after a stale/missing snapshot |
| Why the snapshot was skipped | `#webStop` only checkpointed when `why === "idle"`. Explicit `/stop` ran `stop.sh+sync`, disk gen advanced, next boot logged `redis snapshot gen N != disk M; ignoring` and cold-booted |
| After: deploy `90b2fa0a` onto an already-evicted isolate, first HTTP `/cmd` PING | **`fromSnapshot: true`**, boot **186 ms** (image 185, restore+start.sh +1), `connectMs` 186, client wall **1,258 ms**. DBSIZE **102,052** |
| After: `/stop` now | `mode=snapshot`, gen **36**, wall 1,536 ms |
| After: first HTTP `/cmd` PING after `/stop` + 180 s evict | **`fromSnapshot: true`**, boot **92 ms** (image 91, restore+start.sh +1), `connectMs` 92, client wall **685 ms**. Warm PING wall **186 ms**. DBSIZE **102,053**. Marker key survived (`GET` = `1`) |
| Public TCP / Spectrum | **Skipped** — HTTP proved snapshot resume |

## Changes (evidence → change → before/after → kept)

| Evidence | Change | Before → after | Kept? |
|---|---|---|---|
| First PING 24.7 s after `/stop`+evict. Logs: image ~0.1–0.2 s; snapshot restore ~0.1 s when gen matches; `gen N != disk M` then start.sh 11–15+ s | Snapshot on **every** graceful stop (idle, `/stop`, `webEvict`), not only idle. Newest valid snap is already preferred; AOF/`start.sh` only if none or restore fails. Deleted the `why === "idle"` special case | First HTTP PING after deploy/evict **18,817–24,744 ms → 92–186 ms** in-isolate (client wall 685–1,258 ms including workers.dev). `/stop` reports `mode=snapshot` | **Kept** |
| Need a breakdown on the next boot | `boot` stages on `/cmd` and status (`imageMs`, `restoreMs`, `startShMs`, `path`) | First post-deploy boot: image 185 / restore 185 / start.sh 186 / total 186, path `snapshot` | **Kept** |

Data: DBSIZE 102,052 after the post-deploy snapshot resume; 102,053 after a marker SET; 102,053 and marker intact after `/stop` + evict + snapshot resume.


## Previous pass: hop-fix + full TCP matrix (11:38 PM–12:01 AM EST)

| Test | Result |
|---|---|
| `CONFIG GET appendfsync` on the evicted new isolate | **`no`** (apply-on-resume / snap gen 31) |
| In-DO keepalive SET n=200 P=1 (production, new isolate) | **4,255.3 req/s**, p50 **0 ms**, p99 1 ms |
| Hop-bench (same Worker→DO path as Spectrum, no Spectrum) `pipeTo(stub.connect())` | SET n=20 P=1: **103.1 req/s**, worker RTT p50 **10 ms**. All in-DO stages (recv→guest write→reply→send) **0 ms** |
| Hop-bench pipeline | n=16 P=16: **1,230.8 req/s**, batch RTT 13 ms (16 SETs amortize one hop) |
| After `redisPump` (stream-over-RPC, production hop-bench) | SET n=20 P=1: **92.2 req/s**, p50 **9 ms**; n=16 P=16: **1,066.7 req/s**, 15 ms. In-DO stages still **0 ms**. No improvement vs `stub.connect()` |
| Local harness (`cf dev` 127.0.0.1:8789 / :16379) | in-DO SET n=200 P=1 **1,818 req/s**; hop-bench redisPump p50 **1 ms**, 465 req/s; TCP 16379 20×PING p50 **0.62 ms**; SET/GET ok |
| Public TCP connect PING n=30 | p50 **62.55 ms**, p99 **291.8 ms**, 30/30 PONG; cold resume PING **24,744 ms** |
| Public TCP `redis-benchmark` n=2,000, all 12 combos | table below; every combo finished. AUTH via local proxy (no password in argv) |
| SSH restore | `ssh.softref.com` tcp/22 → worker `ssh`. Banner **`SSH-2.0-sshw_0.1`** on 172.65.116.160:22 at **12:01:14 AM EST**. App matched backup. Window **156.2 s** |

### Public TCP `redis-benchmark` n=2,000 (11:59 PM–12:00 AM EST)

Official `throughput summary` / `latency summary` from redis-benchmark. Wall is host elapsed.

| c | P | cmd | req/s | p50 (ms) | p99 (ms) | min | max | wall (ms) |
|---:|---:|---|---:|---:|---:|---:|---:|---:|
| 1 | 1 | SET | **84.37** | **11.191** | 35.551 | 9.760 | 57.279 | 23,771 |
| 1 | 1 | GET | 36.28 | 27.167 | 31.279 | 25.824 | 257.663 | 55,184 |
| 1 | 16 | SET | 989.61 | 13.455 | 57.151 | 11.960 | 188.671 | 2,123 |
| 1 | 16 | GET | 1,153.4 | 11.671 | 25.135 | 10.624 | 246.143 | 1,917 |
| 16 | 1 | SET | 859.11 | 15.823 | 61.535 | 9.056 | 218.367 | 2,404 |
| 16 | 1 | GET | 969.93 | 15.399 | 54.303 | 8.848 | 236.031 | 2,145 |
| 16 | 16 | SET | 4,434.59 | 41.503 | 318.975 | 12.224 | 366.335 | 513 |
| 16 | 16 | GET | 7,194.24 | 26.815 | 76.799 | 12.632 | 220.927 | 344 |
| 50 | 1 | SET | 1,392.76 | 28.559 | 129.599 | 8.888 | 368.895 | 1,516 |
| 50 | 1 | GET | 1,668.06 | 23.599 | 187.903 | 9.192 | 364.287 | 1,305 |
| 50 | 16 | SET | 4,901.96 | 81.407 | 355.327 | 27.152 | 407.807 | 488 |
| 50 | 16 | GET | 6,600.66 | 52.415 | 303.871 | 11.960 | 303.871 | 391 |

Before (previous Spectrum window, c=1 P=1 SET n=2,000 only): **84.35 req/s**, p50 **11.351 ms**. After redisPump: **84.37 req/s**, p50 **11.191 ms** — unchanged. Other 11 combos now have numbers (they were skipped last window for the SSH deadline). c=1 P=1 GET stayed slower than SET on this path (36.28 req/s, p50 27.2 ms, min 25.8 ms).

## Hop measurement and change

Measured first, no Spectrum, timestamps per chunk with `performance.now()` at Worker write/read and DO recv / guest write / guest reply / DO send.

- **Not** a DO pump poll, Nagle inside the guest, or guest wakeup: once a chunk arrives at the DO, recv→guest write→reply→send is **0 ms**.
- **Is** a ~9–11 ms Worker↔DO request-reply floor on the long-lived hop. Worker write-to-read p50 is 9–10 ms, every time. P=16 writes 16 chunks at t=0 and gets the batch back in ~13–15 ms (~1,000–1,200 req/s).
- The previous hypothesis was per-chunk `pipeTo(stub.connect())` RPC. Replacing that with **`stub.redisPump(readable, writable)`** (one RPC session, byte streams, documented Workers RPC stream types) was verified in-DO and on the local :16379 harness, then in production hop-bench. Production P=1 stayed **~9–11 ms / ~84–92 req/s**. Stream-over-RPC has the same floor as `stub.connect()`. Socket-as-RPC was already reverted (connections reset in ~33 ms). `redisPump` is **kept** because it deletes the extra DO-socket hop; it does not raise c=1 P=1 public throughput.

## Changes (evidence → change → before/after → kept)

| Evidence | Change | Before → after | Kept? |
|---|---|---|---|
| `appendfsync always` left in the RAM snapshot made every SET fsync (~44 ms) | Deployed committed default `appendfsync no` + start.sh apply-on-resume; evicted the old isolate | `CONFIG GET appendfsync` is **`no`**. In-DO SET **22.6 → 4,255 req/s** on the new isolate (was 3,373 after CONFIG SET on the previous isolate) | **Kept** |
| Hop-bench: in-DO stages 0 ms, Worker RTT p50 10 ms | `redisPump` stream RPC; Worker `connect()` no longer `pipeTo(stub.connect())` | Production hop-bench P=1 **103 → 92 req/s** (no gain). Public c=1 P=1 SET **84.35 → 84.37 req/s**. Local :16379 PING p50 0.62 ms (in-process RPC is cheap) | **Kept** redisPump (simpler path). The ~10 ms Worker↔DO floor remains |
| Public matrix incomplete (n=20k timed out; 9 combos skipped) | One Spectrum swap, n=2,000, AUTH proxy, finally-restore | All 12 SET/GET × c=1/16/50 × P=1/16 finished. SSH restored 12:01:14 AM EST | Swap restored; SSH verified |

## Public TCP windows (all restored SSH)

softref.com (Pro) still has only one Worker-origin Spectrum TCP slot (11034). Each swap used `secrets/ssh-spectrum-backup.json` (not committed) and restored in a `finally`. Banner checks used **172.65.116.160:22** directly.

- 10:53:10–10:53:51 PM EST (41.3 s): `redis-benchmark -a -x` AUTH'd as the literal string `-x` (**WRONGPASS**). SSH restored, banner ok.
- 10:54:44–10:55:21 PM EST (38.0 s): `-x -a` failed CLI parse (help text, ~3 ms). SSH restored, banner ok.
- 10:56:39–11:04:42 PM EST (484.0 s): local AUTH proxy; c=1 P=1 SET n=2,000 = 84.35 req/s. Other combos skipped/timed out. SSH restored, banner ok at 11:04:42 PM EST.
- **11:58:39 PM–12:01:14 AM EST (156.2 s):** local AUTH proxy; n=2,000 complete 12-combo matrix above. SSH restored, banner ok at **12:01:14 AM EST**.

## Artifacts (no secrets)

`out/prod/12-in-do-bench-after-no.json`, `16-hop-bench.json`, `17-hop-pipeline.json`, `18-local-harness.json`, `19-hop-redispump.json`, `20-tcp-spectrum.json`, `docs/redis-prod/20-tcp-spectrum-summary.json`, this file, `docs/redis-prod/21-cold-start-summary.json`.

## LD-3: Redis c=1 floor, Worker-clock split (1:58–2:02 PM EST)

Production Worker `unkernel-redis-poc` version `1498bea5-3a8c-4894-91df-bb8852532224` (PR #40, `dd5c1c8337dab5c9834edce0020c5d6a743a376e`). Guest Redis is plain Redis (`appendfsync no`), not crash-durable. Spectrum was not swapped this pass; the public TCP c=1 SET floor measured earlier was 84.37 req/s, p50 11.191 ms. SSH was left on the Spectrum slot. Data: [prod-redis-c1-wbench.jsonl](redis-prod/prod-redis-c1-wbench.jsonl) (paths relative to `docs/`; the copy under `redis-prod/` is the one committed with this note).

`POST /vm/redis96/redis/wbench` times PING, GET and SET on the Worker's clock over a long-lived `redisPump` (the same byte path as Spectrum) and, with `mode=rpc`, over `redisCmd`. Each run records Worker colo, DO colo, a trivial `redisTick` RPC, stream RTT, and in-DO stages. n=40, c=1, P=1 unless noted. Three interleaved repeats, plus 16 extra PING runs for colo coverage.

**Assumptions.** (1) The Redis DO `run-redis96` was found to be in **EWR** (`webWhere` on the object); the FastAPI DO remains in IAD. (2) `performance.now()` in the DO was found to report in-DO stages as 0.000 ms, i.e. under the 1 ms resolution of that clock — stages are therefore given as <1 ms, not as literal zero. (3) Client totals from this box include a noisy box→edge RTT and are not a user-edge number. (4) Entry colo is not pinned; pairs that landed in different colos are not used as A/B evidence.

**Failure classes.** Tolerable: a few milliseconds of A/B variance, and missed EWR/CDG entry samples. Catastrophic: serving stale Redis data or leaking `REDIS_REQUIREPASS` — not in play (plain Redis, password never returned). Losing SSH by leaving a Spectrum swap unrestored — Spectrum was not swapped.

### Breakdown by Worker colo (pump P=1, hop marks on, DO = EWR)

client→Worker is `clientWallMs − handlerMs` from this box. Worker→DO is `rpcPing_p50` (trivial RPC) and matches `worker_rtt_p50` (command stream RTT). DO host/bridge is recv→guest write plus guest reply→DO send. Guest Redis is guest write→reply. All in-DO stages were <1 ms on every P=1 run.

| Worker colo | cmd | n runs | Worker→DO p50 ms (rpcPing / rtt) | req/s | DO bridge + guest Redis | client→Worker p50 ms (this box) |
|---|---|---:|---|---:|---|---|
| IAD | PING | 2 | 20.8 / 21 (20–22) | 46.5 | <1 ms | 334 |
| IAD | GET | 3 | 19 / 20 (10–20) | 49.6 | <1 ms | 282 |
| IAD | SET | 3 | 9 / 10 (9–10.5) | 96.9 | <1 ms | 319 |
| DFW | PING | 10 | 43.0 / 43.5 (42–50) | 22.9 | <1 ms | 330 |
| ARN | PING | 5 | 99.5 / 99 (99–105) | 10.1 | <1 ms | 429 |
| MAD | PING | 2 | 98.8 / 99.5 (98–101) | 10.1 | <1 ms | 601 |

No request in this window entered EWR (same colo as the DO) or CDG. IAD→EWR p50 was found to move between about 9 and 22 ms even on the trivial RPC; SET landing at 9–10 ms and PING/GET at ~20 ms is that RPC variance, not a faster SET path. The earlier public TCP p50 of ~11 ms is consistent with a near-colo entry (IAD or EWR), not with DFW or transatlantic entry.

In-DO keepalive bench (`POST /vm/redis96/redis/bench`, n=200, P=1, reuse): PING 6,667–7,407 req/s, GET 3,175–6,897 req/s, SET 6,897–50,000 req/s, all p50 0 ms and p99 1 ms on the DO clock. Results indicate the guest Redis and `vm.connect(6379)` path are not the c=1 floor.

### A/B, 3 repeats, winners kept only when a same-colo pair showed a win or no regression

| Change | Same-colo evidence | Kept? |
|---|---|---|
| Production `redisPump` no longer wraps every Spectrum byte in hop `TransformStream`s (`hop=true` only on wbench) | IAD GET P=1: hop on 20 ms, 47.7 req/s vs hop off 18 ms, 53 req/s (n=40). Other hop on/off pairs changed colo and were not used. | **Kept** (no p50 regression; tracing off the production path) |
| Pipeline coalesce: P=16 SETs written as one stream chunk | DFW vs DFW: coalesce on 45.5 ms, **347.8 req/s**; off 49.5 ms, **265.6 req/s**. Off also mis-pairs hop marks (guest p50 88–114 ms) because many small writes do not line up 1:1 with replies. Cross-colo repeats were not used. | **Kept** (default on in wbench; the pump already forwards whatever the client writes — clients that pipeline in one write already get this) |
| `redisCmd` keep-alive (`reuse=true`, guest socket + AUTH held) | SET, both DFW: reuse 66.5 ms, 15.0 req/s vs 69 ms, 14.3 req/s. SET, both IAD: 31 vs 31 ms, then 41 vs 45 ms (p99 49.6 vs 92). PING pairs all changed colo. The rpc path itself sits about one extra Worker→DO RTT above `rpcPing` (a full `redisCmd` RPC vs the open pump). | **Kept** (default on; `reuse=false` remains for A/B) |

No further in-stack cut was found that moves the c=1 P=1 floor. That floor was found to be the Worker↔DO RPC, set by the entry colo, with in-DO time under 1 ms. Pipelining still amortizes it (P=16, coalesced, IAD: 790 req/s; DFW: 348 req/s). The existing DO cannot be moved.

**Open items.** (1) No EWR ingress sample; an EWR Worker should be the lowest Worker→DO RTT and was not observed. (2) Public TCP / Spectrum was not re-measured this pass. (3) IAD Worker→DO p50 varies 9–22 ms on a trivial RPC; the cause was not isolated.
