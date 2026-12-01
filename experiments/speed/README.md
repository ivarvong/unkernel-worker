# speed drop: mpl CI wall time and cost (2026-11-29)

Diff: `speed.diff` (unified, against `base-d9a5fa5a/`; cf-worker/src only). Tools, raw run JSON and local
measurements: `scratchpad/speed/` (tools/, runs/, data/). Deployed only as my own Workers
`unkernel-speed` (VM) and `unkernel-speed-ci` (CI), same RUN_TOKEN/VM_TOKEN gates (copied .env, not
printed; `/vm/x`, `/run/x`, `/job/x`, `/ci/x` answer 401 on both after every deploy). VM ids `speed-*`.
`unkernel` / `unkernel-ci` were not touched. One new R2 object set: `golden/mpl-8befb5c-v3s/` in
`unkernel-golden` (nothing existing overwritten).

## Results (mpl full `npm test` @ 8befb5c, 32 shards, 6 regions)

| run | what | result | wall | busy (shard-s) | rows written | $ / run (rows + duration) |
|---|---|---|---|---|---|---|
| r-mx1bv8sq-sylw (full run 2, unkernel d9a5fa5a) | baseline | 123/123 | 1,618 s | 13,821 | not measured (est. 2.07M import only) | est. ~$2.10 |
| S1 r-mx1huwd3-4s1p | baseline spec on my worker, cold pool (import), rows counted | 123/123 | 3,326 s (2 lost png-palette attempts + a deploy of mine mid-run) | 14,334 | **4,823,439** (import+resets 3.01M, jobs 1.82M) | **$4.85** |
| S2 r-mx1izbg7-uqnk | + png-mem split, golden v3s, push job ends; cold pool | 125/125 | 1,158 s | 12,699 | 5,169,902 (import 2.24M) | $5.19 |
| S3 r-mx1jqacp-aj01 | + warm pool (reset), LPT by history | 122/125 (3 infra: shard livelock, fixed in 6) | 980 s | 10,149 | 2,368,969 (resets 394k) | $2.39 |
| **S4 r-mx1kcky8-nxi6** | + hop budget 180 s, shard quarantine; warm pool | **125/125** | **602 s** | **9,634** | **2,034,455** | **$2.05** |

- The baseline's real cost was **~$4.85/run, not $2.10**: the 2.1 estimate counted only the import;
  measured job rows (almost all swap pages on /data) add ~1.8M. Pool reuse removes the import
  (seed 0.1-1.1 s instead of 6-14 s, 2.24M rows -> 0) and is exact (see Reset correctness).
- **What is left of the cost is swap.** S4: test:issue14 785k rows (+ ~0.4M to reset what it dirtied),
  check:typecheck 130k, png-mem 165k, examples 41k. Everything else ~100-300 rows per job. Without
  issue14 S4 would be ~0.85M rows, ~$0.86. Under $0.20 needs fewer rows per swapped page (next steps).
- DO duration is $0.015-0.023 per run (9.6-14.8k active shard-s x 0.125 GB x $12.50/M GB-s).
- Storage of a kept pool: 32 x ~286 MB = 9.2 GB -> ~$1.8/month (64: $3.7, 128: $7.3). It pays for
  itself against a 2.24M-row import after ~1 run/month.
- S4's 602 s includes a 311 s detour that is fixed afterwards (history demoted png-mem[clean-isolate]
  to /run/, it hit the 300 s CPU limit there and restarted on the job API; demotion is now removed,
  unkernel-speed-ci 30aca163, not re-run). Without it the critical path was png-palette 472 s (3 hops).
- Compile cache: with golden v3s 120 of 125 jobs added **zero** cache entries (`[cc] 467 entries`); with
  v2 every test missed its own entry file (`[cc] 217`, +2 entries, S1). The 3 png-mem jobs still miss
  (their children run with `--expose-gc`, which changes the V8 flag hash and so the cache directory).

### Projection (best clean duration observed per job, LPT, no hop deaths; `tools/floor.py`)

| shards | wall |
|---|---|
| 16 | 459 s |
| 32 | 344 s |
| 64 | 344 s |
| 128 | 344 s |

Busy is ~7.7k shard-s clean, so 32 shards already reach the longest-job bound; 64 and 128 buy only
slack for retries (and add neighbour isolate resets: more shards per isolate).

### Realistic floor: ~6 min at today's interpreter speed

The floor is the longest single process, and mpl's longest tests are plain scripts (no node:test, no
argv), so they cannot be split without editing mpl: issue14 353 s, png-palette 341-472 s, conic 323 s,
examples 310 s (best observed). png-palette is 39.45G guest instructions (local harness, identical at
96 and 128 MiB, no swap: data/h-pngpal-*.log); prod runs the interpreter at 88-101 MIPS (golden3 runs:
3.9G insns in 44.4 s, 4.49G in 44.2 s, 0.44G in 4.3 s) against ~197 MIPS on an M-series Mac in the same
harness, so 39.45G / ~90 MIPS = ~440 s. GitHub's 1.5-2.5 min needs ~3x interpreter speed or mpl splitting
those four files.


