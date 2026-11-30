# Hillclimb: CI-shaped limits of unkernel-worker

Local miniflare only. All numbers in this document were measured on this box under `cf dev` on **127.0.0.1:8792** (America/New_York). They are **not** production Cloudflare numbers.

The brief asked for port 8790. That port was already bound by `sand-host` (uid 999) on this machine, so this worktree uses **8792** (inspector 9240). Ports 8787, 8788, 8789, 16379 and 16380 were left alone.

Worktree: `/workspace/unkernel-hillclimb`, branch `hillclimb`, off `unkernel-worker` `@ bd6faac`. Persist and wrangler registry are private to this worktree.

## Limits, ranked

What actually moved, and what to try next. Slowdowns are guest command time vs the same command on the box (not including `/run` boot).

| Rank | Limit | What we measured (local miniflare) | What moved | Next experiment |
|---|---|---|---|---|
| 1 | **CPU (interpreter, no JIT)** | Multi-file `gcc -O0`: **8.78 s** vs **153 ms** native (**57.4×**). Hello `gcc`: **1.13 s** vs **26 ms** (**43.6×**). `jq` identity 1 MB: **3.29 s** vs **53 ms** (**61.8×**). 100 KB jq: **76–81×**. Busybox/gawk + sed over a 2 MB log: **10.2–11.2 s** vs **23 ms** mawk on the box (**444–486×**). kprof of the compile: **88.6%** of user-instruction samples are inside `cc1`; POSIX I/O + syscall frames are **<0.5%** inclusive; host `syncMs` was **11 ms** of a **9.0 s** run. Time is guest user-space running on kwemu's software aarch64 interpreter. | Nothing we changed (RAM, swap, dirty/save chunk, CowDisk readahead) moved compile or tar time outside noise. | A cheaper compiler than gcc 15 (Alpine's `tcc` package is broken: missing `libtcc1.a`). Or host-side interpreter/JIT work in unkernel itself. For the awk cliff, try `mawk` in the guest or a tiny C rewrite of the log job. |
| 2 | **Cores (one guest CPU; one isolate here)** | Fan-out of a ~4 s self-contained gzip+loop job to N Durable Objects, high local budget (`ISOLATE_BUDGET_MIB=1024`): **N=1** 0.228 jobs/s (wall 4.38 s); **N=2** 0.244 jobs/s (wall 8.20 s); **N=4** 0.240 jobs/s (wall 16.7 s). Jobs overlap (sum(elapsed)/wall ≈ N) but each job stretches by ~N. Aggregate throughput is **flat**. | Under the production-like **110 MiB** budget, two 96 MiB (and even two 64 MiB) guests **did not run at the same time**: N=2 mem=96 was 0.175 jobs/s, wall 11.4 s, each job still ~4.3–4.8 s (serialized). N=1 under that budget was 0.231 jobs/s, wall 4.34 s. | In **production**, each Durable Object can be its own isolate, so N guests can actually run in parallel (still one core each) and aggregate jobs/s can scale with N, up to account limits. That is the experiment this local box cannot honestly claim. Locally, the win is a job queue, not overlapping kernels in one isolate. |
| 3 | **Memory (isolate budget)** | This compile fits in **64, 96 and 128 MiB** with no meaningful time change (8.63–8.88 s). Swap on (`256 MiB`) added ~310 ms of `swapon` and did not help the compile. Local workerd has **no 128 MB isolate cap** and puts every object in **one isolate**; e2e already documents that. With `ISOLATE_BUDGET_MIB=110`, one 96 MiB guest fits; a second 96 or 64 MiB guest waits. | Shrinking the guest to 64 MiB did not slow this compile, which is useful if we want more headroom in a 110 MiB budget, but two 64 MiB kernels still do not fit in 110 (64+64=128). | A memory-heavy compile/link (larger objects, or a real CI image) to find the 64 MiB cliff. Then a production run where each VM is in its own isolate. |
| 4 | **Cold start** | `/run` boot on a warm isolate (disk already installed): **p50 ~60–170 ms** (`bootMs`). End-to-end hello `/run` is ~1.2–1.4 s, almost all of it the compile. First boots of an empty Worker also pay for fetching `alpine.erofs`. | Not experimented on here. Earlier work saw a RAM snapshot restore around 60 ms, and this pass wrote a **22,153,382 B** (~21.1 MiB) live snapshot. | Store snapshots gzip-compressed (see below) and measure restore+decompress time. `/job` snapshot-resume is still the path for sub-second warm start; `/run` always cold-boots the kernel. |
| 5 | **Network / inbound** | Not re-measured. Inbound TCP to Workers is public beta and was already blocked on the Pro zone's one Spectrum slot. These benches used `POST /run` only. | — | Keep HTTP/job as the CI control plane. TCP ingress is a product constraint, not a guest-CPU one. |
| — | **Disk I/O (CoW / SQLite)** | 4 MiB tree `tar czf` + extract: **4.70 s** vs **138 ms** native (**34×**) in the suite (repeats 4.04 / 5.97 / 4.70 s). Knob sweeps on the same command, 2 repeats: `DIRTY_MAX`/`SAVE_CHUNK` 256 → **4.03 s**; 4096 → **4.15 s**; readahead off → **4.11 s** (211 store reads, 0 ahead hits); aggressive RA (32–256, 2048 cap) → **4.23 s** (69 store reads, 1033 ahead hits). All within the suite's noise. `forcedFlushes` stayed 0. | **Reverted** the knob changes to defaults (1024 / 1024 / RA 8–128). Readahead already does the prefetch job; this workload is still CPU-bound in gzip/tar. | Re-run with `E2E_SAVE_DELAY_MS` (prod-like slow SQLite) so commit cost is visible, or a much larger unpack. |

