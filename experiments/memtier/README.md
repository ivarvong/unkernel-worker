# memtier drop (memtier agent, 2026-11-29): host-RAM swap tier, LOCAL ONLY, paused for the WordPress deploy

Nothing here is deployed or committed. It applies on top of the chunks agent's tree (S/chunks). Results are in
results.md, raw replies in raw/.

## Files
- `memtier.diff`: `diff -ruN` from a copy of S/chunks to S/memtier.
  - New:
    - `cf-worker/src/memtier.ts`: the tier.
    - `cf-worker/src/lz4.ts`: an LZ4 block codec in JS.
    - `test/memtier.test.mts`: lz4 round trips, plus a model check of the tier against a reference map. Run it with
      `node test/memtier.test.mts` from the tree root.
  - Edited:
    - `store.ts`: DiskConfig gains `swapDev` `tierMiB` `tierComp` `pageCluster` `swappiness` `minFreeKb` `extra`,
      and guestPrelude uses them.
    - `index.ts`: /run/ attaches the tier.
    - `job.ts`: hops attach the tier (fresh on the first hop, `restored` on a restore).
  - tsc errors: 112 against 112 in the base.
- `kernel/`:
  - `0058-wasm-enable-zstd-zram-writeback-MGLRU-and-KSM-in-kw_.patch` is config only, on top of 0057. It sets
    CRYPTO_ZSTD, ZRAM_BACKEND_ZSTD, ZRAM_WRITEBACK, LRU_GEN (built, not enabled by default) and KSM (run=0 by default).
  - `vmlinux32-0058.wasm` is 8,934,805 bytes against 8,431,001 for 0057, so +504 KB.
  - `unkernel-0058.wasm` is the bundle, 10,515,145 bytes, with sha256 in SHA256SUMS
    (aab8a78a417f02037dfb79cd367de0d52a44c55e37cf46ac67e2edf4717c5611).
    - It was made with `rebundle.mjs`: the new kernel plus the release bundle's unkernel.* sections, verbatim.
    - The same recipe on the 0057 vmlinux32 reproduces 1bf835768f07…, the deployed 0057 bundle, exactly.
  - Built in kwbuild from my own worktree /w/mt/linux (branch mt-cfg) into /w/mt/kernel-mt. Nothing shared in the kwb
    volume was written. `build-0058.sh` is the recipe.
  - **Not booted yet.**
- `harness/`: cf dev instances on :947N with their own registry, VMs `mt-*`, plus point runners for WordPress, the
  hog, mpl hidpi and the tmpfs smoke.

## How the tier works (memtier.ts)
- The guest gets a new kwblk disk, /dev/wdc: 1 GiB, 4 KiB logical blocks, flush and discard. No kernel change is
  needed. The guest runs `mkswap /dev/wdc && swapon -d -p 10 /dev/wdc` (guestPrelude, when `swapDev: "host"`).
- Hot pages live in JS: 1 MiB Uint8Array slabs, an Int32Array LRU and a page-to-slot index.
  - Zero pages are never stored.
  - A swap-in of a hot page is a copy done synchronously inside the block submit: no promise, no IRQ round trip, no
    iowait.
  - With `tierComp: "lz4"`, each page is stored compressed.
- Cold pages are the LRU victims.
  - They are written into the data disk's CowDisk at offsets at and beyond 4 GiB, past the ext4.
  - So they are ordinary data-disk blocks: log segments (1 MiB), the undo journal, the generation and the snapshot
    seal all apply unchanged.
  - Write-down is a synchronous CowDisk write. Once the disk's JS bytes pass dirtyBytes, every writer waits on one
    shared flush.
  - My first cut sent each page through index.ts's dirty gate instead. Every waiter then issued its own flush, which
    gave tiny segments: 16,824 rows instead of 373 for the same smoke.
- Checkpoints:
  - The data disk's `snapshotSeal` is wrapped. It first writes every dirty hot page, and zeros for pages freed since
    they were stored, into the CowDisk, so they land in the same sealed save.
  - A restored tier starts empty and reads everything through to the store.
  - The job hop stops after its checkpoint (`hold: "stop"`), so the tier then goes away.
- Discards from `swapon -d` drop tier pages: about 60k pages per smoke run.
- At a fresh boot, region blocks a previous boot left in the store are zeroed. That is dead log space, which
  compactLog reclaims.
