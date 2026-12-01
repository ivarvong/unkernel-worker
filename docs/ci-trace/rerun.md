# CI re-run: mpl's full suite with read-through golden chunks (2026-12-01)

Same commit as [README.md](README.md) (mpl 8befb5c, 123 jobs, 32 shards, the builtin `mpl` config), same deployment,
same day. What changed is the build: this branch (`ci-rerun` = `ci-trace` + `main`) plus `lazy-golden-fix` (draft
#45): a golden chunk a shard fetches from R2 is kept in the shard's own SQLite rows (`gchk`), so it is fetched once
per shard instead of again whenever the 12 MiB isolate cache evicts it. The run budget was raised (1440 busy
shard-minutes, 1000 hops; it cancelled both earlier runs at 360) through an inline config; the inline config also
carries a `cache.salt` field, which only changes the cache key, so the cold run built a fresh golden.

## Headline (measured, production, n=1 per row)

"122 jobs" = every job except `check:typecheck` (TypeScript 7's native Go binary, interpreted). Walls are from the
trigger. Idle = shard-seconds with no job, over the whole run (to the last job).

| run | wall, 122 jobs | wall, all 123 | result | busy shard-s | rows written | R2 golden chunk fetches | idle share |
|---|---|---|---|---|---|---|---|
| GitHub Actions (ubuntu-latest) | 154 (whole workflow) | 154 | pass | - | - | - | - |
| earlier today, cold (lazy, no read-through) | 1,829 | stopped at 1,862 by budget | 122/123 | 22,653 | 33,914 | not recorded | 51.3% |
| earlier today, warm (lazy, no read-through) | 1,511 | stopped at 1,567 by budget | 122/123 | 21,998 | 36,217 | 78,305 (80.9 GB) | 54.9% |
| this build, cold (incl. 318 s golden build) | **1,019** | **1,183** | **123/123 pass** | 12,916 | 38,034 | 4,217 (4.2 GB) | 50.5% |
| this build, warm (golden reused) | **893** (121 of 122 by 614) | **893** | **123/123 pass** | 11,664 | 32,468 | 535 (0.55 GB) | 58.2% |

The fix trades rows for fetches: 4,039 read-through rows written in the cold run (12% of its 38,034 rows; shard
prepare 157 imports/resets, 143 shard-s), for 18x fewer R2 chunk fetches than the earlier warm run. Job-API hop idle
(io-wait) fell from 2,898 of 6,624 hop-s (44%) to 616 of 4,659 (13%) cold.

Retries, cold: 2 (`check:typecheck` hit /run/'s 300 s CPU limit at 376 s and moved to the job API, where it passed
in 3 hops; `compare[212:226]` lost one attempt to an isolate memory admit, 181 s). Warm: no job attempt failed in the CI summary; the trace shows retry phases on two shards (red, shards 17 and 23) that the summary does not list (not investigated). Read-through rows written warm: 351; job-API hop idle 356 of 5,170 hop-s (7%).

![cold Gantt](rerun-cold-gantt.png)
![cold phases](rerun-cold-phases.png)
![warm Gantt](rerun-warm-gantt.png)
![warm phases](rerun-warm-phases.png)

## Longest jobs

Cold (wall, command time, io-wait = guest idle on the job API, from `tools/ci-trace`):

| job | shard | mode | wall s | dispatch | boot/restore | run | io-wait | checkpoint | vm-other | died hops / retry | guest s | hops | attempts (earlier s) | rows |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| test:png-mem | 3 | job | 666.6 | 3.2 | 0.3 | 579.5 | 67.7 | 15.8 |  |  | 643.8 | 4 | 1 (0.0) | 2154 |
| test:examples | 19 | job | 611.8 | 12.7 | 0.1 | 537.7 | 50.5 | 10.8 |  |  | 597.0 | 3 | 1 (0.0) | 1475 |
| check:typecheck | 1 | job | 453.4 | 2.4 | 0.1 | 415.0 | 27.7 | 8.2 |  |  | 441.8 | 3 | 2 (375.6) | 2256 |
| test:issue14 | 7 | job | 417.8 | 4.6 | 0.2 | 361.5 | 46.4 | 5.2 |  |  | 405.7 | 3 | 1 (0.0) | 3293 |
| test:png-palette | 6 | job | 382.7 | 4.4 | 0.2 | 342.4 | 30.7 | 5.0 |  |  | 367.0 | 2 | 1 (0.0) | 531 |
| test:conic | 12 | job | 376.5 | 4.7 | 0.3 | 337.8 | 29.8 | 3.9 |  |  | 362.1 | 2 | 1 (0.0) | 446 |
| test:glyphcache | 9 | job | 355.0 | 4.9 | 0.4 | 303.3 | 42.9 | 3.5 |  |  | 340.9 | 2 | 1 (0.0) | 541 |
| compare[238:239] | 8 | job | 351.2 | 3.4 | 0.4 | 292.8 | 51.8 | 2.9 |  |  | 340.9 | 2 | 1 (0.0) | 784 |
| compare[236:237] | 2 | job | 347.3 | 6.5 | 0.3 | 282.7 | 51.8 | 6.1 |  |  | 335.0 | 2 | 1 (0.0) | 865 |
| test:annotate | 25 | job | 327.2 | 4.2 | 0.1 | 235.8 | 82.7 | 4.3 |  |  | 316.2 | 2 | 1 (0.0) | 661 |
| test:tight-measure | 20 | run | 264.1 |  | 0.0 | 262.7 |  |  | 1.4 |  | 262.8 |  | 1 (0.0) | 143 |
| compare[187:212] | 0 | run | 254.9 | 1.6 | 0.0 | 250.8 |  |  | 2.4 |  | 251.2 |  | 1 (0.0) | 85 |
| compare[330:336] | 23 | run | 243.1 |  | 0.0 | 72.7 |  |  | 3.0 | 167.4 | 72.8 |  | 1 (0.0) | 174 |
| compare[142:164] | 4 | run | 219.4 | 1.3 | 0.5 | 208.0 |  |  | 9.5 |  | 208.3 |  | 1 (0.0) | 182 |
| test:libm-equiv | 13 | job | 216.7 | 4.4 | 0.2 | 188.5 | 19.6 | 4.1 |  |  | 205.0 | 2 | 1 (0.0) | 391 |

Warm:

| job | shard | mode | wall s | dispatch | boot/restore | run | io-wait | checkpoint | vm-other | died hops / retry | guest s | hops | attempts (earlier s) | rows |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| test:examples | 2 | job | 877.1 | 3.8 | 0.0 | 805.9 | 44.0 | 23.3 |  |  | 856.5 | 5 | 1 (0.0) | 1849 |
| test:png-mem | 1 | job | 598.2 | 4.7 | 0.2 | 551.6 | 26.4 | 15.4 |  |  | 578.8 | 4 | 1 (0.0) | 1924 |
| test:conic | 0 | job | 575.0 | 3.9 | 0.3 | 553.9 | 1.4 | 15.5 |  |  | 556.1 | 4 | 1 (0.0) | 890 |
| check:typecheck | 3 | job | 487.9 | 3.6 | 0.3 | 439.5 | 33.8 | 10.7 |  |  | 474.6 | 3 | 1 (0.0) | 2380 |
| test:issue14 | 6 | job | 486.9 | 4.6 | 0.2 | 420.0 | 51.3 | 10.8 |  |  | 470.1 | 3 | 1 (0.0) | 3223 |
| test:annotate | 12 | job | 360.3 | 11.4 | 0.2 | 278.9 | 65.7 | 4.0 |  |  | 345.8 | 2 | 1 (0.0) | 609 |
| test:png-palette | 7 | job | 359.6 | 4.9 | 0.1 | 343.0 | 3.3 | 8.3 |  |  | 349.9 | 2 | 1 (0.0) | 431 |
| test:glyphcache | 4 | job | 348.3 | 3.5 | 0.0 | 334.6 | 6.2 | 4.0 |  |  | 342.2 | 2 | 1 (0.0) | 410 |
| compare[238:239] | 8 | job | 312.4 | 2.7 | 0.0 | 281.3 | 22.4 | 5.9 |  |  | 302.9 | 2 | 1 (0.0) | 655 |
| compare[164:187] | 20 | run | 232.4 | 1.2 | 0.3 | 228.5 |  |  | 2.4 |  | 228.8 |  | 1 (0.0) | 43 |
| compare[142:164] | 15 | run | 214.3 | 1.5 | 0.0 | 211.0 |  |  | 1.7 |  | 211.3 |  | 1 (0.0) | 102 |
| compare[236:237] | 9 | job | 210.8 | 2.7 | 0.3 | 184.7 | 19.9 | 3.1 |  |  | 205.1 | 2 | 1 (0.0) | 714 |
| compare[375:383] | 23 | run | 183.2 |  | 0.0 | 49.3 |  |  | 2.6 | 131.4 | 49.5 |  | 1 (0.0) | 25 |
| test:libm-equiv | 18 | job | 164.1 | 3.2 | 0.1 | 159.2 | 1.5 |  |  |  | 159.4 | 1 | 1 (0.0) | 83 |
| compare[95:117] | 22 | run | 160.5 | 1.5 | 0.5 | 157.8 |  |  | 0.7 |  | 157.8 |  | 1 (0.0) | 60 |

## Critical path

For the 122 jobs: `test:png-mem`, one file, on the job API from the first second of the CI run: 667 s cold (580 s
run, 68 s io-wait, 16 s checkpoints, 4 hops), 598 s warm (552 s run, 26 s io-wait). It is CPU-bound now (io-wait 10%), so neither more shards
nor rebalancing can bring the 122-job wall below its length; only a faster guest or splitting the file can.
In the warm run the last job is `test:examples`: 877 s, 5 hops, 806 s run and 44 s io-wait, against 612 s
(3 hops, 538 s run) cold. Its hops each used ~181 s of estimated CPU, so it needed ~1.5x the guest CPU of the cold
run on the same disk contents: CPU-bound, and the variance between the two runs (placement, host CPU) is not
explained here. Without it the warm 122-job wall would have been 614 s (`test:png-mem`, 598 s).
For all 123 (cold): `check:typecheck`, which first spends 376 s on /run/ before its CPU limit moves it to the job API.

## Scheduling fixes

Not measured as separate runs (time). What the two runs show:

- (i) Long jobs straight to the job API: the duration history already does it once a job has passed. In the warm run
  `check:typecheck` started on the job API at 16 s and passed at 504 s (488 s, 3 hops, 34 s io-wait), with no /run/
  attempt; in the cold run it lost 376 s on /run/ first. The hop-0 deaths of png-mem and examples at 546-570 s seen
  earlier did not recur in the cold run (no died hops). A per-job `{"mode": "job"}` override for typecheck in the
  config does the same for a first run (the config format already supports it; not committed as a default).
- (ii) Rebalance / longest first: jobs are already ordered by history, and the long job-API jobs start in the first
  second (both Gantts). The 122-job wall equals the longest single job, so rebalancing cannot shorten it.
- (iii) 64 shards: needs `MAX_SHARDS=64` on the CI Worker. Not run; with the critical path a single job it would add
  idle, not shorten the wall.
- (iv) Platform tick: `TICK_MS` var added on this branch (default 15000). Not run; the tick only delays the start
  after a golden build and the detection of the end, not job dispatch (the CI object ticks every 10 s and is kicked
  on job completion).

## What the in-flight pieces would change (estimated)

- Node jobs on the host's V8 (draft #46): 4-20 s per job measured in production there. If png-mem, examples and the
  other job-API files ran that way, the critical path would become the slowest remaining guest job; the 122-job wall
  would be bounded by the longest pixel slice (~250-390 s here) unless those move too. Estimated, not run.
- Typecheck compiled to wasm: 6.6 s standalone, but 309 MB of wasm memory against a ~225 MiB loaded-isolate limit,
  so it does not fit today. If it did, the all-123 wall would equal the 122-job wall. Estimated.
