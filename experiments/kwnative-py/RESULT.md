# Real CPython 3.12.16 on kwlibc, wasm-native in prod (unkernel-native, 64 MiB guest) vs a Linux arm64 container (2026-12-04 04:40–05:00 UTC)

Scope: one account, Worker `unkernel-native` only, version **`8e55f643`** (deployed after `npm run check` rc=0, 18 tests passed, chained with `&&`). Every guest ran at `memoryMiB: 64`. No Cache API. Branch `kwnative-git` pushed, no PR.

## Verdict
- **It works, with no profile and no stubs.** Stock CPython 3.12.16, cross-compiled with `kwcc` against `kwlibc`, runs in prod as a wasm-native Linux task. That covers `json`, `hashlib` (`_sha2`/`_md5`, no OpenSSL), `zlib`, `math`, `struct`, `decimal`, `asyncio`, `http.client`, `random`, `argparse`, `dataclasses` and `typing`.
- **Outputs are bit-exact with the container.** The container ran Alpine 3.21.10's python **3.12.16**, the same version. Matches: `cpu.py` **with `import hashlib`** gives `sum=be753732231f`, the json+hashlib smoke gives `805e2dee…`, and `smoke.py` lines (zlib/md5/factorial/struct) are byte-identical.
- **Speed (measured, warm in-boot, n=3 medians): 2.6–3.3x the container on real work.** `cpu.py` is 0.93 s vs 0.29 s (3.2x). That is **6.6x faster than the ahead-of-time-translated build (6.13 s)** and **42x faster than interpreted (38.6 s)**.
- **0 isolate resets.** 38 requests (including 5 file PUTs) ran in one DO isolate: `48a42b4c`, isolateRun 1→38 with no gaps, recycles 0, 0 memory-limit logs, saveErrors 0. They included 209 wasm-native python processes, all exit 0, and 3 boots of 20 consecutive `python3` runs (`bis-py20-1..3`).

