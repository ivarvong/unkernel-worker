# Wave 12: where `zstd -d` to `/data` spends its time on unkernel-aot2 (2026-12-04, 48 MiB guest)

Scope: account ivar-individual-account, Worker `unkernel-aot2` only, no Cache API. One deploy, **4f8065aa** (`npm run check` rc=0 `&&` `cf deploy`). It adds only a token-gated diagnostic route, `POST /run/<vm>/wbench`, and changes no data path.

## Verdict: NOT FIXED. Narrowed, not root-caused to one line
No speedup shipped, so there is no After column. Of the three things the brief suggested, chunk size, CowDisk per-block work and DO SQLite, the data clears all three. What remains is CPU that this wave could not split further without a guest-kernel profile.

| per `zstd -d` run, 12.8 MB to `/data` | measured | how |
|---|---|---|
| wall, `/data` | 0.37–0.70 s (n=6 pairs, median ~0.38) | HTTP (R6−R1)/5 |
| wall, `/tmp` (tmpfs) | ~0 s (R6 3.95 s < R1 4.28 s, n=1) | same |
| **CPU, `/data`** | **150–339 ms** (base n=6: 285, 159, 339, 167, 295, 150) | wobs `cpuTimeMs` (R6−R1)/5 |
| CPU, `/tmp` | ~4 ms (n=1) | same |
| guest block requests | **24 writes, 10.8 MB, avg ~440 KiB**; the sync after adds 13 more (2 MB) and a 63 MB discard | guest `/sys/block/wdb/stat` |
| DO SQLite insert, 64 MiB in 1 MiB rows + 1 sync | **CPU 99–110 ms (n=3) ≈ 21 ms per 12.8 MB**; wall 362–519 ms | new `wbench` route on scratch DO `wbench1`, wobs |
| host JS (CowDisk + SqlStore log + dirty-cap gate) | **45–65 ms CPU per 12.8 MB (n=5)**; SQLite inside that ~5 ms | `hostpath.ts`, real code over node:sqlite (simulated, Mac) |
| `/data` remount `nodiscard` / `nodiscard,commit=30` + 30 s dirty expiry | CPU/run medians 220 / 257 ms vs base 167 ms (n=3 each): **no effect** | `ab2.sh`, wobs |
| `disk.compactMiB: 0` | CPU/run [125, ~0, 204] vs base [285, 159, 339] (n=3) | `ab.sh`, wobs |

1. **The bottleneck is CPU in the `/data` write path, not waiting on storage.** In base3 the elapsed time grew 345 ms per run and CPU grew 339 ms per run.
   - Sync waits add a lot of request-to-request noise: syncMs per request is 267–3890 ms, and most requests have one 1–2 s sync in R1 and R6 alike. They are not a consistent per-run cost.
2. **It is not the block request size.** The guest merges writes into ~440 KiB requests (max_sectors_kb 512), only 24 per run.
3. **It is not DO SQLite** (≈21 ms CPU per 12.8 MB, measured). **It is mostly not the host JS path either** (45–65 ms, simulated).
   - That leaves **~100–250 ms CPU per run unaccounted for**. By elimination it is in the guest kernel's ext4 delalloc, writeback and block path (the wasm kernel), which tmpfs never enters. That is an inference: I did not profile the guest kernel.
   - The mount options `discard`, `commit=1` and 1 s dirty expiry are set in `unkernel/guest/base/initramfs/init:97-102` and documented in `unkernel/.agents/data-disk.md`. Changing them did not move CPU (n=3).
4. **One confirmed inefficiency, outside the per-run path.** `compactLog` (`src/store.ts`, after the commands in every `/run`) reads each moved 4 KiB block with `SELECT substr(d, …)` on a 1 MiB segment.
   - SQLite loads the whole blob for that. In node:sqlite, 2048 such reads took 324 ms against 14.6 ms for reading each segment once (**22x**, simulated, n=2).
   - Prod compactions moved 64–434 blocks per request.
   - Not fixed in this wave. It is the clean next MR: read each victim segment once, slice in JS, and add a unit test comparing the digest before and after compaction.
5. **Memory finding, not investigated:** `disk.maxDirtyBytes` reached **84–133 MB** (wave 10 and now), with a 4 MiB dirty cap and a 48 MiB guest. The gate counts `mem.size*4096 + inflightBytes`, so something holds far more than the cap. The isolate did not reset, but this is a blast-radius risk to look at.

## Before / After / container (no After, because no fix)
| workload | Before (wave 9/10, prod) | After | container (`alpine:3.21.10 --cpus 1`) | sha |
|---|---|---|---|---|
| `zstd -3` 12.8 MB | 0.123 s | not run | 0.0578 s | `bb6530c4…` |
| `zstd -d` to `/data` | 0.527 s (this wave: 0.37–0.70 s, n=6) | not run | 0.0203 s | `0a8d1741…` (checked again this wave: `m-c30-1-R6`) |
| `sqlite3 work.sql` file DB | 1.006 s | not run | 0.190 s | `58d0066c…` |

Isolate health this wave: every `/run` reply had `saveErrors 0`, 0 memory-limit logs, `recycles 0` and `synced true` (ab, ab2, blkstat and mnt: 33 requests). The isolate changed after the deploy (`02965910` → `ade21b17` → `41a61afb`); those changes came from deploys and cold starts, not from memory resets. No 20-run proof was taken, because nothing changed in the data path.

## Next steps, in order
1. **Profile the guest kernel during `zstd -d`** with kprof (`KPROF_PERIOD`, `src/kprof.ts`). It is off in prod, so this needs a deploy with the var set, or a local `cf dev`. That tells ext4/mballoc/jbd2/writeback/reclaim apart. Without it, any kernel-side change is a guess.
2. Fix `compactLog` per item 4 (simulated 22x on that path; it takes CPU in every request that compacts).
3. Find out why `maxDirtyBytes` exceeds the 4 MiB cap by 20–30x.

## Not done / not checked
- No speedup, no After benchmark, no 20-run 0-reset proof after a fix.
- The guest kernel was not profiled. The "~100–250 ms in the guest ext4 path" figure is by elimination.
- sqlite3 file-DB I/O was not separately profiled. It is presumably the same path.
- wobs rows were matched to requests by order and time, not by request id.
