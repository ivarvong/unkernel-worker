# jq AOT chaining pass — kill write-up (local)

Published here for reproducibility. The verdict (do not ship bundled AOT as a CPU win) is unchanged. The wasm modules themselves are not in git; see sha256 in the Artifacts section and in `hillclimb/README.md`.

**Local miniflare only** (127.0.0.1:8793, inspector 9241, America/New_York). **Not** production. No deploy. No draft PR. Identities were checked; no numbers were invented.

Date of this A/B: 30 Nov 2026 23:51–23:52 EST (UTC-5). Kernel used for measurement: `hillclimb/out/unkernel-aot.wasm` sha256 `e39e972687d9e94245b79af18af259ceab7ba3cf3b452f495a86e213034bc848` (JIT=0, `-Dkwemu-aot`). After the run, the shipped JIT=0 pin `a039a644c159699300b951a8ae2b1bbd1f97aeb7981474c7a17f414149c1ed54` was restored on 8793. Reserved ports 8787–8792 / 16379 / 16380 / 9240 were not touched.

## Verdict

**Stop.** Combined wall vs the same-tree interpreter is **0.96× ident / 0.93× filter** (a small regression). That is below the 1.3× kill line and well below 1.5×. No design note, no DRAFT PR, no merge, no deploy.

The targeted diagnosis (~6 insns/enter, ~95M cross-module `kw_aot_enter` calls) was real, and (1) **did** fix it: insns/enter rose from ~6 to **127 (ident) / 91 (filter)** — about 21 blocks stayed inside the AOT module per kernel enter. That structural change **did not** translate into a wall-time win. (2) inline fast-path TLB was **already present** in the emitted blocks (`jitcore.tlbCheck`, used by every translated load/store in `a64/jit/mem.zig`); there was no separate TLB change to A/B.

## What was implemented

### (1) In-module block chaining (this pass)

The packer (`hillclimb/scripts/pack-chain.mjs`) still emits one wasm function per catalog block (same `emit.zig` bodies as the unchained prototype). `enter(id, x, cpu, irqp, jl)` now loops:

