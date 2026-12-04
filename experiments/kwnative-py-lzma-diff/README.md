# kwnative-py-lzma-diff: `_lzma` in `python3.kwlibc.wasm`, GNU `diff` and `patch` on kwlibc (2026-12-04)

CPython 3.12.16 on kwlibc (see `../kwnative-py-bz2-sqlite`) now also links liblzma from xz 5.8.4, built single-threaded.
With it, `import lzma` works natively and needs no shim. GNU diffutils 3.10 (`diff`) and GNU patch 2.7.6 are built as
kwlibc wasm64 programs. All three use the same versions as Alpine 3.21.10's apk packages (`xz-libs-5.8.4-r0`,
`diffutils-3.10-r0`, `patch-2.7.6-r10`).

## Build (ukbuild container, `/w` = the case-sensitive build volume)
1. `build-lzma.sh` builds liblzma with `kwcc -O2` and these configure flags: `--disable-threads`, static only, no
   xz/xzdec/lzmadec/scripts/docs/nls, `--disable-microlzma` and `--disable-lzip-decoder`. Output: `liblzma.a`,
   207,896 B, in `pydeps`. About 1 min. `config.h` has no `MYTHREAD_*`, and has CRC64, SHA256 and the LZMA2 encoder.
2. `build-py.sh` is `../kwnative-py-bz2-sqlite/build-py.sh` plus `LIBLZMA_CFLAGS/LIBS`, with output to `py/kw3`.
   - Result: `MODULE__LZMA_STATE=yes`, and `Modules/config.c` has `PyInit__lzma`.
   - No `Setup.local` and no CPython patch were needed: configure's `MODULE_BUILDTYPE=static` picks the library up.
3. `build-diff-patch.sh` builds both tools with `kwcc -O2 -s`, `--host=aarch64-linux-musl`. No source changes.
   - One fix was needed. kwcc defines no CPU macro, so gnulib's `sigsegv.c` (diffutils' stack-overflow handler)
     fell through to the 32-bit ARM `arm_sp` field and failed to compile.
   - That one object is built with `-D__arm64__`, which selects the aarch64 `ucontext` layout that kwlibc uses.

| artifact | B | gzip -9n B (macOS gzip) | sha256 |
|---|---|---|---|
| `python3.kwlibc.wasm` before (wave 16, `_bz2` + `_sqlite3`) | 10,981,080 | 3,116,701 | `0136c25687c17f30…` |
| `python3.kwlibc.wasm` after (+ `_lzma`) | 11,128,282 | 3,177,717 | `e5336468117a5921…` |
| delta | +147,202 (+1.34%) | +61,016 (+1.96%) | |
| `diff.kwlibc.wasm` | 279,590 | | `fd947861f3d5414b…` |
| `patch.kwlibc.wasm` | 269,489 | | `4fab32dd96a6ee53…` |

(Wave 16 reported 3,116,708 B gzip for the same file, measured with a different gzip build. Both rows above use the same macOS `gzip -9n`.)

## Verification (measured, 2026-12-04)
**Guest:** local `cf dev` (dev-local config plus `WASM_EXEC=1 NATIVE_EXEC=1`) with one 64 MiB VM.
- The three modules were bundled temporarily in slots 09, 13 and 14 and run through the kwrun binfmt.
- All 19 `wasmExec` runs were `native: true`, with recycles 0 and saveErrors 0.

**Container:** `ukci17:3.21.10` (`Dockerfile.ci`), which is `ukpyci:3.21.10` plus apk diffutils, patch and xz. It ran
on arm64 with `--cpus 1` as uid 1000.

Both sides ran the same scripts (`ctest.sh`, `py/`, `diff/dtest.sh`) on the same `trees.tar`.
- `a/` is xz 5.6.4 `src/xz` and `b/` is xz 5.8.4 `src/xz`, 31 files each, with the original mtimes.
- `c/` holds two 8-byte binary files. sha `ea19e087…`, made by `diff/mktrees.sh` from the official tarballs.

| test | container = guest | equal |
|---|---|---|
| `imp6.py`: `import bz2, sqlite3, json, hashlib, zlib, lzma, _bz2, _sqlite3, _lzma` | `IMP6 ok 3.48.0 True True 446a6dd599f0b89f` | yes |
| `lzt.py`: covers the cases listed below | `lzma sha 6ef89ed9972e4f80…` (e.g. `xz3=205292:867274ca95230f7f`) | yes |
| `bz2t.py` (wave 16) | `bz2 sha 479058e0f7f8dc06…` | yes |
| `sqt.py` (wave 16) | `sqlite 3.48.0 sha 838eeb923936508f…` | yes |
| `cpu.py` / `imports.py` | `sum=be753732231f` / `IMPORTS ok` | yes |
| `diff -ruN a b` | rc=1, 106,737 B, sha `da4df970e0d57003…` | yes |
| `diff -u` (one file) / normal `diff -r` / `--label` / same tree / binary / missing file | `ba6beb7e…` / `96089bf1…` / `3e423209…` / rc=0, 0 B / `Binary files … differ` rc=1 / rc=2 | yes |
| `patch -p1 --dry-run`, then `patch -p1` | rc=0, tree unchanged after the dry run; patched tree `ff823eda…` = tree `b` | yes |
| `patch -p1 -R` | tree `1eda6ab9…` = tree `a` | yes |
| reapply an already applied patch with `-f` | rc=1, 17 `.rej` files | yes |

`lzt.py` covers:
- presets 0, 1, 3 and 1|EXTREME on the fixture (×20) plus 200 kB of random data;
- checks NONE, CRC32 and SHA256;
- `FORMAT_ALONE`, and `FORMAT_RAW` with a delta + LZMA2 chain;
- an x86 BCJ filter, filter properties, multi-stream input, incremental encode and decode, and `max_length`;
- `lzma.open` write and read, with the file bytes compared;
- error cases: a corrupt middle byte, a corrupt tail byte, bad magic, truncated input, garbage input and the
  memlimit, each giving `LZMAError` with the same message on both sides.

`results/compare.txt`: 56 lines, line-for-line equal. The `CPU` timing line was excluded; its `sum=` was compared and matched.

**Negative controls** (`results/neg1.txt`):
- The wave-16 module (`0136c256…`, put in slot 15 temporarily) fails `imp6.py` and `lzt.py` with
  `ModuleNotFoundError: No module named '_lzma'`. It still prints `sum=be753732231f`.
- The guest's own `busybox diff -ruN` gives 104,826 B, sha `b44cd34a…`. That differs from GNU, so the diff check
  can tell the implementations apart.

## Notes and limits
- **Memory:** `lzt.py` grew the wasm memory to 104,660,992 B (`memEnd`). The presets were kept at ≤ 3 on purpose,
  since xz preset 6 needs about 94 MiB of encoder state.
  - Local workerd has no 128 MB isolate limit, so this run does not show whether the test fits in production.
  - Not run in prod.
- Not deployed, and no timing benchmark: the local DO clock is not a measurement.
- `src/native` is gitignored. To ship, bundle the three modules with `tools/wasmexec/tools/native-bundle.mjs`.
- `patch` runs external programs only for ed-style diffs and RCS/SCCS checkouts; neither was tested.
