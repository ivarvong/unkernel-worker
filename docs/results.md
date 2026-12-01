# Measured results

All of these are from November 2026: the production runs on Workers Paid, the local ones under `cf dev` on an
M3 Max. Run ids are kept so that the numbers can be traced to their run logs.

## CI: a TypeScript library's full test suite (mpl, 125 jobs, 32 shards)

A full `npm test`, split by the example config `mpl` in src/platform/config.ts: typecheck, strict and lint
checks, 49 test files, and 477 pixel-comparison cases in time-balanced slices.

| run | pool | result | wall | busy (shard-s) | rows written | $/run |
| --- | --- | --- | --- | --- | --- | --- |
| r-mx1bv8sq-sylw (first full run) | cold | 123/123 | 27 min | 13,821 | ~4.8M | ~4.85 |
| r-mx1kcky8-nxi6 (warm pool, reset by pool journal) | warm | 125/125 | 602 s | 9,634 | 2.03M | 2.05 |
| r-mx1o3ihn-y91j (through the platform, production) | cold | 125/125 | 879 s | 12,842 | 4.63M | 4.65 |

- GitHub Actions on the same commit took 154 s natively.
- Cost is almost entirely SQLite rows written (golden import and swap pages). DO duration is a few cents. A
  log-structured block layout measured locally cut rows per job 10-400x. It is now the default for new disks
  (src/store.ts, layout "log"); the runs above used the older 4 KiB-row layout and were not re-run.
- Interpreter speed in production is 88-101 MIPS. The lower bound on wall time from the longest jobs is about
  344 s, whatever the shard count.

## Swap (local, 2026-11-28)

| workload | guest RAM | no swap | swapfile on /data (+ zswap) |
| --- | --- | --- | --- |
| 100 MiB memory hog, every word checked | 64 MiB | mmap ENOMEM | OK in 4.7-5.6 s (4.56 s in RAM at 160 MiB) |
| `npm install typescript esbuild` | 64 MiB | OOM-killed | 101 s (95 s with zswap, -59% disk swap-outs) |
| `npm install typescript esbuild` | 80 MiB | OOM-killed | 59 s (51 s with 256 MiB and no swap) |
| mpl hidpi test | 64 MiB | OOM-killed at 112 MiB | 47 s, peak swap 78 MiB |
| hog x30 as a job, budget 20 s | 64 MiB | n/a | rc 0 over 3 hops, 2 checkpoints with ~50 MiB swapped out, restore 75-84 ms |

zram alone (lz4, about 1.8x) wasn't enough at 64 or 80 MiB.

## WordPress (local, 2026-11-29)

nginx 1.30, php-fpm 8.4 (2 static children, OPcache) and MariaDB 11.8 on Alpine. The site has 1000 posts and 2940
comments, with a 1 GiB swapfile and zswap. The load is a seeded mix of home, post, category, search, REST and
comment POST requests, n=100 after a warm-up.

| guest MiB | concurrency | req/s | p50 s | p99 s | PHP ms/req | MariaDB ms/req | iowait ms/req | swap-in/out pages/req | SQLite rows/req |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 64 | 1 | 0.32 | 2.91 | 7.25 | 1376 | 611 | 1304 | 966 / 144 | 1044 |
| 64 | 2 | 0.33 | 6.00 | 10.86 | 1337 | 653 | 1252 | 1173 / 171 | 1154 |
| 96 | 1 | 0.48 | 2.27 | 3.04 | 1900 | 173 | 15 | 0 / 0 | 71 |
| 96 | 2 | 0.46 | 4.65 | 6.59 | 1976 | 181 | 3 | 0 / 0 | 72 |
| 112 | 2 | 0.34 | 4.83 | 14.77 | 2678 | 232 | 1 | 0 / 0 | 70 |

- Without swap, MariaDB is OOM-killed on the first request even at 112 MiB. Its idle anonymous RSS is about
  45 MB, and OPcache adds about 20 MB.
- 96 and 112 MiB are CPU-bound in PHP on the interpreter. 64 MiB is bound by swap.
- The first request after a boot takes 13-20 s while OPcache compiles.

## Save and resume (production, 2026-11-28)

- A 5M-iteration shell loop finished over 5 hops of about 240 s each (count 5000000, rc 0). One hop was killed
  by a deploy and replayed from its checkpoint. Snapshots were 20 MB: park 0-1.8 s, write 2.3-3.8 s, restore
  11-35 ms.
- A long Node test (conic) passed in 316 s of guest time over 2 hops at 112 MiB. The checkpoint was 101 MB,
  written in 4.1 s, and restored in 73 ms.
- 20 job-API jobs with budgets of 30-45 s (269 hops, 234 restores): 20/20 passed on the first try. All 15 hop
  deaths were platform resets ("code was updated"), and every one was replayed.

## Native functions for git (local, opt-in)

Off by default (`NATIVE_FN`). On commander.js, a forced `git repack -f` took 3.7-4.3 s with native functions on
instead of 29.6-32.0 s with the same patched git computing locally (same pack bytes; local `cf dev`, n=3 each).
Details: [tools/nativefn/README.md](../tools/nativefn/README.md).