## What changed (speed.diff)

1. **Persistent shard pools with a pool journal (store.ts, golden.ts, index.ts, ci.ts).** After an import,
   meta `pool` = `<golden>@<export prefix or time>` and every first change to a block since then keeps the
   block's golden row in `blk_pool` (same transaction as the write). `resetPool()` writes them back in
   256-row transactions (`pool_resetting` set first, cleared last; `SqlStore.open` finishes a cut-short
   reset). `VM.diskPrepare(golden)` resets a shard pooled on that exact golden version, else imports.
   The CI resets each shard before every job (`resetBetweenJobs`, default on), so jobs no longer see
   what the previous job on the shard left. Pool key includes the manifest's `prefix ?? at`, so it is
   compatible with the sec drop's immutable goldens (a replaced golden never matches an old pool).
2. **Rows-written accounting.** `VM` wraps `ctx.storage.sql.exec` and sums `cursor.rowsWritten`; every
   RPC (`selftest`, `diskPrepare`, job hops, `jobStatus.rowsWritten`) reports its share; the run summary
   has `rowsWritten` and `cost` (rows x $1/M + 0.125 GB x active shard-s x $12.50/M GB-s).
3. **Scheduling by history (ci.ts).** The pool object keeps `hist` (last passing attempt per job name).
   Queued jobs go longest first; unknown jobs first in spec order. `adaptive`: a job whose last pass
   needed > 230 s CPU goes to the job API; a job-API job goes to /run/ only if its estimate was < 100 s.
4. **Job ends are pushed, not polled (job.ts notify, ci.ts jobDone).** Polling `jobStatus` every tick
   killed hops: one `jobStatus` RPC into a VM mid-hop stayed open ~303 s, was charged the hop's CPU and
   hit the limit (o11y: `jsrpc exceededCpu cpu=302500 wall=303120 rpcMethods=[jobStatus]`, same DO's
   alarm `exceededCpu` at the same second; run r-mx1huwd3-4s1p, speed-s1-2, 07:06:35, 07:12:02,
   07:17:42 UTC). Now the VM calls `CI.jobDone()` from `#end`; the CI polls only every 15 min as a
   fallback. Needs a `CI_DO` DO binding on the VM Worker (unkernel → unkernel-ci `CI`).
