# memtier results (local cf dev, 2026-11-29; PAUSED for the WordPress deploy)

Paused at the coordinator's request after the first WordPress pair. Each point ran once (not twice). Wall time is local
only: the Mac was at load average ~10 from other agents' runs, so treat every wall number as noisy. Rows, swap counts,
disk I/O and the iowait share are the portable columns.

The store is the log layout (1 MiB segments) on the chunks agent's tree. Guest memory is 64 MiB. zswap lz4 at 20% is
on in every point.

## 1. Smoke: 120 MiB of random data in tmpfs, in a 64 MiB guest (md5 checked twice, all matched)

| point | swap | wall (local) | rows written | tier hits | evictions | store reads |
|---|---|---|---|---|---|---|
| file | 1 GiB swapfile on /data (baseline) | 26.5 s | 613 | - | - | - |
| tier 32 MiB (first cut, per-page gated write-down) | /dev/wdc | 32.4 s | 16,824 | 4,155 | 77,806 | 55,543 |
| tier 32 MiB (fixed: one shared flush per dirtyBytes) | /dev/wdc | 20.5 s | 373 | 3,985 | 76,570 | 55,843 |
| tier 160 MiB (upper bound only, does not fit prod) | /dev/wdc | 11.2 s | 51 | 60,499 | 0 | 0 |

- The data is random (incompressible) and 120 MiB, so a 32 MiB tier mostly writes through.
- A tier that holds the working set does the job 2.4x faster with 12x fewer rows.

## 2. WordPress: wp-bench, 64 MiB, c1, n=100, warm 20, seed 1, one run each

| point | rps | p50 / p95 / p99 (ms) | wall/req | iowait/req | iowait share | swap-ins/req (pswpin) | zswpin/req | major faults/req | wdb read I/Os (measured phase) | wdb MiB read/req | rows (whole run) | rowsRead | host bytes peak |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| baseline: 1 GiB swapfile + zswap | 0.178 | 4575 / 14495 / 17932 | 5631 | 2483 | 50% | 1359 | 8621 | 8165 | 446,305 | 112 | 876 | 412,290 | 23.1 MB (disk cache) |
| tier 64 MiB (/dev/wdc) + zswap | 0.142 | 6951 / 11749 / 13748 | 7019 | 4280 | 61% | 1128 (all from host RAM, 0 store misses) | 21,821 | 17,138 | 748,739 | 315 | 380 | 4,304 | 18.4 MB disk + 66.0 MB tier = 84.4 MB |

What this shows:
- The tier does what it was built for:
  - every swap-in came from host RAM (hitsRam 128,136; missStore 0; wdc io_ms 600 in total);
  - rows written fell from 876 to 380;
  - store rows read fell from 412,290 to 4,304.
- **It did not make WordPress faster at 64 MiB.** The iowait there is not swap: it is file page-cache refaults on
  /data (wdb), where MariaDB's files and the PHP tree live.
  - In both runs wdb has 4.5k–7.5k read I/Os per request (112–315 MiB read per request) against 1.1k–1.4k swap-ins.
  - With the tier, file refaults and zswap churn were 2–2.5x higher.
  - I can't separate cause from noise with one run each. One candidate: anon reclaim got cheap, so the kernel kept
    less page cache.
- In this window the baseline is slower than the coordinator's (p50 4.6 s against 2.9 s). That's machine load, so I
  compare only within this table.

## Not run (paused)
- Points at 80 and 96 MiB.
- c2.
- Tier 32/96 on WordPress.
- lz4-in-JS on real workloads.
- The hog sweep, mpl hidpi, and the kill-mid-hop resume test with the tier.
- Experiments 2–7. The 0058 kernel is built but has not been booted.
- The harness for all of these is ready (memtier-devs/{wp,hog,mpl}.sh).
