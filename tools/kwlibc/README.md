# kwlibc: Linux programs as wasm, on the unkernel kernel

`build.sh` makes a C library and compiler wrapper (`kwcc`) with which an unmodified Linux program becomes a wasm64
module whose only import is `kw.syscall`. It runs as a wasm-native process (`src/native-wasi.ts`, `NATIVE_EXEC=1`,
a kernel with `kwnative.c` and `KW_NATIVE_DIRECT`): a real task of the guest kernel, whose syscalls enter the
kernel as they are, pointers included, because the task's user memory is the module's memory.

It is musl 1.2.5 with one more architecture, `wasm64` (`overlay/`), which is aarch64's kernel ABI (the same syscall
numbers, `struct stat`, `sigaction`, LP64, 128-bit long double: `arch/aarch64/bits` copied) on a wasm machine:

| | |
|---|---|
| syscalls | `__syscallN` -> `__kw_sys()` (`src/internal/wasm64/kwsys.c`) -> the import. No table of syscalls anywhere: the kernel's arm64 table is the implementation. |
| memory | `brk`, `mmap`, `munmap` are answered in the module on `memory.grow` (no page tables behind a wasm memory). File mappings are private copies read at `mmap`; a writable `MAP_SHARED` is refused. |
| start | the host puts argc, argv, envp, auxv at `__heap_base` and calls the export `_start_c` (`crt/wasm64/crt1.c`). |
| threads, fork | none: `clone` is refused. A wasm stack cannot be copied or shared. |
| spawn | `posix_spawn` (and so `system`, `popen`, GNU make's jobs) is the host's: it forks the kernel task and the child applies the file actions and execs (`src/process/wasm64/posix_spawn.c`). |
| signals | a handler is remembered in libc and the kernel is told `SIG_DFL` (it has nowhere to build a frame): a handled signal takes its default action. `SIG_IGN` works. |
| setjmp | wasm exceptions (`-mllvm -wasm-enable-sjlj`, wasi-libc's `rt.c`). |
| stdio | `BUFSIZ` is 32768: a syscall costs microseconds here, not a trap. |
| malloc | musl's mallocng on the `mmap` above. |

Not there: threads, `fork`/`vfork`, signal handlers that run, dynamic linking (`dlopen`), a `main` reached through
anything but the three usual signatures, 32-bit anything. C only so far (no libc++).

```
COMPILER_RT_BUILTINS=/path/to/llvm-project/compiler-rt/lib/builtins ./build.sh /tmp/kwlibc     # clang >= 21 on PATH; 1 minute
./build-tools.sh /tmp/kwlibc /tmp/kwtools      # jq, sed, gawk, bsdtar, make, tcc: no source changes for the port
/tmp/kwlibc/bin/kwcc -O2 hello.c -o hello      # a wasm module; in the guest it is an executable (binfmt_misc + kwrun)
```

To run them: bundle with the Worker (`node tools/wasmexec/tools/native-bundle.mjs /tmp/kwtools/bin/*`), put the same
files in the guest, `NATIVE_EXEC=1`. Measurements: hillclimb/README.md, Hillclimb #4.