## PROD vs LINUX ARM64 CONTAINER
Prod per-run = (HTTP wall with R2 reps − with R1 reps) / (R2 − R1), each in its own request, in the same boot after a `python3 -c pass` prep. R = 1 vs 11, or 1 vs 4 for cpu. This method is needed because the DO clock does not advance during native compute (python's `perf_counter` reads 0.000 in prod). Container: `alpine:3.21.10` arm64, `docker --cpus 1` on colima (M5 Pro), single-run wall from `date +%s.%N` after one warm-up. Commands are identical on both sides (`lx/cmds.sh`), including the `| sed` in cpu, which is interpreted busybox in the guest.

| command | prod per-run (s) [3 runs] | Linux container (s) [3 runs] | prod ÷ Linux | output (both sides) | python wasm memEnd |
|---|---|---|---|---|---|
| `cpu.py` (full, `import hashlib`) | **0.928** [0.826, 0.928, 1.326] | 0.290 [0.295, 0.288, 0.290] | **3.2x** | `sum=be753732231f` | 19.3 MB |
| `imports.py` (json re decimal datetime asyncio http.client hashlib zlib … typing) | **0.150** [0.128, 0.150, 0.158] | 0.0576 [0.055, 0.058, 0.065] | **2.6x** | `IMPORTS ok` | 27.5 MB |
| `-c 'import json, hashlib; print(sha256(json.dumps({"ok":1})))'` | **0.054** [0.054, 0.053, 0.071] | 0.0161 [0.020, 0.015, 0.016] | 3.3x | `805e2deeb05e0c13…` | 19.3 MB |
| `-c pass` (startup floor) | **0.052** [0.044, 0.068, 0.052] | 0.0083 [0.009, 0.008, 0.008] | 6.2x | — | 17.1 MB |
| 20 consecutive smoke runs, one boot | whole request 2.08 / 2.77 / 2.37 s, including boot + install (~0.8 s) | 0.286 [0.289, 0.286, 0.286] | — | 60/60 = `805e2dee…` | 19.3 MB |

| reference: `cpu.py`-class workload in prod | s | vs kwlibc |
|---|---|---|
| **kwlibc CPython, wasm-native (this)** | **0.93** | — |
| ahead-of-time-translated Alpine python3 (wave 3, `cpu_nohash`, profile build) | 6.13 | 6.6x slower |
| interpreted guest python3 (2026-12-02) | 38.6 | 42x slower |

- **Resolution.** HTTP-wall noise is about ±0.3 s per request, which is about ±0.1 s per cpu run (÷3) and about ±0.03 s per small run (÷10). So the `pass`/smoke ratios are near resolution, and the cpu spread (0.83–1.33) is that noise.
- **First run in a boot is slower (measured, n=3).** cpu R1 − pass R1 = 1.65 / 1.53 / 1.07 s. The likely cause is a cold page cache after each boot (stdlib .pyc read from DO storage). That is a hypothesis; I did not instrument it.
- **The first run in a new isolate is slower still:** `print(1)` took 2.29 s host-ms. That is the one-time compile/instantiate of the 9.4 MB module.
- **Memory.** The python wasm memory (`memEnd`) peaks at 19.3 MB for cpu and 27.5 MB for imports. It sits outside the 64 MiB guest budget: the earlier uncapped-native-memory finding still holds, and `src/native-wasi.ts` still needs a per-process cap. Container max RSS for cpu was 10.9 MB.

## Module
| artifact | B | gz | sha256 |
|---|---|---|---|
| `python3.kwlibc.wasm` (CPython 3.12.16, `-O2`, `-s`, every stdlib extension static, `dynload_stub`) | 9,389,666 | 2,555,573 (-9) | `5529ff60fbac24a1…` |
| stdlib `pylib.tar.gz` → `/data/py/lib/python3.12` (Lib minus test/idlelib/tkinter/turtledemo/ensurepip/lib2to3, plus `_sysconfigdata`, 519 .pyc) | 6,357,279 | — | `d8b9db27fcd9b6f5…` |
| Worker upload after adding slot09 | 33.8 MB | 11.17 MB | — |

- Source: `Python-3.12.16.tar.xz` with sha256 `b5796915…`, checked against python.org's release API.
- Built in `ukbuild`: a native 3.12.16 build python (47 s, measured), then the kwcc cross build (its time was not measured; the first `make` was killed by SIGPIPE from my `| head`, and the re-run finished with rc=0).
- Static modules: array, _asyncio, _bisect, _contextvars, _csv, _heapq, **_json**, _lsprof, _opcode, _pickle, _queue, _random, **_struct**, _zoneinfo, audioop, **math**, cmath, _statistics, _datetime, _decimal, **binascii**, **zlib** (kwlibc libz.a), **_md5 _sha1 _sha2 _sha3 _blake2**, pyexpat, _elementtree, CJK codecs, unicodedata, _crypt, fcntl, grp, mmap, _posixsubprocess, resource, **select**, _socket, spwd, syslog, termios, _posixshmem, _multiprocessing. Core builtins (posix, errno, time, _io, …) are always in.
- Missing because there is no library for them: _ssl, _hashlib (OpenSSL), _ctypes, _sqlite3, _bz2, _lzma, readline, _curses, _uuid, dbm.
- No source patches. The configure overrides are only `config.site` (`/dev/ptmx`, `/dev/ptc`, `dlopen` = no) plus `MODULE_BUILDTYPE=static`, `--host=aarch64-unknown-linux-musl`, `CC=kwcc`.
- The module is 9.4 MB, not the hoped-for 4–6 MB. Most of the extra is likely unicodedata, the CJK codecs and libmpdec, but I did not measure per-object sizes. It still fit the deploy (11.17 MB gz accepted).

## How it runs in prod
- python is bundled in native slot09 (kwsha `5529ff60…`). The guest file `/data/py/bin/python3` has that exact sha, so the native kwrun launcher runs it in the kernel's isolate.
- Every request first runs `sudo sh /data/wasm/install.sh` (the binfmt → `/data/wasm/kwrun` native launcher). Without it, the image's `wasi` binfmt sends the exec to kwwasi on vsock 1021, which fails with `Connection reset` (rc 126). I saw this on a fresh VM `kwpy64`, and in `B-final`, where I left the install step out by mistake. All benchmarks used VM `kwn64`, which has `/data/wasm`.

## Not done / not checked
- Workers Observability and traces for these requests were not queried. The checks were the per-response `logs`, `isolate`, `recycles` and `saveErrors` fields.
- `cext`-style C-extension benchmarks (zlib 32 MB, sort, re) were not run.
- No per-process memory cap was added.
- The fresh-VM path (kwrun not installed) was not fixed.
