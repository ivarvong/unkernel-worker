# kperf Phase 1 data (local cf dev, M3 Max, 2026-11-29)

Kernel: the kprof bundle `9cc9882b` (0057 + 0059, kwemu with kprof v2) unless noted; counters from a `-Dkwemu-stats`
build of the same tree (`70bdf8dd`, adds the `kw_debug_stats_ptr` export only). Host counters: `js/core/kperf.ts`
(off unless `/run/` gets `kperf: true`, local only). VM ids `kp2-*`, worker `unkernel-kp2`, port 8971.

Workloads (VM kp2-node, 112 MiB, 1 GiB swapfile + zswap; node v26.13.1 from the guest's shim):
`node -e 0` x10; `npm install` of 8 deps (23 packages, `--prefer-offline`, warm cache); `tsc -p .` (typescript
5.9.3, 24 generated files, 48 outputs); mpl 8befb5c `node test/rc-svg.test.ts`. WordPress: golden
wp-7.1.5-p1000-s1, 96 MiB, c1, n=50 after 20 warm-up (VM kp2-wp).

Baseline wall times and guest instructions (base bundle, async reads):

| workload | wall | guest insns |
|---|---|---|
| node -e 0 (runs 2-10) | 2.03-2.14 s | 276-282 M |
| npm install | 22.0 s | 2.40 G |
| tsc | 78-82 s | 9.42 G |
| mpl rc-svg | 23.9 s | 3.59 G |
| WordPress 96 MiB | 0.456-0.479 req/s, mean 2089-2194 ms | ~25 G per bench command |

**Noise warning.** The Mac was shared (load 15-25). The same WordPress bench later ran at 1.08 req/s (mean 926 ms,
twice) with the same guest work: kprof samples show the guest executing ~277 M insns/s instead of ~127 M. macOS moved
the workerd thread between core types. Instruction counts are exact; wall-time A/Bs below are interleaved and repeated.

## (a) Share of guest instructions by leaf function (kprof, period 100k, instruction-sampled)

Symbols: Alpine 3.24 musl-dbg, php84-dbg, openssl-dbg (nm), else the guest's own tables. WordPress: last 100 s of
the bench (the measured requests only; startup has mariadb's RSA keygen).

| workload | libc string (memcpy/memmove/memset/memcmp/bcmp/strlen/strchr/str*cmp/memchr) | malloc (musl mallocng) | zlib | hashing |
|---|---|---|---|---|
| node -e 0 x10 | 0.90% (memcpy 0.31, memset 0.14, memcmp 0.12, memmove 0.11, strlen 0.06) | 3.31% | 0 | 3.56% (V8 StringHasher 1.05, PerfectKeywordHash 0.51) |
| npm install | 2.02% (strcpy 0.48, memcpy 0.33, strlen 0.31, memset 0.19, memchr 0.16, memcmp 0.15, strcmp 0.14) | 3.50% | 0.44% (inflate_fast) | 2.69% |
| tsc | 0.48% | 1.86% | 0 | 1.48% |
| mpl rc-svg | 1.09% (memmove 0.57) | 1.24% | 0 | 1.12% |
| WordPress | **5.90%** (memcmp **2.71**, memcpy 1.42, memchr 1.06, bcmp 0.32, memset 0.14, memrchr 0.14) | 0.20% | 0 | 4.87% (zend_hash_* table ops; the hash function itself, zend_hash_func, 0.48%) |

musl's memcmp, memchr and str* are C byte/word loops (only memcpy/memset are asm). Outline atomics (libgcc
`__aarch64_*`): 0.01-0.24%. ld.so: 0.02-0.40%. Node's biggest leaves are V8 internals (scanner, GC marking,
LoadIC) and 12% `[anon]` (V8 JIT code); PHP's are the Zend VM (execute_ex, handlers).

## (b) Kernel vs user time (V8 CPU profile of workerd over the inspector, self time, % of busy)

kwemu = `kw_run` (V8 inlines the tier into it) + kwemu helpers = guest user code; kernel = every other wasm function.
(kprof's syscall durations are unusable for this: the guest clock steps >= 50 us per read under `vclock.minStepMs`,
so every syscall "takes" 50-100 us.)

