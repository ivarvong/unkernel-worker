# Wasm-native processes in unkernel

Design note, phpwasm agent, 2026-11-29. The measurements behind it are in README.md (same directory).

## Why

The same WordPress pages and content take these p50 times:

| | p50 | vs native |
|---|---|---|
| Native PHP 8.5 on the M3 Max | 52 ms | 1x |
| php-wasm 8.5 in workerd | 120 ms | 2.3x |
| Our guest: arm64 PHP 8.4 on the kwemu interpreter, 96 MiB | 2274 ms | 44x |

The guest runs about 286M instructions per request at about 130 MIPS. The kwemu JIT tier would help, but it is off in the
Worker (`cf-worker/src/index.ts`: `jit: false`), because workerd does not compile wasm at run time. A precompiled
module that is bundled with the Worker *is* allowed. The probe instantiated a 21 MB php.wasm in about 20 ms per isolate
(boot 73 ms, of which 50 ms was unpacking files).

The idea: take the hot programs (php-fpm first) out of the interpreter and run them as wasm that V8 compiled ahead of
time. They keep the kernel's syscalls, VFS, page cache, sockets and /data.

## Mechanism

1. **The bundle.** It carries `native/<build-id>.wasm` modules, imported as CompiledWasm. The host gives the kernel a
   table of build-id → `WebAssembly.Module` (module "unkernel": `kw_native_lookup(id_ptr, len) -> handle`).
2. **Exec.** `load_elf_binary` (or a small `binfmt_kwnative` placed in front of it) reads the ELF's NT_GNU_BUILD_ID
   note. If it matches, the kernel sets up the mm, argv/envp/auxv and credentials as usual and marks the task native.
   Otherwise it falls through to kwemu, unchanged. The arm64 ELF stays on disk, which:
   - keeps the build-id as the identity;
   - leaves a fallback when no module matches;
   - lets ptrace, core dumps and `/proc/<pid>/exe` keep pointing at a real file.
3. **Entry.** For a native task, `user_mode_loop()` (patch 0016, arch/wasm) does not call `kw_run()`. It calls the
   module's exported `_start`/`__kw_entry` on the task's own Wasm stack. Every task already has a stack of its own:
   `__switch_to` suspends through the JSPI import `wasm_switch_to`. A module call that blocks inside a syscall
   therefore suspends the native frames along with the kernel frames.
4. **Syscalls.** The module imports one function, `kw.syscall(nr, a0..a5) -> i64`, which is the kernel instance's
   export (`kw_native_syscall`). This is a direct wasm-to-wasm call through an import: no JS and no vsock.
   - It runs the normal arm64 syscall table (patch 0049) for `current`.
   - Signals are delivered on the way out.
   - The same page cache, ext4 on kwblk (/data), the TCP/IP stack, AF_UNIX (nginx → php-fpm), futexes and /proc
     serve arm64 and native processes alike.
5. **User memory.** Each native process has its own `WebAssembly.Memory`: its address space is private. The kernel
   cannot address another instance's memory, so uaccess for a native mm goes through two copy helpers that every
   module exports. They use `memory.copy` across two memories (multi-memory): the module's memory 0 and the kernel's
   memory, imported as memory 1. The kernel installs the helpers in its function table at exec, as the JIT installs
   its slots (js/core/jit.ts).
   - The module's code is fixed and validated ahead of time. Only the audited helpers name memory 1, so memory bugs in
     PHP or its extensions can only corrupt memory 0. Isolation holds by construction, not by trust.
   - The other option, putting the process in a region of the kernel's own memory, saves the copy but gives no
     isolation at all. Rejected.
6. **ABI.** Build the module for wasm64 (memory64) with a musl port whose arch headers are arm64's uapi (LP64).
   - Then `struct stat`, `sigaction`, `iovec`, `msghdr` and the syscall numbers are exactly what patch 0049 already
     implements, with no compat layer.
   - The kernel itself is already memory64 (patch 0016).
   - A wasm32 build would need an ILP32 compat syscall layer, like arm64 COMPAT or x32: a large job for little gain.

## Why the original linux-wasm NOMMU mode is not in this port, and what would come back

Patch 0016 keeps Joel Severin's build integration and boot skeleton, and leaves out "its NOMMU, Wasm-binfmt, SMP and
wasm32 parts". Its Kconfig says why: user space here is ELF on kwemu "with real page tables (fork, mmap, copy-on-write)".
In NOMMU mode every program lives in one flat address space, the single wasm memory, with no page tables. That means:
- no fork (vfork only);
- no copy-on-write and no protection between processes;
- mmap only as far as NOMMU allows.