## Snapshot compression

A live `/job` checkpoint of a 96 MiB guest was **22,153,382 B** raw (22 rows in `jobsnap`; a finished job deletes the snap, so this was dumped mid-hop). Compression used only `CompressionStream` (no third-party packages):

| codec | size | ratio | compress time |
|---|---|---|---|
| raw | 22,153,382 B | 1.00 | — |
| gzip | 4,248,603 B | 0.1918 | **392 ms** |
| deflate | 4,248,591 B | 0.1918 | 348 ms |
| brotli | 2,541,757 B | 0.1147 | **25.9 s** |

**Keep gzip** as the next storage change (about 5.2× smaller, well under a second). Do not pay 26 s of brotli at every checkpoint. Decompress time was not measured here because the job dropped the snap after cancel; that is the first thing to add before flipping the default.

## Guest vs native (CI-shaped suite)

Same fixtures under `hillclimb/workloads/` (regenerate with `generate-workloads.mjs`). Guest tools: Alpine 3.24.4, **gcc 15.2.0**, **jq 1.8.2**, busybox awk / gawk, busybox tar/gzip. Native box: **gcc 14.2.0**, **jq 1.7**, **mawk 1.3.4**, GNU tar/sed. 3 repeats for the guest, 5 for native. Command time only (guest `results[].ms`).

| workload | guest p50 | native p50 | slowdown |
|---|---|---|---|
| `hello.c` gcc -O0 + run | 1.13 s | 26 ms | **43.6×** |
| 12-file C, gcc -O0 + run | 8.78 s | 153 ms | **57.4×** |
| 4 MiB tree tar+gzip+untar | 4.70 s | 138 ms | **34×** |
| awk+sed+awk on 2 MB log (busybox awk) | 11.2 s | 23 ms (mawk) | **486×** |
| same, gawk in the guest | 10.2 s | 23 ms (mawk) | **444×** |
| jq identity 1 KB | 302 ms | 4 ms | **76×** |
| jq filter 1 KB | 274 ms | 4 ms | **76×** |
| jq identity 100 KB | 656 ms | 9 ms | **77×** |
| jq filter 100 KB | 538 ms | 7 ms | **81×** |
| jq identity 1 MB | 3.29 s | 53 ms | **62×** |
| jq filter 1 MB | 2.63 s | 43 ms | **61×** |

Notes:

- Alpine **tcc** installed from community but cannot link (`libtcc1.a` not in the package). Compile numbers are gcc only.
- 1 KB jq is mostly process startup; 1 MB is the fairer CPU comparison.
- The awk comparison is also a tool mismatch (mawk on the box is unusually fast). gawk in the guest beat busybox awk by only ~9%.
- `/run` boot on these warm-isolate runs was typically 60–200 ms, small next to the compile and awk jobs.

## kprof (compile)

```
KPROF_KEY=hc-compile node hillclimb/scripts/kprof-compile.mjs
```

`gcc -O0` on the 12-file program, period 100,000 user instructions (not wall time). **14,375 samples**, command **8,979 ms**. Flame data under `hillclimb/out/kprof/` (local, not committed). Summary: `hillclimb/out/kprof-compile.json`.

- Inclusive: `cc1` **88.6%**, `ld-musl-aarch64.so.1+0x18200` **32.8%**, gcc `toplev::main` **25.7%**.
- Leaf samples are messy (lots of `[anon …]` uns-symbolized cc1 text). Classed inclusive shares: cc1 88.6%, libc/alloc 32.8%, POSIX I/O **0.04%**, syscall-like **0.46%**.
- Host disk for that run: 11 ms `syncMs`, 34 blocks saved, 0 forced dirty flushes.

## Repro

