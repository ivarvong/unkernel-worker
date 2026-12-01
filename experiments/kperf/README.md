# kperf: general-purpose speedups for unkernel (kernel, kwemu, host). Local only, 2026-11-29

Nothing is deployed or committed. Phase 1 data is in `DATA.md`. Raw replies are in `runs/`. The scripts are in
`tools/`. They expect the layout described under "How it was run".

## What is in this drop

| File | What |
|---|---|
| `DATA.md` | Phase 1 tables (a)-(f) for node -e 0 x10, npm install, tsc, mpl rc-svg and WordPress 96 MiB c1 n=50, plus the workerd V8 CPU profile |
| `kperf-kwemu.diff` | **Win 1, decode retention** (src/emu/kwemu.zig, src/a64/tier.zig), the `kw_debug_stats_ptr` stats-only export (run.zig) and a new tier test (tier_tests.zig). `patch -p1` against the shared tree: dry-run clean at 18:55 ET |
| `kperf-host.diff` | **Win 2, synchronous store reads** (js/core/block.ts, cf-worker/src/store.ts), plus local-only measurement plumbing: js/core/kperf.ts host counters (off by default) hooked into kernel.ts and wasi.ts; cf-worker/src/kperf-stats.ts; the index.ts `/run/` options `kperf` and `syncReads`, honoured only with KPROF_LOCAL=1. Dry-run clean against the shared tree at 18:55 ET |
| `unkernel-dr.wasm` (`SHA256SUMS`: da070556...) | Win 1 bundle: the kprof kernel (0057 + 0059 as of commit 61c0cfd33) with kwemu from the kprof v2 tree plus `kperf-kwemu.diff`, and the release's initrd, cmdline and data disk. **Rebuild needed:** the shared tree now carries 0059 v3 (wasm_tel_clock) and kernel bundle c01630d8. My rebuild on it was cut off by the full disk (see "Open") |
| `unkernel-dr-stats.wasm` (d62addf1...) | The same with -Dkwemu-stats, for counting |
| `tools/` | Drivers and analyzers, listed below |
| `runs/` | Raw `/run/` replies and bench JSON behind every number here, `ztest-dr.log` (zig build test) and the V8 category summaries |

No kernel patch: both wins are in kwemu and the host. 0058 was not booted; see the ranking.

## Win 1: decode retention without a JIT host (kwemu)

**Problem (DATA.md d).** In workerd there is no JIT, so the tenured ring (128K of the 448K-op arena) sat unused.
node's startup fills the 320K-op nursery 21 times per `node -e 0`. 53-62% of all decodes re-decode blocks that a
nursery reset threw away, and a second exec of the same binary reused nothing. A pricing kernel that decodes every
block twice puts decoding at 5-9% of wall on node workloads.

**Change** (`kwemu.zig` lookupSlow and cpuInit/hostReset; active only when `!(jc.enabled and jc.table_ok)`, so
nothing changes when the JIT is on):
- A block that comes back after a reset (same pc and host, ops gone; a second use means hot) is copied into the
  tenured ring with the existing `tenure`, and its nursery slots are handed back.
- Without a JIT host, `arenaSplit` gives the ring 256K and the nursery 192K. It runs at cpu init and at host reset,
  and drops all blocks when the split changes. The ring is FIFO and still evicts its oldest blocks.
- Coherence is unchanged: tenured blocks are re-marked at every nursery reset (existing code), stores into their
  chunks retire them, and validation compares raw words.

**Measured (exact counts, stats kernels, same commands):**

| workload | decodes before | after | change | nursery resets |
|---|---|---|---|---|
| node -e 0 | 337k | 251k | -25% | 22 -> 16 |
| npm install | 5.36 M | 3.74 M | -30% | 345 -> 224 |
| tsc | 22.9 M | 16.1 M | -29% | 1519 -> 992 |
| mpl rc-svg | 4.04 M | 3.11 M | -23% | 293 -> 212 |

Guest instructions are unchanged (±1%, run-to-run). Expected wall gain: 25-30% of a 5-9% share, so **~1.5-2.5%** on
node workloads, less on WordPress (decode is 1.2% of its instructions). The interleaved wall A/Bs could not resolve
this. The host swung 2x under load 15-34 from other agents, and single runs doubled. The paired harness
(`tools/pair.sh`) was written for this but was cut off by the disk incident.

Variants that lost:
- Tenuring without handing the nursery slots back: decodes +30%, wall +2-4%.
- A 128K ring: decodes +3%; it thrashes.
- A 64K-entry block table: no fewer conflict decodes.

**Correctness:**
- `zig build test`: 0 failed (`runs/ztest-dr.log`). It includes the tier-vs-reference lockstep fuzz, which runs half
  its seeds on tiny arenas (nursery 100-3100 slots, ring 2-8K), so the ring path, eviction and slot reclaim all run
  natively under SMC, faults, flushes and COW.
