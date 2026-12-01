# Exceptional-CPU pass: profile and ceiling

**Local miniflare only.** Numbers below were taken on this box at 127.0.0.1:8793 (inspector 9241), America/New_York, 30 Nov 2026. They are **not** production Cloudflare numbers.

**Goal:** a large, real CPU win on the CI suite (hello / multifile gcc, tar+gzip, awk/sed, jq) and micros — aim for ≥2× on interpreter-bound work. The earlier JIT=0 ship (size −3.52%, CPU/boot/memory a wash) was not enough.

**Verdict:** ≥2× is **not reachable** on workerd with the decoded-op interpreter. No structural change was shipped. No PRs, no new release pin, no production deploy.

Pinned kernel remains `worker-kernel-a039a644` (KWEMU_JIT=0, 10,588,414 B, sha256 `a039a644c159699300b951a8ae2b1bbd1f97aeb7981474c7a17f414149c1ed54`, built from unkernel `e160849`, worker main `d53a790`, unkernel main `6350e95`). Draft PRs worker #1/#2 and unkernel #1 were not touched. No other Workers, buckets, or Durable Objects were touched.

---

## 1. Host time profile (shipped JIT=0 pin a039a644)

V8 CPU profile, 100 µs sampling, evening of 30 Nov 2026 (America/New_York). `runOps` / per-kind handlers / `execGeneric` are **inlined into `kw_run`** on this pin, so V8 cannot split time by decoded-op kind. Leftover helpers stay visible. Single-run `cmdMs` (not suite p50).

| workload | cmdMs | bootMs | kw_run self | kw_run incl | decode.exec (execGeneric class) | translate | load/store slow | generic FP | kernel | JS (incl. idle) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| multifile gcc (cc1+as+ld+run) | 8647 | 131 | 90.35% | 91.54% | 0.49% | 0.23% | 0.17% | 0.02% | 3.38% | 4.96% (idle 4.44%) |
| jq ident 1 MB | 3217 | 110 | 89.09% | 89.57% | 0.14% | 0.09% | 0.16% | 0.00% | 5.27% | 5.07% (idle 3.74%) |
| jq filter 1 MB | 2434 | 125 | 86.79% | 87.37% | 0.16% | 0.08% | 0.18% | 0.04% | 8.00% | 4.52% (idle 2.35%) |

Identities on these runs: multifile `-931534592`; jq filter length `21363`.

Dispatch, flag/NZCV materialization, and the inline TLB fast path all live inside the `kw_run` 87–90% bucket. They cannot be timed separately on this binary. Official no-JIT harness costs still apply: 25–30 host cycles, 49–54 host instructions, 0.30–0.39 mispredicts per guest insn, almost all at the one `br_table`; dispatch head 14 host insns, simplest handlers ~25 more (unkernel `.agents/a64/performance.md`, Per-unit costs, 2026-11-20).

---

## 2. Decoded-op counts (local stats kernel — not for timing)

A local-only `KWEMU_STATS=1` JIT=0 kernel (10,594,898 B, sha256 `7c5c97ea…`) plus a `/run` hook reading `kw_cpu.stats` at offset 176 (validated: uname `histSum` ≈ `icount`). Wall times on this kernel are **not** A/B numbers and were not used as such.

| | multifile gcc | jq ident 1 MB | jq filter 1 MB |
|---|---:|---:|---:|
| icount | 1,426,590,401 | 567,551,533 | 428,163,051 |
| generic ops | 0.160% | 0.034% | 0.051% |
| decode / insn | 0.043% (613,357 decoded) | 0.001% (7,604) | 0.002% (7,822) |
| slow TLB lookups | 0.050% | 0.001% | 0.002% |
| exec insns / block entry | 9.23 | 5.88 | 5.61 |
| decoded length / entry | 16.76 | 9.84 | 9.41 |
| class: mem (ld / st) | 26.25% (18.56 / 7.69) | 28.58% (17.34 / 11.25) | 31.44% (19.64 / 11.80) |
| class: flag ALU | 15.07% | 8.75% | 9.33% |
| class: branch | 23.19% | 27.08% | 25.98% |

Top kinds, gcc: `bcond_x` 9.92%, `add_i` 9.32%, `adds_i` 8.22%, `movi` 7.45%, `mov` 7.43%, `ldr64_i` 7.06%, `add_rr` 3.32%, `cbz_x` 3.10%, `br` 2.87%, `addsub_r` 2.48%. Top 25 cover 87.5%.

Top kinds, jq ident: `mov` 13.08%, `add_i` 7.93%, `bcond_x` 7.80%, `br` 5.78%, `movi` 5.58%, `ldr64_i` 5.26%, `adds_i` 4.96%, `cbz_x` 3.78%, `ldp64` 3.67%, `stp64` 3.40%. Top 25 cover 92.1%.

