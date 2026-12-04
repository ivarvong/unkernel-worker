# Experiments (2026-11-28/29): records, not merged code

Each folder is one workstream's drop: its diff (against the tree of that day, mostly the pre-rebase base c7ad163), any kernel patch, its README and results. None of it is wired into this repo yet; each lands as its own PR, ported to the rebased fork and gated by `e2e.sh`. Built wasm binaries are left out (rebuild from the patches); secrets and personal paths are scrubbed.

| Folder | What | Headline (local unless noted) |
|---|---|---|
| wasmproc | wasm-native processes: an exec'd ELF with a known build-id runs as a V8-compiled wasm module through the real kernel | WordPress on native php-fpm: p50 213 ms vs 2,372 ms interpreted, byte-identical pages |
| nodeperf | knode: guest Node.js runs on the host's V8 (Worker Loader), fs/child_process/net bridged to the guest | tsc 0.18-0.7 s vs 46 s; mpl oracle suite 53.6 s vs 83.8 s native; http 1,100-1,400 req/s vs ~47 |
| kprof | forced profiling: kwemu shadow stacks + kwtel kernel events (deployed) | 1.3% overhead at 100k; spans within 2% of the bench |
| kotel | live OpenTelemetry from kernel events (see PR #1) | 99.5%+ trace coverage; SQL spans = MariaDB counters |
| kfault | deterministic, targeted fault injection | npm ENOSPC repro bit-identical twice; found npm exiting 0 on a corrupt node_modules |
| kwaf | behaviour-based WAF in the kernel (code and policy only; attack bodies omitted) | 23/23 test attacks blocked at the syscall |
| kperf | interpreter/kernel data pass, decode retention, sync reads | interpreter core near its ceiling; workerd "iowait" is mostly clock catch-up |
| chunks | log-structured block store with 1 MiB segments, lazy golden overlay | rows written 20-400x lower |
| memtier | host-RAM swap tier, kernel config 0058 | tier works; not a WordPress win |
| phpwasm | PHP compiled to wasm: native vs Node vs workerd vs our guest, plus the wasm-native-process design | wasm in workerd 120 ms p50 = 2.3x native, ~19x faster than the interpreted guest |
| integ | the integration of sec/speed/reliab/platform and the 2026-11-29 deploy | prod mpl CI 125/125 |
| swapdrop | swap/zswap kernel config and dirty gate (merged) | |
| sec, speed, reliab, platform | the reviews and fixes merged earlier | |
| wp | WordPress workload, bench and perf results | page cache hit 6.5 ms; PHP JIT loses under emulation |
| kwnative-prod | (2026-12-03, with its fix in `src/native-wasi.ts`) wasm-native exit leak in a 64 MiB DO, and prod speed vs a Linux arm64 container | prod: 384 wasm-native runs in one isolate with 0 resets; warm `jq .` 1 MB is 0.086 s vs 0.043 s in the container (2.0x) and 2.85 s interpreted |

## Status on main (2026-12-01)

These folders stay as they were recorded. What has since landed on `main` in its own PR:

| Folder | On main |
|---|---|
| chunks | yes: log-segment data disk, [#12](https://github.com/ivarvong/unkernel-worker/pull/12) |
| kprof | yes: `src/kprof.ts`, off unless `KPROF_PERIOD` is set; profiles on restored hops after [unkernel#3](https://github.com/ivarvong/unkernel/pull/3) |
| swapdrop | yes: `src/swap.ts` (swapfile on the data disk, zswap) |
| kotel | yes: kwtel v2 DATA/PATH records and live OTLP export, [#1](https://github.com/ivarvong/unkernel-worker/pull/1) / [unkernel#1](https://github.com/ivarvong/unkernel/pull/1), off unless `KOTEL=1`; the WordPress SQL capture of [#5](https://github.com/ivarvong/unkernel-worker/pull/5) now uses those records |
| wasmproc, nodeperf, phpwasm | not merged; the host-compiled wasm direction continues in [#17](https://github.com/ivarvong/unkernel-worker/pull/17) (off by default) |
| kfault, kwaf, kperf, memtier, integ, wp, sec, speed, reliab, platform | records only |
