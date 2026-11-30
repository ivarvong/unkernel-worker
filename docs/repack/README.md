# git repack of cloudflare/workerd on unkernel

Local miniflare **and** production (`unkernel-redis-poc` only). Times are America/New_York, 2026-11-30. Native baseline is the **same** `--filter=blob:none` clone and `git repack -a -d` (host git 2.47.3). A full blobful native clone is a separate labeled row only. Aggressive pack was started locally, then **aborted**, and was not run in production.

A later, smaller-repo run of the same standard pack on [`ivarvong/mpl`](https://github.com/ivarvong/mpl) (full clone, production vs native) is in [the mpl section](#git-repack-of-ivarvongmpl-production-2026-11-30) and [mpl-profile.png](mpl-profile.png).

Guest: 96 MiB RAM + 1 GiB swapfile, zswap lz4 10% pool, `pack.threads=1`, `pack.windowMemory=16m`, `pack.deltaCacheSize=8m`. Local cf dev used a free port (not 8787–8792, 16379, 16380). Production ran as `/job` on VM `repack` (a separate Durable Object from Redis `redis96`).

## Wall times

| step | local guest | prod guest | native | slowdown (local / prod) | result |
| --- | ---: | ---: | ---: | ---: | --- |
| `git clone --filter=blob:none` | **135 s** | **166 s** | **6 s** | 22.5× / 27.7× | rc 0, 14,291 commits, shallow=false. Local 116,282 in-pack, 32.16 MiB, 2 packs. Prod 115,681 in-pack, 32.08 MiB, 2 packs. |
| `git repack -a -d` | **29 s**, rc 0 | **34 s**, rc 0 | **1 s**, rc 0 | 29× / 34× | 1 pack. Local 32.15 MiB. Prod 32.08 MiB. |
| `git clone` (full, blobs) | cancelled ~15 min | — | 10 s | — | guest did not finish (time, not disk). Native 182,787 objects, 99.15 MiB. Not the matching baseline. |
| `git repack -a -d -f --depth=50 --window=250` | **ABORTED** | not run | — | — | Local job `j-mx3iw9gh-a0fe12` cancelled 12:23:07 PM EST at hops 4, `cpuEstMs` 819,710; pack still 32.15 MiB. Dropped from the plan. |

Production job `j-mx3jl4fw-29ef7a` on https://unkernel-redis-poc.ivar.workers.dev, Worker version `c18bf5a7-0089-493c-abde-6fc0c50685e9`, started 12:28:43 PM EST, finished 12:41:02 PM EST (738 s job wall including retries), `rc` 0, hops 4, checkpoints 1, `freeResets` 1, `rowsWritten` 314,322.

Hop log:

- Hop 0 `start` / `died-early` (201.9 s wall, not counted): platform reset of a fresh object under this version; disk rolled back.
- Hop 1 `resume` / `died` (306.2 s wall): clone finished, standard pack started, then the 300 s isolate `cpuMs` limit reset the invocation before a checkpoint; disk rolled back.
- Hop 2 `retry` / `checkpoint` (74.3 s wall, 62.2 s CPU): mid-clone checkpoint (`snapBytes` 79,763,043, `rowsWritten` 98,553, `writeMs` 2,140, `snapMs` 4,046). kprof stored in GOLDEN as `kprof/repack-prod-h2.*`.
- Hop 3 `resume` / `done` (116.3 s wall, 91.2 s CPU): finished the clone (guest timer **166 s**, spanning hops 2–3) and **`git repack -a -d` in 34 s**, rc 0. `storeTelemetry` returned `no telemetry (kernel without kwtel?)` — kprof did not follow the snapshot restore.

A first local profiled `/run` was aborted after the **120 s HTTP timeout**. Packs ran as `/job`. Job request telemetry no longer requires `KPROF_LOCAL` (GET `/kprof` stays local-only; `KPROF_LOCAL` was not deployed).

## Swap and block I/O

See [docs/swap.md](../swap.md).

- Local peak `SwapUsed`: **3.7 MiB** (3,832 KiB) during standard pack; 2.2 MiB at the end of the blobless clone.
- Production success path (hops 2–3) peak: **2.3 MiB** (2,396 KiB) during standard pack; 2,180 KiB at clone end. `pswpin`/`pswpout` stayed **0** (zswap, not swapfile I/O). Guest `pgpgin` +106,544 pages, `pgpgout` +152,132 pages (4 KiB pages).
- Production also reached **7.0 MiB** (7,208 KiB) on hop 1 during the standard pack that was then rolled back. Still well inside the 1 GiB swapfile. The guest did not OOM.

## Profile

**Production hop 2 (clone, 24,608 samples, period 250,000).** Symbolized against Alpine `git-dbg` 2.54.1 (aarch64, BuildID `79d70ab6…`). The leaf `sha1_process` (`git+0x20f6ec`) is **41.7%**. zlib `inflate` 8.2% + `libz` 12.2% together with `crc32_z` 3.6% and `adler32_z` 1.6% dominate the rest — this hop is hash + inflate of the blobless clone, not the standard pack. The finishing hop (standard pack) had no kwtel on restore.

**Local hop 0 (169,284 samples)** covers the 29 s standard pack **plus** the first minutes of the aborted aggressive `-f` pack. `cmd_pack_objects` 97.9% inclusive; `find_deltas` 84.8%; leaf `create_delta` in `diff-delta.c:323` is **83.1%**. That 83% is mostly the aggressive pack, not a standard-only profile. SHA-1 ~2.5%.

Figure: [repack-profile.png](repack-profile.png) (2400×1440). Local hop-0 folded stacks: [kprof/](kprof/). Production hop summaries: [logs/prod-summary.json](logs/prod-summary.json). Incremental 20 s samples: [logs/guest-progress.jsonl](logs/guest-progress.jsonl) (local) and [logs/prod-progress.jsonl](logs/prod-progress.jsonl) (prod).

## Layout

Scripts and the 20 s guest sampler live in `scripts/`. The cloned trees and raw `*.kwtel.gz` are not committed (`out/` is gitignored; this `docs/repack/` tree is the public artifact). No tokens or job request bodies are in this tree.

## git repack of ivarvong/mpl (production, 2026-11-30)

[ivarvong/mpl](https://github.com/ivarvong/mpl) is small enough for a **full clone with blobs** (GitHub size 26,932 KB). Same 96 MiB guest + 1 GiB swapfile and pack knobs, on Worker `unkernel-redis-poc` only (VM `mpl`, not Redis). No redeploy; Worker version remained `c18bf5a7-0089-493c-abde-6fc0c50685e9`. Native baseline is the same full clone + `git repack -a -d` (host git 2.47.3). No aggressive pack.

| step | prod guest | native | slowdown | result |
| --- | ---: | ---: | ---: | --- |
| `git clone` (full, with blobs) | **65 s** | **1.454 s** | **44.7×** | rc 0, 4,186 in-pack, 25.66 MiB, 1 pack, 98 commits, shallow=false. Working tree 76.6 MiB. Guest git 2.54.1. |
| `git repack -a -d` | **11 s**, rc 0 | **0.118 s**, rc 0 | **93.2×** | still 4,186 objects, 25.66 MiB, 1 pack |

Two jobs, one hop each, no checkpoints, no isolate CPU-limit deaths:

- Clone `j-mx3mgej5-3899a3`, 01:49:02–01:50:25 PM EST, 83 s job wall (includes 8 s `apk add git`), rc 0, hops 1, `cpuEstMs` 66,604.
- Pack `j-mx3miquz-2da488`, 01:50:51–01:51:07 PM EST, 15 s job wall, rc 0, hops 1, `cpuEstMs` 10,767. Started as a **new job** after the clone job finished so kwtel armed at boot.

**kprof of the pack phase** (5,588 samples, period 250,000, GOLDEN `kprof/mpl-repack-h0.*`), symbolized against Alpine `git-dbg` 2.54.1 (BuildID `79d70ab6…`): leaf `sha1_process` (`git+0x20f6ec`) **56.8%**, `crc32_z` **19.3%**, musl 6.5%, `sha1recompress_fast_58` 1.2%. zlib inflate is under 2%. This is SHA-1 + crc of an already-packed repo, not `create_delta`.

The finishing hop of the earlier workerd run had no kwtel because `unkernel/js/core/kernel.ts` arms forced telemetry only at boot (`if (this.opts.telemetry && !restore)`). `job.ts` already passes telemetry on restore; the SDK ignores it. No submodule change in this PR — the pack profile was taken on a fresh job start instead.

**Swap:** peak **1.25 MiB** (1,280 KiB) during clone checkout; **0.63 MiB** (644 KiB) at the end of standard pack. `pswpin`/`pswpout` stayed 0. The guest did not OOM. See [docs/swap.md](../swap.md).

Figure: [mpl-profile.png](mpl-profile.png) (2400×1440). Progress: [logs/mpl-progress.jsonl](logs/mpl-progress.jsonl). Summary: [logs/mpl-summary.json](logs/mpl-summary.json). Redis `PING` was `PONG` before and after.

