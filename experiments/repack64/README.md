# repack64: a 13.86 GB git repo repacked inside a 64 MiB hard-capped wasm module (2026-12-03)

`repack64.c` is a bounded-memory, streaming git repacker (pack v2 + idx v2, SHA-1 repos) built for `wasm32-wasi`. It runs
under `WebAssembly.Memory({ maximum: 1024 })` (1024 pages = 64 MiB). The module also declares max 1024 pages, so linear
memory cannot grow past 64 MiB. The work is split into three phases: plan, 256 independent buckets, and assemble. Each bucket can
run in its own process. Records, not maintained code (experiments/README.md). All numbers were measured once (n=1) on one
laptop: Apple M5 Pro, 48 GiB, macOS, git 2.50.1, node 24.20.0, zig 0.16.0.

Licences: `*.c`, `*.sh` and `*.mjs` here are MIT. zlib 1.3.1 is not vendored: `build.sh` downloads the upstream release
tarball, checks its sha256 and compiles it in (zlib licence).

## Verdict

**PASS.** The method works, and the gap left is compression, not memory.

- **13.86 GB synthetic repo** (6 source packs, 13,864,937,418 B of `.pack`, three of them > 3 GiB, 242,435 idx entries,
  **227,467 unique objects**, 14,968 cross-pack duplicates dropped) became one **11,174,480,285 B pack** plus a
  **7,824,220 B `.idx` v2 with 181,759 64-bit offsets**. 147,377 objects sit past 4 GiB; max offset 11,174,477,274.
- **Peak wasm memory: 770 pages = 48.1 MiB under the 64 MiB hard cap**, the maximum over all 10 processes (plan 770,
  buckets 767-769, assemble 767). 723 of those pages are a fixed 44 MiB arena; the arena's high-water mark was **19.6 MiB**.
- **`git verify-pack -v`: rc=0** (64.5 s). **`git fsck --full`** on a repo holding only our pack: **rc=0, 0 lines** (97.2 s),
  in-pack 227,467.
- Wall time: plan 16.2 s, buckets 247 s (8 wasm processes × 32 buckets, run concurrently), assemble 37.3 s, about 300 s in total.
- **Stock git**, for comparison: on the 1.25 GB repo it used **4.06 GiB RSS** (`pack-objects --no-reuse-delta`, 30.7 s).
  On the 13.86 GB repo, `pack-objects --all` (threads=1, defaults) reached **11.0 GiB max RSS** and had produced no output
  when it was stopped at 390 s.
- **Real repos** (commander.js, undici, zstd): verify-pack and fsck --full pass. Native and wasm output is byte-identical.
  Our packs are **11-18% larger** than stock `git repack -a -d -f`, because path-name hashing is not implemented yet (see caveats).
- **Negative test:** flipping 1 bit makes verify-pack fail (rc=1), both in the pack and in the idx CRC table.
  **oomtest:** with the arena in place, `malloc` gets 9 × 1 MiB more, then returns NULL at 1013-1014 pages (63.3 MiB).

## Results

Stock = `git -c pack.threads=1 repack -a -d -f --window=10 --depth=50`. Ours = `repack64 all` (window 10, depth 50, zlib 6).
Wasm peak = the final `memory.buffer.byteLength` (wasm memory never shrinks). Sizes are in bytes.

| repo | objects | input pack | stock pack | ours pack | ours/stock | stock s / max RSS | native s / max RSS | wasm s / peak | verify-pack | fsck --full |
|---|---|---|---|---|---|---|---|---|---|---|
| tj/commander.js | 7,874 | 4,250,066 | 2,870,277 | 3,246,346 | 1.13 | 1.35 / 79.8 MiB | 2.13 / 23.3 MiB | 5.28 / 770 pages (48.1 MiB) | rc=0 | rc=0, 0 lines |
| nodejs/undici | 43,388 | 20,141,691 | 13,665,738 | 16,093,396 | 1.18 | 3.65 / 182.7 MiB | 6.97 / 42.3 MiB | 15.08 / 770 pages | rc=0 | rc=0, 0 lines |
| facebook/zstd | 67,341 | 43,097,454 | 26,904,058 | 29,794,479 | 1.11 | 11.90 / 285.4 MiB | 14.94 / 26.8 MiB | 39.14 / 770 pages | rc=0 | rc=0 (29 `badFilemode` warnings, the same as fsck of the original clone) |
| r1g (synthetic) | 53,458 | 1,250,763,447 (2 packs) | 1,011,245,032 ¹ | 1,171,087,940 | 1.16 | 30.73 / 4.06 GiB ¹ | - | 114.64 / 770 pages, arena 15.1 MiB | rc=0 | rc=0, 0 lines |
| r10g (synthetic) | 227,467 | 13,864,937,418 (6 packs) | not finished ² | 11,174,480,285 | - | stopped at 390 s / 11.0 GiB ² | - | ~300 / 770 pages, arena 19.6 MiB | rc=0 | rc=0, 0 lines |

