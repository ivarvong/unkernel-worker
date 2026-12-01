# Native functions for git in the guest

A guest git that runs its hot buffer functions on the host. The git process stays a normal guest process (paging,
fork, exec, checkpoints all work as before); only pure functions of a buffer cross AF_VSOCK to the Worker, which runs
the same C as wasm (inflate and crc32: workerd's native `node:zlib`) and sends the bytes back:

| guest call site (git v2.54.1) | host function | when |
| --- | --- | --- |
| `find_deltas` window step (`builtin/pack-objects.c`) | `try_delta` loop + `create_delta` + `delta_cacheable` + `do_compress` | `pack.windowMemory=0` (any `pack.threads`) |
| `create_delta_index`, `create_delta` (`diff-delta.c`) | same | other callers (with a `pack.windowMemory` limit, `diff --binary`) |
| `do_compress` (pack-objects) | zlib deflate (wasm zlib 1.3.2; `NATIVE_DEFLATE=1`: native, packs valid but not byte-identical) | always |
| `unpack_compressed_entry` (`packfile.c`) | native `node:zlib` inflateSync | entries >= 128 B |
| `unpack_entry_data` (`builtin/index-pack.c`, first pass) | `ZSCAN`: zlib inflate to stream end + crc32 + sha1dc of the object; data back only for non-deltas | every entry (falls back if the stream does not end in the buffered bytes) |
| `unpack_data` (`builtin/index-pack.c`, resolving deltas) | native `node:zlib` inflateSync | whole objects, 128 B to 3 MiB |
| `git_SHA1DCUpdate` (`sha1dc_git.c`) | sha1dc `SHA1DCUpdate`, collision detection on | updates >= 1 KiB |
| `crc32` (`git-zlib.h`) | native `node:zlib` crc32 | buffers >= 1 KiB |

The host also keeps each delta index's source bytes, so a source is sent once per window.

**Collision detection stays on.** SHA-1 runs in git's own sha1dc code on both sides. The host is stateless: the guest
sends the part of its `SHA1_CTX` that lives between updates (112 bytes: length, chaining value, partial block, and the
collision flags) with the data, and gets it back. `found_collision` comes back to the guest, so git's own
`git_SHA1DCFinal` still dies on a collision. `check.mjs` hashes git's `t/t0013/shattered-1.pdf` through the wasm
module and expects the collision flag.

**Fallback.** On any channel error (no listener, a short read or write, a reply with status -2), the guest computes
locally with git's own code. A channel error turns native functions off for the rest of that process. The host's
limits (frame size, source cache) are -2 replies, not dropped connections.

## Build

Needs zig 0.16.0 (checked), curl, and on macOS `llvm-strip` (Homebrew `llvm`) for a stripped guest binary.

    tools/nativefn/build.sh            # host and guest
    node tools/nativefn/check.mjs <a git repo> build/nativefn/git-pristine/t/t0013/shattered-1.pdf

`build.sh` downloads git v2.54.1 and zlib 1.3.2 (URLs and sha256 pinned in the script) into `build/nativefn/` and makes:

- `src/nativefn.wasm`: `host.c` + git's `diff-delta.c` and `sha1dc/` + zlib, wasm32 (gitignored);
- `build/nativefn/git`: git v2.54.1 with `git.diff`, static aarch64-linux-musl (gitignored);
- `build/nativefn/check`: the host C built natively, the reference `check.mjs` compares the wasm module with
  (every object's SHA-1 against its id, crc32 against node:zlib, deflate/inflate/delta bytes against native).

`git.diff` is regenerated from an edited copy of the pristine tree with `mkdiff.sh`.

## Enable

1. `NATIVE_FN=1` in the Worker's vars (`.dev.vars` locally). Without it, or without a built `src/nativefn.wasm`
   (`fetch-kernel.sh` puts an empty placeholder module there), nothing listens on port 5555 and nothing changes.
2. Put the guest binary in a VM: `PUT /run/<vm>/file?path=/home/user/kwgit/git` with the bytes as the body
   (RUN_TOKEN; at most 32 MiB), or bake a golden with `tools/nativefn/golden.sh <name>`.
3. Run it with `GIT_EXEC_PATH=/home/user/kwgit /home/user/kwgit/git ...` (subcommands must find this git, not
   Alpine's). For `clone`/`fetch` over https, link Alpine's `git-remote-https` into that directory (golden.sh does).
   `GIT_KW_NATIVE=0` turns native functions off for one command; `GIT_KW_ZSCAN=0` and `GIT_KW_IPINFLATE=0` turn off
   only index-pack's first and second pass (for measurements).

`/run/` reports per-command host counters as `nativeFn` (frames, bytes, per-op calls, host ms, `refused`; the
isolate-wide peaks `srcPeak`, `srcAllPeak`, `openPeak`, `memPeak`).

**Delta threads.** The guest git's default is one delta thread. `git config pack.threads N` (or `-c pack.threads=N`)
in the guest runs N `find_deltas` threads; each opens its own connection, and the VM's isolate serves all of them,
each with its own wasm instance. The isolate serves at most 3 connections at once (`MAX_OPEN` in `src/nativefn.ts`;
`pack-objects` keeps its own open while its threads run, so `pack.threads=2` is the most that are all served) and all open connections together keep at most 32 MiB
of delta sources (`SRC_CAP_ALL`). A connection past `MAX_OPEN` is closed at once and that thread runs git's own code.
The host runs every connection on the isolate's one JS thread, so threads only overlap the guest's own work: see
Measured. Packs with N > 1 are valid but not byte-identical to N = 1 (git splits the object list per thread).

The e2e stage: `./e2e.sh --nativefn --only nativefn` (forced repack of commander.js with native on and off: same pack
sha256, stock `git fsck --full` rc 0, 7,640 objects reachable from master a5a7dc08, host counters only when on; then
`pack.threads=2` with native on: rc 0, fsck rc 0, 7,640 objects, 4 connections, none refused, window frames > 0).
`NATIVE_FN=0 ./e2e.sh --nativefn --only nativefn` shows it failing with the host side off.

## Measured (local `cf dev`, 96 MiB guest, 2026-11-30)

Wall ms of the `/run/` command, fresh VM per trial, n=3 each (median, range). "ours" is git v2.54.1 with `git.diff`
(`GIT_KW_NATIVE=0` off, `1` on); stock is Alpine's git 2.54.1 (also SHA1_DC). Host: Apple git 2.50.1 on the laptop.

| workload | stock | ours, off | ours, on | host |
| --- | ---: | ---: | ---: | ---: |
| A: commander.js `repack -a -d -f --depth=50 --window=10` | 35,731 (34,995-37,681) | 30,171 (29,643-31,972) | 3,983 (3,724-4,299) | 1,626 (1,405-1,631) |
| B: ivarvong/mpl `repack -a -d` (docs/repack knobs) | 4,173 (4,158-4,198) | 4,114 (4,110-4,187) | 1,465 (1,242-1,494) | 250 (245-306) |
| C: `git clone https://github.com/ivarvong/mpl` | 27,460 (27,406-30,007) | 29,485 (29,377-31,833) | 12,715 (12,515-13,363) | 5,166 (5,083-5,818) |

Pack sha256 was identical for stock, off and on in every A and B trial; stock `git fsck --full` rc 0 in all.

### Delta threads (local `cf dev`, 96 MiB guest, 2026-12-01)

`repack -a -d -f --depth=50 --window=10` on bare copies of commander.js (7,874 objects) and ivarvong/mpl (4,186
objects), native on, guest `pack.threads` 1, 2, 4, 8 in one fresh VM per trial (fresh copy per run), n=3, wall ms of the
`/run/` command, median (runs). 4 and 8 ran with `MAX_OPEN` 4 (since lowered to 3). Host: Apple git 2.50.1 on the
laptop, median of 3, `pack.threads=1` / default: commander 866 / 345, mpl 1,694 / 571.

| pack.threads | commander.js | pack bytes | ivarvong/mpl | pack bytes | refused |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 2,653 (2,552-5,306¹) | 2,870,275 | 3,697 (3,659-3,954) | 26,357,389 | 0 |
| 2 | 2,576 (2,563-2,580) | 2,870,275 | 3,631 (3,623-3,770) | 26,362,459-26,363,164 | 0 |
| 4 | 4,540 (4,526-4,552) | 2,870,572-2,877,521 | 7,835 (7,747-7,926) | 26,368,459-26,376,372 | 1 |
| 8 | 17,742 (17,510-18,215) | 3,277,385-3,340,089 | 24,629 (15,927-24,902) | 26,365,241-26,404,225 | 5 |

Stock `git fsck --full` rc 0 with every object in every run. `pack.threads=1` is byte-identical to Alpine's git in
the same VM (commander 23,554 ms, mpl 36,740 ms). Two threads save 3% and 2%, inside run-to-run spread; past
`MAX_OPEN` the refused threads run git's code in the guest and the pack loses deltas.

¹ ran while the laptop was also type-checking this repository.

## Limits

- Tested on small repositories only (commander.js, ivarvong/mpl). Nothing larger than guest RAM.
- Frames are at most 4 MiB; bigger objects, hashes and crcs are computed in the guest. Each connection may keep at
  most 16 MiB of delta sources (`SRC_CAP` in `src/nativefn.ts`); past it the guest indexes those objects itself.
- The host cache lives outside the kernel snapshot. A checkpoint taken while a git process has an open connection is
  not handled: after a restore that connection is gone and the process falls back to local code. Not tested.
- Several delta threads are slower than one past 2 (a thread whose connection is refused computes in the guest) and
  no faster at 2 (see Measured). Each open connection's wasm instance grows to about 37 MiB on these repositories
  (`memPeak`, measured: 37,617,664 B for one, 81,330,176-102,432,768 B for three, 129,499,136 B for four), which is why
  `MAX_OPEN` is 3; even 3 is more than a 128 MB isolate that also holds a VM can spare. Keep `pack.threads=1` in
  production.
- Any process in the guest can connect to port 5555. The listener only computes on bytes it is sent, but it costs
  host CPU and up to the caps above in memory per connection.
- While any connection is open the guest clock step is 0.005 ms instead of 0.05 ms (`OPEN_STEP_MS`); `vclock` is
  per isolate, so other kernels in the same isolate see it too.
- The guest build replaces `memset` with a wide-store version (zig's static musl `memset` stores bytes, slow under
  the interpreter). That applies with native functions on and off.
- Not run in production.

## Licence

This directory is not all MIT. `git.diff` is a patch to git and its new files `kw-native.c`/`kw-native.h` are part of
git: GPL-2.0. `host.c` (its `kw_window` mirrors git's `try_delta`) and the `git-compat-util.h` stand-in (mirrors
git's definitions) are GPL-2.0-only, as marked in their headers. `build.sh`, `check.mjs`, `check-native.c`,
`mkdiff.sh` and `golden.sh` are MIT like the rest of the repository. The two build outputs are not in git, like
`src/unkernel.wasm`: `src/nativefn.wasm` combines git's `diff-delta.c` (GPL-2.0), sha1dc (MIT), zlib (zlib licence)
and `host.c`, so it is GPL-2.0; the guest git binary is GPL-2.0. A deploy with `NATIVE_FN=1` bundles
`src/nativefn.wasm`; its source is git v2.54.1, zlib 1.3.2 and this directory.
