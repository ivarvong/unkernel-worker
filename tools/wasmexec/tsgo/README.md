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

## Memory budget of the loaded isolate, measured 2026-12-01

`memprobe.py` (this directory) grows linear memory to a target and holds it ~20 s, optionally after calling 24 or 48 MB
of generated code once. One run per fresh VM, n=1 per cell:

| module | held (survived ~20 s) | killed (`Worker exceeded memory limit`) |
|---|---|---|
| 243 B, no code | 199, 239, 249, 250, 251, 252 MiB | 254, 299 MiB (both within ~1 s, during growth) |
| 24 MB, called once | 244, 248 MiB | (not probed) |
| 48 MB, called once | 199, 239, 241, 244, 246 MiB | 249, 254, 299 MiB |

- The limit counts linear memory almost one for one, plus a little for code: about 252-254 MiB with a tiny module and
  246-249 MiB with 48 MB of called code (3-6 MiB per 48 MB, i.e. ~0.1 MiB per MB of module). The total looks like 256 MiB.
- Without a hold, growth to 252 MiB was not killed in any variant; growth past 4096 pages (256 MiB) fails (`memory.grow`
  returns -1). The kill is not instant: a run can be over the limit briefly.
- So cutting code size does not help: `wasm-opt -Oz` (47.7 -> 44.8 MB) saves under 1 MiB of budget. Linear memory must
  stay under ~245 MiB at its peak, every run.

## tsgo against that budget

| variant | module MB | local peak wasm MB (Node) | local s | prod complete (1st run in a request) | prod 2nd run | prod s (host) |
|---|---|---|---|---|---|---|
| release build, GOMEMLIMIT=150MiB (earlier) | 47.7 | 239-266 | 3.5-3.9 | 5/28 overall | 0/11 probe | 15.0-18.6 |
| `-Oz`, GOGC=10 GOMEMLIMIT=120MiB | 44.8 | 237.5 | 4.4 | 5/10 | 1/10 | 5.9-23.0 |

Local GC sweeps on the -Oz module (singleThreaded): GOGC 100/50/25 with 150MiB: 239.1/269.0/269.0 MB; GOGC=off with
190/180MiB: 241.2/241.7 MB; GOGC=10/120MiB 237.5 MB. The live heap after checking is 182 MB, so the Go heap with GC
overhead cannot go much below ~230 MB. In production the same settings peaked at 235-261 MB (n=5 completed), and half
the runs went over. Dropping `dom` from `lib` cuts the peak to 208.7 MB but gives 255 lines of errors on mpl (it uses
DOM types), so it is not an option.

A second tsgo run in the same request nearly always dies (1/10 here, 1/11 before), and every tsgo run reports `fetched`
(a new isolate): the previous isolate's memory appears to still be counted. Analyzed, not confirmed.

What would close it: a loaded-isolate memory limit of at least 320 MiB (peak default-GC tsgo on mpl is 309 MB = 295 MiB,
plus ~6 MiB for code), or a tsgo heap patch that keeps the peak under ~230 MB.
