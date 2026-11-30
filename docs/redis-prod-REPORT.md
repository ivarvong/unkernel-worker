# Production report — unkernel-redis-poc

Labeled **production**. Worker `unkernel-redis-poc` at `https://unkernel-redis-poc.ivar.workers.dev`. Guest Redis 8.8.0 in a 96 MiB unkernel, `maxmemory 64mb`, Durable Object `run-redis96`. Times are America/New_York (EST). No secret values.

Current Worker version: `63b80ace-d37a-4a86-a495-f2f4b1ad98e9` (in-DO bench + cmd timing). RAM snapshot gen 31 holds `appendfsync no`. SSH on softref.com was restored after every Spectrum window and verified by connecting to **172.65.116.160:22** (box stub DNS is wrong for names).

## Compact production table (TCP throughput pass, 10:30–11:04 PM EST)

| Test | Result |
|---|---|
| HTTP `/cmd` SET n=30 (new connection + AUTH each time) | wall p50 **204 ms**, in-DO `cmdMs` p50 **45 ms** while Redis had `appendfsync always` |
| In-DO keepalive loop, `appendfsync always` (was the live RAM snapshot) | SET n=2000 P=1: **22.6 req/s**, p50 **44 ms**, p99 55 ms. GET n=2000 P=1: **5,797 req/s**, p50 0–1 ms |
| In-DO keepalive loop, after `CONFIG SET appendfsync no` | SET n=2000 P=1: **3,372.7 req/s**, p50 0 ms, p99 1 ms. GET n=2000 P=1: **3,913.9 req/s**, p50 0 ms, p99 1 ms |
| Public TCP, connect PING n=30 | p50 **63.55 ms**, p99 **254.0 ms**, 30/30 PONG (new-connection cost, similar to before) |
| Public TCP, warm / snapshot-resume PONG | warm **64.0 ms**; after `stop.sh+sync` **296.5 ms** (RAM snapshot resume, not AOF cold) |
| Public TCP `redis-benchmark` c=1 P=1 SET | n=20,000 timed out at 240 s (same ceiling as before). n=2,000 **completed**: **84.35 req/s**, p50 **11.351 ms**, p95 12.871, p99 **20.527 ms**, avg 11.841, min 10.088, max 229.247 (wall 23,922 ms) |
| Public TCP `redis-benchmark` other combos | c=1 P=1 GET n=20,000 timed out at 166 s; c=1 P=16 SET n=20,000 timed out at 15 s (restore deadline). Remaining 9 combos skipped so SSH could be restored |
| SSH restore | `ssh.softref.com` tcp/22 → worker `ssh`. Banner **`SSH-2.0-sshw_0.1`** on 172.65.116.160:22 at **11:04:42 PM EST** (26.7 ms after a brief miss). App matched backup |

## Changes (evidence → change → before/after → kept)

| Evidence | Change | Before → after | Kept? |
|---|---|---|---|
| In-DO SET p50 44 ms / 22.6 req/s vs GET 5,797 req/s. `CONFIG GET appendfsync` was **`always`** (left in the RAM snapshot by earlier fsync tests), so every SET fsynced through kwblk to SQLite (~30–45 ms) | `CONFIG SET appendfsync no`, wrote the mode file, took RAM snapshot gen 31. Product is Redis in a DO with RAM + snapshot on stop/resume, not per-write AOF durability | In-DO SET **22.6 → 3,372.7 req/s**. Public TCP c=1 P=1 SET: n=20k still times out at 240 s; n=2,000 finished at **84.35 req/s**, p50 **11.351 ms** | **Kept** (`no` in snap gen 31 + mode file). Default `appendfsync no` and apply-on-resume via start.sh are in the worktree (not in the version that ran this window) |
| Passing the password as `redis-benchmark -a <pass>` shows up in `pgrep` | Local AUTH-injecting proxy; `redis-benchmark` talks to 127.0.0.1 with no `-a`. `-x`/`-a` orders either used the literal `-x` as the password (WRONGPASS) or failed CLI parse | Two short Spectrum windows produced no bench numbers; the third window produced the table above. Password not in argv or artifacts | **Kept** the proxy |
| Worker `pipeTo(stub.connect())` hop vs in-DO pump | No hop change in this pass (Socket-as-RPC was already reverted). After removing per-SET fsync, public c=1 P=1 is still ~11 ms / ~84 req/s vs ~0.3 ms / 3.4k req/s in-DO | Remaining public-TCP gap is the Worker↔DO byte hop (~11 ms p50), not guest Redis | Hop unchanged. Throughput on the public path is **improved for SET vs `always`, but n=20k at c=1 P=1 still does not finish in 240 s** |

## Where the per-request time went

Measured first, no Spectrum:

1. HTTP `/cmd` opens a new `vm.connect` + AUTH for every command. Wall p50 is ~150–200 ms (workers.dev RTT). While `appendfsync always` was on, the SET itself was **45 ms** inside the DO.
2. An in-DO keepalive loop (one `vm.connect`, many SET/GET) isolates the guest pump. GET was already thousands of req/s. SET was **44 ms** until `appendfsync` was flipped to `no`, then **sub-millisecond** (3.4k req/s).
3. Public TCP keepalive (Spectrum → Worker `connect()` → `pipeTo(stub.connect())` → DO `connect()` → `vm.connect(6379)`) after that fix: SET p50 **11.351 ms** (**84.35 req/s**). Connect+PING p50 stays **~64 ms** (new connection, not the keepalive path).

So the 22 req/s SET ceiling was per-write AOF fsync. The remaining public ~84 req/s ceiling is the extra Worker↔DO pipe hop (about 11 ms each command). n=20,000 at 84 req/s needs ~237 s, which is why the 240 s budget still times out.

## Public TCP windows (all restored SSH)

softref.com (Pro) still has only one Worker-origin Spectrum TCP slot (11034). Each swap used `secrets/ssh-spectrum-backup.json` (not committed) and restored in a `finally`. Banner checks used **172.65.116.160:22** directly.

- 10:53:10–10:53:51 PM EST (41.3 s): `redis-benchmark -a -x` AUTH'd as the literal string `-x` (**WRONGPASS**). SSH restored, banner ok.
- 10:54:44–10:55:21 PM EST (38.0 s): `-x -a` failed CLI parse (help text, ~3 ms). SSH restored, banner ok.
- 10:56:39–11:04:42 PM EST (484.0 s): local AUTH proxy; password never in argv. Numbers in the table above. SSH restored, banner ok at 11:04:42 PM EST.

## Artifacts (no secrets)

`out/prod/12-in-do-bench.json`, `12-in-do-bench-after-no.json`, `12-tcp-before-appendfsync-fix.json`, `13-tcp-wrongpass-x-order.json`, `14-tcp-xa-usage.json`, `06-tcp-spectrum.json`, this file.
