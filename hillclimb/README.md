# Hillclimb: CI-shaped limits of unkernel-worker

Local miniflare only. All numbers in this document were measured on this box under `cf dev` on **127.0.0.1:8792** (America/New_York). They are **not** production Cloudflare numbers.

The brief asked for port 8790. That port was already bound by `sand-host` (uid 999) on this machine, so this worktree uses **8792** (inspector 9240). Ports 8787, 8788, 8789, 16379 and 16380 were left alone.

Branch `hillclimb`, off `unkernel-worker` `@ bd6faac`. Persist and wrangler registry are private to this worktree.

## Hillclimb #4: Linux programs as wasm, on the kernel's own ABI (2 Dec 2026)

Local miniflare only, same box and session as #2 and #3 below (night of 2 Dec 2026 UTC). **Not** production, and **not the pinned kernel**: unkernel `dbdaf76` (the pin's tree plus two patches: wasm-native processes, and a native task whose user memory is the host's), built here and bundled with the pin's initramfs as in #3. On the pinned kernel all of it is inert.

#3 still ran WASI programs: a shim and a compat library stood between the program and the syscalls it could have made itself. This pass removes them. `tools/kwlibc` is musl with one more architecture, `wasm64`, which is aarch64's kernel ABI on a wasm machine: a program compiled with its `kwcc` is a wasm module with **one import, `kw.syscall`**. The kernel patch makes the module's memory the task's user memory (uaccess copies from and to it through the host), so each syscall enters the arm64 table with the program's own pointers. There is no table of syscalls in the Worker and nothing per syscall to translate; `src/native-wasi.ts` only starts the module and, for `posix_spawn`, forks the task.

### What that buys

