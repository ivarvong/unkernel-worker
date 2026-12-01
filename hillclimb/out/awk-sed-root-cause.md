# awk/sed 472×: root cause and GNU-sed A/B

**Local miniflare only** (127.0.0.1:8793, America/New_York, 30 Nov 2026, evening). **Not** production Cloudflare.

## Root cause

The 472.7× (shell_awk_sed p50 10909 ms vs native 23.079 ms) is **not** an interpreter-per-insn anomaly, and it is **not** idle/timer/DO I/O/fork tax. It is a **userspace and baseline mismatch**, plus a much heavier `sed`.

### What the two sides actually run

- Native baseline in `native.json` used **mawk 1.3.4** (`/usr/bin/awk`) + **GNU sed 4.9**. Host `gawk` was not installed when that baseline was taken, so `native-bench.mjs` fell back to mawk. A quiet-machine re-measure this evening: mawk pipeline p50 **23.127 ms** (matches 23.079). Fair native **gawk 5.2.1 + GNU sed 4.9** is p50 **50.293 ms** (5 repeats; identity `2\n2`).
- Guest `awk` is **already GNU awk 5.3.2** (`/usr/bin/awk -> gawk`) because `setup-guest` installs `gawk`. `shell_awk_sed` and `shell_gawk_sed` are the same binary, which is why they tied (~10909 vs 10720).
- Guest `sed` was **busybox sed** (`/bin/sed -> /bin/busybox`), not GNU sed. Native used GNU sed. That is the mismatch that actually moves time.

The awk program aggregates on `$8`, which with `FS = "[ =]"` is the literal field `t` (one key). Identity `2\n2` is `wc -l` of that two-line report. The work is two 28,099-line / 2.1 MiB scans plus one sed rewrite, not a huge in-memory map.

### Guest instruction counts vs native (valgrind Cachegrind I-refs)

This box has **no hardware PMU** (`instructions` / `cycles` are `<not supported>` even with sudo). Native counts are valgrind Cachegrind `I refs` (x86_64). Guest counts are `KWEMU_STATS` `icount` on a local stats JIT=0 kernel (sha `7c5c97ea…`). Stats-kernel wall times are **not** A/B numbers.

| work | guest aarch64 icount | native x86_64 I-refs | guest/native insns |
|---|---:|---:|---:|
| gawk file | 408,117,600 | 368,398,558 | 1.11× |
| GNU sed 4.9 file | 112,955,322 | 93,881,558 | 1.20× |
| 2×gawk + GNU sed (full pipeline) | 931,931,708 | 832,224,199 | 1.12× |
| busybox sed file | **760,760,105** | (no native busybox sed) | **6.73× vs guest GNU sed** |
| 2×gawk + busybox sed (original suite) | 1,580,064,569 | — | 1.70× vs the fair GNU-sed pipeline |

2×gawk + busybox sed = 408.1M×2 + 760.8M = 1,577M, matching the measured 1,580M suite icount. 2×gawk + GNU sed = 929M, matching 932M.

**Busybox sed executes 6.73× more guest instructions than GNU sed 4.9 on the same script and file.** That is the extra work. strace: busybox sed did 2052 `read`, 1998 `writev`, and **504 `mmap` + 504 `munmap`** (~one map/unmap per 4 KiB page of the 2.1 MiB file). gawk did 516 `read` (~4 KiB stdio) and 14 `mmap` / 1 `munmap`. GNU sed is in the gawk class by insn count.

### Per-insn rate, flushes, and non-CPU wall

On the shipped JIT=0 pin (a039a644), `/usr/bin/time` on the suite command (busybox sed, this evening, `/data`): real 9.43–9.84 s, user 9.38–9.79 s, sys 0.01–0.02 s. **Wall is CPU.** The same pipeline from `/tmp` is 9.68–9.93 s (identical). `cat` / `dd bs=4k` of the 2.1 MiB file is ≤3 ms (~0.8–1.4 GB/s) on both `/data` and `/tmp`. Host round-trips, block I/O through the DO, timers, and idle are not the 7–10×.

