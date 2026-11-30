# git repack of cloudflare/workerd on unkernel (local)

Local miniflare only — not a deployed Worker. Times are America/New_York, 2026-11-30.

Guest: 96 MiB RAM + 1 GiB swapfile, zswap lz4 10% pool, `pack.threads=1`, `pack.windowMemory=16m`, `pack.deltaCacheSize=8m`. cf dev on a free port (not 8787–8792, 16379, 16380).

## Clone

A full (blobful) `git clone https://github.com/cloudflare/workerd` was started in the guest and cancelled at ~15 min wall: hop 0 wrote ~114 MiB, then hops 1–3 were CPU-bound reads (index-pack / checkout) with `bytesWritten=0`. The 4 GiB data disk had plenty of room; the limit was time. Fallback, as planned: `--filter=blob:none` (full 14,291-commit history, no blobs), then `--depth=200` if needed. The blobless clone finished in one hop.

| step | guest | native | slowdown | objects | pack size | notes |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `git clone --filter=blob:none` | **135 s** | **6 s** | **22.5×** | 116,282 in-pack, 2 packs | 32.16 MiB | shallow=false, 14,291 commits, rc 0 |
| `git clone` (full, blobs) | cancelled ~15 min | 10 s | — | 182,787 | 99.15 MiB | guest did not finish; native only |
| `git repack -a -d` | **29 s**, rc 0 | **1 s**, rc 0 | **29×** | 116,282, 1 pack | 32.15 MiB | same filter clone |
| `git repack -a -d -f --depth=50 --window=250` | *running when the figure was drawn* | **104 s**, rc 0 | — | 116,282, 1 pack | 33.06 MiB native | guest still in `find_deltas` / `create_delta` |

A first profiled `/run` was aborted after the **120 s HTTP timeout** (client saw `UND_ERR_SOCKET`, 118 bytes read). The disk was unchanged (still post-clone). The pack was retried as a `/job` with kprof armed on each hop (`telemetry.period=250000`, key `repack`).

## Swap

See [docs/swap.md](../swap.md). Peak `SwapUsed` was **3.7 MiB** (3,832 KiB) during `git repack -a -d`, and **2.2 MiB** at the end of the blobless clone. The 96 MiB guest did not OOM.

## Profile (hop 0)

Hop 0 covers the 29 s standard pack plus the first ~3.5 min of the aggressive `-f` pack (checkpoint at 240 s CPU). 169,284 user-instruction samples, symbolized against Alpine `git-dbg` 2.54.1 (aarch64).

**What dominates: delta search.** `cmd_pack_objects` is 97.9% inclusive; `find_deltas` 84.8%; the leaf `create_delta` in `diff-delta.c:323` is **83.1% of all samples**. zlib inflate / crc32 and SHA-1 are each about 2%. 413k page faults cost 2.0 s total; `write` ×466k is 9 s wall; `read` ×14k waits 44 s. This is not swap-bound or syscall-bound — it is the CPU inner loop of `create_delta`.

Figure: [repack-profile.png](repack-profile.png) (2400×1440). Hop-0 folded stacks and counts: [kprof/](kprof/).

## Layout

Scripts and the 20 s guest sampler live in `scripts/`. Guest samples are in `logs/guest-progress.jsonl`. The cloned trees and the raw `kprof/*.kwtel.gz` are not committed (`out/` is gitignored; this `docs/repack/` tree is the public artifact).