- **Nothing was ported.** jq 1.8.1, GNU sed 4.9, gawk 5.3.2, bsdtar 3.8.1 (with zlib), GNU make 4.4.1 and tcc 0.9.27 build with `./configure --host=aarch64-linux-musl CC=kwcc` and no source change (`tools/kwlibc/build-tools.sh`; tcc keeps the one patch any aarch64 musl build of it needs). Under WASI five of them took a compat library, linker wrapping of thirteen libc calls and six new proxy operations (#2).
- **Real semantics, because they are the kernel's.** `stat` modes and owners, `chmod`, `umask`, times, symlinks, pipes, `dup2`, cwd, exit codes: bsdtar's create + extract round trip of a tree with a 0750 directory, a 0755 file and a symlink matches the source on mode, mtime, size and owner, with no code of ours involved.
- **Processes.** `posix_spawn`, `posix_spawnp` (file actions, a pipe for the child's errno), `system` and `popen` work from a wasm process: the parent's host side forks the kernel task, and the child (no wasm instance) applies the actions and execs. So GNU make runs a build: the row below is `make` spawning 13 `tcc -c` and a link, 15 wasm processes, each a real task. `fork` itself returns ENOSYS.

### Result

5 repeats, p50, same commands and identity checks as #2 (byte-identical to the interpreted arm and to native on every row that prints). JSON: [`out/linux-suite.json`](out/linux-suite.json).

| workload | interpreted | WASI via proxy (#2) | WASI, native task (#3) | **Linux ABI, native task** | native | Linux ABI / native |
|---|---|---|---|---|---|---|
| `hello.c` compile + link + run (tcc) | 1.35 s | 41 ms | 32 ms | **34 ms** | 38 ms (tcc 7 ms) | **0.9x** |
| 12-file C, one tcc + run | 12.1 s | 64 ms | 46 ms | **43 ms** | 204 ms (tcc 8 ms) | **0.2x** |
| 12-file C, GNU make: 13 compiles + link + run | 12.4 s | - | - | **116 ms** | 236 ms (make + tcc 44 ms) | **0.5x** |
| 4 MiB tree: tar+gzip, untar | 5.62 s | 706 ms | 380 ms | **340 ms** | 219 ms | **1.5x** |
| same, page cache warm | 5.57 s | - | 306 ms | **291 ms** | 221 ms | **1.3x** |
| gawk + sed + gawk on a 2 MB log | 10.6 s | 253 ms | 205 ms | **358 ms** | 99 ms | **3.6x** |
| jq identity 1 KB > /dev/null | 103 ms | 26 ms | 20 ms | **17 ms** | 8 ms | **2.2x** |
| jq identity 100 KB > /dev/null | 554 ms | 32 ms | 31 ms | **25 ms** | 18 ms | **1.4x** |
| jq filter 100 KB | 451 ms | 31 ms | 30 ms | **24 ms** | 10 ms | **2.3x** |
| jq identity 1 MB > /dev/null | 4.68 s | 114 ms | 112 ms | **92 ms** | 67 ms | **1.4x** |
| jq filter 1 MB | 3.78 s | 97 ms | 107 ms | **119 ms** | 55 ms | **2.2x** |

- The compile rows are still a tool swap against gcc (interpreted and native gcc; tcc as wasm). Against the same tools natively: one tcc 43 ms against 8 ms, make + tcc 116 ms against 44 ms. That gap is process starts: about 1.5 ms per wasm exec against well under 1 ms natively, and the interpreted shell around them.
- Same tools on both sides: jq 1 MB to a file **1.4x**, tar+gzip and untar **1.3x** warm (1.5x cold: every `/run` boots with an empty page cache), jq filter 1.6-2.2x (89-119 ms over three runs), gawk + sed + gawk 2.4-3.6x (234-358 ms over five runs of the same build, the widest spread in the suite; its stages hand 32 KiB at a time to each other and to an interpreted `wc`, so it is the row most exposed to scheduling between a wasm task and an interpreted one). Not better than #3's 205 ms on that row.
- An exec of a trivial Linux-ABI program costs **1.5 ms** (40 in a loop: 61-67 ms; the empty loop 8-9 ms; a static aarch64 no-op 0.5 ms).

### Verify

`hillclimb/scripts/verify-native.mjs` checks each claim by an observation that could not come out that way if the claim were false, and prints PASS or FAIL: every module's only import is `kw.syscall`; a program sees the kernel's argv, cwd, pid, uid, file modes and returns its exit code; the proxy path's counters (vsock frames, Loader loads) do not move; **one `getppid` costs 0.98 us** (200,000 calls in 186-208 ms, three runs; through the proxy a round trip was 190-255 us; #3's "about 5 us" was an estimate from WASI requests of several syscalls each, with two clock reads per syscall then); tar's metadata round trip; spawn, popen, system; the same output as the interpreted tools at 20x (jq), 44x (gawk+sed) and 104x (make) their speed. With `--pin` it checks the pinned kernel instead: a Linux-ABI program is refused with exit 126 and nothing else changes. A run of both: [`out/verify-native.txt`](out/verify-native.txt). `scripts/bundle-native-kernel.mjs` makes the kernel bundle from a kernel built in unkernel and the pin's own initramfs (byte-identical to the one these numbers were taken on).

### Found by profiling on the way (all in kwlibc's `kwsys.c` or the launcher)

| symptom | cause | after |
|---|---|---|
| jq 1 MB 174 ms, 18% of the isolate in the garbage collector | the heap grew the memory 64 KiB at a time: each `memory.grow` of a 64-bit memory makes a new buffer | grow by an eighth (1 MiB at least): GC 306 -> 36 ms over five runs, jq 108-131 ms |
| a third of jq in musl's oldmalloc (`trim`, `__libc_malloc_impl`) | allocator | mallocng: ~102 ms |
| 0.75 ms of `memset` per tcc start | the `mmap` emulation cleared memory that `memory.grow` had just handed out zeroed | only ranges that `munmap` returned are cleared: jq 85 ms per run in a loop |
| gawk + sed 287 ms | musl's 1 KiB stdio buffer: a syscall per KiB through two pipes | `BUFSIZ` 32768: 234-241 ms |
| 2.6 ms per exec, 26% GC | the launcher allocated three 1 MiB buffers per exec | 1.5 ms |
| an exec from a wasm process died with SIGSEGV | the kernel wrote the new image's stack through the old task's host memory | the instance is dropped at `flush_thread()` (kernel patch) |

### What it is not yet

- **No fork, no threads, no signal handlers that run** (a handled signal takes its default action), no `dlopen`, C only. A shell needs fork: `sh` stays interpreted, and is now a visible part of every row.
- **No preemption**: a wasm process runs until its next syscall and holds the kernel and the isolate meanwhile.
- **A curated set**: sixteen module slots bundled with the Worker (`src/native-tools.ts`). A program that is not bundled cannot run this way (workerd compiles no wasm at run time) and, being a Linux-ABI module, cannot fall back to the WASI path either: it exits 126.
- **Memory**: a program's memory is outside guest RAM and inside the isolate's limit, unaccounted; it is 64-bit, which costs up to 13% in loops (#2) and makes `memory.grow` allocate.
- **Not a snapshot's**: only `/run` kernels pass `native`.
- **Production**: not run. The pin is unchanged.

### Repro

```
# unkernel at dbdaf76, built as in #3 -> src/unkernel.wasm
COMPILER_RT_BUILTINS=.../compiler-rt/lib/builtins tools/kwlibc/build.sh /tmp/kwlibc
tools/kwlibc/build-tools.sh /tmp/kwlibc /tmp/kwtools
node tools/wasmexec/tools/native-bundle.mjs /tmp/kwtools/bin/{gawk,jq,sed,tar,tcc,make}
# the same files to /data/wasm/lbin in the guest (PUT /run/<vm>/file), tcc's lib/ as in setup-wasm.sh; NATIVE_EXEC=1
WASM_BIN=/data/wasm/lbin OUT_NAME=linux-suite.json REPEATS=5 node hillclimb/scripts/bench-wasm.mjs
```

## Hillclimb #3: wasm programs as kernel tasks, in the kernel's isolate (2 Dec 2026)

Local miniflare only, same box and session as #2 below (evening of 2 Dec 2026 UTC). **Not** production. This needs a kernel that is **not the pin**: unkernel `1a77d57` (the pin's tree plus the patch "wasm: run wasm-native processes"), built here with `KWEMU_JIT=0 KW_SMP=0 kernel/build.sh kernel` and bundled with the pin's own initramfs, command line and data disk template (the `base` step could not download erofs-utils through this box's proxy). On the pinned kernel everything below is inert and #2's path runs; that was checked after the change.

#2 ended with a round trip at about 0.2 ms, a third of it crossing isolates, and an exec that ships its module. This pass removes all three for programs the Worker is bundled with: an exec of `kwrun` (known by its build-id) never interprets kwrun. `src/native-wasi.ts` runs in its place, as that task, in the kernel's isolate: it reads argv from /proc/self, finds the bundled module by the sha256 of the guest's file, and runs it under the same WASI shim (`src/wasi-shim.ts`, now one function used in both places). The shim's requests are answered by Linux syscalls of the task itself. A module the Worker does not hold falls back: the launcher execs `kwrun-proxy`, which takes #2's path.

### Result

| workload | interpreted | wasm via proxy (#2) | **wasm, native task** | native | native task / native | compute / in requests |
|---|---|---|---|---|---|---|
| `hello.c` compile + link + run (tcc) | 1.42 s | 41 ms | **32 ms** | 37 ms (tcc 8 ms) | **0.9x** | 5 / 6 ms |
| 12-file C compile + link + run (tcc) | 11.9 s | 64 ms | **46 ms** | 213 ms (tcc 9 ms) | **0.2x** | 7 / 12 ms |
| 4 MiB tree: tar+gzip, untar, sha256 of every file | 5.75 s | 954 ms | **595 ms** | 213 ms | **2.8x** | 211 / 92 ms |
| same, without the sha256 pass | 5.57 s | 706 ms | **380 ms** | 218 ms | **1.7x** | 235 / 102 ms |
| same, page cache warm | 5.51 s | - | **306 ms** | 218 ms | **1.4x** | 222 / 39 ms |
| gawk + sed + gawk on a 2 MB log | 10.4 s | 253 ms | **205 ms** | 98 ms | **2.1x** | 137 / 127 ms |
| jq identity 1 KB > /dev/null | 80 ms | 26 ms | **20 ms** | 6 ms | **3.2x** | 5 / 1 ms |
| jq filter 1 KB | 84 ms | 24 ms | **19 ms** | 6 ms | **3.2x** | 5 / 1 ms |
| jq identity 100 KB > /dev/null | 597 ms | 32 ms | **31 ms** | 14 ms | **2.3x** | 12 / 3 ms |
| jq filter 100 KB | 493 ms | 31 ms | **30 ms** | 10 ms | **3x** | 11 / 2 ms |
| jq identity 1 MB \| sha256sum | 4.83 s | 209 ms | **202 ms** | 80 ms | **2.5x** | 71 / 104 ms |
| jq identity 1 MB > /dev/null | 4.71 s | 114 ms | **112 ms** | 67 ms | **1.7x** | 80 / 15 ms |
| jq filter 1 MB | 4.11 s | 97 ms | **107 ms** | 66 ms | **1.6x** | 82 / 7 ms |

- **A request costs 12-25 us instead of 190-210** (tar extract: 1,136 requests, 14-18 ms in all; a request is two to five syscalls, so about 5 us per syscall). Not the under-1 us the layer probe suggested: each syscall is two promise hand-offs, two stack switches and two `performance.now()` for the counters. Unoptimized.
- **An exec costs about 2 ms** (40 x `jq --version` 78-82 ms, 40 x `tcc -v` 67-75 ms, against 11 ms for the empty loop), where #2 measured 6.2 and 4.3 ms: nothing is shipped. A static aarch64 no-op is 0.4 ms on this kernel. A module that is not bundled costs 4.3 ms (launcher, exec of the proxy, #2's path).
- **tar is 1.7x cold and 1.4x warm.** Every `/run` boots with an empty page cache, so the first read of the tree is real disk I/O (first `tar czf` in a boot: 82 ms in requests, second: 23 ms). Warm, in one boot: `tar czf` 200 ms + `tar xzf` 41 ms = 241 ms against 218 ms native. The rest of the warm row (306 ms) is the interpreted `rm -rf`, `mkdir` and shell around the two tars.
- **The jq rows did not move** (they made 17-29 requests to begin with): 1.6-1.7x at 1 MB, 80 ms of compute against 67 ms for the whole native command, plus the exec and the harness's 5 ms per command. Their compute reads 7-17 ms higher here than in the Loader isolate in #2 (80-82 against 65-73 ms); two runs, not chased.
- Rows with a pipe into an interpreted stage (`| sha256sum`, gawk's `wc`) wait on that stage; their "in requests" time is mostly that wait.
- Output is byte-identical to the interpreted arm and to native on every row, as in #2. JSON: [`out/native-suite.json`](out/native-suite.json), [`out/native-suite-warm.json`](out/native-suite-warm.json).

### What it is not yet

- **A curated set.** Five modules, statically imported by `src/native-tools.ts`. The general form is the kernel in an isolate that is loaded with its image's modules; not built.
- **No preemption.** A native task runs until its next syscall: gzip's 200 ms holds the kernel and the Worker's isolate that long. It needs a poll at loop headers.
- **No fork, threads or vfork** from a native task (the kernel patch refuses or restarts), **not part of a snapshot**, so only `/run` passes `native`; jobs and web kernels do not.
- **Still WASI.** The shim and kwcompat stand between the program and the syscalls it could now make directly. A Linux-ABI libc would make the module's import the syscall itself.
- **Memory.** A program's memory is outside guest RAM and inside the isolate's limit; not accounted (`NativeOptions.reserve` exists, unused).
- **Production**: not run. The pin is unchanged, so nothing deployed can take this path.

### Repro

```
# unkernel at 1a77d57: clang 22, zig 0.16, node 24 (./setup.sh --check), then
KWEMU_JIT=0 KW_SMP=0 kernel/build.sh kernel && kernel/build.sh datadisk && kernel/build.sh base   # bundle -> src/unkernel.wasm
tools/wasmexec/tools/build.sh /tmp/wasm-out && node tools/wasmexec/tools/native-bundle.mjs /tmp/wasm-out
# .dev.vars: WASM_EXEC=1 and NATIVE_EXEC=1; restart cf dev; hillclimb/scripts/setup-wasm.sh /tmp/wasm-out hc1
OUT_NAME=native-suite.json REPEATS=5 node hillclimb/scripts/bench-wasm.mjs
```

## Hillclimb #2: the tools as host-compiled wasm (2 Dec 2026)

Local miniflare only, on a different box from the passes below (4 vCPU cloud container, Linux 6.18, Node 24.22.3, `cf dev` on **127.0.0.1:8792**, afternoon of 2 Dec 2026 UTC). **Not** production. Kernel pin unchanged (`worker-kernel-0ae94b94`, JIT=0); nothing in the kernel or the interpreter changed. The interpreted baseline was measured again here, in the same session, so every ratio is same-box.

The passes below ended at "the interpreter is near its ceiling, and workerd cannot compile wasm at run time". Both still hold. This pass goes around them: `wasmexec` (#17, `WASM_EXEC=1` + a Worker Loader binding) already runs a WASI program as V8-compiled code with the guest process `kwrun` as its syscall proxy. It had not been pointed at this suite. Here the suite's tools are built for it, installed under their plain names (binfmt_misc + `PATH`), and the shim's round trips are cut where traces showed them.

### Result

5 repeats each, p50 of the command's time in the guest (`results[].ms`); native is 5 repeats of `bash -c` on the box (so it includes a bash start, about 2 ms). The first wasm run after a Worker start (isolate load + compile) is left out of the p50; it was at most 81 ms above it for these modules (`wasm.first` in the JSON). Output of the wasm arm is byte-identical to the interpreted arm and to native on every row that prints something. JSON: [`out/wasm-suite.json`](out/wasm-suite.json).

| workload | interpreted | wasm | native | interp / native | wasm / native | speedup | wasm compute / waiting on guest | round trips |
|---|---|---|---|---|---|---|---|---|
| `hello.c` compile + link + run | 1.39 s | **41 ms** | 44 ms (tcc 9 ms) | 31.2x | **0.9x** | 33.8x | 2 / 16 ms | 27 |
| 12-file C compile + link + run | 12.4 s | **64 ms** | 235 ms (tcc 10 ms) | 52.8x | **0.3x** | 194.3x | 2 / 34 ms | 65 |
| 4 MiB tree: tar+gzip, untar, sha256 of every file | 5.87 s | **954 ms** | 206 ms | 28.5x | **4.6x** | 6.2x | 221 / 418 ms | 1487 |
| same, without the sha256 pass | 5.67 s | **706 ms** | 198 ms | 28.6x | **3.6x** | 8x | 214 / 447 ms | 1487 |
| gawk + sed + gawk on a 2 MB log | 10.6 s | **253 ms** | 109 ms | 97.7x | **2.3x** | 42.1x | 133 / 185 ms | 114 |
| jq identity 1 KB \| sha256sum | 92 ms | **39 ms** | 6 ms | 14.9x | **6.3x** | 2.4x | 3 / 9 ms | 17 |
| jq identity 1 KB > /dev/null | 82 ms | **26 ms** | 6 ms | 13.1x | **4.2x** | 3.2x | 4 / 5 ms | 17 |
| jq filter 1 KB | 82 ms | **24 ms** | 6 ms | 14.2x | **4.1x** | 3.4x | 3 / 6 ms | 17 |
| jq identity 100 KB \| sha256sum | 542 ms | **56 ms** | 13 ms | 41.1x | **4.2x** | 9.7x | 10 / 23 ms | 17 |
| jq identity 100 KB > /dev/null | 518 ms | **32 ms** | 12 ms | 43.3x | **2.7x** | 16.2x | 11 / 6 ms | 17 |
| jq filter 100 KB | 495 ms | **31 ms** | 12 ms | 40.2x | **2.5x** | 16x | 8 / 6 ms | 17 |
| jq identity 1 MB \| sha256sum | 4.90 s | **209 ms** | 100 ms | 48.9x | **2.1x** | 23.4x | 69 / 115 ms | 29 |
| jq identity 1 MB > /dev/null | 4.44 s | **114 ms** | 70 ms | 63.2x | **1.6x** | 38.9x | 73 / 21 ms | 29 |
| jq filter 1 MB | 3.72 s | **97 ms** | 54 ms | 68.9x | **1.8x** | 38.3x | 66 / 14 ms | 22 |

- **Compile rows are a tool swap**: interpreted and native are gcc -O0 (15.2 in the guest, 13.3 on the box); the wasm arm is tcc 0.9.27 (aarch64 musl target), which is also about 20x faster than gcc natively. Against native tcc the wasm arm is 4.6x and 6.4x, all of it exec and round-trip overhead (compute is 2 ms). gcc itself is not ported (below).
- Every other row is the same tool: gawk 5.3.2 and GNU sed 4.9 on all three arms; jq 1.8.1 as wasm against 1.8.2 interpreted and 1.7 native; bsdtar 3.8.1 as wasm against busybox tar interpreted and GNU tar native.
- The `| sha256sum` and the `find | xargs sha256sum` stages are interpreted busybox in both guest arms. They are in the commands to prove identity and are most of what is left on those rows (jq 1 MB: 209 ms with the pipe, 114 ms without).

### Where the time goes now (traces and profiles)

Per-run counters from the shim (`results[].wasmExec.runs`: compute, time waiting on the guest, round trips) and V8 CPU profiles of the Worker's isolate (`scripts/hostprof.mjs`; [`out/wasm-hostprof-tar.txt`](out/wasm-hostprof-tar.txt), [`out/wasm-hostprof-exec.txt`](out/wasm-hostprof-exec.txt)):

1. **Compute is at parity.** jq 1 MB: 66-73 ms of wasm compute against 54-70 ms for the whole native command. tar+gzip of 4 MiB: 214-221 ms compute against 198-206 ms native. V8's wasm is 1.0-1.4x native on this suite.
2. **A round trip to the guest costs about 0.25 ms** (tar: 418-447 ms over 1,487 trips), against microseconds for a native syscall. That is the whole remaining gap on tar (3.6x) and most of it on gawk+sed (2.3x; its 114 trips carry 2 MB each way through two guest pipes). The profile of the tar run says where a trip goes: `kw_run` (kwrun and the kernel's syscall, interpreted) is **19.8%** of the Worker isolate's samples; the rest is host plumbing: timers 4.4% (`setTimeout`/`clearTimeout`), stream `read`/`write` 3.4%, vsock packet encoding 1.3%, `(program)` 10.7% and `(idle)` 13.8% (the RPC to the Loader isolate and the program's own compute, which this profile cannot see). So the cost is mostly crossing isolates and the vsock stream, not guest instructions.
3. **A wasm exec costs about 2.9 ms plus 3.3 ms per MB of module**, because kwrun sends the module on every exec. 40 execs in one shell: a 33 KB module 115 ms (2.9 ms each), tcc (366 KB) 174 ms (4.3 ms), jq (1.06 MB) 250 ms (6.2 ms). The guest's own fork + exec + exit is not the cost: 40 x a static aarch64 no-op is 18 ms against 12 ms for the empty loop, and `kwrun` with no arguments 23 ms (about 0.3 ms each; fork, vfork and posix_spawn the same). An earlier version of this section called 7-9 ms "the exec floor" from 30 x `/bin/true` at 9.1 ms each: `/bin/true` on this VM is coreutils (installed by setup-guest), whose dynamic start is slow on the interpreter; `/bin/busybox true` is 2.0 ms. That profile is still [`out/wasm-hostprof-exec.txt`](out/wasm-hostprof-exec.txt).

#### One round trip, layer by layer

`tools/wasmexec/rt/rt.c` calls `kwhost.ping` 3,000 times per layer (300,000 for the first), two runs:

| layer (each includes the ones above) | per call |
|---|---|
| wasm -> JS import, synchronous | 0.027 us |
| + JSPI suspend and resume, same isolate | 0.33 us (the clock's 1 ms step over 3,000 calls: an upper bound) |
| + RPC to the Worker's isolate and back | 60-78 us |
| + vsock, kwrun, one `fstat` in the guest | 193-207 us |

So about a third of a round trip is crossing isolates, and two thirds is the vsock stream and the proxy process. Taking the proxy out (a kernel-native task) leaves 60-78 us per syscall while the program is in another isolate. In the kernel's isolate a syscall is a wasm call: the interpreted `write` micro below costs 0.56 us per syscall including the interpreter's entry.

The same probe asks the Loader isolate to compile a module at run time: **"Wasm code generation disallowed by embedder"**, as in the Worker's own isolate. A module can only run where it was part of the isolate's load.

#### wasm32 against wasm64

The kernel's user ABI is LP64 (arm64 uapi), so a Linux-ABI libc on wasm wants memory64. Five freestanding loops (`workloads/m64/`, clang 21 -O2, Node 24.22.3, V8 13.6; workerd's V8 not measured), best of 4, two runs: wasm64 / wasm32 = 0.93-1.01 (int), 1.07-1.13 (16 MiB array walk), 1.10-1.12 (pointer chase, 16-byte nodes against 8), 0.92-0.98 (byte loop), 0.99-1.02 (byte hash). At most 13% here.

### What changed in the shim (src/wasmexec.ts, tools/wasmexec/kwrun.c)

Measured on jq identity 1 MB to a file, same session: **5.31 s interpreted -> 314-335 ms** with the shim as it was (1,024 round trips: wasi-libc's stdio reads 1 KiB at a time; 212 of the ~300 ms were waiting on the guest) **-> 101-128 ms** with 32 round trips.

| change | effect measured |
|---|---|
| Regular files opened read-only are read 256 KiB at a time at an offset the shim keeps; other fds 64 KiB at a time | jq 1 MB: 1,024 -> 32 trips, 314-335 -> 101-128 ms |
| Writes to any fd are buffered in order (was: stdout and stderr only) | part of the same step (not measured apart) |
| `close`, times, `chmod`, `umask` deferred into one `BATCH` frame before the next request that needs a reply; `fd_fdstat_get` answered from the open | tar create 509 -> 351 trips, extract 1,538 -> 1,136; suite tar row 884 -> 678-706 ms |
| Real `stat` (mode, uid, gid), `open`/`mkdir` modes, `chmod`, `umask`, `dup`, times, symlinks, hard links, cwd (kwcompat) | correctness, not speed: before it, `tar c` recorded mode 0 and uid 0 for every entry, and `tar x` lost exec bits and mtimes. Now a create + extract round trip of a tree with a 0750 directory, a 0755 file and a symlink matches the source on mode, mtime, size and owner |

Deferred requests change one thing a program can observe: a failed `close`, `chmod` or `utimens` is reported by the next `fd_write`, `fd_close` or `fd_sync`, not by the call itself. kwrun's wire format changed (stat payload, the mode in `OPENAT`/`MKDIRAT`, new ops), so the guest needs the kwrun of this commit.

### What "near-parity" needs from here, ranked

1. **Take the proxy process out of the round trip, and the program into the kernel's isolate.** The trip's cost is the vsock stream and the proxy (about 130 us) and the isolate crossing (60-78 us). A module-backed task whose syscalls enter the kernel directly (experiments/wasmproc; the design is experiments/phpwasm/DESIGN.md, `kw_native_syscall`) removes the first two. That is a kernel change in unkernel, not a Worker one; that experiment measured WordPress on php-fpm at 213 ms against 2,372 ms interpreted. With only the isolate crossing left, tar's 1,487 trips would still cost about 100 ms on a 200 ms job; in the kernel's isolate, about 1 ms. The tar row's compute is already 1.1x native.
2. **gcc proper.** `cc1`, `as` and `ld` as wasm (the driver can stay interpreted: it execs them through binfmt_misc). cc1 was 88.6% of the interpreted compile. It needs GMP/MPFR/MPC and a `--host=wasm32-wasi` GCC build, which nobody ships; clang + lld as one wasm binary is the other route. tcc shows the mechanism works end to end for a compiler (headers and libc read from the guest, an ELF written with the right mode, then executed by the interpreter).
3. **Modules by reference.** An exec ships the module (3.3 ms per MB); a cc1-sized module would cost about 100 ms per exec. The module has to be named, not sent (#66's direction), and for (1) to pay off it has to be loaded with the kernel's isolate.
4. **Fewer trips, same semantics**: bsdtar's secure extraction opens every path component of every entry (6 trips per file here); whole-file replies above 256 KiB; a stat cache for one directory walk. Each is worth tens of percent on tar-like rows, none changes the order of magnitude.
5. **Production**: all of this is local workerd, where the Loader isolate and the Durable Object share one thread. Whether a round trip is cheaper or dearer on the edge, and the 128 MB isolate limit for a cc1-sized module, are not measured.

### Repro

```
# toolchain: wasi-sdk 29, zig 0.16, host gcc
WASI_SDK=/path/to/wasi-sdk tools/wasmexec/tools/build.sh /tmp/wasm-out     # about 3 minutes on 4 cores
# dev server with WASM_EXEC=1 in .dev.vars and the dev-local config (it has the LOADER binding); hillclimb/tokens.env
node hillclimb/scripts/generate-workloads.mjs && node hillclimb/scripts/setup-guest.mjs   # gcc, jq, gawk, sed interpreted
hillclimb/scripts/setup-wasm.sh /tmp/wasm-out hc1
TCC_NATIVE=/path/to/native/tcc REPEATS=5 node hillclimb/scripts/bench-wasm.mjs           # native gawk and jq on PATH
TOP=22 node hillclimb/scripts/hostprof.mjs 'sudo sh /data/wasm/install.sh >/dev/null' 'export PATH=/data/wasm/bin:$PATH; ...'
```

On this box the guest's `apk` could not verify TLS through the egress proxy; the repositories were switched to `http://` for the install (apk still checks package signatures).

## Limits, ranked

What actually moved, and what to try next. Slowdowns are guest command time vs the same command on the box (not including `/run` boot).

| Rank | Limit | What we measured (local miniflare) | What moved | Next experiment |
|---|---|---|---|---|
| 1 | **CPU (interpreter, no JIT)** | Multi-file `gcc -O0`: **8.78 s** vs **153 ms** native (**57.4×**). Hello `gcc`: **1.13 s** vs **26 ms** (**43.6×**). `jq` identity 1 MB: **3.29 s** vs **53 ms** (**61.8×**). 100 KB jq: **76–81×**. Busybox/gawk + sed over a 2 MB log: **10.2–11.2 s** vs **23 ms** mawk on the box (**444–486×**). kprof of the compile: **88.6%** of user-instruction samples are inside `cc1`; POSIX I/O + syscall frames are **<0.5%** inclusive; host `syncMs` was **11 ms** of a **9.0 s** run. Time is guest user-space running on kwemu's software aarch64 interpreter. | Disk/RAM knobs did not move it (previous pass). This pass profiled the emulator itself: **`kw_run` is 89.7% of host samples** on a no-kprof compile. A fused `flag-ALU + B.cond` in the decoded-op tier was implemented, measured on the no-JIT wasm64 harness, and **reverted** (no reliable win; see below). The Worker `unkernel.wasm` was not rebuilt (no clang ≥21 / patched wasm-ld on this box). | Next no-JIT lever that still looks real: a **`KWEMU_JIT=0` kernel bundle** (the published wasm has the JIT compiled in even though workerd caps are 0, so `kw_run` is larger than the harness). Needs a kernel rebuild. After that, more op kinds only where host profiles show `execGeneric`/`decode.exec` (scalar FP does; cc1 does not). Production JIT is blocked on workerd (cannot compile wasm from bytes at runtime). |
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

Same fixtures under `hillclimb/workloads/` (regenerate with `generate-workloads.mjs`). Guest tools: Alpine 3.24.4, **gcc 15.2.0**, **jq 1.8.2**, **gawk** (apk; `/usr/bin/awk` is gawk once installed), GNU sed (apk `sed`; `/bin/sed` is otherwise busybox), busybox tar/gzip. Native box: **gcc 14.2.0**, **jq 1.7**, **mawk 1.3.4** and (when installed) **gawk**, GNU tar/sed. 3 repeats for the guest, 5 for native. Command time only (guest `results[].ms`).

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
- **Follow-up (30 Nov 2026, local miniflare, not production):** the 444–486× figure was not an interpreter or I/O anomaly. After `apk add gawk`, guest `awk` *is* gawk (`shell_awk_sed` and `shell_gawk_sed` are the same binary). Guest `sed` was still **busybox sed**, which ran **760.8M** guest insns vs **113.0M** for GNU sed 4.9 on the same 2.1 MiB log (6.73×). Native baseline was mawk at 23 ms; fair native gawk+GNU sed is 50.3 ms (5 repeats, same machine, quiet). Wall ≈ user CPU; `/data` vs `/tmp` identical; decode/slow-TLB shares are tiny. Same-tree A/B on pin `worker-kernel-a039a644`, 3 repeats, identity `2\n2`: suite command p50 **9748 ms** with busybox sed → **6569 ms** with GNU sed (**−32.6%**). vs fair native: 194× → 131×. `setup-guest.mjs` now `apk add sed`. `native-bench.mjs` records mawk and gawk pipelines separately. No kernel change; pin unchanged. Details: [`hillclimb/out/awk-sed-root-cause.md`](out/awk-sed-root-cause.md).
- `/run` boot on these warm-isolate runs was typically 60–200 ms, small next to the compile and awk jobs.

## kprof (compile)

```
KPROF_KEY=hc-compile node hillclimb/scripts/kprof-compile.mjs
```

`gcc -O0` on the 12-file program, period 100,000 user instructions (not wall time). **14,375 samples**, command **8,979 ms**. Flame data under `hillclimb/out/kprof/` (local, not committed). Summary: `hillclimb/out/kprof-compile.json`.

- Inclusive: `cc1` **88.6%**, `ld-musl-aarch64.so.1+0x18200` **32.8%**, gcc `toplev::main` **25.7%**.
- Leaf samples are messy (lots of `[anon …]` uns-symbolized cc1 text). Classed inclusive shares: cc1 88.6%, libc/alloc 32.8%, POSIX I/O **0.04%**, syscall-like **0.46%**.
- Host disk for that run: 11 ms `syncMs`, 34 blocks saved, 0 forced dirty flushes.


## Hillclimb #1: interpreter CPU

Follow-up to the ranked table above. Still local miniflare on **127.0.0.1:8792** (America/New_York, evening of 29 Nov 2026). The Worker bundle was not changed; guest stdout for hello/gcc/jq still matches the earlier suite (`hello-hillclimb`, multifile `-931534592`, jq filter 1 KB `22`).

### How the aarch64 guest is executed

Source lives in the `unkernel` submodule (`src/a64`, `src/emu`). The Worker loads a prebuilt `src/unkernel.wasm` (this worktree symlinks to `/workspace/unkernel-worker/src/unkernel.wasm`). There is no JS interpreter of the ISA.

Three tiers, from `unkernel/.agents/a64.md` and the code:

1. **Reference interpreter** (`decode.exec` / `runRef`): one raw instruction at a time. Oracle, and the fallback for anything the next tier does not specialize.
2. **Decoded-op tier** (default `kw_run` → `tier.run` → `opexec.runOps`): a block of up to 64 instructions in one page is decoded once into 16-byte ops and cached. `runOps` is a single `switch` / wasm `br_table` over the op kind. Self-loops that land back on the block start stay inside `runOps` (no block-cache lookup per iteration). This is already a decoded-instruction cache plus a superblock (the decoder follows in-page direct branches and keeps going past not-taken-style side exits).
3. **WASM JIT** of hot decoded blocks: compiled into the bundle when `options.jit && arch == wasm64`. In the Worker, `kw_host_jit_caps()` returns **0** (`jit: false`), so every block's compile threshold is set to `never`. `jit.C.ready()` is then a single load and returns `.interp`. **No guest code is compiled at runtime.**

ISA-neutral MMU / TLBs / block cache are in `src/emu/kwemu.zig`: data TLB direct-mapped 1024 entries; exec TLB 2-way 256 sets. Fast-path loads/stores are inlined into `kw_run`; the slow path is `Cpu.translate` / `loadSlow` / `storeSlow`. SIMD and scalar FP **data processing** are not decoded-op kinds: `ops.zig` sends that whole class to `generic`, which re-enters `decode.exec` and `fparith` / `simd_*` on every instruction. Scalar FP/SIMD *loads and stores* already have op kinds (`ldr_v`, `ldr_q_*`, …).

`kwemu-stats` and per-op histogram bookkeeping are comptime-off in the published bundle. Direct-threaded dispatch and tail-call dispatch were already measured in unkernel and rejected (larger loop, slower). Exec-TLB 1024 vs 256 was noise.

### workerd, AOT, and threaded code

workerd **cannot compile wasm from bytes at runtime**, so a runtime JIT to WASM (unkernel's tier 3) cannot be turned on in the Worker, even if we passed `jit: true`. Shared persisted translations have the same problem: the isolate still has to compile the module.

**Precompiled/AOT of guest translations as wasm modules is not feasible here.** The guest program is not known at Worker-bundle build time (`cc1`, `jq`, user CI). There is no API to load a prebuilt wasm module from bytes or from the KV/R2 snapshot at runtime either.

**Threaded-code / superblocks as interpreter data are feasible** and already exist (the decoded-op cache and in-page superblocks). Further fusion of common pairs is the same class of change: no new wasm is generated at runtime. A `KWEMU_JIT=0` rebuild of `unkernel.wasm` is also feasible at *bundle* build time (Zig `setup.sh`); it would compile the JIT hooks out of `kw_run` (`jc.enabled` is comptime). That is the main remaining no-JIT bundle experiment. It is blocked on this box by the kernel toolchain (clang ≥21 with wasm64, plus the patched wasm-ld), not by workerd.

### Instruction-mix micros vs native

Same C (`hillclimb/workloads/micro/micro.c`), `gcc -O2 -fno-tree-vectorize -fno-unroll-loops`. Guest times are `clock_gettime` inside the binary (not `/run` boot). 2 repeats, checksums identical to native.

| bench | guest p50 | native p50 | slowdown | notes |
|---|---|---|---|---|
| `int` (80M LCG + add/xor) | 1415 ms | 84.6 ms | **16.7×** | tight integer loop |
| `memcpy` (64× 4 MiB libc) | 173 ms | 19.8 ms | **8.7×** | already uses `ldp`/`stp` ops |
| `copy_words` | 101 ms | 11.5 ms | **8.8×** | gcc turned the word loop into `memcpy` |
| `chase` (8M pointer steps) | 296 ms | 136 ms | **2.2×** | memory-latency bound on both sides |
| `fp` (40M scalar FMADD/FMUL) | 3245 ms | 95.8 ms | **33.9×** | all generic / reference FP |
| `syscall` (200k `write` of 0 bytes) | 112 ms | 15.2 ms | **7.3×** | cheaper than CI-shaped gcc/jq |

The earlier CI suite (gcc 44–57×, jq 62×, tar 34×) is a harder mix than a tight integer loop, and includes process startup / page faults / more block lookups. Pointer-chase is not the bottleneck. Scalar FP is the worst micro, but it is not what `cc1` spends time on (below).

JSON: `hillclimb/out/micro-guest.json`, `micro-native.json`.

### Host-side profiles (the emulator itself)

Guest kprof only names *guest* PCs (`bench_int`, `cc1`, …). To see the emulator, this pass used the workerd inspector on **127.0.0.1:9240** (`Profiler.start` / `stop`, 100 µs sampling, `Origin` header required) and mapped `wasm-function[N]` through the wasm name section (`hillclimb/scripts/profile-workload.mjs`). There are **no OpenTelemetry spans** on the `/run` path; `kwtel` is guest-PC telemetry only.

kprof of the micros (period 10,000 user insns): ≥89% of samples are in the intended guest function (`bench_int` 98.4%, `bench_fp` 95.4%, libc `memcpy` 90.4%, `bench_chase` 89.7%, `bench_syscall` → `write` 76%). The compile macro is still **cc1 88.1%** inclusive (144,812 samples), same story as the earlier 88.6%.

Host V8 profiles, same `/run`s (plus a no-kprof compile so `#sample` / `folded` are not in the picture):

**Top 3 hot spots, 12-file `gcc -O0` (no kprof, cmd 8550 ms, `hostprof-gcc_cc1_nokprof.json`):**

1. **`kw_run` — 89.67% self, 90.90% inclusive.** The decoded-op dispatch loop and inlined integer/load/store handlers. This *is* the hillclimb target. `opexec.runOps` is inlined into this export, so it does not appear as its own symbol.
2. **V8 / worker JS — about 5–6%.** `(idle)` 2.26%, `(program)` 1.34%, `(garbage collector)` 0.38%, plus `next` / `toArray` / `file:///bundle/dev-entry.js`. Not guest ISA work.
3. **Everything else in the emulator is small on this compile.** `execGeneric` **0.54%**, `.La64.decode.exec` **0.44%**, `Cpu.translate` **0.19%**, load/store slow path **0.23%**, `do_pte_missing` **0.17%**, scalar-FP helpers **0.01%**. Software TLB and generic fallbacks are not why cc1 is 50× slow.

Contrast, **`fp` micro** (the special case): self `decode.exec` **33.9%**, `kw_run` 16.0%, `fparith.mulAdd` 15.4%, `opexec.execGeneric` 8.6%, `fpu.fma` 8.1%, `fparith.mul` 7.2%. Inclusive: `execGeneric` **74.3%**, `decode.exec` **65.7%**. That is why the fp micro is 34× when the integer loop is 17×. It does not move the compile.

Other micros look like the compile, not like fp: `int` `kw_run` **84.3%** self (kprof `bench_int` 98.4%); `memcpy` 62.9%; `chase` 78.6%. Syscall is mixed (`kw_run` 33.8%, plus kernel `now` / JS), as expected.

### Optimizations tried

| Hypothesis | Profile evidence | Change | Before / after | Kept? |
|---|---|---|---|---|
| Decoded-instruction cache / software TLB / direct-threaded dispatch | Already documented in `unkernel/.agents/a64/performance.md` | None this pass (already default, or already rejected as slower) | — | n/a (prior) |
| cc1 is slow because of generic/FP or TLB misses | No-kprof compile: `kw_run` 89.7%; `execGeneric` 0.54%; `translate` 0.19% | None — would have been the wrong first patch | — | not started |
| Lift scalar FP out of `generic` | fp micro: `execGeneric` 74% inclusive; compile: 0.01% FP | Not first: would help `fp`, not cc1 | — | deferred |
| Fuse adjacent flag-setting ALU + `B.cond` (cuts one `br_table` dispatch per pair) | `kw_run` 89.7% of compile; static scan of guest `cc1` (37 MB): **3.35%** of words are this pair, **72.8%** of flag ALUs are immediately followed by `B.cond`. musl 2.64%, busybox 3.82%. | `adds_i` / `addsubs_r` + `bcond`/`bcond_x` peephole in `tier.Blocks.decode`, one handler in `opexec.runOps` (`Next.cont2`). Patch: `hillclimb/patches/fuse-adds-bcond.patch`. | wasm64 harness (no JIT), official guests, checksums unchanged. 5-rep medians then 7-rep medians vs a clean 7-rep baseline on the same box: sieve/mem within noise or slightly up; **fib 345.9 vs 363.5 MIPS (−4.8%)**, **sha 341.6 vs 370.0 (−7.7%)**, interp −3.6%. `a64-test.mjs`: **68/68 ok**, including lockstep vs the reference interpreter. | **Reverted.** Likely a larger `doOp` / `br_table` (same class of miss as the already-rejected direct-threaded dispatch). |

Harness baseline on this box (no-JIT wasm64, first 5-rep median, before the patch): sieve+fib **334.5** MIPS, mem 340.2, fib 374.9, fp 138.6, sha 365.3, interp 337.4. These are local and faster than the 2026-11-17 published table on an i7-10700K (sieve 274, fp 96.6). Run-to-run noise is a few percent; the fib/sha drop after fusion showed up in more than one measurement.

### KWEMU_JIT=0 Worker bundle (30 Nov 2026)

Local miniflare on **127.0.0.1:8793** (inspector 9241), America/New_York, afternoon of 30 Nov 2026. **Not** production Cloudflare. Ports 8787–8792, 16379 and 16380 were left alone.

Same-tree A/B from unkernel `e160849`: `KW_SMP=0 kernel/build.sh kernel` then `datadisk` then `base`, once with `KWEMU_JIT=1` and once with `KWEMU_JIT=0`. Toolchain on this box: Zig 0.16.0 at `/workspace/toolchains/zig-x86_64-linux-0.16.0`; Debian clang 22.1.8 via `/workspace/toolchains/llvm22-bin`; patched `wasm-ld` (LLD 22.1.8, `llvmorg-22.1.8` `ca7933e47` + `kernel/patches/llvm`) at `unkernel/vendor/toolchain/bin/wasm-ld`; Binaryen `wasm-opt` version_133.

The published pin `worker-kernel-b32c4f42` (10,974,795 B) is a JIT=1 bundle of the same kernel sources (uts stamp `#c5852efa5d48` matches our JIT=1 build) from Ubuntu rather than Debian (13-byte size difference). It is not a fair JIT on/off control; the same-tree pair is.

| | JIT=1 (same tree) | JIT=0 (same tree) | delta |
|---|---:|---:|---:|
| wasm size | 10,974,808 B | 10,588,414 B | **−386,394 B (−3.52%)** |
| sha256 | `24f63e5f…af0a5aac` | `a039a644…49c1ed54` | |
| wasm imports | 85 (includes `kw_host_jit_{caps,free,compile}`) | 82 (those three gone) | −3 |
| uts stamp | `#c5852efa5d48` | `#21670fe1125a` | |
| first `/run` bootMs after workerd restart | 147, 81, 77 | 142, 80, 72 | wash |
| workerd RSS (local), before → after suite+micros | 101,964 → 106,020 KiB | 101,272 → 106,056 KiB | wash |
| isolate `wasmMiB` | 96 (guest RAM) | 96 | — |

CI suite p50 command time, 3 repeats, identities unchanged (`hello-hillclimb`, multifile `-931534592`, jq filter 1 KB `22`). Second sample (`-b`) is after a workerd restart. JIT=0 `targz` first suite failed on a transient `alpine.erofs` fetch (not a kernel bug) and was retried.

| bench | JIT=1 a | JIT=1 b | JIT=0 | notes |
|---|---:|---:|---:|---|
| hello gcc | 1225 ms | 1264 ms | 1138 ms | |
| multifile gcc | 8921 ms | 9320 ms | 9000 ms | |
| tar+gzip | 4214 ms | 4503 ms | 4720 ms (retry) | |
| awk+sed | 10413 ms | — | 10909 ms | |
| gawk+sed | 10909 ms | — | 10720 ms | |
| jq ident 1 KB | 287 ms | — | 275 ms | |
| jq filter 1 KB | 283 ms | — | 282 ms | |
| jq ident 100 KB | 621 ms | — | 591 ms | |
| jq filter 100 KB | 557 ms | — | 544 ms | |
| jq ident 1 MB | 3492 ms | 3787 ms | 3343 ms | |
| jq filter 1 MB | 2869 ms | — | 2849 ms | |

Micros, 5 repeats, checksums identical to native. The first JIT=1 memcpy/copy_words sample looks like an outlier; the second sample overlaps JIT=0.

| micro | JIT=1 a | JIT=1 b | JIT=0 a | JIT=0 b | native |
|---|---:|---:|---:|---:|---:|
| int | 1502.5 | 1526.5 | 1405.0 | 1465.0 | 84.64 |
| memcpy | 246.6 | 183.1 | 169.2 | 178.9 | 19.795 |
| copy_words | 134.9 | 100.2 | 98.7 | 98.8 | 11.527 |
| chase | 333.5 | 347.4 | 307.0 | 310.7 | 136.125 |
| fp | 3200.6 | 3434.5 | 3182.9 | 3262.0 | 95.804 |
| syscall | 111.5 | 111.4 | 111.6 | 111.6 | 15.234 |

**Verdict:** size is a real win; CPU, cold start and memory are a wash (no reliable speedup or regression). The Worker still cannot use the JIT (workerd cannot compile wasm from bytes; `jit: false`, caps=0), so compiling those hooks out is the right Worker default. JSON: `hillclimb/out/jit0-comparison.json`.

### What remains

- More decoded-op kinds only where a host profile shows `execGeneric` (scalar FP, and maybe rare integer encodings — 0.54% on cc1).
- Workerd still cannot grow a runtime JIT. A real JIT win is a workerd change, or running under Node, not a Worker-side AOT of guest code.
- The 16–57× integer/CI gap after that is the remaining cost of an interpreted `br_table` plus memory/MMU, which unkernel already spent a lot of effort on.

### Repro (CPU pass)

```
# micros (needs a running :8792 and the guest tools from setup-guest.mjs)
unset REPEATS   # a leftover REPEATS=2 in the environment would shrink the sample
PATH=/home/box/.local/node24/bin:$PATH
node hillclimb/scripts/bench-micro.mjs

# host V8 profile + optional guest kprof (inspector :9240)
# wasm names: already extracted to out/wasm-func-names.json when profiling
KPROF=1 KPROF_PERIOD=10000 PROF_KEY=int \
  PROF_CMD='/data/hillclimb/micro/micro int' \
  node hillclimb/scripts/profile-workload.mjs

# no-kprof compile (cleaner host ranking)
KPROF=0 PROF_KEY=gcc_cc1_nokprof \
  PROF_CMD='cd /tmp && rm -f mf-gcc && gcc -O0 -o mf-gcc /data/hillclimb/multifile/main.c /data/hillclimb/multifile/mod*.c && ./mf-gcc' \
  node hillclimb/scripts/profile-workload.mjs

# static pair density (compile the scanner in the guest; /tmp does not persist across /run)
# hillclimb/scripts/pairscan.c → /data, then:
#   /data/hillclimb/pairscan $(gcc -print-prog-name=cc1)

# harness-only interpreter benches (Zig 0.16, no kernel rebuild)
# /workspace/toolchains/zig-x86_64-linux-0.16.0/zig build -Doptimize=ReleaseFast
# PATH=/home/box/.local/node24/bin:$PATH node unkernel/test/kwemu-bench.mjs unkernel/zig-out --reps 7 --median --wasm-only
```

JSON for this pass: `hillclimb/out/cpu-hillclimb.json`, `micro-*.json`, `hostprof-*.json`, `pair-density.json`, `harness-baseline.txt`, `harness-after.txt`, `harness-baseline-7.txt`, `identity-after-cpu-investigate.json`. Raw `.cpuprofile` files under `hillclimb/out/hostprof/` are local-only (gitignored).

## Repro (CI suite, previous pass)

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


## Exceptional-CPU / jq AOT experiment (30 Nov 2026)

Local miniflare only, America/New_York (EST, UTC-5). **Not** production. No deploy. The Worker pin `src/unkernel.wasm` is unchanged (`sha256 a039a644c159699300b951a8ae2b1bbd1f97aeb7981474c7a17f414149c1ed54`, tag `worker-kernel-a039a644`).

After the JIT=0 pin and the awk/sed tool-mismatch fix, a minimal bundled AOT prototype was measured on jq 1 MB (identity + filter): record hot pages, offline-emit with `emit.zig`, dispatch by FNV-1a-64 page content hash + page offset, invalidate on stores into text, ASLR=0, then one in-module chaining pass. Kernel hooks live in [unkernel](https://github.com/ivarvong/unkernel) behind `-Dkwemu-aot` / `KWEMU_AOT=1` (off by default). The measurement A/B used a local workerd on **127.0.0.1:8793** (inspector 9241) so reserved ports 8787–8792 / 16379 / 16380 were left alone.

Identities matched on every A/B (`jq` ident 1 MB sha256 `c2c096fe1b1d8b7adcb084483f0162e5d47cc0845b6e65db6e3e532f646af8c1`; filter length `21363`).

### Results — interp vs unchained vs chained

Unchained A/B (same day, earlier session; **medians only** — the per-repeat JSON was later overwritten by the chained run):

| workload | interp med | unchained AOT med | speedup | insns/enter | handback/hits |
|---|---:|---:|---:|---:|---:|
| jq_ident_1mb | 3525 ms | 3422 ms | **1.030×** | ~6 | ~2.8% |
| jq_filter_1mb | 2685 ms | 2514 ms | **1.068×** | ~6 | ~2.8% |

Chained A/B (30 Nov 2026 23:51–23:52 EST), 3 repeats, same tree, `aot: false` vs `aot: true`:

| workload | interp ms (3) | interp med | chained AOT ms (3) | AOT med | speedup | insns/enter | coverage | handback/hits |
|---|---|---:|---|---:|---:|---:|---:|---:|
| jq_ident_1mb | 3575, 3331, 3407 | **3407** | 3676, 3538, 3529 | **3538** | **0.963×** | 127.12 | 97.2% | 27.4% |
| jq_filter_1mb | 2487, 2540, 2476 | **2487** | 2671, 2727, 2662 | **2671** | **0.931×** | 91.35 | 95.9% | 26.2% |

### Disposition

**Stop jq bundled-AOT as a CPU-win path.** Unchained was 1.03–1.07×, below the 1.3× kill line. Chaining did what it was asked to do (insns/enter rose from ~6 to ~127 / ~91, about 21 blocks per kernel enter) but **regressed wall time** versus both the interpreter and the unchained module. The inline data-TLB fast path was already in the emitter (`tlbCheck`); there was no separate TLB change to measure. Coverage was already ~96–97%. The only untested structural lever is a mega-function that keeps guest registers in wasm locals; expectations should be modest (the unchained ceiling already measured was ~1.07×).

The shipped worker pin is unchanged. Kernel hooks may exist off-by-default in unkernel; they are not armed in this Worker.

### Artifacts

Write-ups and raw JSON (committed):

- [`out/exceptional-cpu-profile.md`](out/exceptional-cpu-profile.md) / [`exceptional-cpu-profile.json`](out/exceptional-cpu-profile.json)
- [`out/jq-aot-coverage.md`](out/jq-aot-coverage.md) / [`jq-aot-coverage-report.json`](out/jq-aot-coverage-report.json)
- [`out/jq-aot-chain-writeup.md`](out/jq-aot-chain-writeup.md) / [`jq-aot-chain-ab.json`](out/jq-aot-chain-ab.json)
- [`out/awk-sed-root-cause.md`](out/awk-sed-root-cause.md) / [`awk-sed-root-cause.json`](out/awk-sed-root-cause.json), [`awk-sed-gnused-ab.json`](out/awk-sed-gnused-ab.json)

Scripts: `scripts/pack-chain.mjs`, `pack-aot.mjs`, `parse-hot.mjs`, `dump-jq-corpus.mjs`, `ab-jq-aot.mjs`, `parse-kwemu.mjs`.

Large wasm is **not** committed (sha256 only):

| artifact | bytes | sha256 |
|---|---:|---|
| chained `jq-aot.wasm` | 418780 | `eccf78d02d73cb58afbb7165edeca8babaa7ada816886989d64c94239b47b942` |
| unchained `jq-aot.wasm` | 392292 | `ccd3b2bec127dfd2e4ec6a47dda10fbc6a40e085104bf95b4c5588029aea132d` |
| AOT catalog (`aot_catalog.bin`) | 5304 | `ab2ca224ab2bb3e05f959d17d9b3118ec5c17609b7a5d08332c202c5bf404ebe` |
| measurement kernel `unkernel-aot.wasm` (not a ship pin) | — | `e39e972687d9e94245b79af18af259ceab7ba3cf3b452f495a86e213034bc848` |

## Caveats

- Local miniflare, one box, one isolate, no 128 MB isolate cap unless we set `ISOLATE_BUDGET_MIB`.
- Repeats are small (2–3). The tar suite already showed a 4.0–6.0 s spread; knob deltas of 100–200 ms are not wins.
- Guest and host tool versions are not identical (jq 1.8.2 vs 1.7, gcc 15 vs 14, awk implementations).
- kprof samples **user instructions**, not wall time, and not kwemu interpreter frames.
- No deploy, no Cloudflare account writes, no third-party compression packages.
