# chunks: chunked/log-structured block store and lazy golden overlay (drop, 2026-11-29)

Status: delivered as it stands, sweeps paused for the WordPress deploy (coordinator, 19:45Z). Local evidence only
for the CI-scale numbers; production confirmation sweep NOT run (see "Not done").

## Files
- `chunks.diff`: against the shared tree as of 19:40Z (`~/code/unkernel-worker`, with the e2e agent's
  swap.ts and registry fix), 10 files, +1478/-246. Applies with `patch -p1` from the repo root
  (paths `cf-worker/...`, `js/...`; js/ is unchanged). `chunks-vs-a94a683f.diff`: the same tree against the
  deployed baseline (unkernel a94a683f / unkernel-ci 0e80e1c4).
- `DESIGN.md`: the design (layouts, layers, journals, overlay, DiskConfig).
- `e2e-rebased.log` / e2e tables below; `proofs/` (crash, reset, sync, migration, bench JSON); `sweeps/` (hog,
  layout partial); `wp/` (wp-bench summaries); harness and scripts: `sweep.mjs` (grid runner), `grids/`,
  `proofs.sh`, `kill.sh`, `migjob.sh`, `wp.sh`, `adv.sh`, `gen-mpl.mts`, `summarize.py`.

## Recommended defaults (in the diff)
- `layout: "log"` (1 MiB segments) = DEFAULT_LAYOUT. Per VM/job overridable (`disk.layout`: c64..c4096, log, log2, log4).
- `dirtyBytes` 4 MiB (gate now in bytes), `saveBytes` 2 MiB per transaction, row cache 4 MiB, golden cache 12 MiB,
  `compactMiB` 64, `overlay: true`, `swapMiB` 1024 (= swap.ts default; feeds swap.ts), zswap lz4 20%.
- `goldenKiB` (log only: the golden read granularity, default 1024). The wp and hog data say this should be
  smaller (64 or 256) for memory-pressured guests; not measured yet (see risks).

## Results (local cf dev; rows and $ from rows carry over to production, wall/sync do not)
mpl subset (13 heaviest jobs: issue14, typecheck, png-mem x3, examples, glyphcache, png-palette, conic, annotate,
compare[0:22], lint, title), cold, rows written by the jobs:

| layout | jobs pass | rows | issue14 | typecheck | sum of job wall s |
|---|---|---|---|---|---|
| log (1 MiB) | 13/13 | 6,051 | 2,698 | 1,124 | 2,038 |
| c64 | 13/13 | 111,827 | 50,243 | 43,963 | 2,086 |
| c256 | 10/10 (stopped at 10) | 51,107 | 23,375 | 20,021 | 2,093 |
| old 4 KiB rows (r-mx1o3ihn-y91j, prod, all 125 jobs) | 125/125 | 1,640,811 jobs + 2,990,036 seed | 1.1-1.5M (speed S1) | | |

Seed/prepare per shard: lazy overlay ~50 rows cold, ~20 + dirty rows warm (reset = delete own rows), against a
69,771-row import measured locally with the baseline code (prod: 2.99M rows for 32 shards). Estimate for the full
mpl CI on log (125 jobs, 32 shards): jobs ~10-15k rows (the 13 heavy jobs are 6k; the other 112 are mostly
under 100 rows each) + seed 32 x 50 = ~1.6k -> **~$0.02 of rows per run (cold or warm) vs $4.65**, before
duration (~$0.02) and R2 reads. Not measured end to end (see Not done).

Hog (random 4 KiB page touches, 96 MiB guest, 1 GiB swap + zswap; sweeps/hog-ws.md): rows per GiB swapped out
c64 73k-116k, log 3.2k-6.0k. Rows at WS 80/160/320/640 MiB: c64 11.3k/29.5k/44.9k/100.7k; log 547/1.55k/1.44k/6.7k.
Wall equal (132 s both at 640 MiB = 8x RAM). Store read p99 10-24 ms both (local).