- Counters are in the /run/ reply `memtierStats` and the job hop `memtier`:
  - hits, store misses, evictions;
  - peakRamBytes;
  - **peakHostBytes**: the tier's slabs plus the data disk's cache, store buffers and golden cache, sampled together.
    It is in the drop but was added after the WP runs, so those runs report the tier and the disk peaks separately.

## Write-up per idea

| # | idea | gain (measured) | cost | verdict |
|---|---|---|---|---|
| 1 | host-RAM swap tier | Tmpfs smoke at 64 MiB: 2.4x faster and 12x fewer rows when the tier holds the set (160 MiB, upper bound only). With 32 MiB: 1.3x faster, 1.6x fewer rows. WordPress 64 MiB c1 with 64 MiB: every swap-in from RAM, rows 876 to 380, store reads 412k to 4.3k, **but no speed-up** (p50 4.6 s to 7.0 s, one noisy run each). | Host bytes = the budget (84 MB peak for tier 64 plus the disk cache in WP). Code: 330 lines, no kernel change. | **Keep, as opt-in** (`swapDev: "host"`, default `file`) until the repeats exist. It wins whenever the working set is anon (smoke, hog-like). It does nothing for WordPress at 64 MiB, which is file-cache bound. |
| 1b | lz4 in JS for the tier | Unit bench: 2 us/page compress on random data (skip acceleration), 14 us compress / 8 us decompress on sparse data. The real-workload ratio has not been measured. | CPU in the host isolate, which is cheap next to user space at about 100x slower. | Open. Next is tier64+lz4 against tier64 on WP and the hog. |
| 2–7 | zswap zstd/pool %, zram, page-cluster, MGLRU, swappiness, KSM, prefetch after restore, fixed overhead | not run | n/a | 0058 is built for 2/4/5. The guest knobs are wired: `pageCluster`, `swappiness`, `minFreeKb`, `extra` (for example `echo y > /sys/kernel/mm/lru_gen/enabled`). |

## The finding that matters most for WordPress
- At 64 MiB, WP's iowait (50–61% of wall) is **file page-cache refaults on /data (wdb)**: 4.5k–7.5k read I/Os and
  112–315 MiB read per request. Swap-ins are 1.1k–1.4k per request.
- Every one of those wdb reads is an async CowDisk/store read, even when it hits the row cache or the golden cache.
- The lever that matches is the same tier applied to the data disk: a host-RAM LRU of hot 4 KiB data-disk blocks
  that answers reads **synchronously**. Today the row cache is 4 MiB and the golden cache 12 MiB, and both answer
  through promises.
- With 32–64 MiB of host block cache, MariaDB's and PHP's files would stay "in RAM" from the guest's point of view.
- This is the next experiment I recommend, ahead of the rest of the list.

## Recommended default (as it stands)
- Keep `swapDev: "file"` (swapfile + zswap lz4 20%) as the default. The evidence for a tier default is not there yet:
  one WordPress pair, which was worse on wall time.
- For anon-heavy jobs (node/tsc/npm-like, mpl tests), use `swapDev: "host", tierMiB: 32`. That keeps host-side bytes
  within the 80–100 MiB budget, with about 18–23 MB of disk cache on top.
- 64 MiB is acceptable only with a guest of 96 MiB or less. 96 MiB is not safe with a 128 MiB guest.
- The guest-RAM-against-tier trade at equal isolate totals (96+32 against 64+64) has not been measured.

## Open questions
1. Is WP's tier slow-down real, or the machine load?
   - Each point ran once while other agents loaded the Mac. File refaults and zswap churn were 2–2.5x higher with the
     tier.
   - If it is real, the suspect is reclaim balance (the anon/file cost accounting). Cheap swap should keep more page
     cache, not less, so it needs repeats with `vmstat` deltas such as workingset_refault_file.
   - Also try zswap off with the tier: zswap steals 20% of guest RAM to compress what the tier would hold anyway.
2. The tier's kill-mid-hop and resume test has not run. The seal path is covered only by the unit model (seal, then
   restore of every page).
3. The 0058 kernel has not been booted. Check `/sys/kernel/mm/lru_gen` and `/sys/kernel/mm/ksm` exist, and that zstd
   is accepted by zswap.
4. In prod, is a synchronous 4 KiB copy inside submit safe under JSPI on the SMP kernel (CPU 0 thread)? It is
   designed to be, because BlockDevice allows synchronous completion, but it is untested.
