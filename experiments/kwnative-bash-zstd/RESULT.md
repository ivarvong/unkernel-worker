# Wave 10: `zstd` and `qjs` (quickjs-ng) as kwlibc wasm64 tasks on unkernel-aot2, 48 MiB guest (2026-12-04 06:45–07:30 UTC)

Scope: account ivar-individual-account only, Worker `unkernel-aot2` only, no Cache API. One deploy, **bbfbb48e**, run as `npm run check` rc=0 `&&` `cf deploy`. It adds zstd in native slot 11 and qjs in slot 12. Slots 00–10 are unchanged and no source code changed.

## Verdict
**Prod (48 MiB guest, kwlibc wasm64) vs a real Linux arm64 container (`alpine:3.21.10 --cpus 1`), same sources on both sides. All numbers measured.**

| tool / workload | prod per run, median [3 runs] | container, median [3 runs] | prod ÷ container | output, both sides (sha256) | peak wasm memEnd | resets in 20 consecutive runs |
|---|---|---|---|---|---|---|
| `zstd -3` 12.8 MB source tar | **0.123 s** [0.212, 0.116, 0.123] | 0.0578 s [0.0571, 0.0580, 0.0578] | **2.1x** | `bb6530c49459ba68…` (3,491,360 B), identical | 13.2 MB | **0** (20/20 bit-exact) |
| `zstd -d` back to disk | **0.527 s** [0.599, 0.527, 0.395] | 0.0203 s [0.0202, 0.0203, 0.0203] | **26x** (to `/dev/null`: 0.039 s, ~1.9x, n=1) | `0a8d174180ce54d3…` = the input tar, identical | 12.1 MB | **0** (20/20 bit-exact, same request as `-3`) |
| `qjs bench.js shell.c 3` (regex tokenizer + Map + sort + JSON + pure-JS SHA-256) | **4.097 s** [4.097, 4.128, 3.925] | 1.372 s [1.361, 1.372, 1.456] | **3.0x** | `0be90a471098a813…`, identical (the JS SHA-256 equals `sha256sum shell.c`) | 22.4 MB | **0** (20/20 bit-exact) |

1. **zstd compression is 2.1x the container and decompression to disk is 26x.**
   - The decompression gap is the guest's file write path, not zstd.
   - Decompressing to `/dev/null` costs 0.039 s per run. Writing the 12.8 MB result to `/data` costs 0.388 s per run.
   - Both of those are n=1 estimates (`diag.sh`).
   - Output is bit-exact: the `.zst` bytes match the container's.
2. **bash and dash were not built, because kwlibc has no `fork`.** `tools/kwlibc/README.md:16` says `fork` is "none: `clone` is refused", and `:23` says `fork`/`vfork` are not there.
   - Both shells fork for every pipeline, every `$(…)`, every subshell and every external command. Neither uses `posix_spawn` for that.
   - Per the brief, I switched to **quickjs-ng 0.10.1 `qjs`**, which needs no fork. It runs at 3.0x the container.
3. **0 isolate resets in the benchmark.** After the first test request, all 34 requests ran on isolate `64214218` (isolateRun 2–47). They had recycles 0, 0 memory-limit logs, `saveErrors` 0, and `synced` true. That covers 9 qjs pairs, 12 zstd pairs, both 20-run proofs and the diagnostics.
   - The one reset in this wave was my first qjs test (`first1`, isolate `3e9806ae`). My benchmark's UTF-8 helper built a 1M-element JS array, and qjs reached `memEnd` 114.5 MB on top of the 48 MiB guest.
   - I rewrote the helper to write into a `Uint8Array`. After that the qjs peak was 22.4 MB. The native maxrss of the fixed script is 11.3 MB.

## Setup
- **Builds** (in `ukbuild`, `kwcc -O2 -s`):
  - `zstd.kwlibc.wasm`: zstd 1.5.7 (tarball sha256 `eb33e51f…`), built with `-DZSTD_DISABLE_ASM -DZSTD_LEGACY_SUPPORT=0`. It has no `ZSTD_MULTITHREAD` and no zlib, lzma or lz4. Output 744,833 B, sha256 `0d5fb133…`, built in 7 s.
  - `qjs.kwlibc.wasm`: quickjs-ng v0.10.1 (sha256 `4e917eea…`). Output 1,305,834 B, sha256 `9e234826…`, built in 8 s.
  - Neither source needed a patch.
  - The scripts are `build-zstd.sh` and `build-qjs.sh`.
- **Container side:** the same two sources, built with alpine:3.21.10 `gcc -O2` (`lx/build-native.sh`). Timing used the image `w10lx` = alpine:3.21.10 + coreutils (for `date +%N`), with `--cpus 1`. zstd: one warm-up then 3 timed runs (`lx/run-lx.sh`, `lx/lx1.out`). qjs: runs 1–3 after the warm-up of the re-run in `lx/lx2.out`, because `lx1.out` had a 17.89 s clock jump.
  - Container maxrss: zstd `-3` 4.5 MB, zstd `-d` 3.7 MB, qjs 11.3 MB.
- **Prod side:** VM `kwn64` with `memoryMiB: 48`, which every reply echoed. Binaries are at `/data/wasm/lbin/{zstd,qjs}`, and inputs are at `/data/b/` (sha checked on PUT).
  - Per run = (HTTP wall at R=11 − at R=1) / 10 for zstd (`bench3.sh`), and (R=6 − R=1) / 5 for qjs (`bench.sh`).
  - The timed commands do no hashing. Each request ends with one `sha256sum`, the same in R1 and R6/R11, so it cancels in the difference.
  - The guest clock does not advance during native execution: per-command `ms` is mostly 0, with catch-up jumps of 7–15 s. So that clock is not used for timing.
- **Inputs:**
  - `src.tar`: a tar of `sqlite-amalgamation-3480000` (real C source), 12,814,848 B, sha256 `0a8d1741…`. It is 12.8 MB, not 10 MB.
  - `shell.c` from the same release, 1,055,648 B, sha256 `129edf5a…`.

## Anomalies and gaps
- **My script bug:** the first `bench.sh` used `declare -A` under macOS `/bin/bash` 3.2. All 18 requests therefore ran the qjs command; their final sha was qjs's.
  - The mislabelled C/D raws are kept in `raw/bad/` and are not used for zstd.
  - The fixed script reran C/D (bench2), and bench3 tightened them to R=11.
- **zstd prod noise:** at R6−R1, C was [0.184, 0.156, 0.135] s and D was [0.471, 0.724, 0.151] s (bench2). The R11 figures in the table agree within that noise.
- **One container jump:** one container qjs run took 17.89 s against about 1.37 s for the others. This is the same kind of clock jump wave 9 saw in this colima VM. The run is excluded, and a re-run gave [1.378, 1.361, 1.372, 1.456, 1.375, 1.371] s.
- **No local kernel run:** the kwlibc binaries were first run in prod. Correctness is shown by bit-exact output against the container on every run.
- **Not run:**
  - `mo`'s 48 bash tests, because there is no bash.
  - quickjs-ng's own test262.
  - Profiling of the guest write path; the 0.35 s per 12.8 MB split is from two n=1 differences.