- New test, "a64 tier: without a JIT host, a block that returns after a nursery reset lives in the tenured ring and
  still sees stores into its code":
  1. The block moves to the ring on its second use and survives a further reset with the same op number.
  2. A guest store into its code takes effect.
  3. A kernel rewrite plus flush takes effect.
  4. The filler code's result stays exact.

## Win 2: synchronous store reads (host only)

**Problem.** `SqlStore.getBlocks` was `async` around synchronous DO SQLite. Every stored-block read therefore
became a promise: submit returned "pending", the task slept, the kernel idled in a JSPI suspend, and a completion
IRQ came back.

**Change:**
- `OverlayStore.getBlocksSync?` is optional, so web/IdbStore is unchanged.
- `CowDisk.read` uses it when present and no async load of the same blocks is in flight. It keeps the readahead
  window and puts the blocks after the read straight into the readahead buffer.
- `SqlStore` implements it.

**Measured (exact counts, base kernel):**

| workload | async reads | block idle waits | JSPI suspends | guest iowait ticks |
|---|---|---|---|---|
| node -e 0 (cold) | 574 -> 0 | 525 -> 0 | 2169 -> 424 | 45 -> 0 |
| npm install | 1259 -> 0 | 770 -> 0 | 17.2k -> 14.4k | 92 -> 0 |
| tsc | 4229 -> 0 | 1211 -> 0 | 30.3k -> 24.6k | 155 -> 0 |
| mpl rc-svg | 1451 -> 0 | 662 -> 0 | 7.3k -> 4.8k | 81 -> 0 |
| WordPress 96 MiB, per request | | | | iowait 15.6 -> 0.4 ms |

Task switches fall too (tsc 25.1k -> 20.6k), because tasks no longer sleep on I/O. Wall time does not change within
noise locally.

**Correctness:** `tools/cowsync.test.ts` compares CowDisk over a store with getBlocksSync against the same disk over
the asynchronous path. It runs random aligned, unaligned and multi-block reads, sequential runs (readahead), writes,
discards, flushes left in flight and re-opens. Every read must match, and the final stores must match.
Result: 60 seeds, 5525 reads served synchronously, OK.

### Finding: guest "iowait" here is mostly workerd's frozen clock catching up

In workerd, `performance.now()` and `Date.now()` stand still while the isolate computes and jump forward at the
next I/O event. The guest clock is `performance.now()` with a minimum step (vclock). So the CPU time a burst used
lands in the guest's accounting at the next idle wait, and every async block read is such a wait.

Evidence:
- tsc showed 155 iowait ticks (1.55 s) and npm 92 (0.92 s), yet removing every async read cut wall time by ~0.
- kprof durations show the same artifact: every syscall "takes" >= 50 us, `clock_gettime` 100 us, because each
  guest clock read steps the clock by `minStepMs`.

Consequence: earlier iowait and "swap-in wait" numbers measured in workerd (the WordPress sweep's iowait ms/req,
memtier's 2.5 -> 4.3 s/req, kprof's 1,513 ms swap-in wait at 64 MiB) overstate real waiting. Treat them as "time
attributed at I/O points", and compare guest instruction counts, fault counts and host-side CPU profiles instead.
Real swap cost at 64 MiB is still large, but it is CPU: kprof's 54% of on-CPU time in fault handling and zswap
decompression is instruction-sampled, so it stands.

## Interpreter core: where the other ~85% goes (asked by the coordinator)

V8 inlines kwemu's whole tier (dispatch, handlers, lookup, decode) into `kw_run`, so the workerd CPU profile shows
92.8% in one function. Components have to be priced by doubling (pricing kernels `tools/var-*.sh`).

Op mix for tsc (exact, op_hist):
- loads/stores 33% of ops (ldr64_i 13.6%);
- branches ~21%, mostly superblock side exits (bcond_x 10.1%, tbz_x 3.8%);
- flag setters ~11% (adds_rr 6.1%, adds_i 3.7%);
- simple ALU ~30%.

npm is the same within a point or two. cmp+b.cond is the dominant pair (~10% of ops each).

Pricing kernels for the softMMU fast path (`var-pmem.sh`: the TLB check done twice) and eager NZCV (`var-pflag.sh`)
were built. Their paired A/B is **not done**: first a driver bug, then the disk incident. The fusion prototype is
gated on that result (>=5%).

From a64/performance.md (perf, x86 host), each guest instruction in runOps costs:
- 25-30 cycles and ~50 host instructions;
- a 14-instruction dispatch head;
- 0.30-0.39 mispredicts, almost all at the one dispatch jump;
- `kw_run`'s per-block loop, 71-74 cycles per block (blocks average 18 instructions, so ~4 cycles per instruction).

Already measured and rejected: threaded, tail-call and per-handler dispatch, op-pair fusion, chaining interpreted
blocks, per-site TLB caches and denser ops. The documented ceiling for removing every dispatch mispredict is ~23% of
runOps. There is no 2x in the interpreter core; the 2x lever is not interpreting (native wasm processes, knode).

