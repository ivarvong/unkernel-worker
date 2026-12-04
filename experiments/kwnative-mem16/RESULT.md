# Wave 9: smaller kwnative guests, `nodejs/undici` git, and `sqlite3.kwlibc.wasm` on unkernel-aot2 (2026-12-04 06:15–06:55 UTC)

Scope: account ivar-individual-account only, Worker `unkernel-aot2` only, no Cache API. Both deploys ran `npm run check` rc=0 chained with `&&` before `cf deploy`:
- **vf581567e**: `memoryMiB` floor 16 for kwnative, plus sqlite3 in native slot 10.
- **v411b937b**: floor corrected to 48 (the measured kernel guard).

Branch `kwnative-git` was pushed. No PR was opened.

## Verdict
1. **16 and 24 MiB guests do not boot. The floor is 46 MiB (measured), not the 64 MiB clamp.** Asking for 16 or 24 returns `BootError: not enough memory for the 1.8 MiB initrd (have 16 MiB, need at least 46 MiB)`.
   - That error comes from the kernel host's own guard, `unkernel/js/core/kernel.ts:1450`. It requires the kernel image (`_end`, about 11 MiB) plus 32 MiB plus the initrd. `index.ts:851` is not involved.
   - A booted 46 MiB guest reports MemTotal 35,188 kB with 7,412 kB used. So a ~24 MiB guest would probably fit if the guard were relaxed. That is a hypothesis: the guard is in the `unkernel` submodule and was not changed.
   - Shipped: `src/run-mem.ts` sets the kwnative floor to **48** (46 plus 2 MiB slack). Without NATIVE_EXEC the floor stays 64.
   - Headroom gained: **+16 MiB** per isolate, not +40–48.
   - The code default is `MEMORY_MIB = 96`, not 64, and was not changed.
2. **(a) undici at 48 MiB: `fsck --full` is unlocked (0 resets). `repack -a -d -f` is not (4 of 4 requests reset the isolate).**
   - fsck's wasm memory peaked at 70.8 MB. 70.8 MB on top of a 64 MiB guest exceeds the ~128 MB isolate; on top of a 48 MiB guest it fits.
   - `pack-objects` under repack reached **111.0 MB** of wasm memory (`memEnd 111,017,984`). Natively, the container's repack maxrss is 48.0 MB. No guest the kernel will boot (≥46 MiB) makes that fit.
3. **(b) `sqlite3.kwlibc.wasm` is correct in prod: 41 of 41 runs bit-exact with Alpine's sqlite 3.48.0, 0 resets, one isolate. It is 5.3x slower than the container on a file DB.**
   - On a `:memory:` DB it is about 2.5x slower (n=1 request, an estimate).
   - So roughly 0.6 s of the ~1.0 s per run is the file I/O path through the guest kernel. That split is analysed, not profiled.

## (a) `nodejs/undici` @ `9f380873`, 37,810 objects, 18.05 MiB pack: prod 48 MiB guest vs Linux arm64 container (n=3 medians)
**Prod setup:** `unkernel-aot2` vf581567e, VM `kwn64`, `memoryMiB: 48` echoed in every reply, kwlibc git 2.54.1 (wasm-native).
- Per run = (HTTP wall at R2 − at R1) / (R2 − R1), with R = 1 vs 11 for status, log and diff, and 1 vs 4 for fsck.
- The commands, including the git memory config, are identical to wave 7's `cmds.sh` and are run the same way on both sides.

**Container setup:** `alpine:3.21.10 --cpus 1`, git 2.47.3, cloned from the same bundle (`undici.bundle` sha256 `d26dab80…`). Each number is a single run after one warm-up. fsck and repack were re-timed with GNU `time`, because the first `date` walls jumped (17.69 / −15.42 s).