KWEMU_STATS on the original suite command: decode 0.001% of insns, slow TLB 0.054%, one nursery reset, 19,082 decodes, 834,094 revalidations, 160,451 walks. Not a decode-cache or full-softmmu-flush story. MIPS 142.5 on that run, 123–175 on the split stages — the same band as multifile gcc (~159 MIPS, 1.427B insns in 9.0 s).

So: the emulator is not ~8× sicker on this bench. The guest simply runs ~1.70× more instructions when `sed` is busybox, and the published 472× used a 23 ms **mawk** native baseline against a **gawk + busybox sed** guest.

## Fix (userspace, not kernel) and local A/B

Installed GNU sed 4.9 in the existing `hc1` guest (`apk add sed`; `/bin/sed` becomes GNU sed, packages persist on this VM). Identities still `2\n2`. **Shipped pin `worker-kernel-a039a644`**, local miniflare, 3 repeats, 30 Nov 2026 22:56–22:58 America/New_York.

| bench (jit0 pin a039a644) | p50 cmdMs | runs (ms) | identity |
|---|---:|---|---|
| shell_awk_sed (GNU sed) | **6761** | 6761, 6919, 6512 | `2\n2` |
| shell_gawk_sed (GNU sed) | **6569** | 7023, 6569, 6497 | `2\n2` |
| shell_gawk + **busybox** sed (control, same session) | **9748** | 9748, 9756, 9705 | `2\n2` |
| GNU sed only | 698 | 698, 726, 686 | — |
| busybox sed only | 3575 | 3575, 3512, 4480 | — |
| gawk only | 2836 | 2807, 2973, 2836 | — |

Same-session delta, suite command: **9748 → 6569 ms (−32.6%)** by switching `/bin/sed` to GNU sed. busybox sed alone is 3575/698 = 5.12× slower than GNU sed (insn ratio 6.73×; busybox sed also ran at higher MIPS).

Earlier published suite p50 (15:47–15:56, busybox sed) was 10909 / 10720. This session's busybox control is 9748 (machine quieter). Prefer the same-session 9748→6569 A/B over a cross-session 10909 comparison.

Slowdown vs native (local, not prod):

| guest | vs mawk 23.127 ms | vs gawk+gnused 50.293 ms |
|---|---:|---:|
| original published 10909 (busybox sed) | 472× | 217× |
| this-session busybox sed 9748 | 421× | 194× |
| this-session GNU sed 6569 | 284× | **131×** |
| gawk only 2836 / 24.715 | — | 115× (file vs file) |
| GNU sed only 698 / 8.915 | — | 78× (file vs file) |

131× vs a fair gawk+GNU-sed native is still about 2× the 59–66× of gcc/jq. That remainder is mostly **two gawk passes** (2×2836 ms) against a very fast native gawk, not a kernel flush bug. A 2× interpreter win would still require a compiled path (see AOT scope). No kernel change was shipped.

What was **not** the fix: full TLB/decode-cache flush on exec/ASID, cheaper fork, idle/timer waits. Those paths are not where the 11 s went.

Recommended harness change: `apk add sed` in `setup-guest.mjs` (alongside `gawk`), and record native **gawk and mawk** separately in `native-bench.mjs` so this cannot happen again. That does not change the kernel or the Worker pin.

## Ship / production

- **No kernel PR, no new worker-kernel release, no pin change.** Pin remains `worker-kernel-a039a644` (unkernel `e160849` / main `6350e95`, worker main `d53a790`).
- Draft PRs worker #1/#2 and unkernel #1 were not touched.
- **unkernel-redis-poc was not deployed.** This is a guest-package / baseline finding, not a runtime ship. No production CI-suite or Redis PING numbers were taken, and none are invented. No other Workers, buckets, or DOs were touched.

## AOT scope (separate)

