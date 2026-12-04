# git on kwlibc in prod, and unmodified aarch64 ELFs in a 32 MiB AOT arena in prod (2026-12-04 03:36–04:10 UTC)

Scope: account ivar-individual-account only, Worker `unkernel-aot2` only. No other Worker was touched (unkernel-env, -mpl, -repack and -redis-poc were left alone). All guests ran at 64 MiB (`memoryMiB: 64` echoed in every `/run` reply), and no Cache API was used.

Each deploy ran `npm run check` rc=0 chained with `&&` before `cf deploy`:
- **v172b89fc**: kwnative kernel `b20ac666…` plus the PR #71 NativeExit fix (base `e8cbb99`), with git in native slot 08.
- **v0befbf9d**: the same, plus `POST /aot`.

Branch `kwnative-git` was pushed. No PR was opened.

## Verdict
1. **Part A: PASS on correctness. 0 memory-limit logs, but "0 resets" is not proven.**
   - Real git 2.54.1 is built against kwlibc as a 4,233,312 B wasm64 module (`5be928b7…`, 1.49 MB gzipped).
   - It runs in prod as a wasm-native task for `status`, `log -n 50`, `diff`, `fsck --full` and `repack -a -d -f`.
   - Every output checksum equals stock git 2.54.1 in a Linux arm64 Alpine container.
   - Measured slowdown vs the container: status 8.9x, log 9.5x, diff 6.8x, **fsck 2.0x, repack 1.6x**.
   - The heavy commands sit at 1.6–2x. The small ones are dominated by about 25–30 ms of fixed per-process cost, and they are near the method's resolution.
   - The DO isolate changed twice in 54 requests with no memory-limit log. See "0 resets".
2. **The one libc blocker was `fork`, and it is fixed.** git's `start_command` forks, and kwlibc refuses `clone`.
   - The fix is a 71-line `KW_POSIX_SPAWN` path in `run-command.c` (`experiments/kwnative-git/git/kwspawn.c`). It sets up the same child (dup2/close/chdir) as posix_spawn file actions, using kwlibc's host posix_spawn.
   - With it, `repack` spawns `pack-objects`, and `fsck` spawns its `refs verify` children.
   - The only other build change is `NO_REGEX=NeedsStartEnd`, because musl has no `REG_STARTEND`.
   - `start_async` still forks. Nothing here used it: it serves fetch/push sideband with NO_PTHREADS.
3. **Part B: PASS.** Unmodified aarch64 static ELFs (bench32 and Lua 5.4.7) were AOT-translated with ABI3 and a masked arena (`va & 0x01ffffff`, memory `512 512` = 32 MiB, fixed).
   - They run in prod in a Worker Loader isolate with `globalOutbound: null`.
   - 49 requests, 0 errors, every exit code 0.
   - Every checksum is bit-exact with the same ELF run natively in the Linux arm64 container. nbody is exact because of FMA=relaxed.
   - Measured slowdown vs the container: C kernels 1.9–3.4x, Lua 5.5–9.3x.
4. **Finding: a wasm-native process's memory is not capped or counted against the 64 MiB guest budget.**
   - git's wasm memory peaked at **59,572,224 B** (`memEnd`, pack-objects child during repack, in `a-once`) on top of the 64 MiB guest, in a ~128 MB DO isolate.
   - An uncapped `fsck --full` (git defaults: 96 MiB delta-base cache, 1 GiB pack window) reached **81,985,536 B**. The next request landed in a new isolate.
   - All benchmarks ran with `core.deltaBaseCacheLimit=8m`, `core.packedGitLimit=32m`, `core.packedGitWindowSize=4m`, `pack.windowMemory=8m`, `pack.deltaCacheSize=4m` and `pack.threads=1`, on both sides.
   - **`src/native-wasi.ts` needs a per-process memory cap**, like WasmHost's KWMEM admission, before NATIVE_EXEC serves anything heavier than this.

## PROD vs LINUX ARM64 CONTAINER — Part A: `git` on kwlibc (tj/commander.js @ a5a7dc08, 7,874 objects, 4.23 MiB pack; n=3 medians)
**Prod setup:** `unkernel-aot2`, VM `kwn64`, 64 MiB guest, git = `/data/wasm/lbin/git` (kwlibc, wasm-native).

**Why the prod numbers are differences:** the DO clock does not advance during native compute. In the same boot, `/proc/uptime` moved 0.06 s across a native fsck and 23.15 s across an interpreted one. So each prod number is per-run = (HTTP wall at R2 reps − HTTP wall at R1 reps) / (R2 − R1), with each command in its own request pair:
- R = 1 vs 5 for fsck and repack.
- R = 1 vs 21 for status, log and diff.

