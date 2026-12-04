# kwnative (`NATIVE_EXEC=1`) in a 64 MiB Durable Object: leak fix and speed vs a Linux container

Measured 2026-12-03. Prod numbers are from one deployed Worker, one VM (`kwn64`), and every request at `memoryMiB: 64`.

## Verdict

- **Leak fixed (measured in prod).** Before the fix, every exited wasm-native program kept its Instance, Memory and JSPI stack alive. Four `jq` runs in one boot reset the DO isolate. With the fix (`src/native-wasi.ts`), one isolate served **64 consecutive requests and 384 wasm-native runs, all `end=exit`, with 0 memory-limit logs**.
- **Speed (measured, n=3 medians).** Warm in-boot `jq .` on a 959,294 B JSON takes **0.086 s in prod vs 0.043 s in a Linux arm64 container (2.0x)**. Interpreting the same aarch64 `jq` in the guest takes 2.85 s (66x). `bsdtar xzf` is 2.9x and `bsdtar czf` is 4.0x (2.1x at R=6). Raw syscall cost (`getppid`) is 7.3x.

## Speed: prod vs Linux container vs macOS vs interpreted guest

| workload | prod wasm-native (kwlibc) | prod interpreted aarch64 guest | **Linux arm64 container = 1.0x** | macOS | wasm-native / Linux | interpreted / Linux |
|---|---|---|---|---|---|---|
| `jq .` 959,294 B JSON | **0.086 s** (0.086/0.086/0.084; R 1 vs 31) | 2.85 s (2.74/4.84/2.85; R 1 vs 4) | **0.0433 s** (0.0432/0.0605/0.0433) | 0.075 s | **2.0x** | 66x |
| `bsdtar xzf` 4,180,189 B tgz, 400 files | **0.121 s** (0.067/0.121/0.163; R 1 vs 11) | 0.63 s (1.12/0.63/0.21; R 1 vs 4) | **0.0414 s** (0.0414/0.0550/0.0400) | 0.167 s | **2.9x** | 15x |
| `bsdtar czf` of that tree | **0.45 s** (0.45/0.47/0.17; R 1 vs 11); 0.23 s at R 1 vs 6 | 4.48 s (4.48/4.35/4.59) | **0.1116 s** (0.1012/0.1373/0.1116) | 0.614 s | **4.0x** (2.1x at R 6) | 40x |
| `getppid` × 2,000,000 | **1.52 µs/call** (R 1 vs 4) | – | **0.209 µs/call** (0.209/0.208/0.211) | 0.178 µs | **7.3x** | – |

Outputs (checked on every container rep and in every prod reply):

- `jq .` input sha256 `469067021cd8e410…`, output sha256 `fee920453aa95c3e…`. The same output came from prod (wasm-native), the Linux container and macOS.
- `xzf`: tree.tgz sha256 `882c4c7223731e20…`. Extracted tree hash `2e9660a34938b68d` (`find tree -type f | sort | xargs sha256sum | sha256sum`), 400 files, in prod and in the container.
- `czf`: the output is not byte-identical across tools. Prod gave 4,164,132 B, the container 4,164,030 B and macOS 4,190,296 B (different libarchive and zlib versions and mtimes).

### Method

