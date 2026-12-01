# kprof: forced telemetry and profiling in unkernel (kernel + kwemu), zero guest changes

Local only (cf dev), nothing deployed or committed. kprof agent, 2026-11-29.

## What is in this drop

| File | What |
|---|---|
| `unkernel.wasm` (+ `.sha256`) | The bundle: the 0057 + 0059 kernel, with kwemu built from the shared src/ plus `kprof-update.diff`, and the release's initrd, cmdline and data disk (the same sections as the shared `cf-worker/src/unkernel.wasm`). Install it as `cf-worker/src/unkernel.wasm`. |
| `0059-wasm-kwtel-forced-telemetry-for-the-host.patch` | Goes into `kernel/patches/linux/`. It applies on 0057 (swap) and does not touch `kw_defconfig`, so it is independent of 0058. |
| `kprof-update.diff` | v3 against the shared tree, which already has v1 merged (`patch -p1`, dry-run clean against the tree as of 2026-11-29 16:08 ET). It covers:<br>• the kwemu fixes (branch.zig, tel.zig, tier.zig, state.zig, run.zig);<br>• the telemetry clock import (js/core kernel.ts, cpu.ts, wasi.ts and test/wasi-node.ts);<br>• local-only bench plumbing (kprof.ts, index.ts). |
| `kprof-v1.diff` | v1 against the pre-merge tree. For reference only. |
| `kprof-drain.diff` | JS only, on top of v3 (deployed as unkernel e6962c7f). `wasm_tel_clock` also drains the ring every 2048 records, so there are no drops when the 20 ms timer lags. The stored /run/ log skips clock_gettime, gettimeofday, times and sched_yield. Dry-run clean against the shared tree at 17:05 ET. |
| `e2e-off.log`, `e2e-on.log` | The shared tree + `kprof-drain.diff` with this kernel. `e2e.sh`: PASS, every stage. `e2e.sh --kprof` (KPROF_PERIOD=100000 plus the "prof" stage): PASS, every stage. |
| `wp96-p100k-v6.svg`, `wp64-p100k-v6.svg` | Flame graphs of the whole runs: startup, warm-up and the 100 measured requests. |
| `wp96-p100k-v6.requests.svg`, `wp64-p100k-v6.requests.svg` (+ `.requests.folded.gz`) | Flame graphs of only the 100 measured requests, built from each request's own threads and time windows. Process roots are php-fpm, mariadb and nginx; kernel time appears as `[kernel];sys_*` and `page_fault` frames. |
| `wp96-p100k-v6.spans.json`, `wp64-p100k-v6.spans.json`, `.otlp.json` | Span trees for every measured request, with ms by phase. `example` is the median request; `exampleMostSwapWait` is the request with the most swap-in wait. Also the check against the bench, and OTLP JSON (one trace per request, Unix ns). |
| `wp*-p100k-v6.json` | The bench's own result line for each run. |
| `tools/` | `wprun.sh`, `sweep.sh` and `table.py` (bench driver and table), `spans.ts` (spans, check, OTLP, request flame graph), `fold.ts` (offline folding), `smoke-on.sh`, `e2e-kp.sh` (e2e.sh against a given config), `kbuild.sh` and `kexport.sh` (Docker kernel build and patch export). |

## How it works

**Layer 1: kwemu** (`src/a64/tel.zig`; hooks in `tier.zig`, `opexec.zig` and `jit/branch.zig`). These functions are outside the ABI, like `kw_debug_last_stop`.
- Each task has a shadow call stack. Each entry is a return address plus the sp at the call. It is maintained on BL, BLR, followed BL (`bl_f`) and RET.
  - The decoder marks those ops (`Op.g = 1`), and only while telemetry is enabled.
  - The decoded tier calls `push`/`pop` for marked ops.
  - The JIT calls `tel.jitTel(cpu, kind, value, sp)` through the function table. Without a table it hands the op back to the decoded tier.
