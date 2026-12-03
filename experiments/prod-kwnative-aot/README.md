# unkernel-aot2 in production: kwnative + kwlibc, git.wasm, and the AOT stack (2026-12-03, 14:41–15:22 UTC)

Account ivar-individual-account only. Worker `unkernel-aot2` only (unkernel-env, unkernel-mpl and unkernel-redis-poc were not touched). VM `kwn64`. All guests ran at 64 MiB (`memoryMiB: 64`, echoed back as `memoryMiB: 64` in every reply). No Cache API was used. Branch `prod-kwnative-aot` (bb6805c + the results commit) was pushed. No PR was opened.

## Verdict
1. **git.wasm in a 64 MiB guest: PASS, with 0 isolate resets.** Deploy v23677ce4 (pinned kernel 0ae9), 13 consecutive requests, all in VM isolate `bb8b8b17`. `isolateRun` counted 1→13, with `recycles 0` and `replays 0`. Measured with the host ms of `results[0].ms`, n=3:
   - commander.js: wasm index-pack **5.99 s** median, vs **30.3 s** for interpreted git (5.1x faster).
   - express: **9.03 s** vs **54.5 s** (6.0x faster).
   - When both clones got the same pack, the `.idx` matched. GitHub served different packs across runs; see the table.
   - The 64 MiB refusal works. `KWMEM=56` was refused with "needs 63,963,136 B, has 51,393,765 B free" (budget 67,108,864 B). git-wrap then fell back to the guest's index-pack, and the clone returned rc 0 in 30.9 s.
2. **kwnative + kwlibc runs in production, but it FAILS the 0-resets requirement.** Deploy vdcf54db8 uses the locally built kwnative kernel `b20ac666…`.
   - Every Linux-ABI program (jq, bsdtar, hello, syscost) ran as a wasm-native task: `native: true, abi: linux`, with 0 vsock frames and 0 Loader isolates. Outputs are bit-identical to the interpreted aarch64 tools.
   - **The DO isolate hit "Durable Object's isolate exceeded its memory limit and was reset".** It happened in 6 of 44 Suite-1 requests, and the VM isolate id changed **6 times in 33 benchmark requests** (2ced59be → c8e1f357 → 0a5ad6b6 → d59b2737 → 415b17b9 → e0273603).
   - The minimal repro is `bis-jq4`: 4 wasm-native `jq . 1MB.json` runs in one boot. A single run per boot passes.
   - For contrast, the pinned-kernel deploy had 0 resets in 13 requests, but that ran a different workload.
   - This is **not root-caused**. My analysis: `runLinux` (`src/native-wasi.ts:326-360`) awaits `WebAssembly.promising(_start_c)`, which never settles because exit_group never returns. So each exited program's Instance and Memory may stay reachable until the kernel is disposed, or longer.
   - **Do not ship NATIVE_EXEC=1 to a shared or production worker until this is fixed.**
3. **Suite 3 (AOT bench.c, Lua, python3) was not run in prod. None of it fits a 64 MiB guest as built** (measured, Mac native, `/usr/bin/time -l`, n=1):
   - bench.native max RSS is **97.1 MiB**. Its sha256 kernel alone hashes a 64 MB buffer.
   - lua.native running b.lua is **343 MiB**.
   - The AOT modules import `env.mem` with a minimum of 8192 pages (512 MiB) and use a 1 GiB arena mask (`0x3fffffff`).
   - The py-fast host RSS was 529–584 MB.
   - There is also no Worker-side host for these modules: run2/run3/run5.mjs are Node programs.
   - Under the "64 MiB guests ONLY" rule this suite needs smaller workloads and a 64 MiB arena build, so it is blocked rather than skipped. I did not upload these modules to R2.

## PROD vs NATIVE (n=3 medians)
**Suite 1** (kwnative deploy vdcf54db8, 64 MiB, VM kwn64):
- **Method:** one program per `/run`. The time is client HTTP wall minus the boot-only baseline `b-base` (0.88 s; 0.86/1.41/0.88), or minus `b-basep` (1.78 s, boot plus an interpreted bsdtar extract) for tar create.
- **Why HTTP wall:** the DO's own clock does not advance during native compute. `results[].ms` reported 1 ms for a full jq run, and 0–1 ms for 200k syscalls.
- **Resolution:** run-to-run spread of the baseline is about ±0.3–0.5 s.
- **Native column:** Apple M5 Pro laptop, macOS jq 1.7.1 and bsdtar 3.5.3 (the guest has jq 1.8.1 kwlibc, 1.8.2 Alpine, and libarchive 3.8.1). Endpoint security on this Mac slows file opens, so the native tar numbers are pessimistic.

| workload | prod wasm-native (kwlibc) | prod interpreted aarch64 | native (Mac) | wasm-native x native | wasm-native vs interpreted | output |
|---|---|---|---|---|---|---|
| syscall (getppid), 2,000,000 calls | **1.32 µs/call** (per-round 1.39 / 0.98 / 1.32) | – | 0.144 µs (0.042/0.144/0.154) | ~9x | – | – |
| `jq .` 959,294 B JSON | **0.91 s** (1.79/1.32/3.13 − 0.88) | 3.12 s (4.70/4.00/4.00 − 0.88) | 0.070 s | ~13x | 3.4x faster | sha256 `fee920453aa95c3e` (all 3 + native) |
| bsdtar xzf 4.18 MB tgz (400 files) + verify | 1.67 s (2.55/2.65/2.34 − 0.88) | 1.94 s (2.89/2.82/2.76 − 0.88) | 0.219 s (x only) | ~7.6x | 1.16x | tree sha `2e9660a34938b68d` both |
| bsdtar czf 4.7 MB tree | ≤0.3 s (1.89/1.83/2.09 − 1.78 = 0.11; below resolution) | 4.30 s (6.77/5.93/6.08 − 1.78) | 0.541 s | not resolvable | ≥14x | 4,164,132 B both |

