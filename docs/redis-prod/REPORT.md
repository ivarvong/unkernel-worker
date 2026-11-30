# Production report — unkernel-redis-poc

Labeled **production**. Worker `unkernel-redis-poc` at `https://unkernel-redis-poc.ivar.workers.dev`. Guest Redis 8.8.0 in a 96 MiB unkernel, `maxmemory 64mb`, Durable Object `run-redis96`. Times are America/New_York (EST). No secret values.

Versions: durability and restore fix `09e39658-711d-40cf-ad1b-c81669b25a63` (deployed ~9:41 PM EST); inbound TCP hop reverted to `pipeTo(stub.connect())` as `bb991d0d-bf96-419d-8482-bde61d9f0ea0` (deployed ~9:56 PM EST) after Socket-over-RPC reset connections. Earlier measurements in this file (HTTP warm latency, 10k snapshot vs AOF, first TCP window) were taken on `66cba65b-e9a1-4f04-a7df-549bfb43ad54`.

## Compact production table (after the fix pass, 9:42–10:05 PM EST)

| Test | Result |
|---|---|
| Mid-write crash, `appendfsync always`, n=20k issued, exact drain | acked **3000**, surviving **3000**, lost **0**, invariant surviving ≥ acked **holds**. writeMs 365, 11 flushes, lastFlushMs 30, dirty 14 / saving true at dispose (25 ms idle ended mid-flush). Boot **12,212 ms**, fresh PONG. First key present; last of the 20k not among the 3000 acked |
| Mid-write crash, `appendfsync everysec`, n=20k issued | acked **20000**, surviving **15000**, lost **5000**. writeMs 2425 (~2.4 s, with 120 ms yields so the guest cron can run). Loss window ≈ **0.6 s** of writes, **≤ ~1 s**. Boot **12,377 ms**, fresh PONG |
| Mid-write crash, `appendfsync no`, n=20k issued | acked **19000**. Redis **did not start** after dispose: AOF incr file `appendonly.aof.4.incr.aof` bad at offset **1,545,941** (corrupt tail **2,347** bytes). start.sh **145,267 ms** then “redis failed”; HTTP `/cmd` **1101**. After `redis-check-aof --fix` truncated that tail: surviving **7000** (`fno:0`…`fno:6999`). Honest: `no` is not durable and can refuse boot until `--fix` |
| **100k RAM-snapshot resume** | Load 100k in **35,975 ms** (0 errors). Snap **1,201 ms** (45,026,786 B, 43 rows, gen 26). `POST /restore` **HTTP 200**, `restored: true`, **84 ms**. DBSIZE 100000, first/last keys + fresh-client PONG **ok**. No 1101 |
| 100k AOF replay (earlier tonight, still valid) | Boot+PING **9,748 ms**, `fromSnapshot` false; all 100k + fresh client ok |
| Public TCP, non-disruptive Spectrum option | **None.** Second Worker-origin TCP app still **11034** |
| Public TCP — Socket-over-RPC hop (9:55:04–9:55:14 PM EST) | `stub.redisTcp(socket)` **failed**: `Connection reset by peer` in **33 ms**, no PONG. SSH restored in the same window (**11.8 s**), banner `SSH-2.0-sshw_0.1`. **Reverted** |
| Public TCP — `pipeTo(stub.connect())` (window **483.8 s**, 9:56:53–10:04:56 PM EST) | Warm PONG **187.1 ms**. Unauthenticated PING: `NOAUTH Authentication required.` After `stop.sh+sync`, PONG **494.4 ms** (RAM-snapshot resume, **not** a full AOF cold boot; earlier AOF cold PONG was **10,198.7 ms**). New-connection PING n=30: p50 **64.2 ms**, p99 **312.2 ms**, min 59.2, max 319.9, 30/30 PONG |
| `redis-benchmark` n=20,000, c=1/16/50 × P=1/16 × SET/GET | **No completed run.** Keepalive works (one guest pipe stayed open **188 s**). c=1 P=1 SET timed out at **240 s** (implies **< 83 req/s**); c=1 P=1 GET timed out at **189 s**; c=1 P=16 SET timed out at **15 s** (deadline). Remaining 9 combos skipped so SSH could be restored |
| SSH restore | Spectrum app restored to `ssh.softref.com` tcp/22 → worker `ssh`. Banner **`SSH-2.0-sshw_0.1`** on 172.65.116.160 in 33.1 ms at **10:04:56 PM EST** (brief misses, including apex IPs, then ok). App matched backup |

Earlier 10k snapshot vs AOF and HTTP warm latency numbers are unchanged and remain in the prior table in git (`out/prod` artifacts `03-warm-latency.json`, `08-snap-aof-*.json`).

## Changes (evidence → change → before/after → kept or reverted)