## Ranked list of every idea (measured or estimated payoff on these workloads)

| # | idea | payoff | basis |
|---|---|---|---|
| 1 | Don't interpret (native wasm processes, knode; coordinator's track) | >2x where it applies | interpreter is 86-97% of busy time (DATA.md b) |
| 2 | Native libc string helpers recognised by code bytes (musl memcmp/memchr are C byte/word loops) | WordPress ~4-5%; node 0.5-2% | measured instruction shares (DATA.md a); not built |
| 3 | Decode retention (built, win 1) | decodes -23..-30%, ~1.5-2.5% wall on node | measured counts x priced decode share |
| 4 | cmp+b.cond fusion with lazy NZCV | <=3-5% (estimate: 10% of ops lose a dispatch and an NZCV round trip) | op mix; gated on the pflag pricing |
| 5 | clock vDSO / fast path | <=1% | the whole kernel is 0.5-2.3% of busy (V8 profile); 8.8k clock imports per WP request |
| 6 | Synchronous store reads (built, win 2) | suspends -18..-80%, iowait to 0; wall ~0 locally | measured |
| 7 | Shrinking the fixed reservation (14.1 MiB at boot, 12.6 after; jc.State 117 KB unused in workerd) | memory, not speed: +1-2 MiB guest RAM; matters only at 64 MiB | DATA.md f |
| 8 | Booting 0058 (zstd/MGLRU/KSM) | likely helps at 64 MiB only, where fault handling plus zswap is 54% of on-CPU (kprof); not run | not measured |
| 9 | softMMU/THP | ~0.3-0.8% | 0.6-2k walks per M insns (DATA.md e) |
| 10 | Batched virtio host calls | ~0 | sync imports are a few thousand per workload; no net suspends exist |
| 11 | Persistent decode cache per (build-id, offset) | at most what win 1 left: the remaining decodes are 70-77% of before; cross-process reuse is limited by the 32K-entry table (38-45% of decodes are conflict re-decodes) | counts |

## How it was run

- Copies:
  - S/kperf: working tree, rsync of the shared tree plus kprof-update.diff.
  - S/kperf-run: what cf dev served, port 8971 and inspector 8972, worker unkernel-kp2, private
    WRANGLER_REGISTRY_PATH, VMs kp2-node, kp2-n2 and kp2-wp.
  - S/kperf-rebase: the shared tree as of 18:50 ET plus both diffs (`tools/rebase.sh`).
- Kernels: Docker `kwbuild` on volume kwb, own worktree and outputs under /w/kperf/ (`tools/kbuild.sh <kernel|stats>
  <label>`, variants via `tools/var-<label>.sh`), rebundled with memtier's rebundle.mjs (kernel plus the release's
  unkernel.* sections).
- Drivers:
  - `run.sh <vm> <label> <mem> <period> <kperf> <cmdfile>`: one /run/, with SYNC=0 for async reads.
  - `wprun.sh`: WordPress bench (wipe, import golden, bench, wipe).
  - `ab.sh`, `wpab.sh`: interleaved A/B.
  - `pair.sh`: two kernels in one isolate.
  - `profrun.sh`: kprof plus V8 profile.
- Analyzers:
  - `leaf.ts`/`leafs.sh`: leaf shares with Alpine -dbg symbols.
  - `v8prof.mjs`/`v8cat.mjs`: CDP CPU profile over cf dev's inspector (needs an Origin header).
  - `stats.mjs`: kwemu and host counters per command.
  - `ktime.ts`: kwtel kernel time. Its durations are unusable for the clock reason above.

## Open

- **Disk incident (18:53 ET).** The Mac reached 100%, partly from my second kernel worktree in Docker.raw. Docker
  then returned I/O errors on containerd's metadata.
  - I stopped my dev server and deleted my local state, about 5 GB.
  - Still to clean in kwb once Docker is healthy: /w/kperf/linux and /w/kperf/linux3 (registered in
    /w/src/vendor/src/linux-wasm-kernel's worktree list), /w/kperf/src-*, build-k, build-stats.
- The final bundle on the current 0059 v3 kernel: `tools/kbuild.sh kernel final` from S/kperf-rebase
  (worktree at c25acdb66 plus the shared 0059).
- The paired pricing A/B (`pair.sh`: ten vs pmem, ten vs pflag, base vs dr). Its drop-in bundles are rebundled from
  kout/vmlinux32-*.wasm.
- The e2e gate on the rebased tree: see the result line at the end of this file.

## e2e gate (rebased tree: shared tree at 18:50 ET + both diffs, kernel `unkernel-dr.wasm`)

- `cf-worker/e2e.sh`: **PASS**, 13/13 stages (auth, run+sync, net, node, reset, clock, swap/run, job, swap/job,
  http, isolate, terminal, ci), 203 s. Log: `runs/e2e-rebased.log`.
- `cf-worker/e2e.sh --kprof`: **PASS**, 14/14 (adds prof), 207 s. Log: `runs/e2e-rebased-kprof.log`.
