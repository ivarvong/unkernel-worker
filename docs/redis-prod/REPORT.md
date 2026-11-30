# Production report — unkernel-redis-poc

Labeled **production**. Worker `unkernel-redis-poc` at `https://unkernel-redis-poc.ivar.workers.dev`. Guest Redis 8.8.0 in a 96 MiB unkernel, `maxmemory 64mb`, Durable Object `run-redis96`. Version during these runs: `66cba65b-e9a1-4f04-a7df-549bfb43ad54`. Times are America/New_York (EST). No secret values.

Measurements: 29 Nov 2026, 8:25 PM–9:29 PM EST. No leftover console kernel was holding the 110 MiB isolate budget before the snapshot, durability, or TCP tests (`#vm` running=false).

## Compact production table

| Test | Result |
|---|---|
| HTTP warm SET (n=100, keepalive) | p50 **68.8 ms**, p99 **151.0 ms**, **15.28** SET/s |
| HTTP warm GET (n=100, keepalive) | p50 **68.3 ms**, p99 **134.0 ms** |
| First-boot cold PING (HTTP, earlier) | **20,586 ms** HTTP / **18,800 ms** start.sh (R2 image 508 ms, apk Redis 8.8.0) |
| Evict then recover (HTTP, AOF) | GET **1,339 ms** HTTP / **604 ms** start.sh, `fromSnapshot` false |
| **10k keys — RAM snapshot resume** | Snap **692 ms** (34.5 MB). `POST /restore` **237 ms**, `restored: true`. DBSIZE 10000, first/mid/last keys + fresh-client PING/GET **ok**. used_memory 1.57M |
| **10k keys — AOF replay** | `stop.sh+sync`, drop snap, boot PING **2,356 ms**, `fromSnapshot` false. All 10k keys + fresh client **ok** |
| **100k keys — RAM snapshot** | Snap **870 ms** (45.9 MB, gen 10). **`POST /restore` failed HTTP 1101** (577 ms). A later fresh `POST /cmd` verified DBSIZE 100000 and first/mid/last keys (used_memory 6.99M). Do not treat the restore RPC as successful |
| **100k keys — AOF replay** | `stop.sh+sync`, drop snap, boot PING **9,748 ms**, `fromSnapshot` false. All 100k keys + fresh client **ok** |
| **1M keys** | **Not run.** 100k used_memory 7,328,862 B; linear 10× projection 73.3 MB exceeds the 64 MB cap |
| Mid-write crash, `appendfsync always`, n=20k issued | acked **404**, surviving **1,957**, lost-among-acked n/a (surviving > acked: 80 ms drain under-counted `+OK`). Early keys present (`calw:0`, `calw:1`); late keys missing. Fresh client PONG after **10,121 ms** AOF boot |
| Mid-write crash, `appendfsync everysec`, n=20k issued | acked **15,109**, surviving **0** (all acked writes lost). Boot **10,040 ms**, fresh PONG |
| Mid-write crash, `appendfsync no`, n=20k issued | acked **14,600**, surviving **0** (all acked writes lost). Boot **9,775 ms**, fresh PONG |
| Public TCP, non-disruptive Spectrum option | **None.** `cf spectrum apps create` for `redis.softref.com` tcp/6379 → APIError **[11034]** Zone cannot create more applications for requested protocol. Existing ssh app untouched |
| Public TCP (time-boxed swap, window **483.2 s**) | Warm PONG **68.5 ms**. Unauthenticated PING: `NOAUTH Authentication required.` Cold PING after `stop.sh+sync`: **10,198.7 ms** PONG. New-connection PING n=30: p50 **68.25 ms**, p99 **257.06 ms**, min 57.4, max 258.1, 30/30 PONG |
| `redis-benchmark` n=20,000, c=1/16/50 × P=1/16 × SET/GET | **No completed run.** c=1 P=1 SET timed out at **240 s** (implies **< 83 req/s**); c=1 P=1 GET timed out at **179 s**; c=1 P=16 SET timed out at **15 s** (deadline). Remaining 9 combos skipped so SSH could be restored inside 10 minutes |
| SSH restore | Spectrum app restored to `ssh.softref.com` tcp/22 → worker `ssh`. Banner **`SSH-2.0-sshw_0.1`** on 172.65.116.160 in 24.6 ms at 9:29:47 PM EST (brief miss during DNS/edge propagation, then ok). App matched backup |

## Snapshot vs AOF (detail)

Load was in-guest `redis-cli --pipe`. Values equal the key names. After each resume, a **new HTTP `/cmd` request** was the fresh client (PING + GET last key).

RAM-snapshot resume at 10k was about **10× faster** than AOF boot (237 ms vs 2,356 ms). At 100k the AOF path is the one with a clean official timing (9,748 ms); the snapshot path’s restore RPC threw, so there is no comparable official resume time.

The 100k `1101` happened after a successful `hold=stop` snapshot. Status right after still showed the snap rows (44 / 45.9 MB) and `web: false`. Subsequent `/cmd` served the data. Cause not fully diagnosed (possible isolate exception during `#ensureWeb` on the `/restore` request).

## Mid-write durability (detail)

Strongest crash used: `dispose` of the web kernel with **no `stop.sh`, no `sync`, no RAM snapshot**. Snapshots were dropped first so resume could only be AOF. `acked` is how many `+OK` replies were read in an 80 ms drain after the pipeline, not how many writes Redis had finished. That is why `always` has surviving (1,957) > acked (404): later `+OK`s were still in flight. Issued count is 20,000 in every mode; most in-flight writes never landed.

`everysec` and `no` both lost every acked write in this crash window (~1.1–1.2 s of pipelined SETs, then immediate dispose). FLUSHDB happened before the flood; post-crash DBSIZE was 0.

## Public TCP (detail)

softref.com (Pro) already uses its one Worker-origin Spectrum TCP slot for SSH. A second app is not allowed (11034, reconfirmed 9:21 PM EST). The reversible swap used backup `secrets/ssh-spectrum-backup.json` (not committed). Restore is in a `finally` with an 8-minute deadline.

Pass 1 earlier the same evening already had working AUTH and connect times; `redis-benchmark` failed then because `--no-auth-warning` is not a benchmark flag. This pass used `-a` (redacted in artifacts). Benchmarks still did not finish 20k requests inside the SSH window.

## Artifacts (no secrets)

`out/prod/08-snapshot-vs-aof.json`, `08-snap-aof-10000.json`, `08-snap-aof-100000.json`, `09-durability.json`, `06-tcp-spectrum.json`, this file.
