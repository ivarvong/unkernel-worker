# Wave 2 on unkernel-aot2: undici with kwlibc git, and python3 in a 32 MiB AOT arena (2026-12-04 ~04:10–05:00 UTC)

Scope: account ivar-individual-account, Worker `unkernel-aot2`, deployed version `v0befbf9d`. There was **no new deploy**. All guests were 64 MiB, and no Cache API was used.

## Verdict
1. **Part A (undici, 43,388 objects, 20,141,691 B pack): partial, and there was one reset.**
   - `status`, `log -n 50` and `diff HEAD~50` ran in prod with output identical to the Linux arm64 container. Those were 19 requests in one DO isolate (`287ba41c`, isolateRun 1→19), with 0 memory-limit logs and 0 errors.
   - `fsck --full` gave the correct (empty) output once, with memEnd 85,917,696 B and no reset.
   - **A second `fsck --full` reset the DO isolate.** It ran with tighter pack limits (`packedGitLimit=8m`, `packedGitWindowSize=1m`, `deltaBaseCacheLimit=4m`) and reached memEnd 89,587,712 B. The reply said: `Durable Object's isolate exceeded its memory limit and was reset`.
   - The cause is not the pack limits. Native git on Linux has an RSS of 51.4 MB for fsck and 52–61 MB for repack on this repo. Wasm memory never shrinks, so 64 MiB of guest plus ≥ 52 MB of wasm-native git exceeds the ~128 MB isolate. This is analysed, not measured per allocation.
   - **I did not run `repack -a -d -f` in prod.** It would be the same reset or worse. undici fsck/repack needs the per-process cap on native memory (open finding from the prior wave) plus a smaller-memory path. Changing pack.* settings does not fix it.
2. **Part B (python3 in a 32 MiB arena with a profile-selected hot set): works locally, and is NOT in prod.**
   - Unmodified, dynamically linked Alpine 3.21.9 `python3` (ld-musl + libpython3.12 + math.so) runs in a **fixed 32 MiB memory (`512 512`, `MASK=0x01ffffff`)**. Cold functions are stubbed. Under node it gives `print(1)` → `1`, and `cpu_nohash.py` → sha `be753732231f`, **bit-exact**, in **3.385 s** (n=1). The Linux container takes 0.279 s, so the ratio is 12.1x.
   - **Hot set:** libpython keeps 2,496 of 9,723 functions and ld-musl keeps 235 of 1,887.
     - libpython goes from 11,701,898 B to **5,601,505 B** (−52%, 1.14 MB gzipped).
     - ld-musl goes from 1,734,212 B to 307,680 B (−82%).
     - It did **not** reach 1–3 MB, because the hot functions include the large eval loop.
   - **Not done: the `POST /aot` wiring and the prod runs** ran out of time. Two things block them:
     - The Loader host is the node runner and still needs a virtual FS. The ELFs read are `libpython3.12.so.1.0` (5.9 MB, which ld.so mmaps) and math.so. The files opened are `encodings/{__init__,aliases,utf_8}.py` and the script.
     - The bundle would exceed the Worker size: it is 8.56 MB gzipped today, plus about 1.2 MB of wasm and about 2 MB of gzipped libpython ELF. So the inputs must come from R2.
   - **Open risk:** node's process RSS was 462–565 MB, against a 128 MB isolate. It is unknown whether Workers' compile tiering keeps a 5.6 MB module inside 64 MiB. Only a prod run will tell.

## PROD vs LINUX ARM64 CONTAINER — undici, kwlibc `git.kwlibc.wasm` (4,233,312 B, `5be928b7…`)
- **Repo:** `nodejs/undici` @ `dd54d98c`, uploaded as pack, idx and packed-refs. The sha256 on PUT matched: pack `7098f4c2…`, idx `024b55fe…`. The repo was set up with kwlibc git (`init` + `reset --hard`).
- **Commands:** the same as `cmds.sh` on both sides: `core.deltaBaseCacheLimit=8m`, `packedGitLimit=32m`, `packedGitWindowSize=4m`, `pack.windowMemory=8m`, `pack.threads=1`.
- **Prod timing:** per-run = (HTTP wall at 21 reps − at 1 rep) / 20, each pair in its own request, n=3. The DO clock is frozen during native compute. The resolution is about ±15 ms per run, and one status pair came out negative.
- **Container:** `alpine:3.24` arm64, colima `pi-ci`, `--cpus 1`, git 2.54.1. Each number is the wall time of one run after a warm-up.