- **Off means zero cost.** No op is marked, so the decoded ops and the compiled code are identical to before. `kw_tel_enable()` drops all decoded code when the state changes.
- **Resync.** Live callers always have an entry sp ≥ the current sp. So every push, pop and sample first drops entries whose sp is below the current one. That covers longjmp, exception unwinds and stack switches.
  - A RET to anything other than the top entry's return address counts as `resync` and pops nothing. Examples: a signal handler returning to its restorer, a RET used as a jump.
  - Only the bottom 128 entries are kept, so roots survive deep recursion. Deeper frames only count depth, and the sample is flagged TRUNC; the flame graph shows `[truncated]` between the leaf and the kept frames.
  - The reference interpreter (single-stepped block tails and ptrace steps) maintains the stack too. v1 missed those calls; that was a bug.
  - Threads: the kernel names the current task's stack before every kw_run (`kw_tel_stack`). Fork and vfork copy the parent's stack; a thread starts empty; exec resets it.
- **Sampling** is by instruction count: every `period` user instructions of a CPU, using the budget the way prof.c does.
  - The sample is taken at the start of the decoded block in which the period ends. The kernel sets a "soft" bit, and `tier.run` stops before that block instead of single-stepping into it. This is still deterministic, because the block start is a pure function of the instruction stream.
  - v1 single-stepped to the exact instruction. The next kw_run then decoded a new block at a mid-block pc on every sample, which cost about 150 µs per sample (−29% req/s at 100k).
- **Per-task counters:** instructions retired and syscalls, carried in switch records.

**Layer 2: kernel 0059 (kwtel).** Built in, no module, no new userland ABI.
- **Record times** come from a dedicated import, `unkernel.wasm_tel_clock`. It returns the guest's monotonic clock as it stands (wasi.ts `guestPeekMs`). It is not a guest clock read, so it neither counts toward the read-driven I/O pulses nor steps the clock.
  - v2 used `local_clock()`, which reads `clock_time_get`. With the Worker's `vclock.minStepMs` = 0.05, every such read while workerd's clock stood still moved guest time forward by 50 µs.
  - At 64 MiB that inflated guest time 9x (284 s of guest time in 32 s of wall time). mariadbd then spun on `clock_gettime(COARSE)` and the stack never came up.
  - The kernel now has this one extra import, so a host must provide it: a new kernel needs the new js/core.
- **Arming.** The host arms it before `_start` by writing `KW_TEL_ON` and the period into the exported `struct kw_tel`. The kernel then allocates a 1 MiB ring at `core_initcall` and turns on kwemu's marks.
- **Invisible to the guest.** No file, sysctl, syscall or cmdline is involved, so user space can neither see nor stop it. When it is unarmed, every hook is one load of `kw_tel_armed`.
- **Hooks**, all at the arch's own points:

  | Hook | Where |
  |---|---|
  | Samples | `user_mode_loop()` |
  | Syscall entry and exit (number, a0, a2, result, duration) | `do_syscall()` |
  | Faults the mm counted (major or minor, duration) | `do_user_fault()` |
  | VM events each syscall or fault caused: pswpin/out, zswpin/out, majfault, allocstall | per-CPU `vm_event_states` deltas |
  | Task switches | `__switch_to()` |
  | Exec | `start_thread()`, so kernel_execve too |
  | Executable file mappings | after exec, mmap and mprotect with PROT_EXEC: path, offset, inode, dev |
  | Clone and exit | `exit_thread()`, which is why the patch selects HAVE_EXIT_THREAD |
  | kwblk issue and completion | |
  | Sockets behind accept, connect, read, write, close and shutdown | any family; AF_UNIX peers by struct sock, AF_INET/6 by port |

### Record format (asm/kwtel.h; the ring is single-consumer)

