# CI trace: mpl's full suite, where the time goes (production, 2026-12-01)

The example config `mpl` (src/platform/config.ts) on mpl @ 8befb5c: typecheck, strict and lint checks, 49 test files
and 477 pixel cases in 71 time-balanced slices, 123 jobs on 32 shards (config `shards: 32`, `MAX_SHARDS` 32,
the 6 default regions, run budget 360 busy shard-minutes). The same commit ran on GitHub Actions in run 45232586943.
Each run was exported as an OTLP/JSON trace and rendered with `tools/ci-trace/trace.mjs`.

## Headline

| run | wall (s) | jobs passed | busy (shard-s) | rows written | retried attempts |
|---|---|---|---|---|---|
| GitHub Actions, job `test` (ubuntu-latest, image ubuntu-26.04) | **151** (workflow 154) | all | n/a | n/a | 0 |
| ours, cold (golden built from scratch) | stopped at **1,862** by the run budget (busy 378 > 360 min) | 122/123 | 22,653 | 33,914 | 4 |
| ours, warm (golden and pool reused) | stopped at **1,567** by the run budget (busy 367 > 360 min) | 122/123 | 21,998 | 36,217 | 4 |
| ours, the 3 longest jobs + typecheck, eager golden copy (step 5) | 607 (4 shards) | 4/4 | 2,163 active | 12,629 | 0 |

