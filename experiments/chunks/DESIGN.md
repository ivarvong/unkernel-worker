# Chunked block store and lazy golden overlay (chunks agent): design

Files: cf-worker/src/store.ts (most of it), golden.ts, golden-reader.ts (new), index.ts, job.ts, ci.ts,
platform/config.ts + registry.ts (a `disk` key), dev-entry.ts (local-only R2 seeding route).

## Layouts (DiskConfig.layout, fixed when a disk is created or prepared)
- In place, `c64` `c128` `c256` `c1024` `c2048` `c4096`: table `chk(c, d)`, one row per chunk of N KiB, trailing
  zero blocks cut off. A flush groups CowDisk's 4 KiB blocks by chunk and writes each touched chunk once;
  a chunk the flush does not cover whole is read-modify-written (its current content from the row cache,
  its row, the legacy rows or the golden).
- Log, `log` `log2` `log4` (1, 2, 4 MiB segments): table `seg(s, m, d)`: `m` the block list (u32; high bit =
  block became zeros, no data), `d` the data. A flush appends its blocks in segments of up to N MiB,
  whatever their locality. Index block -> (segment, slot) rebuilt at open from the `m` columns. No RMW.
  Reads are substr() inside SQLite. Space of overwritten blocks: compactLog() between runs/jobs
  (DiskConfig.compactMiB), never while a journal is open; a shard's reset deletes everything anyway.

## Layers, top down, for a block
1. this object's chunk row / log entry; 2. legacy `blk` rows (4 KiB rows of an older version: read only,
never written again, no conversion); 3. the lazy golden (meta `lazy`): R2 objects
`golden/<name>/<export>/k<kib>/<c>` (log layouts read the 1 MiB layout); 4. zeros.

## Journals and the save contract
- Undo: in place, `chk_undo(c, d)` (first change to a chunk since the last clear keeps the old row, NULL
  if none); log, a high-water mark meta `undo_seg` (rollback deletes newer segments). Legacy `blk_undo`
  rows are still rolled back (a hop of the old version that died across the upgrade).
- Generation first: the meta `gen` is written in the first transaction of every flush, as before.
- Transactions are at most `saveBytes` (default 2 MiB) of chunk/segment data, each followed by sync()
  held through yieldGate, as before.
- Pool journal: not needed on a lazy shard (the golden is in R2): reset = delete own rows + journal,
  gen back to the golden's. A legacy pool (blk_pool) still resets the old way, plus its chunk rows.

## Lazy golden overlay
- diskPrepare(name, _, {layout, disk}): no import. Makes the golden's chunk layout once per export and
  size (rechunkGolden, from the c<i> objects, written under the export's immutable prefix, index last),
  then startLazy: drop legacy tables (DROP TABLE: rowsWritten 0), delete own rows, set meta in one tx.
- A shard opened lazily reads the golden index (chunk list) and serves untouched chunks from R2 through
  an isolate-wide LRU (goldenCacheBytes, default 12 MiB) with in-flight dedupe; prefetchMiB optionally
  warms it from the chunks this shard read last time (meta `hot`).
- Read path: GOLDEN_RPC, a service binding to the CI Worker's `GoldenReader` WorkerEntrypoint (read only:
  goldenIndex/goldenChunks, prefix and size validated, 32 chunks per call); without it, the VM Worker's own
  GOLDEN binding. Exports and golden builds still use the VM Worker's GOLDEN binding (not yet split).
- Goldens stay immutable; export keeps the c<i> format (every version reads it) plus the chunk layout of
  the exporting disk. The ci-* export refusal in ci.ts is unchanged.

## DiskConfig (store.ts), per VM and per job
layout, dirtyBytes (the index.ts gate, now in BYTES: CowDisk blocks + the save's chunk/segment buffers),
saveBytes, rowCacheBytes, goldenCacheBytes, compactMiB, overlay (false = copy the golden into own rows at
prepare: the old import, for comparison), prefetchMiB, memoryMiB, swapMiB (default 1 GiB: swap is always on),
zswap/zswapPct/zswapComp, diskGiB (4: the bundle's template). Defaults: DISK_DEFAULTS, then the VM Worker's
DISK_CONFIG (JSON) / DISK_LAYOUT, then the request. Accepted by /run/ (`disk`), the job API (`disk`), a CI
run spec / platform config (`disk`, plus `diskLayout`); each result records `config`.