Goal: translate hot guest code (cc1, jq, …) **offline** to wasm, ship it as a bundled module in the Worker, dispatch by guest **physical page + content hash**, fall back to the decoded-op interpreter.

**Estimated win**, from already-measured decoded vs compiled costs (unkernel `.agents/a64/performance.md`, 2026-11-20): decoded tier 25–30 host cycles / 49–54 host insns per guest insn; compiled modules **10–12 cycles / 17 host insns**, about **2.4× cheaper** (time-share vs instruction-share 2.5–3.6×). On this pin, `kw_run` is 87–90% of gcc/jq host samples. If every retired insn hit AOT, wall ≈ 10–13% + (87–90%)/2.5 ≈ **46–49%** of today, about a **2.0–2.2×** end-to-end cut — that is the ≥2× class, and **only** if hit rate is essentially 100%. An 80% hit rate (typical of a JIT compiled share) is more like 1.6–1.7× wall. gcc/jq are already interpreter-bound (`execGeneric` 0.14–0.49%, decode 0.001–0.49%); AOT helps by *executing* those integer/mem/branch ops as real wasm, not by skipping generic/decode.

**Blockers**

1. **No runtime compile in workerd.** The module must be produced offline and embedded in the Worker asset. `WebAssembly.compile` from bytes is unavailable; `jit: false` already.
2. **Self-modifying code and kernel stores into text.** The interpreter already tracks marked code pages and retires exec-TLB generations on stores. An AOT entry must be dropped (or ignored) when the page hash no longer matches; fallback to `runOps`. Misses on the first write after a hit window.
3. **ASLR / relocation.** Dispatch must key on **physical page + hash of the 4 KiB contents** (or a content-addressed cache), not guest VA. Position-dependent A64 (ADR/ADRP, literal pools, jump tables) has to be either emitted with relocation against the guest VA at first map, or generated VA-independent (hard). A hash hit at a new VA is not enough if the translation baked in old addresses.
4. **Page-hash validation** on every exec-TLB fill (and after resume from a slice): compute or compare a 4 KiB hash before entering AOT. Must be cheaper than a miss; a weak hash risks executing the wrong page.
5. **Bundle size.** cc1 and jq together are a lot of text. Shipping every executed page of cc1 would be many megabytes of wasm, against Worker limits and the 10.6 MiB kernel we just shrank. A practical design stores only a **hot-page corpus** measured from the CI suite, not the whole binary. Cold pages stay interpreted.
6. **Module / isolate limits.** One wasm module per page vs one module with a function per page: V8 function count, compile-at-isolate-start time, and memory imports must match the kernel's 175-page (or current) memory. Linking AOT into the same module as the kernel is simpler for memory sharing and harder for rebuilds; a second module sharing memory is the Worker-legal shape, but still cannot be compiled from bytes at runtime — it has to be imported at isolate start.
7. **Coherence with the existing op cache.** AOT and `runOps` already share the exec-TLB generation scheme; an AOT miss or a stale hash must enter the same revalidation path. SMP (off in the Worker) would need per-CPU or shootdown rules.
8. **Kernel vs user, and pin versioning.** A corpus built against musl/gawk/cc1 of alpine build N is invalid on N+1. The AOT blob has to be pinned next to `worker-kernel-*` and rebuilt when the distro or the guest toolchain moves.

This is a different product from “hillclimb the interpreter.” It is the realistic way to get ≥2× on workerd, but it is an offline toolchain plus a dispatcher, not a small patch.

## Artifacts (local)

- `hillclimb/out/awk-guest-stages.json` — jit0 stage times, `/data` vs `/tmp`, strace
- `hillclimb/out/kwemu-awk-sed.json`, `kwemu-awk-sed-split.json` — icounts
- `hillclimb/out/awk-sed-gnused-ab.json` — jit0 GNU vs busybox A/B
- `hillclimb/out/native-awk-perf.json`, `native-awk-gawk-repeat.json` — native p50 + valgrind I-refs in the Cachegrind err files under `/tmp/cg-*.err`