- Every record starts with a 16-byte header: `u16 type`, `u16 len` (a multiple of 8, header included), `u32 tid`, `u64 ts` (local_clock ns; for SYS, FAULT and SOCK it is the entry time).
- Records never wrap. A PAD record (`len` 0 means "to the end of the ring") skips to the start.
- **Types:**

  | Code | Type | Payload |
  |---|---|---|
  | 1 | SAMPLE | tgid, nframes, flags, resync, depth, insns, pc, sp, frames[] (top first) |
  | 2 | SWITCH | next tid/tgid, prev tgid/state/insns/syscalls, next comm |
  | 3 | EXEC | tgid, comm, path |
  | 4 | MMAP | tgid, vm_flags, start, end, file offset, ino, dev, path |
  | 5 | SYS | nr, tgid, ret, dur, a0, a2 |
  | 6 | FAULT | addr, dur, pc, access + MAJOR flag |
  | 7 | VM | nr (-1 = fault), 6 deltas |
  | 8 | SOCK | op, family, fd, ret, dur, sk, peer sk, ino, laddr, raddr, lport, rport |
  | 9 | BLK | rq id, sector, bytes, dev, op, phase, status |
  | 10 | CLONE | child tid, child tgid, flags |
  | 11 | EXIT | |
  | 12 | COUNTERS | every 10 ms of busy time: vm totals, nr_free |
  | 13 | BOOT | period, ring size, cap |

- The host log (`.kwtel.gz`) holds the same records, except that each sample's stack is interned: STACK (100) records, then SAMPLE_REF (101).

**Host** (`js/core/telemetry.ts`, `js/core/kwtel-report.ts`, `cf-worker/src/kprof.ts`)
- Drains the ring every 20 ms on the kernel thread, the same way as kw_prof.
- `TelDecoder` resolves each stack immediately to (file, offset) frames, using the process's executable mappings. The mappings are rebuilt from EXEC, MMAP and CLONE (a new process copies its parent's) and from EXIT.
- Samples go into a typed-array window (200k samples live, 500k for /run/). Distinct stacks are capped and pruned.
- **Symbolization.**
  - The host reads the ELF header, the program and section headers, `.symtab`/`.dynsym` and `.eh_frame_hdr` in byte ranges: a few hundred KB, even for a 30 MB mariadbd.
  - Function names come from the symbol tables.
  - Functions in stripped code (nginx, most of mariadbd, libcrypto) get a stable `file+0x<function start>` from the unwind table's start addresses, so every function is still one frame.
  - Results are cached per path for the life of the isolate.
  - **For now the bytes are read through the host's exec channel** (`tail -c +O FILE | head -c N | base64` over kwvsock). This briefly runs busybox in the guest; those samples are filtered out of the graph. **Next step: read the files from the disk images on the host** (the overlay's upper layer in /data's ext4 plus the distro erofs), so the guest runs nothing at all.
- **Output.** The folded stacks are `comm;root;…;leaf count`. The flame graph is a self-contained SVG renderer (no dependency).

## Running it

- **Live VM (production path).**
  - Set the Worker var `KPROF_PERIOD` (for example 100000). The web kernel (`/vm/<id>/http/`) and the terminal VMs then boot armed. Unset, everything is off, and that is the default.
  - Endpoints:
    - `GET /vm/<id>/prof.svg?sec=N[&comm=a,b][&pid=N][&modules=1]` returns the flame graph.
    - `GET /vm/<id>/prof.folded` returns the folded stacks.
    - `GET /vm/<id>/prof.json` returns the counts.
  - They look up the run-<id> object's web kernel, falling back to <id>'s terminal.
  - **Auth.** Use `authorization: Bearer <RUN_TOKEN>`, or the read-only view key HMAC(RUN_TOKEN, "prof:<id>") given once as `?v=`. The view key is answered with a 303 that sets it as an HttpOnly cookie (`ukp`, Path=/vm/<id>/) and drops it from the URL. `?t=` is never accepted.
