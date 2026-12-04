# TypeScript 7 (`tsc`) as a WASI module for kwrun

TypeScript 7's `tsc` is a Go program (github.com/microsoft/typescript-go, Apache-2.0). It builds for `GOOS=wasip1
GOARCH=wasm` with no patch. `build.sh` pins it to the commit npm `typescript@7.0.2` was built from and checks it out.

```sh
tools/wasmexec/tsgo/build.sh out/            # out/tsgo.wasm (47.7 MB), out/tsgo-native, out/tsgo.LICENSE
cd /abs/project && GOMEMLIMIT=150MiB kwrun /abs/tsgo.wasm -p . --singleThreaded
```

- The module embeds the `lib.*.d.ts` files, so it needs nothing else on disk.
- Go's wasip1 runtime takes its cwd from `PWD`, which kwrun passes, so `-p .` works.
- `--singleThreaded` (one checker) and `GOMEMLIMIT=150MiB` keep peak wasm memory at about 238 MB (default: 285-309 MB).
  For mpl, output and exit code matched native tsc 7.0.2 byte for byte, on the clean tree and on an injected-error probe.
- Go's runtime calls `poll_oneoff` with a clock subscription at every GC and in `usleep`. The host shim returned ENOSYS, which
  killed the program at its first GC with `fatal error: poll_oneoff failed`. This branch makes clock subscriptions fire at
  once and advance the monotonic offset, and reports fd subscriptions as ready (the proxied fds are blocking).

## Measured, 2026-12-01: `tsc -p .` on ivarvong/mpl @ 8befb5c (406 files, 197k lines)

| where | result | seconds | peak wasm memory |
|---|---|---|---|
| native tsc 7.0.2 (Apple M5 Pro) | rc 0 | 0.30-0.54 (n=6) | (RSS 282-298 MB) |
| Node 24 `node:wasi`, default | rc 0, identical | 3.73 / 3.88 / 3.85 | 285-309 MB |
| Node 24 `node:wasi`, `--singleThreaded` | rc 0, identical | 3.88 / 3.57 / 3.50 | 266-269 MB |
| Workers, kwrun + Worker Loader, `--singleThreaded`, GOMEMLIMIT=150MiB | 2 of 3 ok, identical | 20.1, 17.7 (probe); 1 run: `kwrun: host closed` | 237.5-238.6 MB |
| same guest, interpreted aarch64 `tsc` (earlier CI trace) | | ~490 | |

Workers seconds are the VM Durable Object's clock around the run (it includes sending the 47.7 MB module over vsock and
compiling it). The loaded isolate's own clock does not advance during compute, so its split is not used. 1,617 syscall
round trips per run (vsock time 11-22 ms in total). Compute stayed under the ~35-66 s CPU kill seen before.

## Limits found

- **Module size.** Sending the 47.7 MB module resets the VM Durable Object's isolate (`exceeded its memory limit`), on the
  first load, every time (n=6). The run itself carried on, but the guest disk's writes are lost (`synced=false`) and, when
  the tree is on that disk, reads fail mid-run. The measurements above keep the project in guest tmpfs. This needs the
  host to get the module without holding it in the VM isolate (separate work).
- **Loaded isolate memory.** Peak 238.6 MB (227.5 MiB) succeeded, so the limit is at least that (earlier probe: 225 MiB
  ok, 257 MiB refused). Without GOMEMLIMIT the Go heap overshoots (268-309 MB). One of three runs ended with `host closed`
  after all its syscalls; with `--extendedDiagnostics` one run trapped in the final write (`Invalid array buffer length`).
  Both look like the run is at the edge of the isolate's memory; the cause was not confirmed.
- Simulated locally with the module's memory max set to 3600 pages (225 MiB): out of memory at about 203 MB of Go heap in
  use, whatever the GOGC/GOMEMLIMIT. The live heap after checking is 182 MB (48 MB of it is the libs and @types/node alone).