| workload | kwemu (user) | kernel | host JS | V8 (program+gc) |
|---|---|---|---|---|
| node -e 0 x10 | 86.0% | 2.3% | 5.9% (incl. kprof's own flame-graph build at the end) | 5.9% |
| npm install | 88.5% | 1.8% | 7.4% (same) | 2.4% |
| tsc (no kprof) | 96.7% | 1.9% (LZ4 zswap 1.0%) | 0.4% | 1.0% |
| mpl rc-svg | 91.9% | 0.8% | 5.7% (same) | 1.7% |
| WordPress | 97.3% | 0.5% | 1.5% | 0.7% |

Kernel instruction-level time is tiny; kernel *events* are what matter (decode re-work, switches, faults at 64 MiB).
Syscalls per WordPress measured second (kwtel): ~880, of which clock_gettime ~240.

## (c) JSPI suspends (host async boundaries) per op

| workload | suspends | task switches | yields (20 ms) | idle waits by wake | block reads async / sync | flushes async |
|---|---|---|---|---|---|---|
| node -e 0, 1st (cold cache) | 2169 | 1535 | 108 | block 525 | 574 / 114 | 0 |
| node -e 0, later | 341-376 | 236-272 | 103-104 | vsock 1 | 0 / 0 | 0 |
| npm install | 17174 | 15329 | 1074 | block 770 | 1259 / 733 | 16 |
| tsc | 30303 | 25060 | 4031 | block 1211 | 4229 / 1004 | 28 |
| mpl rc-svg | 7306 | 5421 | 1222 | block 662 | 1451 / 227 | 2 |
| WordPress bench cmd (start + 70 requests) | 39.1k | 27.5k (~390/req) | 8.3k | block 3209, timer 42 | 5130 / 3670 | 182 |

No net suspends: the guest's sockets are synchronous imports. Clock imports (`clock_time_get`): node -e 0 6.8k,
npm 113k, tsc 340k, WordPress 615k per bench (~8.8k per request). Every data-disk read the store serves is async
today although DO SQLite is synchronous (`SqlStore.getBlocks` is `async` around sync SQL).

## (d) kwemu decode cost

| workload | decodes | insns per decode | decoded slots / insns | nursery resets | re-decodes after a reset ("gone") | after a table eviction |
|---|---|---|---|---|---|---|
| node -e 0 (each run) | 327-339k | 822-852 | 2.5% | 21-22 | 53-55% | 45-46% |
| npm install | 5.36 M | 451 | 4.7% | 345 | 61% | 39% |
| tsc | 22.9 M | 429 | 5.1% | 1519 | 62% | 38% |
| mpl rc-svg | 4.04 M | 883 | 2.7% | 293 | 56% | 44% |
| WordPress bench cmd | 13.0 M | 1961 | 1.2% | 920 | 62% | 38% |

**Cross-exec reuse: none.** Every `node -e 0` run decodes as much as the first (337k vs 327k): node's own startup
fills the 320K-op nursery 21 times, so nothing survives to the next exec. Fresh-table decodes are ~0 after boot.
In workerd the 128K-op tenured ring is unused (it only holds JIT-compiled blocks).

**Decode time, priced by doubling** (a throwaway kernel that decodes every block twice, interleaved, 2 rounds,
medians): node -e 0 +1.7 / +5.0 / +5.1%, npm +9.1%, tsc +6.9%. So decoding is ~5-9% of wall on node workloads.
(The V8 profile cannot split it: V8 inlines kwemu's decode into kw_run.)

## (e) TLB / softMMU misses per million instructions (page walks)

| workload | read | write | exec | slow block lookups |
|---|---|---|---|---|
| node -e 0 | 631-877 | 67-150 | 225-242 | 2.8k |
| npm | 1495 | 299 | 517 | 6.9k |
| tsc | 1927 | 134 | 306 | 5.1k |
| mpl | 1193 | 416 | 152 | 2.5k |
| WordPress | 1396 | 97 | 116 | 1.5k |

At ~100-200 host instructions per walk against ~50 per interpreted instruction, walks are ~0.3-0.8% of time.

## (f) Fixed memory reservation (dmesg at 112 MiB: `Memory: 99928K/114624K available ... 9514K bss, 14128K reserved`)

| item | KiB |
|---|---|
| kwemu `struct kw_cpu` (KW_CPU_SIZE, in bss): op arena 448K x 16 B (nursery 5 MiB + tenured ring 2 MiB), block table, TLBs, jc.State (117 KB JIT state, unused in workerd) | 9216 |
| rest of kernel bss | 298 |
| rwdata | 655 |
| rodata | 608 |
| init (freed after boot) | 24 |
| initrd (freed after boot) | 1524 |
| struct page array (28.6k pages x 64 B) and other memblock | ~1800 |
| **reserved** | **14128** (12.6 MiB stays after boot) |

The kwtel ring (1 MiB, kprof armed only) comes out of the buddy allocator, not this.

## Host: production-like interpreter CPU profile

`cf dev --inspector-port` works with V8's CPU profiler (`tools/v8prof.mjs`, needs an `Origin` header). Everything
of the guest is `kw_run` (92.8% of tsc self time); V8 inlines the decoded tier, decode and lookup into it, so
splitting needs pricing builds. Out of line: `Blocks.validate` 1.35% (revalidation after exec-TLB changes),
`decode.exec` 0.83% (generic ops), `translate` 0.36%, `execGeneric` 0.32%.