5. **Hop budget 180 s for CI jobs** (was job.ts's 240 s default): hops were also reset with the alarm
   itself at `exceededCpu` 302 s (r-mx1izbg7-uqnk 07:39:59-07:45:05): the guest-clock CPU estimate
   reads low for I/O-heavy hops.
6. **Shard quarantine (ci.ts).** Two pooled shards in one isolate ("oc") recycled each other's isolate
   110 times in a row (r-mx1jqacp-aj01: 3 jobs final infra); after 4 isolate memory resets in a row a
   shard backs off randomly and then is dropped for the run.
7. Small: `icount`/`mips` per /run/ command; `MAX_SHARDS` 128; `vmPrefix`; `GET /ci/vm/<vm>/digest`
   (SHA-256 over every block row) and `/acct`; `POST /ci/vm/<vm>/prepare`; dev-only `DEV_NO_RECYCLE`
   (local cf dev has no memory limit) and `src/dev-entry.ts` (VM + CI in one local Worker).

Job generator: `speed/tools/mkjobs2.py` (from head/full2.json). `--split` runs png-mem as 3 jobs:
`--test-name-pattern='^clean-isolate'`, `'^noise at max'`, and the rest with
`--test-skip-pattern='^(clean-isolate|noise at max)'` (same file, same code; a new test lands in the
third), each failing unless node:test reports pass >= 1 and fail 0 (checked natively: 1+1+3 = all 5).
`--cc-count` prints the compile cache's entry count after each job.

Golden v3s (`speed/tools/golden3.sh`): v2 + `warm2.mjs` (every .ts of src, test, tools, scripts,
examples, bench put in NODE_COMPILE_CACHE *without running it*: each file is imported behind a module
that throws while evaluating, so ESM compiles and caches the graph but nothing runs) + the 512M swapfile.

## Reset correctness (sec review)

Local cf dev, golden mpl-8befb5c-v2 (rows 64,578, sha256 90eacb9d...8228f computed independently from
the R2 chunks by `tools/golden-digest.mjs`). Adversarial job (`runs/adv.json`): writes, deletes,
truncates (to 0 and sparse 100M), renames files, deletes a fixture dir, creates/removes 200 files,
overwrites 4 MiB inside the swapfile, then swaps ~104 MiB out (pswpout 26.7k pages, zswap off),
`fstrim` (3.4 GB of discards = row deletes), raw `dd` to the last 8 blocks of /dev/wdb and to block
300000. Run once on /run/ and once through the job API. After each reset `diskDigest()` (SHA-256 over
every block row, in block order) = rows 64,578, sha256 90eacb9d...8228f, gen 47: byte-identical to the
golden (runs/adv1-final.json, adv2-final.json). Not covered: a reset interrupted mid-way (code path
exists: `pool_resetting`; not fault-injected). What survives a reset by design: the VM object's own
`jobs`/`jobhops` tables (last 20 jobs' output tails), not reachable from the guest.

## Per-job overhead (one short job end to end, local harness = prod kernel + golden disk, h2.mts)

boot 30-45 ms; swapfile setup 17 ms; `cp -r /data/w/cc /tmp/cc` 69 ms; tmpfs mount 21 ms; `node -e 0`
0.71-0.87 s (127-130M insns); replay-dates 3.36 s. Prod: a pool reset 0.1-1.1 s; boot + first command
is in the 6-10 s wall of the smallest jobs (test:replay-dates 5.9 s). Per-job overhead is ~5% of busy;
the one big per-process cost was TypeScript: one uncached .ts file loads amaro (~370M insns, 0.55G vs
0.18G for `node a.ts` uncached vs cached).

Compile cache (local, insns per test, cache: none / v2 golden / v3s): title 2.79G / 0.83G / 0.39G;
libm 1.16G / 0.89G / 0.47G; pro-styles 1.58G / 0.67G / 0.28G; invert 3.00G / 1.02G / 0.59G; api-docs
3.00G / 1.16G / 0.59G; rc-svg 3.82G / 0.94G / 0.94G (already cached in v2). data/h-cc3.log.

## Interpreter hot spots (lever 4)

Instruction samples (1 per 1M) over test:examples, 77.9G insns (data/h-examples.json.profile.json):
/usr/bin/node 62.7%, [anon] (V8 JIT code) 29.0%, ld-musl 3.1%, esbuild 2.0%, libz 1.4%; by thread
MainThread 67.3%, **V8Worker 29.4%** (concurrent compile / GC helpers on a 1-CPU guest). Symbols: Alpine's
node is stripped to its dynamic table, so sub-file attribution is unreliable and not reported.
V8 flags (local, 2nd run with a cache built under the same flags): `--single-threaded` bars -13%,
dashboard -1%; `--max-semi-space-size=16/8` bars ~0, dashboard -6..-7%; svg-collection (1st runs) 11.0G
default vs 11.8G (semi16/semi8) and 13.1G (single-threaded + semi16).
Nothing near 2x, and any flag changes the compile cache's directory: not adopted.
Prod vs local: the same guest code runs ~2.0-2.2x slower in prod (88-101 vs ~180-197 MIPS); the earlier
"node start 10-15 s in prod" is gone (prod small tests take 6-10 s wall including boot).
Kernel/kwemu changes worth quantifying, not attempted: (a) the JIT tier is ~1.3x (aot agent); (b) a
kwemu that let V8 run its worker threads' work less (UP guest) could reclaim part of the 29% V8Worker
share, at most ~1.4x; (c) shrinking kwemu's 14 MiB bss gives guest RAM, i.e. less swap, i.e. rows.

## Pre-stripped TS (lever 5)

Not needed and not done. With every .ts file in NODE_COMPILE_CACHE (golden v3s, warm2.mjs), Node checks
the source's content hash against the cache entry and runs the stripped output amaro produced for that
exact source; amaro is never loaded (title 0.39G vs 2.79G uncached). Pre-stripping on the host would
remove the same ~370M-insn amaro load per process but changes what runs (rewritten .ts specifiers,
different files on disk, a strip done by a host tool rather than the guest's Node), and a stale strip
would not be caught the way a stale cache entry is (hash mismatch -> miss -> strip again). Same win,
weaker honesty: the cache is the better tool. Remaining gap: processes started with V8 flags (png-mem's
`--expose-gc` children) need the warm pass run with the same flags (not in v3s).

## Reliability findings that set the wall (for the reliability owner)

Most of the gap between 344 s (model) and the measured walls is hop deaths and isolate resets:
1. jobStatus polls (fixed here by push, item 4 above).
2. Hops reset at 302 s of alarm CPU with a 240 s budget (mitigated: 180 s budget).
3. Two co-located pooled shards recycling each other's isolate (mitigated: quarantine). The deliberate
   memory-exhaust recycle is the root: Kernel.dispose() would remove it and the neighbour resets.
4. png-palette/examples lost twice in S1 (4 hops in a row died after a restore); S4 had none lost.

## Next steps (not done)

- Fewer rows per swapped page: store blocks in 64 KiB extent rows (16 blocks per row, read-modify-write
  for partial writes). Rows are billed per row, not per byte; the import would be ~4k rows, and swap
  writes, which are clustered, should drop by most of 16x. Projected S4 cost ~$0.15-0.30 (not measured).
- Warm the cache with `--expose-gc` too; give test:issue14 / check:typecheck 128 MiB guests (less swap).
- Fault-inject a reset cut short.