**Container setup:** colima `pi-ci`, `alpine:3.24` linux/arm64 on an Apple M5 Pro with 8 vCPU, stock `git 2.54.1`, repo copied to the container's overlay fs. Each number is a single run's wall time, after one warm-up run.

**Same command on both sides:** the commands are identical (`cmds.sh`), including the `| sha256sum | cut` pipeline. In prod that pipeline is the guest's interpreted busybox.

| command | prod per-run (s) [3 runs] | Linux container (s) [3 runs] | prod ÷ Linux | output (both sides) | peak wasm memEnd |
|---|---|---|---|---|---|
| `status --porcelain=v2 --branch` | **0.025** [0.001, 0.025, 0.048] | 0.0028 [0.0028, 0.0027, 0.0028] | 8.9x | `b7f73e13b3520088` | 15.5 MB |
| `log -n 50 --format='%H %an %s'` | **0.031** [0.030, 0.031, 0.034] | 0.0032 [0.0032, 0.0031, 0.0032] | 9.5x | `6918b78275261247` | 15.5 MB |
| `diff HEAD~50` | **0.104** [0.145, 0.102, 0.104] | 0.0153 [0.0153, 0.0151, 0.0159] | 6.8x | `96af7d9be18bf689` | 23.0 MB |
| `fsck --full` | **0.735** [0.325, 0.765, 0.735] | 0.375 [0.375, 0.375, 0.376] | 2.0x | empty (`e3b0c442…`) | 36.7 MB |
| `repack -a -d -f -q` (+ count-objects) | **2.82** [3.12, 2.74, 2.82] | 1.80 [1.79, 1.80, 1.81] | 1.6x | `in-pack: 7874` | 52.3 MB (59.6 MB in `a-once`) |

- **Resolution.** The HTTP-wall noise is about ±0.3 s per request. Divided by 20 reps that is about ±15 ms per run, so status and log are at the resolution limit.
- **Interpreted comparison (n=1, `a-tprobe`, uncapped config).** The guest's interpreted `/usr/bin/git fsck --full` took **23.09 s**. That is about 31x slower than kwlibc git, but it is a single run.
- **Not run:** `nodejs/undici`, which was skipped for time. Given the uncapped-memory finding, it is also not safe to run until a cap exists.
- **Interpreted clone time.** Setting up the repo took 26.1 s with the guest's interpreted git. kwlibc git has no https transport (NO_CURL).

## PROD vs LINUX ARM64 CONTAINER — Part B: 32 MiB-arena AOT, unmodified aarch64 ELFs (n=3 medians)
**Prod setup:** `POST /aot` on `unkernel-aot2`, which runs a Worker Loader isolate (`src/aot-host.ts`, host `src/aot/aotrun.js.txt`). The isolate's clock is frozen during compute (per-rep `Date.now` and `performance.now` deltas were 0), so:
- Prod per-run = (Worker-side `wallMs` with 4 reps − with 1 rep) / 3. `wallMs` is the outer Worker's clock around the Loader RPC.
- Pairs that hit a fresh Loader isolate (`isolateRun == 1`, which includes compile) are marked cold. Each median uses the warm pairs.

**Container setup:** the same ELF bytes (bench32.a64 `9b74e833…`, lua.a64 `3bf70828…`) run natively in `alpine:3.24` arm64. Times are the program's own clock.

| kernel | prod AOT per-run (ms) [3 runs] | Linux arm64 native (ms) [3 runs] | prod ÷ Linux | checksum (prod = Linux) |
|---|---|---|---|---|
| fib36 | **120** [120, 120, 117] | 39.2 [42.4, 38.5, 39.2] | 3.05x | `e3d1b0` |
| nbody5M | **869** [598 cold, 899, 839] | 298 [319, 298, 288] | 2.92x | `fd58ba296` (FMA=relaxed) |
| qsort2M | **354** [387, 345, 354] | 191 [190, 198, 191] | 1.86x | `4a8fb86a49cabe9b` |
| sha256 8 MB | **174** [190, 174, 154] | 51.3 [52.9, 51.3, 45.6] | 3.40x | `f5c3b8c94787740e` |
| chase 5M (2^19 nodes) | **134** [154, 134, 131] | 418 [595, 418, 294] | 0.32x — **container anomaly** | `13fffd80000` |
| Lua fib(32) | **780** [497 cold, 764, 797] | 121 [135, 121, 112] | 6.45x | 2178309 |
| Lua table 250k | **65** [18 cold, 63, 66] | 6.9 [6.9, 13.7, 5.7] | 9.3x | 124875000 |
| Lua string 100k | **305** [304, 305, 340] | 55.9 [55.9, 76.1, 52.0] | 5.45x | 588894 |