1. `call_indirect` the current block.
2. Read `npc` from `x[32]` (the epilogue already stores it).
3. On a handback (`code < 64`): if this is still the first block, return it to the kernel (`runOps` on that block). After a hop, refund the unexecuted tail into `jl` and return `code_done_stop` so the kernel re-looks up at `npc` (never `runOps` the wrong block).
4. On a side exit (`code >= 128`): refund the rest of **this** block into `jl` (the kernel must not refund against the first block's `ninsn`; we return `code_done_side` when leaving).
5. Binary-search a baked PC→`(fn_id, ninsn)` table (605 keys; corpus VAs are fixed, ASLR=0). Indirect branches and returns use the same table before a handback.
6. Return to the kernel on a successor miss, pending `*irqp`, or `jl` too small for the next block; otherwise charge `ninsn` from `jl` and loop.

Self-test (synthetic three-block chains, irq, budget, side-exit, mid-chain handback) is in `pack-chain.mjs` and ran at pack time. Packed module **418780** bytes (unchained **392292**, +26.5 KiB for the dispatcher). Catalog sha256 `ab2ca224ab2bb3e05f959d17d9b3118ec5c17609b7a5d08332c202c5bf404ebe` was **unchanged**, so the kernel was not relinked.

Each block still has its own prologue/epilogue (register spill/reload). A single mega-function with a module-local `br_table` over members (registers staying in locals) was **not** built; see disposition.

### (2) Inline TLB — already in the emitted code

`emitModule` / `mem.zig` already emit `tlbCheck`: tag compare on the software data-TLB, host address on a hit, `handBack` of that op on a miss (same test as `Cpu.load/storeChk`). The unchained AOT module already had this path. Adding “inline TLB” again would have been a no-op, so it was not a second A/B cell. The “same soft-TLB path” diagnosis still holds: AOT loads/stores do not go through a faster host path than the existing JIT fast path.

## A/B — chained vs interpreter (this session)

Same tree, 3 repeats, `aot: false` vs `aot: true`, guest `randomize_va_space=0` after the first command, then arm. Identities must match and did:

- jq ident 1 MB `sha256`: `c2c096fe1b1d8b7adcb084483f0162e5d47cc0845b6e65db6e3e532f646af8c1`
- jq filter 1 MB length: `21363`
- all command exit codes 0
- guest icounts agree to the usual ~0.2% cluster noise (two nearby icount values appear on both sides)

| workload | interp ms (3) | interp med | chained AOT ms (3) | AOT med | speedup | identity |
|---|---|---:|---|---:|---:|---|
| jq_ident_1mb | 3575, 3331, 3407 | **3407** | 3676, 3538, 3529 | **3538** | **0.963×** | match |
| jq_filter_1mb | 2487, 2540, 2476 | **2487** | 2671, 2727, 2662 | **2671** | **0.931×** | match |

Warm boot (not a paired isolate-start study): interp med 188 ms, AOT med 216 ms. First warmup boot after this worker start was 719 ms. AOT instantiateMs 0 (already warm). Invalidations 0.

### Chained AOT stats (median repeat)

| | ident | filter |
|---|---:|---:|
| aot.hits (kernel enters) | 4,411,934 | 4,521,783 |
| aot.insns | 560,848,280 | 413,072,005 |
| **insns/enter** | **127.12** | **91.35** |
| aot_insn_frac (coverage) | 0.9719 | 0.9588 |
| handbacks / hits | 0.274 | 0.262 |
| lookups | 7,343,739 | 7,748,881 |
| misses | 3,823,910 | 3,982,036 |
| hits/(hits+misses) | 0.5357 | 0.5317 |
| guest icount (that repeat) | 578,128,358 | 430,810,992 |

`hops` exported from the AOT module read back as 0 in `aotHostSnap` because `aotReset` / `resetHops` runs around the snap; that is an instrumentation bug, not a missing chain. The enter reduction is the real hop measure: previous unchained ident had ~95M enters at ~6 insns/enter; 95e6/4.41e6 ≈ **21.5 blocks per kernel enter**, which matches 127/6.

The drop in `hits/(hits+misses)` (97% → 54%) is **not** a coverage loss (`aot_insn_frac` stays ~96–97%). Chaining means many fewer successful `tryEnter` hits, while a chain that ends at a non-catalog PC (successor miss or mid-block handback) still does a kernel lookup that misses.

## Comparison to the unchained prototype (previous same-tree A/B)

Earlier the same day, same AOT kernel, unchained `enter` (one block per import, then return), 3 repeats, identities the same. Medians from that pass (local, not production):

| workload | interp med | unchained AOT med | speedup | insns/enter | hit rate | handback/hits |
|---|---:|---:|---:|---:|---:|---:|
| jq_ident_1mb | 3525 ms | 3422 ms | **1.030×** | ~6 | 97.6% | ~2.8% |
| jq_filter_1mb | 2685 ms | 2514 ms | **1.068×** | ~6 | 96.0% | ~2.8% |

Enters were ~95M (ident) / ~74M (filter). Guest icounts matched (~577–578M / ~431–435M). Bundle 392292 bytes.

**Chaining vs that unchained AOT is also a wall regression** (ident 3538 vs 3422, filter 2671 vs 2514), on top of being slower than the interpreter in this session. Cross-session interp baselines differ by a few percent (3407 vs 3525 ident); that noise is smaller than the missing 1.3×, and the same-session chained-vs-interp result is already <1×.

## Why chaining did not help wall time

The previous ~2× projection assumed compiled code at 10–12 host cycles/insn vs 25–30 in the decoded tier, once dispatch was “cheap enough.” This pass shows the expensive part was **not** the wasm-to-wasm import into `enter`:

- Cutting kernel crosses by ~20× (6 → ~90–127 insns/enter) left wall time the same or worse.
- Each chained hop still pays the **per-function prologue/epilogue** (reload/spill of used registers) plus `call_indirect` plus a 605-key binary search implemented as a `br_table` of i64 constants. That dispatcher is heavier than the kernel’s existing catalog lookup + import, which is why chained can lose to unchained.
- Loads/stores already take the software-TLB fast path and hand back on a miss. A mid-chain TLB miss or partial/unsupported op now exits to the kernel (`code_done_stop` at a mid-block PC), which then often **misses** the catalog (entry PCs only) and interprets a newly decoded tail block. That shows up as the jump in counted handbacks (2.8% → 27% of hits) and in lookup misses. The unchained path handed the op back **inside the original block** and finished the rest in `runOps` without that extra decode/miss churn.
- Coverage is already ~97%. There is no large remaining interpreter-insn bucket to steal.

So the host time is still dominated by work **inside** a translated block (TLB, ALU, spill) and by how we transfer between short blocks, not by the kernel import itself.

## Disposition

1. **Do not ship, do not merge, do not draft a PR.** The kill rule applies. Leave the prototype sources and corpus in this worktree as local experiments; they are not a product path on the present evidence.
2. **Do not generalize to other workloads** (per-workload corpus selection, ASLR/relocation) until a jq prototype actually wins. Those problems are real (libc pages in the corpus, VA-baked ADR/ADRP) but are moot if chained AOT is slower than the interpreter on the workload it was built for.
3. **Only remaining structural lever** if someone revisits: emit **one** module-local function (region-style `loop` + `br_table` over the 605 members) so guest registers stay in wasm locals across direct/fallthrough successors, with a cheap index (not a 605-way const search) and first-block-accurate handbacks. That is a substantial emit rewrite (`max_members` is 16 and the live block cache cannot hold 605 decodes as a JIT region). Given this pass, expectations should be modest: prologue/epilogue is one cost, but the software TLB and short-block shape remain, and even a clean mega-function is unlikely to be a reliable 1.5× (the unchained ceiling already measured was ~1.07×).
4. **Shipped pin unchanged.** `src/unkernel.wasm` is again `a039a644…`. Chained module kept at `hillclimb/out/jq-aot-corpus/jq-aot.wasm` (sha256 `eccf78d02d73cb58afbb7165edeca8babaa7ada816886989d64c94239b47b942`). Unchained module saved as `jq-aot-unchained.wasm`.

## Artifacts (local)

- `hillclimb/out/jq-aot-chain-ab.json` — full 3-repeat A/B for chained vs interp
- `hillclimb/out/jq-aot-chain-ab.log` — console log
- `hillclimb/scripts/pack-chain.mjs` — dispatcher packer + self-test
- chained `jq-aot.wasm` — **not committed**, 418780 bytes, sha256 `eccf78d02d73cb58afbb7165edeca8babaa7ada816886989d64c94239b47b942`
- unchained `jq-aot.wasm` — **not committed**, 392292 bytes, sha256 `ccd3b2bec127dfd2e4ec6a47dda10fbc6a40e085104bf95b4c5588029aea132d`
- `hillclimb/out/unkernel-aot.wasm` — measurement kernel, **not committed**, not a ship pin, sha256 `e39e972687d9e94245b79af18af259ceab7ba3cf3b452f495a86e213034bc848`
