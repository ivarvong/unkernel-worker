# How swap works

Every boot (`/run/`, the job API, CI shards, the `/vm/` terminal) turns on guest swap in `src/swap.ts`.

- The swapfile is `/data/swapfile` on the persistent data disk (the Durable Object's SQLite-backed block device). It is fallocated, so SQLite rows are written only when a slot is touched.
- zswap (lz4, 10% of RAM) sits in front of the swapfile, so many pages never hit the disk.
- A production swap-out is a SQLite commit (milliseconds, behind the host dirty gate). To start kswapd earlier and keep a reserve — so allocations made while pages are in writeback do not find RAM empty and OOM-kill — the script sets `min_free_kbytes` to MemTotal/12 clamped to 4–8 MiB, `watermark_scale_factor` to 200, and `swappiness` to 100. With the kernel defaults a 48 MiB guest was OOM-killed under a 96 MB hog (`min_free` 758 KiB, `watermark_scale_factor` 10).
- A job checkpoint seals the swapfile with the disk; a restored kernel already has swap on (the script is not run again there; it is idempotent anyway).

Local npm / matplotlib / job numbers: [docs/results.md](results.md#swap-local-2026-11-28).

## git repack of cloudflare/workerd (local, 2026-11-30)

96 MiB guest + 1 GiB swapfile, local miniflare. Times are America/New_York. `pack.threads=1`, `pack.windowMemory=16m`, `pack.deltaCacheSize=8m`. The clone is `--filter=blob:none` (full 14,291-commit history, no blobs; labeled; a full blobful clone was cancelled at ~15 min wall).

| step | guest wall | SwapUsed peak | notes |
| --- | ---: | ---: | --- |
| `git clone --filter=blob:none` | 135 s | 2.2 MiB (2,256 KiB) | 116,282 in-pack objects, 32.16 MiB pack, 2 packs; MemAvailable ~48 MiB of 84 MiB MemTotal at end |
| `git repack -a -d` | 29 s (rc 0) | 3.7 MiB (3,832 KiB) | 116,282 objects, 32.15 MiB, 1 pack |
| `git repack -a -d -f --depth=50 --window=250` | *running; see [docs/repack/](repack/)* | *TBD* | same pack knobs |

Peak SwapUsed on this workload stayed under 4 MiB — well inside the 1 GiB swapfile and the 10% zswap pool (~8 MiB of 84 MiB MemTotal). The guest did not OOM.