That conflicts with the goal of running distribution binaries unchanged (docs/index.md: "This is not a NOMMU port
where programs are limited to vfork").

What would come back is not NOMMU. It is the **Wasm binfmt idea**, now inside an MMU kernel:
- a loader for module-backed tasks;
- a syscall entry export;
- uaccess that dispatches on the type of mm;
- the "enter user mode = call into the module" path.

The arm64 tasks keep their page tables. A native task gets an mm without user page tables (VMAs for bookkeeping only),
and its memory is the module's own Memory.

## How php-wasm's Emscripten syscalls map

php.wasm 8.5 from Playground (`@php-wasm/web-8-5`) has 140 imports:
- 39 `__syscall_*`;
- 10 WASI calls;
- 44 `invoke_*`, Emscripten's setjmp/C++ exception trampolines;
- 13 php-wasm JS helpers;
- about 34 others.

Mapped onto the kernel:

| Emscripten import | Kernel equivalent | Note |
|---|---|---|
| `openat` `newfstatat` `fstat64` `lstat64` `stat64` `getdents64` `fcntl64` `ioctl` `unlinkat` `mkdirat` `renameat` `readlinkat` `symlinkat` `faccessat` `utimensat` `fchmod` `fchown32` `fchownat` `chmod` `chdir` `getcwd` `ftruncate64` `fdatasync` `statfs64` `dup` `dup3` `pipe` `poll` | Same Linux syscalls | 1:1 by name, but with Emscripten's wasm32 struct layouts. The wasm64 arm64-uapi musl build makes these plain syscalls. |
| `socket` `bind` `listen` `accept4` `connect` `sendto` `recvfrom` `getsockopt` `getsockname` `getpeername`, plus `wasm_setsockopt` `wasm_shutdown` `wasm_poll_socket` | The kernel's sockets | Today these go through a WebSocket proxy (Playground). Natively they are real sockets: AF_UNIX to nginx, TCP to MariaDB. |
| WASI `fd_read` `fd_write` `fd_seek` `fd_close` `fd_sync` `fd_fdstat_get` | read/write/lseek/close/fsync/fstat | |
| `clock_time_get` `emscripten_get_now` `emscripten_date_now` | clock_gettime | |
| `_mmap_js` `_munmap_js` `emscripten_resize_heap` | mmap/munmap/brk | Anonymous memory is the module's own heap (`memory.grow`, which never shrinks). For file mmap see Risks. |
| `_setitimer_js` `__call_sighandler` | setitimer + signal delivery | PHP's max_execution_time needs it. |
| `js_open_process` `js_popen_*` `js_waitpid` | posix_spawn/fork+exec, wait4 | `proc_open` fails today ("Function not implemented"; wp-cli's `rewrite structure` hit it). In the kernel it works, and the child can be an arm64 process. |
| `getaddrinfo` `getnameinfo` `getprotoby*` | libc resolver over UDP | Moves into libc. |
| `_dlopen_js` `_dlsym_js` | none at first | Link extensions statically. |
| `swapcontext` `makecontext` `getcontext` | none | PHP Fibers, with asyncify inside the module. |
| `emscripten_sleep`, `__asyncjs__*`, `__asyncify_*` | nanosleep / blocking syscalls | With JSPI stacks per task, a blocking syscall needs no asyncify. Asyncify stays only for fork (see below). |

For php-fpm the simplest path is to rebuild it with the wasm64 musl toolchain (clang, no Emscripten JS). Then the
module's only imports are `kw.syscall`, memory 1 and the copy-helper table. Emscripten's JS library is the reference
for what has to exist, not the runtime.

## Filesystem: php-wasm's MEMFS against unkernel's /data

- **In the workerd probe**, WordPress and the SQLite DB are a 34.8 MB tar unpacked into MEMFS per isolate.
  - Writes (comments) live only as long as the isolate does.
  - The files cost about 35 MB of JS heap on top of the wasm memory.
- **As a native process**, there is no MEMFS. File syscalls are the kernel's, so php-fpm reads the same ext4 /data and
  the same page cache that nginx and MariaDB use.
  - The DB stays in MariaDB (or SQLite on /data), durable through the existing kwblk → DO storage path.
  - OPcache makes file reads rare after warm-up anyway.
- **The fallback** without native processes is an Emscripten FS backend that proxies each operation to the guest, as
  kwwasi does (js/core/wasi-exec.ts). It costs a vsock round trip per file operation and still has no shared page
  cache.

## Static binary translation instead (arm64 → wasm per build-id, offline)

The same lookup by build-id, but the bundled module is php-fpm's arm64 `.text` translated offline: it is kwemu's JIT
tier, compiled ahead of time.

| | Wasm-native rebuild | Static binary translation |
|---|---|---|
| Expected PHP speed | Measured ceiling: about 2.3x native (120 ms/page) | Bounded by kwemu JIT-class code: 780 MIPS on 7-Zip, 1200-1900 MIPS on hot loops, against about 5800 native (.agents/a64/performance.md). PHP's VM dispatch is indirect-branch heavy, the worst case. Estimate: 4-10x faster than today, so roughly 230-570 ms/page. |
| Semantics | New: fork, mmap and signals have to be rebuilt (Risks) | Unchanged: real page tables, CoW fork, MAP_SHARED, threads, precise faults and signals, ptrace, snapshots. Every load and store still pays the software TLB (about 22 wasm ops on a miss path). |
| Coverage | One rebuilt program at a time | Any ELF by build-id, including closed binaries. Code that is generated or modified at run time (PHP JIT, V8, LuaJIT) falls back to the interpreter. |
| Build | Port musl to wasm64 + PHP's toolchain | Offline translator: CFG recovery, indirect-branch dispatch with interpreter fallback, exact icount/budget and irq polling as kw_emu.h requires |
| Memory | Separate Memory per process (outside guest accounting) | Inside guest RAM, so swap, cgroups and the OOM killer still apply |

SBT is the general answer, and the native rebuild is the fast one. They compose: the same build-id hook can choose
"native module", "translated module" or "interpret".

## Effort (one engineer who knows arch/wasm and kwemu)

| Step | Weeks |
|---|---|
| wasm64 musl port (arm64 uapi, `syscall` → import) and a php-fpm 8.4 build with WordPress's extensions (mysqli, pdo_sqlite, mbstring, opcache without JIT) | 2-3 |
| Kernel: build-id lookup at exec, native task run path in `user_mode_loop`, `kw_native_syscall` export, uaccess dispatch through module copy helpers, exit on trap | 3-4 |
| fork, exec from a native task, wait/exit, signals and itimers, irq polling for preemption | 2-3 |
| Host: build-id → Module table in js/core and cf-worker, bundling, memory accounting, behaviour across snapshot and restore | 1-2 |
| WordPress bench parity (nginx arm64 + php-fpm native + MariaDB arm64), tests | 1 |
| **Total to WordPress on native php-fpm** | **about 9-13 weeks** |
| Generalizing (threads, MAP_SHARED, more programs) | open-ended |

SBT to a useful level is a similar 8-16 weeks, but it pays off for every binary.

## Risks

- **fork.**
  - A wasm call stack cannot be copied. fork from a native task needs asyncify instrumentation in the module: unwind
    to the syscall, copy the Memory into a new Instance of the same Module, then rewind in both. WASIX and Emscripten
    do it this way.
  - Measured: Playground's asyncify build was as fast as its JSPI build here (8.5: 109.8 vs 110.3 ms p50), so the
    instrumentation costs little for PHP. But fork copies the whole Memory (tens of MB).
  - php-fpm forks its children once at start, so run it with `pm = static`, 1-2 children. exec from a native task is
    cheap: drop the instance and load the new image.
- **OPcache across fpm children.**
  - OPcache SHM is a MAP_SHARED anonymous mapping inherited across fork. Separate Memories cannot share it, so each
    child has its own SHM (memory x children), or uses OPcache's file cache.
  - The file cache was slower: 180 vs 133 ms in Node with 8.4. With one CPU, one child is enough anyway (the README in
    drops/wp: concurrency 2 doubled latency).
- **mmap.**
  - Anonymous memory is the module's heap: it grows and never shrinks.
  - MAP_PRIVATE file mappings: copy at mmap time.
  - Writable MAP_SHARED file mappings cannot alias the page cache without page tables. Refuse them (ENODEV) or emulate
    them with msync-style writeback (not coherent). SQLite's WAL `-shm` uses MAP_SHARED: use `locking_mode=EXCLUSIVE`
    or MariaDB.
- **Memory budget.**
  - A native process's Memory is outside the guest's RAM. The kernel's swap and zswap cannot reclaim it, and cgroups
    cannot limit it.
  - In the probe, php-wasm's linear memory was 167-188 MB after WordPress warm-up. That was with Playground's ini
    (OPcache 32-64 MB, memory_limit 128-256M) and no tuning, plus about 35 MB of MEMFS in the JS heap. That is already
    above the 128 MB isolate limit.
  - A production budget is about 96 MiB guest + 40-60 MB php-fpm. It needs a lean build and ini, and possibly a
    smaller guest, since PHP moves out of it. This is the biggest practical risk.
- **Threads.** The kernel is UP in the Worker and workerd has no threads, so one native thread at a time. pthreads in
  a native module would need a shared Memory and an instance per thread. Out of scope for php-fpm (NTS).
- **Signals and preemption.**
  - A native task traps into the kernel only at syscalls, so a PHP busy loop would hold the CPU forever. The module
    needs a back-edge poll of the kernel's pending-IRQ word: a binaryen pass at loop headers, as kwemu polls at block
    ends.
  - Signals are delivered at syscall exit and at those polls, through the module's handler trampoline.
  - Synchronous faults are wasm traps. Map them to SIGSEGV/SIGILL and kill the task (no handler can resume after a
    trap).
- **Snapshots.**
  - The kernel parks tasks at restart points, because wasm stacks cannot be serialized (patch 0027).
  - A native task's JSPI stack and Memory are outside that scheme. Either asyncify-unwind it at its syscall boundary
    and save its Memory with the snapshot, or treat native processes as not part of a snapshot, as wasi-exec does
    today, and restart php-fpm after a restore (it is close to stateless).
- **ptrace, /proc/<pid>/mem, core dumps.** These see no arm64 state for a native task. Report it as a different
  personality, or refuse.
- **Supply chain.** A module is trusted to be the same program as the ELF whose build-id it carries. Build both from
  one source in one pipeline and record the pair.
