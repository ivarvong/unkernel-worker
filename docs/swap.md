# How swap works

Every boot (`/run/`, the job API, CI shards, the `/vm/` terminal) turns on guest swap in `src/swap.ts`.

- The swapfile is `/data/swapfile` on the persistent data disk (the Durable Object's SQLite-backed block device). It is fallocated, so SQLite rows are written only when a slot is touched.
- zswap (lz4, 10% of RAM) sits in front of the swapfile, so many pages never hit the disk.
- A production swap-out is a SQLite commit (milliseconds, behind the host dirty gate). To start kswapd earlier and keep a reserve — so allocations made while pages are in writeback do not find RAM empty and OOM-kill — the script sets `min_free_kbytes` to MemTotal/12 clamped to 4–8 MiB, `watermark_scale_factor` to 200, and `swappiness` to 100. With the kernel defaults a 48 MiB guest was OOM-killed under a 96 MB hog (`min_free` 758 KiB, `watermark_scale_factor` 10).
- A job checkpoint seals the swapfile with the disk; a restored kernel already has swap on (the script is not run again there; it is idempotent anyway).

Local npm / matplotlib / job numbers: [docs/results.md](results.md#swap-local-2026-11-28).

## git repack of cloudflare/workerd (2026-11-30)

96 MiB guest + 1 GiB swapfile. Times are America/New_York. `pack.threads=1`, `pack.windowMemory=16m`, `pack.deltaCacheSize=8m`. The clone is `--filter=blob:none` (14,291-commit history, no blobs). A full blobful clone was cancelled locally at ~15 min wall and is not the matching baseline.

| step | local guest | prod guest (`unkernel-redis-poc`) | native | SwapUsed peak (local / prod) | notes |
| --- | ---: | ---: | ---: | ---: | --- |
| `git clone --filter=blob:none` | 135 s | **166 s** (guest wall, hops 2–3) | 6 s | 2.2 MiB / 2.1 MiB (success path) | local 116,282 objs · 32.16 MiB; prod 115,681 · 32.08 MiB; shallow=false |
| `git repack -a -d` | 29 s, rc 0 | **34 s**, rc 0 | 1 s | 3.7 MiB / 2.3 MiB (success path) | 1 pack after; prod also saw 7.0 MiB on a hop that died mid-pack and was rolled back |
| `git repack -a -d -f --depth=50 --window=250` | **aborted** (hops 4, cancelled 12:23:07 PM EST) | not run | — | last sample 2.1 MiB | dropped from the plan; pack still 32.15 MiB |

Production job `j-mx3jl4fw-29ef7a` on Worker `unkernel-redis-poc` only (VM `repack`, not the Redis guest). Hop 0 was a free platform reset of a fresh object; hop 1 died at the 300 s isolate `cpuMs` limit during standard pack (disk rolled back); hop 2 checkpointed mid-clone (`snapBytes` 76.1 MiB, 98,553 rows); hop 3 finished, rc 0. Success-path `pswpin`/`pswpout` stayed 0 (SwapUsed was zswap, not swapfile I/O). `pgpgin` +106,544 pages, `pgpgout` +152,132 pages (4 KiB). Peak SwapUsed stayed well inside the 1 GiB swapfile and the 10% zswap pool. The guest did not OOM. Details: [docs/repack/](repack/).

## git repack of ivarvong/mpl (production, 2026-11-30)

Full clone with blobs, then `git repack -a -d`, 96 MiB guest + 1 GiB swapfile, Worker `unkernel-redis-poc` only. Details: [docs/repack/#git-repack-of-ivarvongmpl-production-2026-11-30](repack/README.md#git-repack-of-ivarvongmpl-production-2026-11-30).

| step | prod guest | native | SwapUsed peak | notes |
| --- | ---: | ---: | ---: | --- |
| `git clone` (full) | 65 s | 1.454 s | 1.25 MiB (1,280 KiB) | 4,186 objects, 25.66 MiB, 98 commits |
| `git repack -a -d` | 11 s, rc 0 | 0.118 s | 0.63 MiB (644 KiB) | one hop; `pswpin`/`pswpout` 0 |

Peak SwapUsed stayed under 1.3 MiB. The guest did not OOM.

