# Wave 3 on unkernel-aot2: unmodified dynamically linked Alpine python3 in prod, in a Loader isolate with fixed 32 MiB wasm memory (2026-12-04 ~04:05–04:35 UTC)

Scope: account ivar-individual-account, Worker `unkernel-aot2` only. Deployed versions: `66871e44` (first), then **`0800b419`** (all numbers below). Each deploy was gated by `npm run check` rc=0. Inputs come from R2 (`unkernel-aot2-golden`, `aot/py32h/`). Workers Cache and the Cache API were not used: the Loader callback does an R2 get only when it builds a new isolate.

## Verdict
- **It works in prod.** Unmodified Alpine 3.21.9 `python3` (ld-musl + libpython3.12 + math.so, dynamically linked, each AOT-translated) runs in a Worker Loader isolate with `globalOutbound: null` and one fixed `WebAssembly.Memory({initial: 512, maximum: 512})` (32 MiB).
  - `print(1)` returns `1` with rc 0.
  - `cpu_nohash.py` returns `sha256(repr) = be753732231f` bit-exact, in every one of 9 runs.
- **Memory: 0 resets.** All 25 runs, including 10 consecutive requests, ran in one Loader isolate (`751ceb02`, isolateRun 1→25, monotonic). The 5.73 MB libpython module plus 32 MiB memory plus the 6.9 MB VFS fit (measured by absence of reset, not by heap size). I did not need to test a smaller memory or hot set, so the boundary was not measured.
- **Speed (measured):** warm `cpu_nohash` is **6.13 s** median (n=3). That is **22x the Linux arm64 container** (0.279 s) and **6.3x faster than the prod interpreted guest** (38.6 s). It is also about 1.8x slower than the same modules under node on the Mac (3.36 s).
- **It is a profile build, not a general python3.** Functions never executed in the profile are stubs. `import json` fails loudly with `untranslated pc …` (code null, `error` set), never a wrong result. Profiled workloads: `print(1)`, `cpu_nohash.py`, `sys.exit(7)`, a SyntaxError, a raised ValueError, and frozen-clock runs of all of them.

## PROD vs LINUX ARM64 CONTAINER (unmodified dynamically linked Alpine 3.21.9 python3)
| measure | prod `unkernel-aot2` v0800b419 | Linux arm64 container | x-container | prod interpreted guest | x-interpreted |
|---|---|---|---|---|---|
| `print(1)` cold isolate (R2 get + sha256 + compile + run) | **1,426 ms** host wall (HTTP 2.26 s), n=1 | not timed | — | — | — |
| `print(1)` warm isolate | **190–236 ms** (n=3), then 97–154 ms (10 consecutive) | not timed | — | — | — |
| `cpu_nohash.py`, first 3 requests (1st includes tier-up) | 11,216 / 6,362 / 6,698 ms → **median 6,698** | 0.279 s [0.279, 0.274, 0.279] | 24x | 38.6 s | 5.8x |
| `cpu_nohash.py`, warm n=3 (requests 13–15) | 6,126 / 6,621 / 5,696 ms → **median 6,126** | 0.279 s | **22x** | 38.6 s | **6.3x** |
| `cpu_nohash.py` reps=3 in one request | 19,759 ms → 6.59 s per run | | | | |
| output | `be753732231f` in 9/9 runs | `be753732231f` | | | |

How to read the timing:
- **Prod time is host wall.** It is `wallMs` in the outer Worker around the Loader RPC, so it includes Python startup (about 100–200 ms; see warm `print(1)`). The container number is the script's inner `perf_counter` time.
- **The in-isolate clock is frozen during compute.** `performance.now` does not advance, so the guest prints `in=0.000`. The in-isolate `Date.now` delta (`dateMs` 3,383–8,530 ms) does not agree with host wall, so I did not use it.
- **Sources:** Linux 0.279 s and interpreted 38.6 s are from earlier sessions (wave-2 RESULT); I did not re-run them.

**Negative tests (prod, `raw/neg-*.json`):**

| input | result |
|---|---|
| `sys.exit(7)` after a stderr print | code **7**, stderr `err\n` |
| `x = 1\ndef (` | code **1**, stderr `SyntaxError: invalid syntax` with the caret |
| `raise ValueError("boom")` in a function | code **1**, full traceback |
| `import json` (outside the profile) | code null, `error: untranslated pc 0xbad5cc = libpython+0x1ef5cc` |
| `reps: 9` | HTTP 400 `reps: 1..5` |

**Modules** (R2 `aot/py32h/`, sha256-checked in the Worker, fail closed):

| object | B | gz B | sha256 |
|---|---|---|---|
| libpython3.12 (hot3) | 5,733,853 | 1,166,957 | `763c73b0dd998bd3` |
| ld-musl (hot) | 307,680 | 93,173 | `12595a57601066a4` |
| math.so | 10,950 | 3,869 | `9a825ad7be5b075a` |
| python3.12 | 2,709 | 1,322 | `a7a29ea239aace09` |
| vfs.bin (715 entries, 9 files incl. 5.9 MB libpython ELF) | 6,864,455 | 2,364,452 | `15807fdb7bdfd1c3` |

## What changed
- **`src/aot/pyrun.js.txt`:** a port of `run6.mjs` (ARENA=32) with an in-memory read-only VFS, output capped at 64 KiB, and mmap ENOMEM instead of a throw. It is pure JS, and the same text runs under node (`experiments/aot-py64/deploy/runpy.mjs`) and in the Loader.
- **`src/aot-host.ts`, `pyRun` + `parsePyReq`:**
  - Loader id `aot-py32h-v2`. The R2 get and sha256 check run only in the Loader's build callback.
  - One 32 MiB Memory per isolate, reused and zeroed per run.
  - `reps` 1..5, code ≤ 16 KiB, run as `python3 -c`.
- **`src/index.ts`:** `POST /aot/py` (RUN_TOKEN bearer).
- **Hot set:**
  - `hot2` = wave-2 hot set + `sys.exit` / SyntaxError / ValueError profiles (libpython 2,496 → 2,561 functions).
  - `hot3` = `hot2` + frozen-clock profiles (+1 function, 2,562).
  - Translated with `INLEA=1 MASK=0x01ffffff MEMPAGES=512 SEM=1`.

## Findings along the way
1. **The first prod `cpu_nohash` hit a cold function** (`libpython+0x2286a0`, 3/3 runs). Cause: the frozen in-isolate clock makes every elapsed time 0.0, which takes a float-format path the Mac profile never ran. I reproduced it locally with `now = () => 0`, re-profiled with a frozen clock, and redeployed. **Lesson:** profile under the target's clock semantics.
2. **Running code as a file (`/bench/main.py`) without a trailing newline hit a cold function locally** (`+0x1dfe20`). The host therefore uses `-c`, which is the profiled path.

## Not done / gaps
- I did not check Workers Observability for memory-limit or exception logs. "0 resets" rests on the stable isolate id and run counter over 25 runs.
- The memory boundary (24 MiB, or a smaller hot set) was not measured, because the 32 MiB config did not fail.
- Container `print(1)` was not timed.
- Prod numbers include RPC and startup; there is no in-isolate compute timer, because the clock is frozen.
- The profile build fails on any unprofiled path (e.g. `import json`). A general python3 needs the full 11.7 MB libpython module (untested in a Loader) or a wider profile.