- **chase is not a valid ratio.** The container's pointer chase is slower than prod and spreads 2x across its own runs. The likeliest cause is VM memory or TLB behaviour inside colima, but that is an analysis, not a measurement. The same AOT module under node on the Mac took 145–187 ms.
- **Memory (measured).** bench32's largest mapping total was 12,591,104 B. Lua's was 23,101,440 B, all inside the 33,554,432 B arena. Native max RSS in the container was 12,304 KB for bench32 and 15,104 KB for Lua.
- **Workload changes.** Lua's b.lua was scaled to fit 32 MiB: tab 10M → 250k, str 1M → 100k. At 500k, Lua hit ENOMEM from mmap fragmentation (n=1, local). bench.c changes: sha 64 → 8 MB, chase 2^20 → 2^19, and an argv kernel filter.

## 0 resets
**Part B: no reset observed.**
- 4 Loader isolates served the 49 requests: b4aa6004 runs 1→29, ccd8e8b3 1→16, c23b8c38 2→3, d7bff603 1→2.
- Every isolate's run counter is monotonic. A new id appeared only when a request landed on another Worker instance.
- There were 0 RPC errors.

**Part A: 0 memory-limit logs, 0 recycles, 0 replays, saveErrors 0 across all 54 DO requests. But the DO isolate id changed twice with no log:**
- `7abf8ae0 → f6648ddc`, before `a-once`. The previous request was the uncapped native fsck with memEnd 82 MB.
- `f6648ddc → 3e432af8`, at `A2-status-R1-1`, after 32 stable requests in f6648ddc. benchA2 then ran its 19 requests in 3e432af8 with isolateRun 1→19.

A reset that happens after a reply cannot be seen in the reply. The prior session also showed that Workers Observability does not record DO memory resets (its positive control failed). **So "0 resets" for Part A is unproven:** I measured 0 memory-limit logs, not 0 resets.

## What was built and where
- **`src/aot-host.ts` and the `POST /aot` route** in `src/index.ts`. The route needs RUN_TOKEN and LOADER. It runs the `bench32` or `lua` prog with 1–8 reps, at most 16 args of ≤4 KiB each, and caps output at 64 KiB per rep.
- **`src/aot/aotrun.js.txt`**: the pure-JS syscall host, which the node runner also uses.
  - All guest VAs lie below 32 MiB: ELF at 16 MiB, brk ≤ 0x01100000, 1 MiB stack under 0x02000000.
  - mmap is first-fit over 3 holes that avoid aot3's tables at 0x100000 and 0x800000. munmap coalesces.
  - MAP_FIXED and file mappings get ENOMEM, and an out-of-range munmap gets EINVAL.
  - One 32 MiB Memory per isolate, zeroed before each run.
- **`types/wasm.d.ts`**: adds `*.bin` and `*.txt` module types.
- **`.gitignore`**: `src/aot/*.bin`. They are built by `experiments/kwnative-git/aot/build.sh`, and their sha256 are in `aot/bins.sha256`.
- **`experiments/kwnative-git/`**: the git build (`git/build-git.sh`, `kwspawn.c`, `patch.py`), the AOT recipe (`aot/`, including `aot3-mask-mempages.diff`: MASK and MEMPAGES env), the prod runners (`pr.py`, `aot.py`), the bench scripts, the analysis (`anA.py`, `anB.py`), the container scripts and outputs (`lx/`), and the raw replies (`raw/`).
- **Not committed, as in the prior branch:** the kwnative kernel `src/unkernel.wasm` (`b20ac666…`) and its `src/warm.ts` KERNEL_SHA, the native slots `src/native/` (slot08 = git), and `cloudflare.config.ts`, which is a copy of `cloudflare.config.unkernel-aot2.ts`.
- **The guest's kwlibc git** is at `/data/wasm/lbin/git` in VM kwn64 (sha checked on PUT).

## Not done / gaps
- undici was not run.
- There is no memory cap for wasm-native processes (Finding 4).
- The two Part A isolate changes are unexplained.
- Part A prod timing is by subtraction (±15 ms per run on the small commands).
- Container chase is anomalous.
- Lua's mmap fragmentation limits it to about 23 MB of live mappings.
- Part B only ran bench32 and Lua. No python3.
- `start_async`'s fork is untouched, so fetch, push and clone over a transport would fail under kwlibc.
