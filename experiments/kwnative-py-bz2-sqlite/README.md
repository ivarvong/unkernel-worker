# kwnative-py-bz2-sqlite: `_bz2` and `_sqlite3` built into `python3.kwlibc.wasm` (2026-12-04)

CPython 3.12.16 on kwlibc (see `../kwnative-py`) now links real libbz2 1.0.8 and SQLite 3.48.0, so
`import bz2, sqlite3, json, hashlib, zlib` works natively with no shim. No CPython source patches, no `Setup.local`:
configure's `MODULE_BUILDTYPE=static` picks both up from `BZIP2_CFLAGS/LIBS` and `LIBSQLITE3_CFLAGS/LIBS`.

## Build (ukbuild container, `/w` = the case-sensitive build volume)
1. `build-deps.sh`: `kwcc -O2` the seven bzip2 1.0.8 library files (tarball sha256 `ab5a0317…`) into `libbz2.a`
   (82,564 B), and the 3.48.0 amalgamation (`-DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION=1`, plus math
   functions, FTS5, RTREE, column metadata, `DQS=0`) into `libsqlite3.a` (1,786,396 B). 15 s.
2. `build-py.sh`: `../kwnative-py/build-py.sh` plus the four env vars, into a separate build dir. About 2 min.
   Makefile shows `MODULE__BZ2_STATE=yes`, `MODULE__SQLITE3_STATE=yes`; `Modules/config.c` has both inits.

| `python3.kwlibc.wasm` | B | gzip -9 B | sha256 |
|---|---|---|---|
| before (`../kwnative-py`) | 9,389,666 | 2,555,573 | `5529ff60fbac24a1…` |
| after (this) | 10,981,080 | 3,116,708 | `0136c25687c17f30…` |
| delta | +1,591,414 (+16.9%) | +561,135 (+22.0%) | — |

The stdlib tarball is unchanged (`bz2.py` and `sqlite3/` were already in it).

## Verification (measured, 2026-12-04)
Guest: local `cf dev` (dev-local config plus `WASM_EXEC=1 NATIVE_EXEC=1` in `.dev.vars`), one 64 MiB VM, the new module
bundled in slot09, run through the kwrun binfmt. Container: `ukpyci:3.21.10` (alpine 3.21.10 + apk python 3.12.16,
libbz2 1.0.8-r6, sqlite-libs 3.48.0-r4), arm64, `--cpus 1`, colima. Same scripts (`py/`) on both sides.

| test | container | guest (cf dev) | equal |
|---|---|---|---|
| `imp5.py`: `import bz2, sqlite3, json, hashlib, zlib, _bz2, _sqlite3` | `IMP5 ok 3.48.0 941db3e45f84abe0` | same | yes |
| `bz2t.py`: levels 1/9 on fixture×20 + 200 kB random, multi-stream, incremental, `bz2.open` file, CRC flip and block corruption → `OSError` | `bz2 sha 479058e0f7f8dc06…` | same | yes |
| `sqt.py`: 10,000-row transaction, index (plan uses it), JOIN + GROUP BY, window rank | `sqlite 3.48.0 sha 838eeb923936508f…`, db 434,176 B | same | yes |
| `cpu.py` | `sum=be753732231f` | same | yes |
| `imports.py` | `IMPORTS ok` | same | yes |

All five guest runs exit 0 (`out/guest-cfdev.out`), `out/compare.txt` is line-for-line equal (timings stripped).
Negative control: the previous module (`5529ff60…`) on the same VM gives `ModuleNotFoundError: No module named '_bz2'`
and `'_sqlite3'` (`out/neg2.txt`), and still `sum=be753732231f`.

## Not done
- Not deployed; no prod run. Timings were not benchmarked (the local DO clock is not a measurement).
- `src/native` is gitignored: rebuild slot09 with `tools/wasmexec/tools/native-bundle.mjs` from `build-py.sh`'s output.
- `_lzma`, `_ssl`/`_hashlib`, `_ctypes` are still missing.