- **Cold vs warm.** Every row above is "cold per boot": one program per request, and the modules were compiled at Worker load (bundled slots). Warm in-boot repeats are exactly what triggers the isolate reset, so I could not measure warm runs safely.
- In the reset-prone `s1-kwn-native-*` runs, bsdtar's two in-boot runs reported host ms of 515 ms then 1,671 ms. Those runs were not clean (the isolate was reset), so they are not used.

**Suite 2** (pin deploy v23677ce4, 64 MiB). Times are `results[0].ms`, host ms, which is valid here because the clone does network and disk I/O.

| repo | wasm index-pack (s) | interpreted git (s) | speedup | idx (wasm / stock) |
|---|---|---|---|---|
| tj/commander.js | 4.86 / 6.07 / 5.99 → **5.99** | 28.0 / 30.3 / 31.5 → **30.3** | 5.1x | e97b…/b05c…, b05c…/b05c…, b05c…/e97b… (GitHub served 2 packs: 4112 / 4152 KB) |
| expressjs/express | 8.42 / 9.15 / 9.03 → **9.03** | 51.5 / 54.5 / 68.3 → **54.5** | 6.0x | 8699…=8699…, 8699…=8699…, 7e6b…=7e6b… |

- WasmHost: in every request the first `git.wasm` run was `fetched` from R2 (`wasm/f5f1a0e9…`, 15,715,099 B) into a fresh Loader isolate. The second run was `cached`. `adm.need` was 38.8 / 47.2 MB against the 64 MiB budget.
- No native (Mac) git clone was timed. **x-native for Suite 2 is not measured.**

**Suite 3:** not run (see Verdict 3). **x-native and x-interpreted in prod are not measured.**

## Artifacts and API (so prod-runner can call the same things)
- **Endpoint:** `https://unkernel-aot2.ivar-individual-account.workers.dev`. It is behind Cloudflare Access: send header `cf-access-token: $(cloudflared access token -app=<url>)`, plus `authorization: Bearer $RUN_TOKEN` (RUN_TOKEN is in `.env`, mode 600, copied from 2026-12-02-unkernel-aot-fast).
  - Python's default UA gets a 403; send `user-agent: curl/8.7.1`.
- **Run:** `POST /run/<vm>` with `{"cmds":[...], "memoryMiB":64, "timeoutSec":600, "outMax":20000}`.
  - Check reply fields `isolate.id`, `isolateRun`, `recycles`, `replays`, `synced`, `disk.saveErrors`, `logs[]` ("isolate exceeded its memory limit"), and `results[i].{ms,code,out,wasmExec}`.
- **Upload:** `PUT /run/<vm>/file?path=<guest path>`.
- **Runner:** `pr.py run VM TAG CMD...` / `pr.py put VM LOCAL PATH` (in this folder and in `experiments/prod-kwnative-aot/`).
- **Kernel:** `kernel/kwnative-jit0.wasm`, 10,600,859 B, sha256 `b20ac66639fb4dca6e256b7a844a45180189dfd64e3583cf186c70278c03a74a`, banner `#1687a39a9afb`.
  - Built from unkernel dbdaf76, with Linux kw-arm64-user plus `wasm-run-wasm-native-processes` and `wasm-kwnative-…` git-am'd on top, `KWEMU_JIT=0 KW_SMP=0`.
  - It imports `unkernel.wasm_native_{copy,lookup,start,run,release}`.
  - **It is not released.** The deploy used an uncommitted `src/unkernel.wasm` plus `src/warm.ts` KERNEL_SHA, which are not in the branch (fetch-kernel.sh still pins 0ae9).
- **kwlibc tools** (`bin/`, sha256 in `bin.sha256`): jq `db1c5024…`, tar (bsdtar) `ac23f54c…`, sed `a144c453…`, gawk `4af6a87b…`, make `2cdc1b70…`, hello `996b6e13…`, spawn `0ca505da…`, syscost `b222a1aa…`.
  - These sit in bundled slots 00–07. The guest has them at `/data/wasm/lbin/*` and `/data/wasm/test/*`, and each boot runs `sudo sh /data/wasm/install.sh`.
  - kwrun is built from tools/wasmexec/kwrun.c with build-id `kwrun-native-v1` (`wx/`).
  - tcc failed to build: its download returned "tar: Error is not recoverable".
- **Workloads:** `wl/payload-1mb.json` (sha256 `469067…`) and `wl/tree.tgz` (`882c4c…`), at `/data/b/` in the guest. git.wasm is `f5f1a0e9…`, from 2026-12-01-unkernel-byref.
- **Deploy config:** `cloudflare.config.unkernel-aot2.ts` (committed). Copy it to `cloudflare.config.ts` before `npx cf deploy`. `npm run check` passed before both deploys (13 tests).

## Not done / gaps
- The isolate reset is not root-caused and not fixed. The next step is to record each run's `memory.buffer.byteLength` at release, drop `task.umem` and the instance on `wasm_native_release`, and settle `_start_c`. Then repeat `bis-jq4` to check for 0 resets.
- No Suite 3 in prod. No x-native for Suite 2. No warm in-boot Suite-1 numbers. The tar-create native-wasm time is below the method's resolution.
- The verify-native.mjs checks (hillclimb) were not run. They target local miniflare only.