¹ `git -c pack.threads=1 pack-objects --all --no-reuse-delta --window=10 --depth=50` (r1g was built concurrently with r10g, so the two shared the CPU).
² `pack-objects --all --stdout`, threads=1, defaults (reuses deltas, which is the work `repack -a -d` does). A second run with
`pack.windowMemory=8m core.packedGitLimit=16m core.deltaBaseCacheLimit=4m core.bigFileThreshold=4m` was stopped at 152.5 s at
350 MiB RSS, with no output. A 64 MiB limit on stock git could not be enforced on macOS (`ulimit -v` / `-m`: "Invalid argument").

r10g buckets (`data/r10g.big.buckets.tsv`): 189 of 256 are non-empty. Blob buckets took p50 7.35 s and at most 11.15 s.
With one bucket per process, the delta phase is bounded by the slowest bucket. That claim is analyzed, not measured at that fan-out.

## Memory bounds (by construction; every limit fails closed with exit 2 or 3 and a message)

| bound | value | at the limit |
|---|---|---|
| wasm linear memory | 1024 pages = 64 MiB (module max and runner `maximum`) | `memory.grow` fails, malloc returns NULL, "OOM", exit 3 |
| arena (all large buffers) | 44 MiB static, first-fit with coalescing | exit 3 |
| object held whole | ≤ 4 MiB at every delta-chain step | larger objects are stream-copied (zlib verified through a 64 KiB scratch buffer) |
| delta window | 10 objects and 10 MiB including the index | the oldest entry is evicted |
| delta base cache | 4 MiB | clock eviction |
| descriptors sorted per bucket chunk | 65,536 (3 MiB) | the next chunk starts (the window is kept) |
| idx sort run | 131,072 entries | a new run starts; at 1,024 runs (134M objects), exit 2 |
| source packs | 256 | exit 2 |

zig's wasi `malloc` rounds requests up to a power of two (23 × 1 MiB from 64 MiB), so every large buffer comes from the arena.

## Repro

Prerequisites: `zig` (0.16), `node` (≥ 22), `git`, `clang`, `curl`, `python3`, on macOS (`/usr/bin/time -l`; on Linux use
GNU `time -v`). Work files go to `$WORK` (default `./work`), results to `$WORK/results`. r10g needs about 40 GB free.

```sh
cd experiments/repack64
./build.sh                                     # zlib 1.3.1 (sha256-checked) -> build/repack64, build/repack64.wasm, build/gen
./bench.sh oomtest                             # the cap is real: malloc NULL at ~1013 pages
./bench.sh real                                # clones commander.js, undici, zstd; native + wasm + stock; verify-pack + fsck
./bench.sh negative                            # needs `real` first: 1-bit flips -> verify-pack rc=1 (prints PASS)
./mkbig.sh r1g 1000000000 800 150 300          # 1.25 GB synthetic repo, 2 packs (~90 s)
./bench.sh big r1g
COMP=0 ./mkbig.sh r10g 10300000000 2000 300 700  # 13.86 GB, 6 packs (~420 s)
./bench.sh big r10g                            # plan, 8 x 32 buckets, assemble, verify-pack, fsck --full (~8 min)
```

Run one step at a time, not in parallel. The repos in the table are bare clones from 2026-12-02; today's clones have more
objects. `mkbig.sh` is deterministic (seed 42), but the pack layout can differ with the git version.

### Parallel plan (`plan-scan` / `plan-merge`)

