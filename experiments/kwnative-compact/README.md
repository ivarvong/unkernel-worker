# compactLog: read each victim segment once (2026-12-04)

**Problem.** `compactLog` (`src/store.ts`) copied every live block out of a victim segment with
`SELECT substr(d, ?, 4096) FROM seg WHERE s = ?`. SQLite loads the whole segment blob (1 MiB) for each of
those reads, so moving 2048 blocks read about 2 GiB. Production compactions moved 64–434 blocks per request
(kwnative-io).

**Fix.** Each victim row is read once (`SELECT d`), its live slots are copied into one preallocated output
segment, and the row is dropped before the next victim. Extra memory: one source segment (`seg_blocks` x 4 KiB:
1 MiB, 4 MiB for `log4`) plus the output segment, the same bound as before for the output. A victim with only
zero entries left is not read at all. Packing, transactions, mark handling and row counts are unchanged.

**Measured (simulated: node:sqlite file DB on an Apple laptop SSD, not DO SQLite).** `bench.ts`: 64 segments of
256 blocks, overwrites leave 32 of them 64-live, 2048 blocks moved into 8 new segments, 32 freed. n=3 per run,
two runs each, alternating (`bench.ndjson`):

| | ms per compaction | byte-exact |
|---|---|---|
| before (`substr` per block) | 345.9, 348.3, 352.3, 353.6, 354.4, 355.0 | 6/6 |
| after (one read per victim) | 36.1, 38.0, 40.3, 40.3, 40.4, 40.6 | 6/6 |

About 9x for the whole call. That includes writing the 8 output segments and deleting 32 rows, which the fix does not change.

**Tests.** `test/compact-log.test.ts` (over `test/sqlite-storage.ts`, a DurableObjectStorage stand-in on node:sqlite):
- 4 victims (one with zero entries still newest) packed into 2 output segments. Every block is byte-exact before and after, and a second pass moves nothing.
- One `SELECT d` per victim with live data, and no `substr`. This test fails on the old code.
- No compaction while a journal is open.

A hand mutation (reading slot + 1) fails the byte-exact test.

Run the bench from the repo root:
`node experiments/kwnative-compact/bench.ts src/store.ts <scratch.db> 3`
For the "before" column, point it at a copy of the old `src/store.ts` placed in `src/`.
