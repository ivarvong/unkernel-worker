# wasm exec (experimental, off by default)

`kwrun prog.wasm args...` (or `./prog.wasm` after a binfmt_misc registration) runs a WASI preview1 program on the host as
V8-compiled wasm in a Worker Loader isolate; kwrun stays in the guest as the program's syscall proxy over vsock port 5556.
Enable with a `LOADER` (Worker Loader) binding and `WASM_EXEC=1`. Host side: `src/wasmexec.ts`.

- `rt/rt.c`: what one call out of a program costs, layer by layer (`kwhost.ping`), and whether the isolate can compile at run time.
- `kwrun.c`: the guest proxy (`zig cc -target aarch64-linux-musl -O2 -static kwrun.c -o kwrun`). Its wire format and
  `src/wasmexec.ts` change together: a guest needs the kwrun built from the same commit as the Worker.
- `kwcompat.h`, `kwcompat.c`, `kwstat.c`, `include/`: what a Unix tool needs beyond WASI preview1 (below).
- `tools/build.sh`: jq, GNU sed, gawk, bsdtar and tcc (aarch64 musl target) as wasm for kwrun, with wasi-sdk 29;
  `tools/install.sh` registers kwrun in the guest's binfmt_misc so they answer to their plain names.
- `big/`: large-file workload (gen/sha/count/copy), `cargo build --release --target wasm32-wasip1`.
- `zs/zs.c`: sha256 + deflate/inflate per 1 MiB chunk; `-DHOSTIMP` makes them `kwhost` imports served by the host's
  `node:crypto` / `node:zlib` (`zig cc -target wasm32-wasi -O2 -DHOSTIMP -D_WASI_EMULATED_PROCESS_CLOCKS zs.c -o zs-host.wasm`).
- `git/build.sh`: git 2.54.1 for wasm32-wasi (downloads sources; the stubs it needs are listed in the script).

Shim env switches: `KWRA=1` sequential read-ahead (no gain measured in local workerd), `KWTRACE=1` syscall trace.

## What the shim does about round trips

A request to the guest and its reply cost about 0.25 ms locally (most of it host-side stream and RPC plumbing, not
guest instructions: hillclimb/README.md, Hillclimb #2). wasi-libc's stdio reads 1 KiB at a time, so the shim avoids
round trips where the program cannot tell:

- Writes (any fd), `close`, times, `chmod` and `umask` are deferred, kept in program order, and sent as one frame
  (`BATCH`) before the next request that needs a reply, at 256 KiB, and at exit. A failure among them is reported by
  the next `fd_write`, `fd_close` or `fd_sync` (as stdout errors already were), not by the call that caused it.
- A regular file the program opened read-only is read with `PREAD`, 256 KiB at a time, at an offset the shim keeps
  (nobody else holds that fd). Other fds (stdin, pipes) are read 64 KiB at a time; what the program did not consume
  is given back to a seekable fd at exit or before a seek, as stdio would not.
- `fd_fdstat_get` of an fd the program opened is answered from the open's reply.

## Beyond WASI preview1 (kwcompat)

WASI has no permission bits, owners, umask, dup, or cwd. Tools that need them (`tar`, `sed -i`, a compiler making
an executable) are compiled with `-include kwcompat.h -isystem include` and linked with `libkwcompat.a`
(`kwcompat.o`, `kwstat.o`) and the `--wrap` flags listed in `kwcompat.h`:

- `stat`, `lstat`, `fstat`, `fstatat` return the guest's mode, uid and gid. kwrun sends them; the shim puts them in
  the 7 padding bytes of the WASI filestat, which wasi-libc ignores.
- `open`, `openat`, `mkdir`, `mkdirat` pass their mode (`kwhost.mode` names it for the next WASI call); `chmod`,
  `fchmod`, `umask`, `dup`, `dup2` are `kwhost` imports that kwrun executes; times go through the WASI calls,
  which the shim used to ignore.
- The cwd is the guest's (`PWD`, preopened as fd 4), so relative paths work; `fchdir` reads `/proc/self/fd/N`
  through kwrun, whose fd N is the program's fd N.
- `fork`, `exec*`, `pipe`, `popen`, `system`, `wait*`, `kill` fail (`ENOSYS` and the like): one user (1000), no
  children. `statvfs` answers with fixed values. `setjmp` works (wasm exceptions; `-mllvm -wasm-enable-sjlj`).

Not done: sockets, signals, `mmap` of files, `poll`, locks, checkpointing a running program, and anything that
forks. A program that needs those stays an interpreted aarch64 binary.

## Wasm-native processes (NATIVE_EXEC=1, a kernel with kwnative.c)

With the var set, programs bundled into the Worker (`node tools/native-bundle.mjs FILE...` copies up to sixteen into
`src/native/`, then restart) and a kernel built from unkernel with the two kwnative patches, an exec of `kwrun` does
not interpret it: `src/native-wasi.ts` runs in its place as that task, in the kernel's isolate. No vsock, no proxy
process, no second isolate; nothing is shipped per exec.

- A WASI program (the ones of `tools/build.sh`) runs under the same shim; its requests are answered with the task's
  own Linux syscalls.
- A Linux program (`tools/kwlibc`: musl for wasm64, one import) needs no shim: its syscalls go to the kernel as they
  are. That is the general form; see tools/kwlibc/README.md.

A WASI program the Worker is not bundled with is exec'd through `kwrun-proxy` (the same kwrun under another build-id)
and takes the Worker Loader path above; a Linux one exits 126. Only `/run` kernels get any of it. Measurements and
limits: hillclimb/README.md, Hillclimb #3 and #4.