`repack64 plan-scan <packdir> <work> <i> <K>` runs plan's pass 1 (headers, type resolution, tree names) for slice `i` of
`K` (2 to 64): a contiguous range of the concatenated packs' offsets holding about N/K idx entries. All shards compute
the same boundaries from a 4096-bin histogram, so each object falls in exactly one slice. `repack64 plan-merge
<packdir> <work> <K>` then joins the K shards' runs. Its `b*.desc` files and stdout are byte-identical to `plan`
(checked natively on neon and git/git, K=16, and in wasm on git/git, K=8). `--gc` is only supported by `plan`. The
Worker runs each slice in its own Durable Object (`POST /r64/<job>/plan/scan/<i>/<K>`, then `/plan/merge/<K>`), and
`drive.py` uses this when `PLANK=K`.

## Assumptions, scope and caveats

- **Synthetic scale.** r10g has 227k objects at 13.86 GB, so most of its bytes are large binaries. A real monorepo of that
  size has 5M-15M objects. Per-object memory is bounded (48 B descriptors in files, sorted in fixed chunks; the idx is
  externally sorted), but object counts above 227k were **not tested**.
- **No path-name hashing yet.** Delta candidates are grouped by source delta-chain root, not by path as git's tree walk
  does. As a result, packs are 11-18% larger on real repos, and r10g's 211k text blobs got only 1,162 new deltas. Most of the
  13.86 → 11.17 GB drop is zlib level 6 applied to level-0 input (analyzed from bucket counters, not measured separately).
  The next step is a tree-walk pass that spills (oid, name hash) to disk and merge-joins it into the descriptors.
- **No reachability GC.** Every packed object is kept, like `repack -a` with unreachable objects kept. r10g has 32,533
  unreachable objects that `pack-objects --all` drops.
- **Inputs:** packs with idx v2 only. Loose objects, thin packs (a REF_DELTA base outside the input: exit 2) and SHA-256 repos are not supported.
- Single objects > 4 MiB are stream-copied without new deltas. No single object > 4 GiB was tested.
- Timings come from one local Apple Silicon laptop, n=1 per row, with the 1 GB and 10 GB runs partly overlapping. They are not
  measurements on any server or edge runtime.

## Files

| file | what |
|---|---|
| `repack64.c` | the repacker: `plan [--gc <refs>]`, `bucket`, `assemble`, `all`, `oomtest`. `--gc` keeps only objects reachable from the ref tips in `<refs>` (one 40-hex oid per line): 1 bit per idx entry, an in-memory oid table of at most 2^20 objects (20 MiB) and a walk stack of at most 2^20 commits/trees/tags; past either limit, or when a reachable object is missing, it exits 2 without pruning |
| `run-wasm.mjs` | node WASI runner. Checks the module's declared max and runs it with `WebAssembly.Memory({ maximum: 1024 })`; prints peak pages |
| `build.sh` | fetches and verifies zlib 1.3.1, builds native, wasm and `gen` |
| `gen.c`, `mkbig.sh` | synthetic repo (`GEN_REF` picks the branch): `gen` writes a `git fast-import` stream (JS-like text edited per commit, incompressible binaries) plus an overlapping second pack |
| `bench.sh` | `oomtest`, `real`, `big <name>`, `negative` |
| `worker/`, `drive.py` | the Workers + R2 deployment (`PROD.md`) and its end-to-end driver: `R64_URL=… R64_TOKEN_FILE=… ./drive.py <bare repo> <job> [fanout]` uploads, plans, fans out buckets, assembles, downloads and runs verify-pack and fsck. Bucket, assemble and download requests are retried at most 3 times, and only on a transient failure (curl error, platform 5xx, or a run whose `io.blockFail` shows a block fetch that failed all 6 tries) |
| `data/` | the raw outputs behind the tables: `<repo>.<native\|wasm>.{out,err,fsck}`, `<repo>.stock.err`, `*.vp.tail` (last lines of `verify-pack -v`), `r1g.*`, `r10g.big.*` (summary, plan, bucket0-7, assemble, buckets.tsv, stock runs), `negative.txt`, `oomtest.txt`, `mkbig-*.log`, `summary.json`. Local paths were replaced with `$WORK` and `.` |