- **Local bench.** `tools-kp/wprun.sh <label> <mem> <period|0>` imports the golden, POSTs the unchanged wp-run.sh bench body with `swap: 0` and `telemetry: {period, key}`, and fetches `<label>.svg/.folded/.kwtel.gz`.
  - The `/run/` telemetry option and the `/disk/*` and `/kprof/*` routes exist only with `KPROF_LOCAL=1`, which only the kprof dev-local config sets.
- **Offline.**
  - `node tools-kp/fold.ts log.kwtel.gz out` gives folded stacks and an SVG. Set `KWTEL_ROOT=<host copy of the guest root>` for symbols.
  - `node tools-kp/spans.ts log.kwtel.gz bench.json out` gives span trees, the check against the bench, and OTLP.

## Overhead (local cf dev, M-series, workerd, interpreter only)

Measured on v2. v3 changes only where record times come from: no more host clock reads per record. Setup: the WordPress bench unchanged, 96 MiB guest, 1 GiB swapfile plus zswap, n=100 measured after 20 warm-up requests, conc 1, one run per row. Expect about ±2% run-to-run noise.

| period | req/s | vs off | mean ms | p95 ms | samples | ring drops |
|---|---|---|---|---|---|---|
| off (unarmed) | 0.463 | — | 2162 | 2932 | — | — |
| 1,000,000 | 0.461 | −0.4% | 2168 | 2976 | 42,665 | 0 |
| **100,000 (recommended default)** | 0.457 | −1.3% | 2186 | 3035 | 458,522 | 0 |
| 10,000 | 0.270 | −41.7% | 3707 | 5414 | 4,688,365 | 0 |

- Before the v2 fix, the same bench lost 12.2% at 1M, 28.7% at 100k and 43% at 10k.
- 10k is for short deep-dives only. Its cost is per sample: the host decodes about 13k samples per second.
- Disarmed, the cost is one load of `kw_tel_armed` per hook. Decoded ops and compiled code are unchanged because no op is marked. e2e passes.

## Proof on WordPress (final code: v3 kernel + drain fix; period 100k; 1 GiB swap + zswap; 0 ring drops)

Nothing in WordPress, nginx, PHP or MariaDB was changed. The bench is the wp agent's, run unchanged.

**Check: the bench's own numbers against totals derived from kernel events** (per measured request):

| | 96 MiB bench | 96 MiB derived | diff | 64 MiB bench | 64 MiB derived | diff |
|---|---|---|---|---|---|---|
| mean latency (ms) | 2173.5 | 2173.3 | 0.0% | 2712.3 | 2683.3 | −1.1% |
| php-fpm CPU (ms) | 1967.3 | 1969.5 | +0.1% | 955.5 | 889.3 | −6.9% |
| mariadb CPU (ms) | 179.9 | 177.6 | −1.3% | 501.8 | 407.2 | −18.9% |
| nginx CPU (ms) | 6.7 | 6.9 | +2.8% | 28.9 | 25.0 | −13.6% |
| zswap loads (whole phase / in request spans) | 1211 / — | — / 596 | | 730,252 / — | — / 706,083 | |

- **How each number is derived.** CPU is exact on-CPU time from the switch records, per process, over the measured phase. Latency runs from the client's `connect(:80)` to its `close`.
- **At 96 MiB** every figure is within 3%.
- **At 64 MiB** latency is within 1.1%. CPU comes out 7–19% lower than the bench's utime+stime. That figure is tick-sampled and is taken while the guest spends 55% of the time in iowait; not resolved.

**Span tree.** Each request is reconstructed from the kernel's socket records:
- client `connect(:80)` → nginx `accept` (matched by port) → nginx `connect` on the FastCGI Unix socket → php-fpm `accept`, matched by the peer `struct sock`;
- php-fpm `connect` to MariaDB's Unix socket → mariadbd `accept` and the server threads that read and write it → one `query` span per php write and the read that returns its result;
- nginx's response writes → closes.

