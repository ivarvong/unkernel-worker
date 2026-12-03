# kwnative (NATIVE_EXEC=1) DO isolate memory leak: root-caused, fixed, proven in prod (2026-12-03, 19:40–20:15 UTC)

Account ivar-individual-account only; Worker `unkernel-aot2` only (version **e5c0657c**, kwnative kernel `b20ac666…`, deployed after `npm run check` rc=0 with `&&`). VM `kwn64`, every request `memoryMiB: 64`. No Cache API. Branch `prod-kwnative-aot` pushed (fix `b48f12e` + results commit); no PR.

## Verdict
1. **Root cause (measured).** An exited wasm-native Linux program never released its Instance, Memory or JSPI stack.
   - exit_group's `task.sys` promise never resolves (`unkernel/js/core/native.ts` NativeTask.sys: "Never resolves for exit and exit_group").
   - So `runLinux`'s `await WebAssembly.promising(_start_c)` stayed pending forever, with the program's stack suspended inside the `kw.syscall` Suspending import.
   - **V8 keeps a suspended JSPI stack, and the Instance and Memory it references, alive even when nothing in JS references it.** `oldleak.mjs` (node 24.20) reproduces the old shape: the resolver is dropped and 10 `gc()` rounds run, yet **20/20 Memories are still alive**. With 7.5 MiB memories, external memory is 159,110,557 B.
   - In prod each exited `jq` held **20,578,304 B** (`memEnd`). Four in one boot is about 82 MB plus the 64 MiB guest, which is more than the DO isolate's ~128 MB. That matches the `bis-jq4` reset (analyzed, not measured: the isolate heap is not reported).
2. **Fix** (`src/native-wasi.ts`, commit b48f12e):
   - Every syscall of a Linux program is wrapped (`settle`). `task.onRelease`, which the kernel's `wasm_native_release` calls on exit_group, exit, a successful exec, a fatal signal, or the kernel's end, rejects the pending syscall with a typed `NativeExit(code)`.
   - The exception unwinds the wasm frames, so `_start_c`'s promise rejects. `runLinux` catches `NativeExit` and returns the code.
   - A `finally` clears `task.umem`, `task.onRelease`, the pending reject and the memory ref.
   - Each run record now carries `end: "exit"|"return"|"trap"` plus `code` and `memEnd`, so `/run` replies show that every run settled.
   - `wasmExecStats` moved to `src/wasmexec-stats.ts` (re-exported) so that native-wasi loads under `node --test`.
3. **Unit test** (`test/native-wasi.test.ts`, 5 tests). It uses a hand-assembled wasm64, kwlibc-shaped module (getppid, then exit_group(7)) and a fake task whose exit_group never resolves, with release arriving on the next macrotask. The tests check:
   - the run settles with 7, and `umem` and `onRelease` are cleared;
   - **after 20 runs, all 40 observed Memories are collected**;
   - a release in another syscall settles with 0;
   - without a release the run stays pending.

   Mutation checks: with no reject in onRelease, 4 tests fail (3 s timeouts). With no `umem = null`, 2 tests fail. `npm run check` reports 18 tests, rc=0.
