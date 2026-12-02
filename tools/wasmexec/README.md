# wasm exec (experimental, off by default)

`kwrun prog.wasm args...` (or `./prog.wasm` after a binfmt_misc registration) runs a WASI preview1 program on the host as
V8-compiled wasm in a Worker Loader isolate; kwrun stays in the guest as the program's syscall proxy over vsock port 5556.
Enable with a `LOADER` (Worker Loader) binding, a `GOLDEN` R2 bucket and `WASM_EXEC=1`. Host side: `src/wasmexec.ts`.

Modules go by reference: kwrun sends the module's sha256 and size (the hash is cached in the xattr `user.kwrun.sha256`, or read from a `<module>.sha256` sidecar, `<sha256 hex> <size>`; install one
next to a root-owned module: the user cannot set its xattr, and hashing git.wasm cost 3.2-4.2 s per run in production);
the host keeps modules in R2 at `wasm/<sha256>`, and pulls a missing one from kwrun once, 1 MiB at a time, into an R2 put
that checks the hash. The Loader call is made by `WasmHost`, a stateless entrypoint of the same Worker, which reads the
module from R2 in its own isolate; the VM's isolate (guest RAM) only relays syscall frames. A loaded isolate is reused
for the next run of the same module unless it still holds a previous run's memory (> 32 MiB, not yet collected); then
the run gets a new isolate.

- `kwrun.c`: the guest proxy (`zig cc -target aarch64-linux-musl -O2 kwrun.c -o kwrun`).
- `big/`: large-file workload (gen/sha/count/copy), `cargo build --release --target wasm32-wasip1`.
- `zs/zs.c`: sha256 + deflate/inflate per 1 MiB chunk; `-DHOSTIMP` makes them `kwhost` imports served by the host's
  `node:crypto` / `node:zlib` (`zig cc -target wasm32-wasi -O2 -DHOSTIMP -D_WASI_EMULATED_PROCESS_CLOCKS zs.c -o zs-host.wasm`).
- `git/build.sh`: git 2.54.1 for wasm32-wasi (downloads sources; the stubs it needs are listed in the script).

- `git/git-wrap` + `git/mk-overlay.sh`: a GIT_EXEC_PATH overlay that runs `git index-pack` (clone/fetch) as git.wasm;
  `KW_ROUTE="index-pack pack-objects fsck rev-list"` also routes repack's/gc's pack-objects child, fsck (objects only; the
  guest runs `refs verify`) and fetch's connectivity rev-list. Wasm runs get bounded caches (64 KiB pack windows, 4 MiB
  packedGitLimit, bigFileThreshold 4m); measurements in the repack-limits notes.
  Preflight `kwrun git.wasm --version` (does not read stdin); if it fails, the guest's index-pack runs; once the wasm
  run starts, its exit code is the result.

Shim env switches: `KWWM=<MiB>` write mirror: preads of a file this program created (O_CREAT|O_EXCL, not O_APPEND) are
served from the bytes it wrote (index-pack re-reads its output pack once per object: 18,760 of 19,151 round trips on
tj/commander.js). It is dropped on close, truncate, read() through the fd, past the cap, and when another open of the same
file (dev:ino, any path) happens in the same run; wmedge/wmedge.c checks these (and rename, unlink, ftruncate) against wmedge/expected.txt (native and node:wasi output). `KWRA=1` sequential read-ahead (no gain measured in local workerd), `KWTRACE=1` syscall trace.

Loader id: `wx-<module sha256>-<sha256 of the shim source, 16 hex>`, so a loaded isolate can only ever run the shim of the
Worker version that asked for it; every run reports `shimRev`, `shim` and `hostVersion`. A VM Durable Object that stays
up across a deploy keeps calling its own (old) version's WasmHost until it restarts; its runs are old code, consistently.

e2e: `E2E_WASM_IPACK=1 E2E_KWRUN=<kwrun> E2E_GIT_WASM=<git.wasm> ./e2e.sh --only wasm/index-pack` (needs a server with
`LOADER`, `GOLDEN` and `WASM_EXEC=1`, e.g. `--url`): a repo made in the guest, cloned with stock git and through the
overlay; the .idx must match and fsck must pass.