Traces are short because of taken branches (executed length is about half the decoded length), not because decode is expensive.

---

## 3. Why ≥2× is not reachable (and what was not retried)

The only measured class of ~2× (actually 2.4–3.6× time-share vs instruction-share; 10–12 vs 25–30 host cycles) is **compiled wasm modules**. That path is off in the Worker: workerd cannot compile wasm from bytes; `jit: false`; `kw_host_jit_caps()` returns 0. Compiling the JIT out (the previous ship) shrank the bundle 3.52% and did not change CPU.

On this suite the remaining time is the inlined interpreter body, spread across already-specialized integer ALU, memory, branches, and flag ALU. There is no 50%+ bucket left to attack:

- `execGeneric` / scalar FP: 0.03–0.16% of insns, 0.00–0.49% of host time. Will not move gcc or jq.
- Decode / page-keyed op cache / superblocks: 0.043% of gcc insns, 0.49% time (`decode.exec`). Official bound (ASLR off, shared store not built, 2026-11-21) already said evicting decoded ops is not the bottleneck.
- TLB slow path / walks: 0.05% of gcc insns, 0.17–0.18% time. The inline fast path is already paid on every load/store (26–31% of insns). Larger TLBs were noise; per-site TLB in self-loops was slower.
- Dispatch: paid once per insn. If every `br_table` mispredict vanished, at most ~23% of `runOps` (~20% of wall). Threaded dispatch (`continue :sw`) was **2× slower** (`npx --version` 6.14 vs 3.66 s, `--no-jit`). Tail-call dispatch (`return_call_indirect`) was **about 2× slower**. Both rejected in `kwemu.md`; not retried (no new reason; workerd is still V8).
- Flag-ALU + B.cond fusion: already measured and reverted (fib −4.8%, sha −7.7%).
- Chaining interpreted blocks inside `runOps`: 2–4% slower on node rows.
- Interpreter op density: L1/L2 misses on ops bound a denser encoding below 5% of `runOps`.
- Lazy flags in the interpreter: untried here, but flag ALU is only 9–15% of insns and most of those flags are consumed by a nearby `bcond`. JIT-side lazy NZCV helped a register-only loop with many dead flag writes (1965 vs 1277 MIPS); compiled-exit NZCV materialisation was priced at ~3%. This is a few-percent ceiling, not 2×, and was not implemented (correctness-sensitive, not the biggest bucket).
- Register-in-locals for hot blocks: that *is* the JIT. Unavailable on workerd.

`performance.md` already lists the interpreter’s dispatch and op density under **Not worth revisiting**. This pass’s counts and V8 time profiles on the CI suite confirm that conclusion; they do not provide a new reason to retry the rejected designs.

---

## 4. Changes, PRs, release, production

| step | change | local delta | production delta | shipped? |
|---|---|---|---|---|
| (previous) JIT=0 kernel rebuild | compile JIT out of the Worker kernel | size −3.52%; CPU/boot/RSS wash | not deployed in that pass | yes: unkernel #4 → `6350e95`, worker #11 → `d53a790`, tag `worker-kernel-a039a644` |
| this pass | profile only; no interpreter change | n/a — no A/B | **not deployed** | no |

No new PRs. No new release asset. No pin change. **unkernel-redis-poc was not deployed** (deploy was authorized only after a measured CPU win). Production CI-suite and Redis PING numbers were not taken and are not invented.

Local JIT=0 baseline (unchanged; p50 cmdMs from 15:47–15:56 America/New_York, 30 Nov 2026, `hillclimb/out/jit0-comparison.json`):

| bench | jit0 p50 cmdMs | vs native |
|---|---:|---:|
| hello_gcc | 1138 | 44× |
| multifile_gcc | 9000 | 58.8× |
| targz (retry) | 4720 | 34.2× |
| shell_awk_sed | 10909 | 472.7× |
| shell_gawk_sed | 10720 | 464.5× |
| jq_ident_1mb | 3343 | 62.9× |
| jq_filter_1mb | 2849 | 65.8× |

Identities: hello `hello-hillclimb`, multifile `-931534592`, jq filter 1 KB `22`. Micro checksums matched native.

A 2× cut of those interpreter-bound rows would require something workerd cannot do today: compile and install wasm modules at runtime, or an equivalent of putting guest registers in wasm locals and specializing blocks offline into the shipped kernel (a different product: an AOT/trace cache baked into the asset, not a run-time JIT). That was out of scope for this pass and is the honest next lever if the ≥2× goal stands.