All measured. Wall is from the trigger (the platform's `created`) to the last job's end or the stop, on the CI
object's clock. GitHub's numbers come from the Actions API (`started_at`/`completed_at`) and the job log's timestamps.

**We do not beat 154 s today, cold or warm.** Both runs were cut by the run budget after 26-31 minutes with
check:typecheck unfinished; the other 122 jobs passed.

## Where the time goes

![shard timeline](cold-gantt.png)

![shard-seconds by phase](cold-phases.png)

![lazy overlay vs eager golden](eager.png)

![warm shard timeline](warm-gantt.png)

Shard-seconds by phase (32 shards x the run, plus the golden build when the run built it):

| phase | cold shard-s | cold share | warm shard-s | warm share | what |
|---|---|---|---|---|---|
| run | 16,887 | 34.6% | 15,832 | 31.9% | the command (/run/: including its disk reads; job API: guest compute) |
| io-wait | 2,811 | 5.8% | 2,898 | 5.8% | job API only: the guest idle inside a hop (job.ts `idleWallMs`), mostly waiting on golden-overlay reads |
| retry | 2,559 | 5.2% | 2,971 | 6.0% | attempts that did not count (wall timeout, 300 s CPU limit, isolate busy, hops that died) |
| unfinished | 661 | 1.4% | 266 | 0.5% | check:typecheck, still running at the stop |
| golden | 314 | 0.6% | 0 | 0% | the golden build (apk 46.6, npmrc 30.2, clone 43.5, npm ci 98.7, warm 35.5 + 28.6, prep 1.3, export 29.3 s) |
| vm-other | 283 | 0.6% | 177 | 0.4% | /run/ only: swap on, sync, teardown (elapsed minus boot minus command) |
| prepare | 121 | 0.2% | 91 | 0.2% | shard prepares (cold: 32 lazy imports of 0.5-2.8 s; warm: 32 pool reuses) and pool resets between jobs |
| dispatch | 59 | 0.1% | 62 | 0.1% | RPC and scheduling around attempts and hops |
| checkpoint | 40 | 0.1% | 45 | 0.1% | cold 8, warm 10 checkpoints of 81-123 MB, 1.7-9.7 s each |
| boot | 15 | 0.0% | 12 | 0.0% | median kernel boot 21 / 25 ms; base image from isolate memory 92, R2 17, upstream 0 (both runs) |
| idle | 25,008 | 51.3% | 27,263 | 54.9% | shards with nothing to run, mostly waiting for the last few long jobs |

The overheads that this layer adds (prepare, boot, dispatch, checkpoint) are under 0.5% of shard time. The time is
in the commands themselves, in the disk reads under them, and in the tail of a few long jobs.

### Root cause: the lazy golden overlay rereads R2

With the lazy overlay (the default) a shard never holds its golden disk: every block it reads that the job has not
written comes from R2 in 1 MiB chunks through a 12 MiB per-isolate cache (src/store.ts `GOLDEN_CACHE_BYTES`). The
golden disk is 69,340 4-KiB blocks (284 MB, 122 MiB packed). Measured from the per-boot store counters:

- test:examples, cold, one 379 s hop: 3,455 R2 fetches, 3.72 GB, guest idle 319 s of 379 s.
- warm run, 134 attempts and hops with stats: 80.9 GB read from R2 (78,305 chunks), about 600 MB each, for a 284 MB disk.
- The same 4 jobs with an eager golden copy (`disk: {overlay: false}`): 7-8 MB from R2 per job, guest idle 1-12 s
  per 182-194 s hop, and each job 1.9-3.1x faster (below).

The pool does not help: a reused shard is reset to the golden, but the golden itself is still remote.

### Critical path

Cold: the platform build (348 s from trigger to the CI run's start, of which the golden build is 314 s), then
check:typecheck (outlined in the charts): /run/ wall timeout at 426 s (416 s command, 96 MiB) -> /run/ again, the 300 s CPU limit at 413 s ->
job API, whose hop 0 reached the 600 s hop wall cap with 119 s of guest CPU (the rest idle) -> unfinished at the
stop. The pool's history is empty on a new deployment (cold) and is only written when a CI run ends normally, so
typecheck was not routed to the job API up front; warm repeats it: /run/ wall timeouts at 424 and 423 s, the CPU limit at 417 s, then the job API, unfinished at the stop (1,264 s of the 1,551 s CI run spent on failed attempts).

### The 10 longest jobs against GitHub Actions

Ours: final attempt of the cold run (wall, and run = command time on the VM's clock, job API: hop compute plus
io-wait). GitHub: the pixel slices from the job log's per-case timestamps; test files from a native run of the
same commit on a laptop (Apple M5 Pro, node 24.20, serial), scaled by 2.43 so their sum matches the GitHub step
(45.4 s for the 48 files after compare.ts). Both GitHub columns are therefore partly estimated.

| job | mode | wall s | run s | GitHub s (est.) | run / GitHub | source |
|---|---|---|---|---|---|---|
| test:png-mem | job | 1480 | 900 | 6.6 | 136x | laptop x2.43 |
| test:examples | job | 1359 | 796 | 7.6 | 104x | laptop x2.43 |
| test:annotate | job | 530 | 529 | 2.0 | 262x | laptop x2.43 |
| test:png-palette | job | 526 | 506 | 3.4 | 150x | laptop x2.43 |
| compare[236:237] | job | 460 | 459 | 4.1 | 112x | job log |
| check:typecheck | run | 413 | not finished (300 s CPU limit) | 1.4 |  | laptop x2.43 |
| test:issue14 | job | 384 | 379 | 0.9 | 404x | laptop x2.43 |
| compare[142:164] | run | 382 | 364 | 1.3 | 278x | job log |
| test:glyphcache | job | 361 | 351 | 3.0 | 118x | laptop x2.43 |
| test:conic | job | 343 | 334 | 2.4 | 137x | laptop x2.43 |

### What changed since docs/results.md

| | docs/results.md (2026-11) | this run (cold) |
|---|---|---|
| rows written | 2.03-4.8 M per run | 33,914 (warm: 36,217) |
| shard prepare | 6-14 s import, 0.1-1.1 s pool reset | 0.5-2.8 s lazy import, pool reset 0.36 s median (n=159, max 9.0 s) |
| boot failures | earlier production runs saw `alpine.erofs` boot errors | none in 127 attempts; base image from memory 92, R2 17 |
| cost | $2.05-4.85 | $0.07 (rows $0.034, duration $0.036) |
| wall | 602 s warm, 879 s cold | stopped at 1,862 s (cold), stopped at **1,567** by the run budget (busy 367 > 360 min) (warm) |

The log-structured disk removed the row cost (about 60-140x fewer rows) and the import time. It made the wall time
worse: what the import used to copy once, each job now reads from R2, several times over.

## What if

| | cold (s) | warm (s) | kind |
|---|---|---|---|
| (i) prepare, boot, checkpoint, retry, idle = 0 (each job's final attempt, run + io-wait, LPT on 32 shards) | 900 (png-mem) | 908 (examples) | simulated from measured job times |
| (i') and io-wait = 0: eager golden, the 4 longest jobs measured (step 5) | about 593 (png-mem, 552 s guest compute) | same | measured for those 4 jobs |
| (ii) the longest jobs split until 32 shards are balanced (sum of run time / 32) | 616 | 585 | simulated, assumes perfect splitting and keeps the io-wait |
| (iii) guest Node at native-like speed (knode, experiments/nodeperf) | golden build + about 13 | about 12 | estimated |

(iii): each job takes its GitHub-equivalent time plus this run's median per-job overhead (1.9 s, measured),
scheduled LPT on 32 shards: 12.9 s, set by the longest pixel slice (4.1 s on GitHub). nodeperf measured knode at
53.6 s for the oracle suite against 83.8 s native on the same laptop (local, not production), so native-like is the
right order. That estimate needs the disk reads to be local too (an eager or cached golden); with today's lazy
overlay the io-wait alone is minutes. It does not cover the golden build: apk, the clone and the R2 export are not
Node (46.6 + 43.5 + 29.3 s measured) and npm ci is (98.7 s interpreted).

## Can we beat 154 s?

No, not today: cold 1,862 s and warm 1,567 s (both stopped by the budget) against 151 s. The interpreter runs mpl's longest test files at 80-410x their GitHub time (test:png-mem 552 s of guest
compute with an eager golden against about 6.6 s on GitHub), so even with no overhead at all the wall is bounded at
about 600 s by single jobs that cannot be split without changing mpl.

For a warm run under 154 s, all of these must hold:

1. The golden disk is local to the shard, or cached in full (eager copy, or a cache larger than the 284 MB disk);
   the lazy overlay's rereads cost more than the compute for many jobs.
2. Guest Node runs at native-like speed for test files and tsc (knode or an equivalent), or the longest files are
   split in mpl. With native-like speed the job tail is about 4 s plus about 2 s of overhead per job.
3. Jobs are routed by history from the first run (typecheck needs 454 s of guest CPU, measured with the eager
   golden, so it belongs on the job API), and no attempt is wasted on a /run/ wall timeout or the 300 s CPU limit.
   Today the pool's history is written only when a CI run ends normally, and a budget cancel is not normal, so
   both runs left it empty and the next run would repeat the same three failed typecheck attempts.
4. The golden is reused (cold needs 314 s to build it today, more than 154 s by itself).

## Caveats

- The step-5 run (4 shards) ran while the warm run's last 3 jobs were running; both read from the same R2 bucket.
- In both runs the first hop of test:png-mem and test:examples died without a checkpoint at 546-570 s (job.ts
  `died`, no deploy in between). The cause was not determined; it cost 1,116-1,118 shard-s per run.
- One run each, cold and warm (n=1). Shards land in whatever colo the location hint gives; no colo was controlled.

## Clocks and how the trace is built

- Attempt start/end (`t0`/`t1`) and shard prepares: the CI object's `Date.now()` right after the awaited RPC.
- Boot, command, elapsed: the VM object's clock (`bootMs`, `results[0].ms`, `elapsedMs`).
- Job-API hops: the VM object's clock (`at`, `wallMs`, `bootMs`/`restoreMs`, `snapMs`), CPU from job.ts's
  `cpuEstMs` (wall minus guest idle), io-wait = `idleWallMs`.
- Guest: `date +%s` and `/proc/uptime` around the command (busybox `date` has no `%N`). Warm /run/ jobs: the guest's
  duration matches the VM's command time within 5 ms median, 59 ms max (n=109).
- Not recorded: guest instruction counts (`insns` is not in /run/ replies at this version). The per-isolate
  `golden.ms` counter accumulates over the isolate's life, so it is not used; the per-boot `store.r2Bytes` is.

```sh
curl .../ci/<ciRunId> > run.json; curl .../ci/goldens > goldens.json   # bearer RUN_TOKEN
node tools/ci-trace/trace.mjs export run.json --golden goldens.json --name <golden> --trigger-ms <created> > run.otlp.json
MPLJS=<mpljs checkout> node tools/ci-trace/trace.mjs render run.otlp.json out/   # gantt.png phases.png top15.md stats.json
```