| command | prod per-run s [3 runs] | container s [3 runs] | prod ÷ container | output, both sides | peak wasm memEnd | resets |
|---|---|---|---|---|---|---|
| `status --porcelain=v2 --branch` | **0.044** [0.013, 0.044, 0.055] | 0.0318 [0.0381, 0.0318, 0.0314] | 1.4x (at the method's resolution) | `4b5a5948be484138` | 18.0 MB | 0 |
| `log -n 50` | **0.036** [0.060, 0.036, 0.018] | 0.0032 [0.0032, 0.0034, 0.0032] | ~11x (at the method's resolution) | `023103fb588647ee` | 16.6 MB | 0 |
| `diff HEAD~50` | **0.163** [0.178, 0.111, 0.163] | 0.0560 [0.0560, 0.0570, 0.0548] | 2.9x | `08d411c602659b0b` | 32.0 MB | 0 |
| `fsck --full` | **1.917** [1.930, 1.733, 1.917] | 1.151 [1.155, 1.151, 1.148] | **1.67x** | empty (`e3b0c442…`) | **70.8 MB** | **0** |
| `repack -a -d -f -q` | **not measurable**: 4 of 4 requests ended with "isolate exceeded its memory limit" | 4.361 [4.361, 4.346, 4.394] (maxrss 48.0 MB) | — | container: `in-pack: 37810` | **111.0 MB** (pack-objects) | **4** |

- **Status, log, diff and fsck:** 24 requests, all on isolate `9aedf68e` (isolateRun 7–30). They logged 0 memory-limit messages and had `saveErrors` 0. Every output matches the container.
- **The repack failure.** The guest saw `fatal: fsync error on '.git/objects/pack/tmp_pack_…': I/O error`, because the disk save failed when the isolate was reset. The next run rolled the disk back. After rollback the repo is intact: `in-pack: 37810`, 1 pack, and `fsck --connectivity-only` is clean (request `sq-first`).
- **Resolution.** Each prod request's HTTP wall varies by about ±0.3 s. Over 10 reps that is about ±30 ms per run, so the status and log ratios are not meaningful.

## (b) `sqlite3.kwlibc.wasm` (SQLite 3.48.0 amalgamation) vs Alpine `sqlite-3.48.0-r4`
**The binary.**
- Source: `sqlite-amalgamation-3480000.zip` (sha256 `d9a15a42…`), built in 14 s with `kwcc -O2 -s -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_ENABLE_{FTS5,RTREE,MATH_FUNCTIONS,COLUMN_METADATA,DBSTAT_VTAB} -DSQLITE_SECURE_DELETE -DSQLITE_DQS=0` (`build-sqlite.sh`).
- Output: **1,847,422 B** (sha256 `dea6d3a4…`, 679,633 B gzipped), in slot 10, which was empty. The upload was 35.6 MB, 11.8 MB gzipped.
- In prod, `sqlite3 --version` prints the same source id as Alpine's (`d2fe6b05…`).

**The workload** (`sq/gen-work.py`, `work.sql` sha256 `6c7dc06f…`, 2.96 MB):
- 51,000 single-row `INSERT` statements in one transaction.
- 2 `CREATE INDEX`.
- 3 `JOIN` + `GROUP BY` queries (one with `HAVING`).
- An `UPDATE`, a `DELETE`, a `count`/`sum`/`total` query, and `PRAGMA integrity_check`.
- The database is a file: the guest's `/data` in prod, the overlay fs in the container. It ends at 2,519,040 B on both sides.

**Prod setup:** per run = (wall(R=6) − wall(R=1)) / 5, n=3 pairs. Then one request of 20 runs in a row.

| | prod (48 MiB guest) | container (`alpine:3.21.10 --cpus 1`) | prod ÷ container |
|---|---|---|---|
| work.sql, file DB, per run | **1.006 s** [1.410, 1.006, 0.878] | **0.190 s** [0.190, 0.187, 0.193] | **5.3x** |
| same, 20 runs in one request | per-command `ms` median 0.938 s [0.846–1.046] | — | 4.9x |
| work.sql, `:memory:` (n=1 request of 10 runs) | ≈0.43 s per run: (5.11 s request − ~0.81 s boot and prep) ÷ 10. The ~0.81 s is S48-R1 (1.75 s) minus one 0.94 s file run. An estimate. | 0.17 s [0.16, 0.17, 0.17] | ≈2.5x |
| output sha256 | `58d0066c7dbac240…` in **41 of 41** file-DB runs and 10 of 10 `:memory:` runs | `58d0066c7dbac240…` (full output in `sq/lx.out`) | bit-exact |
| memory | wasm `memEnd` 17.7 MB (file), 19.9 MB (`:memory:`) | maxrss 6.1 MB (file), 7.1 MB (`:memory:`) | |
| resets | 0: all 8 requests on isolate `0f2a382f` (isolateRun 7–14), 0 memory-limit logs, `saveErrors` 0 | | |

## Code (branch `kwnative-git`)
- `src/run-mem.ts` (new): `runMemoryMiB(asked, native, dflt)`. The floor is `NATIVE_MIN_MIB` = 48 when wasm-native processes are on, else 64. The ceiling is 128.
- `src/index.ts:851` now calls it with `nativeExec(this.env).native !== undefined`.
- `test/run-mem.test.ts` (new): 3 tests. `npm run check` rc=0 with 21 tests.
- Checked in prod on v411b937b: asking for `memoryMiB: 16` returned `memoryMiB: 48`, and the guest booted with sqlite3 native.

## Not done / not checked
- **Relaxing the kernel's 32 MiB boot guard** so that 24 MiB can be tried. It is a change to the `unkernel` submodule and needs its own push.
- **Getting undici repack under the limit.** That needs either a cap and a fix for wasm memory growth in kwsys.c (wave 8: it grows in 1/8 steps and reuses freed ranges first-fit), or finding why pack-objects uses 2.3x its native RSS. Neither was profiled.
- **Other places that still clamp to 48 or 64:** `store.ts` DiskConfig (floor 48, used only when `disk` is passed), `job.ts:232` (64), `ci.ts:666` (48), and the `admit` shrink floor `MIN_MIB = 64`.
- The container's git is 2.47.3, not 2.54.1. Outputs matched anyway.
- Not run: python3 at 48 MiB beyond one `cpu.py` (`be753732231f`, bit-exact); commander was tested only with status and fsck (outputs equal wave 7's).