- **Prod (wasm-native and interpreted): `R2-R1` warm.** Each workload runs as two requests, both after the same install and prep commands. Request A runs the timed command R1 times and request B runs it R2 times. Per-run time = (HTTP wall of B − HTTP wall of A) / (R2 − R1), which cancels boot, restore, install and request overhead. There were 3 interleaved pairs, and the table gives the median. Script: `data/prod/warm.sh` and `warm2.sh`. Analysis: `data/prod/an.py`.
- **Why not the DO's own timer:** inside a Worker, `Date.now()` and `performance.now()` advance only at I/O. Wasm-native compute runs synchronously in the isolate, so the per-command `ms` in the replies reads 0–1 ms for a jq run that takes 86 ms (see `results[].ms` in `data/prod/raw/w2-njq-*.json`). Wall time measured from outside is the only honest clock.
- **Prod xzf** includes `rm -rf /tmp/x && mkdir /tmp/x` in each timed rep. The container and macOS time only the `bsdtar` process.
- **HTTP wall noise** is about ±0.3–0.5 s per request. A higher R divides it, so jq (R=31) is tight and czf (R=11) spreads 0.17–0.47 s.
- **Linux container:** `docker run --rm alpine:3.21` (3.21.10, kernel 6.8 aarch64, 8 vCPU) under colima on an Apple M5 Pro. It runs jq 1.8.2 and bsdtar 3.8.11. Inputs are copied into the container's own filesystem first. Timing is Python `perf_counter` around each subprocess, 3 reps. Script: `data/linux/bench.py`. Output: `data/linux/run.txt`.
  - Deviation: extract uses `bsdtar --no-xattrs -xzf`. The tgz was made on macOS and carries xattrs that overlayfs rejects (exit 1).
  - Deviation: apk used the http mirror because https failed certificate verification on the build network. apk still checks package signatures.
- **macOS:** the same M5 Pro, jq 1.7.1, bsdtar 3.5.3, the same timing script shape (`data/mac/mac.py`, output `data/mac/mac.txt`). File creation on this Mac is slowed by on-host file scanning, which is why macOS `xzf`/`czf` are slower than the container.
- **Guest tools:** jq 1.8.1 and libarchive 3.8.1, built against kwlibc, run as wasm-native processes. The interpreted rows run Alpine's aarch64 `/usr/bin/jq` and `/usr/bin/bsdtar` in the emulated guest.

## Root cause of the leak

1. `exit_group`'s `task.sys` promise never resolves (`unkernel/js/core/native.ts`, `NativeTask.sys`: "Never resolves for exit and exit_group").
2. So `runLinux`'s `await WebAssembly.promising(_start_c)(…)` stayed pending forever, with the program's stack suspended inside the `kw.syscall` Suspending import.
3. **V8 keeps a suspended JSPI stack, and the Instance and Memory it references, alive even when no JS object references it.** `oldleak.mjs` reproduces the old shape with no unkernel code. It makes 20 instances whose exit syscall never settles, drops the resolver, and runs 10 `gc()` rounds:

   ```
   $ node oldleak.mjs 120     # node 24.20, 120 pages = 7.5 MiB per Memory
   {"runs":20,"pages":120,"alive":20,"rssMB":50,"external":159110557}
   ```

   20 of 20 Memories are still alive.
4. In prod each exited `jq` held 20,578,304 B (`memEnd` in the replies). Four in one boot is about 82 MB on top of the 64 MiB guest, which is more than the isolate's 128 MB. This matches the old `bis-jq4` reset. That last step is analyzed, not measured, because the isolate heap is not reported.

## The fix (`src/native-wasi.ts`)

- Every syscall of a Linux program goes through `settle`. The kernel's `wasm_native_release` fires `task.onRelease` on exit_group, exit, a successful exec, a fatal signal or the kernel's end. `onRelease` rejects the pending syscall with a typed `NativeExit(code)`.
- The exception unwinds the wasm frames, `_start_c`'s promise rejects, and `runLinux` catches `NativeExit` and returns its code.
- A `finally` drops `task.umem`, `task.onRelease`, the pending reject and the memory ref.
- Each run record carries `end: "exit" | "return" | "trap"`, `code` and `memEnd`, so every `/run` reply shows that each program settled.
- `wasmExecStats` moves to `src/wasmexec-stats.ts` (re-exported from `wasmexec.ts`) so that `native-wasi.ts` loads under `node --test`.

`test/native-wasi.test.ts` (5 tests) drives a hand-assembled wasm64, kwlibc-shaped module (getppid, then exit_group(7)) with a fake task whose exit_group never resolves and whose release arrives on the next macrotask. The tests check that:

- the run settles with code 7 and clears `umem` and `onRelease`;
- **after 20 runs, all 40 observed Memories are collected**;
- a release during another syscall settles with 0;
- without a release the run stays pending.

Mutation checks (by hand):