| command | prod per-run s [3 runs] | Linux s [3 runs] | prod ÷ Linux | output (prod = Linux) | prod wasm memEnd | Linux max RSS |
|---|---|---|---|---|---|---|
| `status --porcelain=v2 --branch` | **0.049** [−0.011, 0.067, 0.049] | 0.032 [0.0328, 0.0318, 0.0319] | ~1.5x (at resolution) | `3457d98207dda342` | 15.2 MB | 5.4 MB |
| `log -n 50 --format=…` | **0.052** [0.052, 0.113, 0.031] | 0.0032 [0.0031, 0.0032, 0.0033] | ~16x (at resolution) | `3591a7b7a4832b83` | 13.4 MB | 4.7 MB |
| `diff HEAD~50` | **0.133** [0.133, 0.007, 0.173] | 0.054 [0.0623, 0.0529, 0.0541] | ~2.5x | `a733b80bacf2de2d` | 28.6 MB | 10.8 MB |
| `fsck --full` | correct once (n=1, not timed); **the 2nd run reset the isolate** | 1.524 [1.528, 1.521, 1.524] | — | empty `e3b0c442…` both sides | 85.9 / 89.6 MB | 51.4 MB |
| `repack -a -d -f -q` | **not run** (would exceed memory) | 5.06 [5.36, 5.06, 5.05] | — | Linux: `in-pack: 43388`, `pack-b6e07849…` (deterministic over 3 runs) | — | 52–61 MB |

- **Earlier references:** WASI `git.wasm` repack took 67 s and the interpreted guest took 267 s. I could not compare against either, because repack was not run in prod.
- **Resets:** 1, the `a-fsck2` request at isolateRun 11 of isolate `1d517915`. benchA then started a fresh isolate `287ba41c` and ran 19 requests in it with a monotonic run counter, 0 memory-limit logs and saveErrors 0.

## LOCAL 32 MiB AOT vs LINUX ARM64 CONTAINER — python3 (Alpine 3.21.9, unmodified ELFs). PROD NOT RUN.
| config | `cpu_nohash` inner s | sha256(repr) | print(1) | arena peak mmap | notes |
|---|---|---|---|---|---|
| node, 32 MiB arena + hot set (`w32h`) | **3.385** (n=1) | `be753732231f` | `1`, rc 0, 0.221 s | 0x1771000 (region ends at 0x1e00000) | Mac M5 Pro, node 24.20 |
| node, 1 GiB, HOTREC profile build | 3.541 / 3.605 | `be753732231f` | `1` | — | instrumented |
| Linux container python3, same rootfs (chroot), `--cpus 1` | **0.279** [0.279, 0.274, 0.279] | `be753732231f` (same repr) | not timed (busybox `date` lacks %N) | — | |
| prod interpreted guest (earlier session) | 38.6 | | | | |
| **prod 64 MiB AOT** | **not run** | | | | |

**Module sizes** (B, then gzipped B, then sha256 prefix):

| module | full | hot set | hot gz | sha256 (hot) |
|---|---|---|---|---|
| libpython3.12 | 11,701,898 | 5,601,505 | 1,140,704 | `3b5144fee3db091f` |
| ld-musl | 1,734,212 | 307,680 | 93,173 | `12595a57601066a4` |
| math.so | 180,496 | 10,950 | 3,869 | `9a825ad7be5b075a` |
| python3.12 | 3,292 | 2,709 | 1,322 | `a7a29ea239aace09` |

## Mechanism (`experiments/aot-py64/`)
- **`aot4.py`** is py-fast's `aot3.py` with these changes:
  - `MASK` applies to the INLEA inline address and to `$ea`.
  - `MEMPAGES` and `PCLIM` (dispatch's cross-module bound, MASK+1) are parameters.
  - `HOTREC=1` adds a per-function `store8` at function entry, into a host-allocated byte map indexed by `(pc − text_lo) >> 2`.
  - `HOTSET=<json>` replaces every function that was never executed with `(call $untr pc) (unreachable)`. A cold hit therefore fails loudly with its pc. It never takes a wrong path.
  - SEM, setjmp and longjmp functions are always kept.
- **`run6.mjs`** is `run5.mjs` with `ARENA=32`, which sets this layout:
  - exe at 0x400000, brk ≤ 4 MiB
  - mmap first-fit in [0x900000, 0x1e00000)
  - ld.so at 0x1e00000
  - stack top at 0x2000000
  - gmap of 32 KiB
  
  It also adds the hot-map dump (zeroed on allocation; an earlier unzeroed run gave math.so 830 bogus entries) and records which files were opened.
- **The profile is two workloads**, `print(1)` and `cpu_nohash.py`, unioned. Any other Python program can hit a cold stub, so this is a benchmark artifact, not a general python3.

## Not done / gaps
- Part B is not in prod: no `/aot` python route, no R2 loading, no prod numbers, nothing tested against the 64 MiB isolate.
- Part A: fsck has no timing (n=1, untimed), repack was not run, and there was 1 reset.
- The small prod commands are at the resolution of the subtraction method.
- Container `print(1)` was not timed.
- The local python 32 MiB number is n=1.
- No native-memory cap was added.