**ms by phase**, for the median request (`example`) and the request with the most swap-in wait at 64 MiB:

| | 96 MiB median | 64 MiB median | 64 MiB most swap-in wait |
|---|---|---|---|
| total | 2261 | 2730 | 4359 |
| CPU php / mariadb / nginx | 2118 / 118 / 7 | 1370 / 279 / 27 | 1283 / 621 / 29 |
| DB wait (php's query to result) | 124 | 684 | 1620 |
| swap-in wait (major faults) | 0 (0 faults) | 1513 (5,299 faults) | 3418 (10,995 faults) |
| zswap loads / disk swap-ins | 9 / 0 | 7,122 / 185 | 12,026 / 441 |
| block I/O | 6 reads, 0.9 ms | 1,906 reads, 49 MiB, 1,964 ms | 4,165 reads, 126 MiB, 5,161 ms |

**Flame graph of the 100 requests** (on-CPU in the request windows):
- **96 MiB:**
  - php-fpm: 92.4%. The top leaves are `execute_ex`, `memcmp`, `zend_array_destroy`, `zend_is_identical`, `zend_array_dup` and `_emalloc`/`_efree`.
  - MariaDB: 7.4%, in `do_handle_one_connection` → `do_command` → `dispatch_command` → `mysql_parse` → `mysql_execute_command` → `handle_select` (mangled names in the graph).
  - nginx: 0.2%.
  - Kernel: 1.4% of on-CPU time.
  - The stored log now leaves out clock_gettime. In v2's run that syscall was the top kernel frame at 2.1% of on-CPU time: it is a real syscall here (no vDSO).
- **64 MiB:** kernel time is 54% of on-CPU time, almost all `page_fault (major)` in php-fpm and mariadbd. That is zswap decompression and reclaim on the faulting task's CPU. Of the on-CPU time, php-fpm takes 71% and MariaDB 28% (its buffer pool and threads get swapped).

**Whole-run graphs.** mariadbd's startup spends a large share of each run in `new_VioSSLAcceptorFd` → `EVP_PKEY_generate` → BN_mod_exp. MariaDB 11.8 generates an RSA key for its automatic TLS certificate at every start: 4–21% of a run's samples across the runs here (the prime search is random). Worth turning off in the golden (`ssl=0`, or a fixed cert).

## Limits and next steps

- **Symbols** are read through the host's exec channel, as busybox `tail | head | base64` in the guest, only when a prof.* endpoint is fetched; those samples are filtered out. Next: read ELF files from the disk images on the host (the overlay's upper layer in /data's ext4, and erofs).
- **Stripped code** (nginx, libcrypto, most of mariadbd) gets one frame per function (`file+0x<start>`, from the unwind table), not a name. Alpine's `-dbg` packages, matched by build-id, would add names. C++ names are not demangled.
- **Sample domain.** Samples are user instructions. Kernel time comes from syscall and fault durations and switch records; it is not sampled.
- **Swap attribution.** VM deltas are per-CPU deltas over a syscall or fault.
  - The analyzer uses only faults whose task did not switch out during them. A syscall's delta takes in interrupts and other tasks: in a WordPress run, syscall deltas summed to 14x the true zswpin total.
  - Swap-ins inside syscalls (uaccess) and swap-outs by kswapd are therefore not attributed to requests.
- **Ring size.** The ring is 1 MiB. With the in-band drain there were 0 drops at 96 and 64 MiB. Without it, v3 dropped about 1.3% of records.
- **spans.ts is O(records × requests).** The 64 MiB analysis takes about 10 minutes.
- **PHP function names** (the stretch goal, reading Zend's execute_data chain at sample time) were not done.
- **UP kernel only.** The SMP kernel would need a ring per CPU; it builds, but it takes a lock per record.