Adversarial run (proofs/*-reset-adv.json: edits, 40 MB junk, ~118 MiB swap-out, fstrim, raw dd): c64 8,975 rows |
c256 2,634 | c1024 1,042 | c4096 685 | log 367 | log4 279.

wp-bench (drops/wp contract, wp-7.1.5-p1000-s1, 64 MiB, 1 GiB swap + zswap, conc 1, n 100; wp/*.json):

| store | rows/request | p50 ms | p95 | p99 | pswpin/req | golden R2 chunk reads |
|---|---|---|---|---|---|---|
| old 4 KiB rows (wp agent) | ~1,040 | 2,900 | | | 966 | (imported) |
| c256 + lazy overlay | 35.5 | 3,218 | 6,201 | 7,377 | 965 | 70,185 (256 KiB) |
| log 1 MiB + lazy overlay | 13.3 | 4,888 | 15,185 | 24,019 | 1,714 | 67,243 (1 MiB) |

The log point ran at the same time as the c256 point and an e2e run, and swapped more; its latency is not a clean
comparison. Both show the real problem: page-cache refaults of untouched golden files go to R2 every time (the 12 MiB
isolate cache is far smaller than WordPress's working set).

SQLite substr() of 4 KiB from a big row reads the whole row (proofs/bench-local.json): 11 us @64 KiB, 45 @256 KiB,
160 @1 MiB, 331 @2 MiB, 783 @4 MiB; 1 row read each. So log4 makes every random swap-in ~5x the cost of log.

## Proofs (local)
- regress-sync (sec): synced:true, saves >= 1, reads back "base" on c64, c256, c1024, c4096, log, log4.
- Reset (speed's adversarial test): fresh lazy shard digest == golden 775f92e9...; after the adversarial run !=;
  after reset == golden, own rows 0. All six layouts. The digest is a logical SHA-256 over every non-zero block,
  computed independently from the golden's c<i> objects (goldenDigest) and from the shard through all layers.
- Kill-mid-hop (reliab): job writing 48 checksummed files (and swapping, log4 run), workerd killed -9 after the
  2nd checkpoint, restarted: rollback (63 / 101 / 1,283 / 163 units for log / c1024 / c64 / log4), resume, 48/48
  verify, rc 0.
- Generation-first save: gen is written in the first transaction of every flush (unchanged contract).

## Migration
No conversion. A disk of the old version (4 KiB `blk` rows) is read through a legacy layer; new writes go to
chunk rows or log segments above it. Proved locally with the baseline code writing the disks, then the new code:
- plain VM (2,642 legacy rows): files read back, new files written over it, all sha256 verify.
- a job of the old version killed -9 mid-hop, resumed by the new code: 997 legacy undo rows rolled back, 160/160 verify.
- a legacy pooled shard (69,740 rows) re-prepared as a lazy log shard in 46 rows; the legacy tables are dropped
  with DROP TABLE, which cursor.rowsWritten reports as 0 (needs a check on the real bill before relying on it).

## e2e.sh (merge gate) on the rebased copy
Run 3 (c64 default): 9/9 PASS in 185 s. Run 2: terminal FAILed once (passed alone and in runs 3-5).
With `log` as the default, run 5 (e2e-rebased-log-default.log): **9/9 PASS in 199 s** (auth, run+sync, net, node,
swap/run, job, swap/job, ci, terminal). Run 4 had one swap/run failure (the hog command still "running" at 12.5 s,
no error text captured; e2e-run4-swaprun-fail.log) under heavy machine load; it did not reproduce in 2 isolated +
4 parallel reruns of swap/run + swap/job (8/8 pass) nor in run 5. Not explained: watch it.
tsc (workers-types, strict): 87 errors on the shared tree, 87 on mine, 0 new.
The deployed unkernel-chunks workers run the pre-rebase code (c64 default); redeploy before a prod sweep.

## Read path and sec
Lazy shards read golden chunks through `GOLDEN_RPC`: a read-only service binding to the CI Worker's
`GoldenReader` entrypoint (validated prefix and size, 32 chunks per call, no writes or listing). Without the
binding (dev), the VM Worker's GOLDEN binding. Exports and golden builds still use the VM Worker's GOLDEN binding
(the runner split is half done). Goldens stay immutable (chunk layouts are written once under the export prefix,
index last); the ci-* export refusal is unchanged.

## Risks
1. Golden read amplification under memory pressure (wp: ~67-70k R2 chunk reads per 100 requests). In production
   each is an RPC + R2 GET (tens of ms, cross-region more). Fix candidates, not built: read-through fill of golden
   chunks into the shard's own rows (bounded by golden size / chunk size: ~1.7k rows for wp at 256 KiB), a larger
   golden cache, and goldenKiB 64-256 for the log.
2. Only local numbers: wall, sync latency, storage timeouts and the frozen clock are untested on this store in prod.
3. DROP TABLE billed as 0 rows is unverified on the invoice.
4. The log grows until compaction (only between runs/jobs, never on CI shards, which reset instead).
5. Isolate memory: host disk buffers peaked at 27 MB (accounted); workerd RSS deltas are noisy locally.

## Not done
Production confirmation sweep (mpl full CI cold/warm on unkernel-chunks, tape cold, 2 GB-RAM issue14/tsc points),
full-CI local runs, npm/tsc/seqwrite workloads, knob sweeps (dirtyBytes, saveBytes, cache, prefetch, zswap),
goldenKiB measurements. The harness supports all of them (grids/).

## Cloud resources I created (tear down when done)
- Workers `unkernel-chunks` (0866ab46-5fe7-459f-b3f0-8a57dcde5b67) and `unkernel-chunks-ci` (727dc0bd-5cc7-4f8c-98b2-a5f0296dcfa4);
  their DO namespaces (VM; CI, Platform) are empty (no runs).
- R2 bucket `unkernel-chunks` (ENAM): golden/mpl-8befb5c-v3s/ (36 objects) and golden/tape-71c5b5b-v2/ (142 objects),
  copied from unkernel-golden before it was deleted. Local copies: scratchpad chunks-gold/.