4. **`bis-jq4` PASS, 0 resets.** Four wasm-native `jq . 1MB.json` runs in one boot, isolate **4f1509b9**, isolateRun 1, recycles 0, replays 0, synced, saveErrors 0, 0 memory-limit logs. All 4 runs ended with `end=exit` and sha `fee920453aa95c3e`.
5. **`bis-jq20` PASS ×5, 0 resets.** Each run is 20 wasm-native runs in one boot: 10 `jq` plus 5×(bsdtar xzf + bsdtar czf).
   - Runs 1–2 were in isolate **4f1509b9** (isolateRun 2, 3). Runs 3–5 were back-to-back in **f1d5a91c** (isolateRun 61, 62, 63), and a trailing probe was still f1d5a91c (64).
   - All 100 runs ended `end=exit`. Outputs were bit-identical every time: jq `fee920453aa95c3e`; extracted tree `2e9660a34938b68d`; t2.tgz 4,164,132 B with tar stream sha `d8f2c60c49f2e061` (runs 2–5; run 1's gzip check was broken, /usr/bin/gzip is absent).
   - **Totals in isolate f1d5a91c: 64 consecutive requests, isolateRun 1→64, 384 wasm-native runs (all `end=exit`), 0 memory-limit logs, saveErrors 0.** The largest single boot was 33 wasm-native jq runs (`w2-njq-r31`).
6. **Open anomaly (not explained).** The isolate changed from 4f1509b9 to f1d5a91c between `fix-bis-jq20-2` (at 19:48:52) and the next request (19:50:21, isolateRun 1). Neither reply has a memory-limit log. A reset after the reply cannot be ruled out from the reply alone.
   - Workers Observability cannot settle it. The needle "exceeded its memory limit" returns 0 events both for the last hour **and for 15:00–15:20, when 6 resets are known**, so the positive control failed. `$workers.outcome` for VM is only `ok` in both windows.
   - Per-DO-reset telemetry is missing. That is a finding.
   - The 64 stable requests that followed include 3 back-to-back bis-jq20 plus a probe.

## Warm in-boot PROD vs NATIVE (n=3 medians)
**Method:** each workload ran as one request with R1 reps and another with R2 reps, both after install plus a prep step. Per-run time = (HTTP wall at R2 − wall at R1)/(R2 − R1). The DO clock does not advance during native compute, so `results[].ms` cannot be used.

**Native:** Mac M5 Pro, jq 1.7.1, bsdtar 3.5.3 (libarchive 3.7.4), timed with perf_counter around the subprocess, n=3 (`nat/mac.txt`). The guest runs kwlibc jq 1.8.1 and libarchive 3.8.1.

| workload | prod warm wasm-native (kwlibc) | prod warm interpreted aarch64 | native (Mac) = 1.0x | wasm-native x native | wasm-native vs interpreted | output |
|---|---|---|---|---|---|---|
| `jq .` 959,294 B | **0.086 s** (0.086/0.086/0.084; R 1 vs 31) | 2.85 s (2.74/4.84/2.85; R 1 vs 4) | 0.075 s (0.076/0.074/0.075) | **1.15x** | 33x faster | `fee920453aa95c3e` both + Mac |
| bsdtar xzf 4.18 MB tgz, 400 files (incl. rm -rf, mkdir) | **0.121 s** (0.067/0.121/0.163; R 1 vs 11) | 0.63 s (1.12/0.63/0.21; R 1 vs 4) | 0.167 s (0.209/0.158/0.167) | **0.72x** (Mac file creates are slowed by endpoint security) | 5.2x | tree `2e9660a34938b68d` |
| bsdtar czf 4.7 MB tree | **0.45 s** (0.45/0.47/0.17; R 1 vs 11). R 1 vs 6 gave 0.23 s (0.22/0.23/0.27) | 4.48 s (4.48/4.35/4.59) | 0.614 s (0.718/0.614/0.579) | **0.74x** (0.37x by R6); not the same output: guest 4,164,132 B, Mac 4,190,296 B | ~10x | 4,164,132 B |
| getppid, 2,000,000 calls | **1.52 µs/call** (3.04 s; 2.68/3.04/3.19 s; R 1 vs 4) | – | 0.178 µs (0.184/0.178/0.175) | **8.5x** | – | – |

- **Warm vs cold:** cold jq was 0.91 s in the prior session; warm is 0.086 s. That gap is the first run per boot. My guess, not measured, is that the first run pays lazy wasm compile/tier-up.
- **Resolution:** the HTTP-wall baseline varies ±0.3–0.5 s. Higher R divides that noise. The tar czf spread (0.17–0.47 s) is wider than its median suggests.
- **getppid overhead:** the fix adds one Promise per syscall. 1.52 µs warm vs 1.32 µs cold (prior session) is not a controlled comparison, so the overhead is not measured.

## Not done / gaps
- Prod exercised only the exit_group release. Release on a successful exec or a fatal signal is covered only by the unit test's "release in another syscall" case.
- The isolate change after `fix-bis-jq20-2` is unexplained (see 6).
- Interpreted-jq outputs were not verified in the warm runs. The prep and verify commands had the old `/usr/bin/cd` bug, but the timed reps ran correctly.
- Not committed (the deploy used them as before): the kwnative kernel (`src/unkernel.wasm` b20ac666, gitignored), the `src/warm.ts` KERNEL_SHA, and `cloudflare.config.ts` (a copy of `cloudflare.config.unkernel-aot2.ts`). fetch-kernel.sh still pins 0ae9.
- No Suite 3 and no git.wasm re-run.

## Files
- Work folder `~/.pi/agent/work/2026-12-03-unkernel-kwnative-fix/`: `LOG.md`, `raw/*.json` (every reply), `runs.out`, `warm.out`, `warm2.out`, `jq20b.out`, `an.py`, `jq20.sh`, `warm.sh`, `warm2.sh`, `pr.py`, `oldleak.mjs`, `nat/`, `q-*.json|out` (wobs).