| Evidence | Change | Before → after | Kept? |
|---|---|---|---|
| `always` surviving (1,957) > acked (404): 80 ms drain under-counted in-flight `+OK`. Existing guest fsync → `OP_FLUSH` → `SqlStore.save` → `storage.sync` already waits; write-through would destroy throughput | Deleted the 80 ms drain and close-before-crash. Exact ack drain (idle after last byte, single-flight reader). Crash (`dispose`) before closing the socket. Flush/dirty counters only | `always` 404/1,957 → **3000/3000, lost 0**. Drain stopped at 3000 because 25 ms idle < lastFlushMs 30 | **Kept**. No write-through layer added |
| `everysec`/`no` lost every acked write in a ~1.1 s flood with no yields (guest cron never ran; acked data sat in page cache / dirty blocks) | 120 ms yield after each 1000-key chunk for `everysec` and `no` (~2.4 s flood) | `everysec` 15,109/0 → **20,000/15,000**, loss ≈ 0.6 s ≤ ~1 s. `no` 14,600/0 → **19,000 acked**; Redis refused to start until AOF `--fix`, then **7,000** survived | **Kept** the yields. `no` loss + corrupt tail reported honestly; no auto-`--fix` added to start.sh |
| 100k `POST /restore` HTTP 1101: `redisRestore` called `#webStop("restore")` / `stop.sh` on a kernel already stopped by `hold=stop` | Deleted that stop.sh on restore. If `#webInflight>0` return busy; else clear `#web`, dispose, `#ensureWeb`. Errors return JSON instead of a raw 1101 | 100k snap then **HTTP 1101** → snap 1,201 ms, restore **HTTP 200 / 84 ms**, all 100k keys + fresh PONG | **Kept** |
| TCP c=1 P=1 < 83 req/s while connect+PING is ~68 ms. Hypothesis: Worker `pipeTo(stub.connect())` is an extra per-chunk hop | Replaced with `stub.redisTcp(socket)` (pass the inbound Socket over DO RPC) | Spectrum probe: **Connection reset by peer, 33 ms**, no Redis PONG | **Reverted**. Socket-as-RPC is not a working inbound path |
| After revert, same Spectrum window on the known pipe hop | No further TCP path change | Warm PONG 187 ms; connect p50 **64.2 ms**; keepalive confirmed; **redis-benchmark n=20k still does not finish** (< 83 req/s on a live pipe). SSH restored | Pipe hop **kept** as the working path. Throughput on that path is **unfixed** |

Keepalive / idle snapshot / AOF / web-console machinery was **not** deleted. Durability and snapshot tests still depend on the web-kernel lifecycle; the TCP tests did not prove those layers unnecessary.

## Mid-write durability (detail)

Strongest crash used: `dispose` of the web kernel with **no `stop.sh`, no `sync`, no RAM snapshot**. Snapshots were dropped first so resume could only be AOF. `acked` is now the number of complete `+OK` replies read until the socket went idle (25 ms after the last byte). For `always`, that idle is shorter than a ~30 ms SQLite flush, so only 3,000 of 20,000 issued writes had been acknowledged when we crashed; every one of those 3,000 survived.

`everysec` needed yields so the guest clock could advance and the Redis cron could fsync. Of 20,000 acked writes in 2,425 ms, 15,000 survived (last ~5,000 / ~0.6 s lost).

`no` flushed only when the block layer happened to (3 flushes, maxDirty 96). 19,000 writes were acked. The incremental AOF tail was truncated mid-record. Redis 8.8.0 refused to load it (`Bad file format` at offset 1,545,941). After `sudo redis-check-aof --fix` on the manifest, the tail shrank by 2,347 bytes and DBSIZE was 7,000. That is what was already durable on disk, not a repair of lost acks.

## 100k snapshot restore (detail)

Load was in-guest `redis-cli --pipe` (100,000 replies, 0 errors). Values equal the key names. `POST /snapshot {"hold":"stop"}` then `POST /restore`. A **new HTTP `/cmd`** after restore was the fresh client (DBSIZE, GET first/last, PING). Resume from the RAM snapshot was **84 ms** versus **9,748 ms** AOF boot at the same size (the AOF figure is from the earlier pass tonight).

## Public TCP (detail)

softref.com (Pro) already uses its one Worker-origin Spectrum TCP slot for SSH. A second app is not allowed (11034). Each swap used backup `secrets/ssh-spectrum-backup.json` (not committed). Restore runs in a `finally` with an 8-minute deadline and was verified after both windows.

The Socket-over-RPC attempt was deployed only on this Worker, failed immediately, and was reverted before the second window. The working path remains Worker `connect()` → `pipeTo(stub.connect())` → DO `connect()` → `vm.connect(6379)`. Observability during the 240 s SET / 189 s GET timeouts showed a single guest pipe staying open for the life of the client (`[tcp] VM.connect pipes done in 188453ms` when the GET client timed out), so the < 83 req/s figure is per-command time on a keepalive connection, not connect/AUTH per request. Connect+PING p50 ~64 ms is still a new-connection cost.

DoH must be used from this box (stub DNS is not the public Internet). `redis-benchmark` needs `-a`; argv is never recorded.

## Artifacts (no secrets)

`out/prod/10-durability-always.json`, `10-durability-everysec.json`, `10-durability-no.json`, `10-durability-no-after-fix.json`, `10-no-boot-logs.json`, `10-no-aof-fix.json`, `10-restore-100k.json`, `10-fix-verify.json`, `11-tcp-socket-rpc-fail.json`, `06-tcp-spectrum.json`, this file. Earlier `08-*` / `09-*` / warm-latency artifacts are unchanged.