- With the reject removed from `onRelease`, 4 tests fail.
- With `umem = null` removed, 2 tests fail.

## Prod proof (raw replies in `data/prod/raw/`, summaries in `data/prod/*.out`)

| run | what | isolate (isolateRun) | result |
|---|---|---|---|
| `fix-bis-jq4` | 4 wasm-native `jq .` in one boot (reset the isolate before the fix) | 4f1509b9 (1) | 4/4 `end=exit`, `fee920453aa95c3e`, recycles 0, replays 0, saveErrors 0, 0 memory-limit logs |
| `fix-bis-jq20-1..5` | 20 wasm-native runs per boot: 10 jq + 5 × (bsdtar xzf + czf) | 4f1509b9 (2, 3); f1d5a91c (61, 62, 63) | 100/100 `end=exit`; jq `fee920453aa95c3e`, tree `2e9660a34938b68d`, t2.tgz 4,164,132 B every time; 0 memory-limit logs |
| warm timings + probe | `warm.sh`, `warm2.sh`, `fix-probe-after` | f1d5a91c (1–60, 64) | largest single boot: 33 jq runs (`w2-njq-r31-*`) |

**Isolate f1d5a91c in total:** 64 consecutive requests (isolateRun 1→64) and 384 wasm-native runs, all `end=exit`, with 0 memory-limit logs and saveErrors 0. Across all 67 requests there were 428 runs, all `end=exit`. Recount:

```
python3 data/prod/an.py data/prod/*.out     # warm medians + isolates per request
```

## Caveats

- **One isolate change is unexplained.** The isolate went from 4f1509b9 to f1d5a91c between `fix-bis-jq20-2` and the first `warm.sh` request (isolateRun 1). Neither reply has a memory-limit log. The isolate could have been reset after the reply was sent, and the replies alone cannot rule that out. The 64 stable requests that followed include three back-to-back bis-jq20 runs.
- **DO isolate memory resets are not visible in Workers Observability.** Searching for "exceeded its memory limit" returned 0 events, including in a window where resets were known to have happened, so the positive control failed. Reset evidence here comes only from the replies (`isolate.id`, `isolateRun`, logs).
- **`kwnative` needs a kernel you build yourself.** Build `unkernel` at `dbdaf76` (this repo's submodule), with Linux `kw-arm64-user` plus `unkernel/kernel/patches/linux/wasm-run-wasm-native-processes.patch` and `wasm-kwnative-a-native-task-whose-user-memory-is-the.patch` applied, with `KWEMU_JIT=0 KW_SMP=0`. The prod kernel was 10,600,859 B, sha256 `b20ac66639fb4dca…`. `scripts/fetch-kernel.sh` pins a kernel without kwnative, and on that kernel `NATIVE_EXEC=1` is inert. The kwlibc tool builds are not in this PR.
- **Hardware differs.** The container and macOS ran on the same M5 Pro. The prod CPU is a server whose model these numbers do not identify. So "x vs Linux" combines wasm-native overhead and CPU difference.
- **Coverage gaps.** Prod exercised only the exit_group release. Release on exec and on a fatal signal is covered only by the unit test. The fix adds one Promise per syscall, and that overhead was not measured in a controlled A/B.

## Repro

```sh
git submodule update --init && npm ci && npm run check          # typecheck, oxlint, 18 tests incl. native-wasi
node experiments/kwnative-prod/oldleak.mjs 120                     # old shape: 20/20 Memories alive
# Linux baseline (inputs: payload-1mb.json, tree.tgz, sc.c in one folder):
docker run --rm -v "$PWD/in:/in:ro" alpine:3.21 sh -c \
  'apk add -q jq libarchive-tools python3 gcc musl-dev && python3 /in/bench.py'
# Prod (deployed Worker with NATIVE_EXEC=1, WASM_EXEC=1, the kwnative kernel and kwlibc tools staged at /data/wasm):
cd experiments/kwnative-prod/data/prod && UK_URL=https://<your-worker> ./warm2.sh && ./jq20.sh fix-bis-jq20-N
```