Node 24: `/home/box/.local/node24/bin`. Tokens live in `hillclimb/tokens.env` (not committed). The dev server must be this worktree's `cf dev` on 8792.

```
# start (idempotent; does not touch 8787/8788/8789)
hillclimb/scripts/start-dev.sh

set -a; source hillclimb/tokens.env; set +a
export PATH=/home/box/.local/node24/bin:$PATH

# 1. fixtures + native baselines
node hillclimb/scripts/generate-workloads.mjs
node hillclimb/scripts/native-bench.mjs

# 2. install gcc/jq (and try tcc) on VM hc1, upload workloads
node hillclimb/scripts/setup-guest.mjs

# 3. guest suite vs native
REPEATS=3 ONLY=hello_gcc,multifile_gcc,targz,shell_awk_sed,shell_gawk_sed,jq_ident_1kb,jq_filter_1kb,jq_ident_100kb,jq_filter_100kb,jq_ident_1mb,jq_filter_1mb \
  node hillclimb/scripts/bench-suite.mjs

# 4. kprof of the compile
node hillclimb/scripts/kprof-compile.mjs

# 5. memory / swap (no server restart)
EXP_CMD='cd /tmp && rm -f mf-gcc && gcc -O0 -o mf-gcc /data/hillclimb/multifile/main.c /data/hillclimb/multifile/mod*.c && ./mf-gcc' \
  REPEATS=2 EXP_NAME=mem96-swap0 HC_MEM=96 HC_SWAP=0 node hillclimb/scripts/experiment-knobs.mjs
# likewise: mem64-swap0, mem128-swap0, mem64-swap256, mem96-swap256

# 6. disk knobs (restarts only this worktree's cf dev)
EXP_CMD='cd /data/hillclimb && rm -rf /tmp/untar /tmp/tree.tar.gz && mkdir -p /tmp/untar && tar czf /tmp/tree.tar.gz tree && tar xzf /tmp/tree.tar.gz -C /tmp/untar && test -d /tmp/untar/tree' \
  REPEATS=2
hillclimb/scripts/restart-dev.sh DIRTY_MAX=256 SAVE_CHUNK=256
EXP_NAME=disk-dirty256-chunk256 node hillclimb/scripts/experiment-knobs.mjs
# likewise DIRTY_MAX=4096 SAVE_CHUNK=4096, then COW_RA_MIN=0 COW_RA_MAX=0 COW_AHEAD_MAX=0,
# then COW_RA_MIN=32 COW_RA_MAX=256 COW_AHEAD_MAX=2048
# restore defaults:
hillclimb/scripts/restart-dev.sh DIRTY_MAX=1024 SAVE_CHUNK=1024 COW_RA_MIN=8 COW_RA_MAX=128 COW_AHEAD_MAX=1024

# 7. fan-out (do not leave EXP_CMD set — fan VMs have no /data/hillclimb tree)
unset EXP_CMD
FANOUT_N=1 EXP_NAME=fanout-n1-m96 HC_MEM=96 node hillclimb/scripts/experiment-fanout.mjs
FANOUT_N=2 EXP_NAME=fanout-n2-m96 HC_MEM=96 node hillclimb/scripts/experiment-fanout.mjs
FANOUT_N=4 EXP_NAME=fanout-n4-m96 HC_MEM=96 node hillclimb/scripts/experiment-fanout.mjs
hillclimb/scripts/restart-dev.sh ISOLATE_BUDGET_MIB=110
FANOUT_N=2 EXP_NAME=fanout-n2-m96-budget110 HC_MEM=96 node hillclimb/scripts/experiment-fanout.mjs
hillclimb/scripts/restart-dev.sh ISOLATE_BUDGET_MIB=1024

# 8. snapshot size + gzip/brotli (dumps jobsnap mid-hop, then cancels)
node hillclimb/scripts/dump-and-compress-snap.mjs
```

JSON: `hillclimb/out/results.json` (rollup), `suite.json`, `native.json`, `kprof-compile.json`, `experiments/*.json`.

Env knobs added on this branch (defaults unchanged): `DIRTY_MAX`, `SAVE_CHUNK`, `COW_RA_MIN`, `COW_RA_MAX`, `COW_AHEAD_MAX`. They are read from `.dev.vars`.

## Caveats

- Local miniflare, one box, one isolate, no 128 MB isolate cap unless we set `ISOLATE_BUDGET_MIB`.
- Repeats are small (2–3). The tar suite already showed a 4.0–6.0 s spread; knob deltas of 100–200 ms are not wins.
- Guest and host tool versions are not identical (jq 1.8.2 vs 1.7, gcc 15 vs 14, awk implementations).
- kprof samples **user instructions**, not wall time, and not kwemu interpreter frames.
- No deploy, no Cloudflare account writes, no third-party compression packages.
