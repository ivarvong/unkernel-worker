# Wave 7: pytest suite fanned out over 32 × 64 MiB DOs vs a Linux arm64 container (2026-12-04, ~50 min box)

## Verdict: NOT DONE. Prod did not complete the suite; 29 of 32 shards reset their isolate (memory).
pytest itself works on `python3.kwlibc.wasm`: 3 shards ran to completion, 0 failures. But the python process grows to **89.9 MB of wasm memory** (all 32 shards, `memEnd` in `raw/P2-*.json`). On top of the 64 MiB guest that is over the isolate limit, so 29 shards hit `Durable Object's isolate exceeded its memory limit and was reset`. There is no wall-clock comparison, and no negative control, because there is no green prod run.

| | PROD (32 × 64 MiB DOs, `python3.kwlibc.wasm`, `unkernel-native` `8e55f643`) | REAL LINUX ARM64 CONTAINER (`alpine:3.21.10`, `--cpus 1`, Python 3.12.16) |
|---|---|---|
| suite | [networkx/networkx](https://github.com/networkx/networkx) tag `networkx-3.7`, commit `49ca2290b80c1389eb4d8d8e49dcba73f8fec016`. Tested from the PyPI wheel `networkx-3.7-py3-none-any.whl` (sha256 `e3fd2c13…`) on `PYTHONPATH` | same |
| command | 32 LPT shards, each `python3 -B -m pytest -q -p no:cacheprovider --rootdir=. --doctest-modules --durations=10 <files / node ids>` | `pytest --doctest-modules --durations=10 --pyargs networkx` (the repo's `test-base` pixi task, minus `-n auto`) |
| N | **not reached**: 757 passed, 56 skipped, 28 xfailed in the 3 green shards | **8665 passed, 400 skipped, 741 xfailed**, 0 failed (n=3, identical) |
| wall s | P2: 19.6 s for the 32-shard run, invalid (29 shards rc=120) | pytest-reported **64.36 / 63.78 / 63.25, median 63.78**. In-container `date` wall was 81.8 / 48.2 / 64.3; the colima clock is inconsistent with pytest's |
| speedup | none (no valid run) | — |
| peak DOs | 32 VMs on 31 isolates | 1 CPU |
| isolate resets | **29 of 32 shards reset** (273 memory-limit logs, 91 saveErrors) | — |
| negative control | not run | — |

## What was measured
1. **mpmath was rejected.** `mpmath` 1.3.0 (`b5c04506`; master needs hypothesis, pexpect and IPython) gave 339 passed, 2 xfailed in 34.68 s in the container. But one test, `test_bessel_zeros_extra`, takes **15.85 s** on its own. At the ~4x per-process prod slowdown measured in wave 5, that single test is about 60 s, so mpmath cannot win (`o/c0.txt`, `o/c0.xml`).
2. **networkx 3.7 was picked.** It is pure Python, and the slowest test is 0.98 s. It has to be installed as a wheel: run from the repo checkout, its conftest aborts with "Mixed NetworkX configuration" because the `nx_loopback` backend entry point is missing.
3. **pytest stack.** pytest 9.2.0, pluggy 1.7.0, iniconfig 2.3.1, packaging 26.4 and pygments 2.21.0 are all `py3-none-any` (0 `.so` files). pygments is a hard dependency of pytest 9.
4. **Planning.** `pytest --collect-only` gave 9720 node ids (`o/nodeids.txt`, 880 KB, not committed; regenerate with `python3 -m pytest --collect-only -q`), all of which matched junit timings from run 0. `plan.py 32 1.0` split any file over 1.0 s of container time by test function. Result: 2275 units, largest 1.03 s, 32 shards at about 3.03 s each of container test time.
5. **Prod blocker 1: `_bz2` is missing.** `import networkx` fails with `ModuleNotFoundError: No module named '_bz2'` (`raw/setup1-py7s00.json`). A module probe showed `_bz2`, `_lzma`, `_ctypes`, `_sqlite3` and `_hashlib` are all missing; only `_bz2` matters to networkx.
   - Workaround, **prod only:** `shim/_bz2.py` (sha256 `3d997953…`), a pure-Python bzip2 decompressor on `PYTHONPATH=/data/shim`. Compression raises.
   - Checked locally: bit-exact against the real `bz2` on all 4 networkx `.bz2` fixtures and on concatenated multi-stream input. A corrupted stream CRC raises `OSError`.
   - This is an environment difference from the container. It would have to be disclosed with any win.
6. **Prod blocker 2: memory.** Run P2 was cold, and every test that ran really executed.
   - Each shard's python process ended at 89.9 MB of wasm memory (three shards at 101 MB, one at 144 MB).
   - The 3 green shards (10, 25, 29) ran about 250–310 tests each, with pytest reporting 7–9 s.
   - The other 29 failed with code 120 or with no result. Each had isolate memory-limit resets, and their disk did not sync.
7. **P1 was invalid** (my bug): it wrote output to `/data/pt.out`, which is root-owned, so the guest got permission denied. It also logged 2 recycles/replays. It was fixed in P2.

## Why I stopped
The memory limit is structural: guest 64 MiB + python heap about 90 MB + host overhead, against the isolate limit. The next options are below; none of them fit this box.
- **(a)** Split each shard into several sequential pytest processes, so each one collects fewer modules. That assumes the wasm memory is released when a process exits, which is not checked.
- **(b)** Find out why a pytest + networkx process reaches 90 MB. Importing networkx with no tests was not measured.
- **(c)** Use a suite with a smaller import footprint.

There is also a speed signal, analyzed and not a result: the green shards took 7–9 s for about 3 s of container test time each. If memory were solved, a 32-shard run would be about 10–20 s against 63.8 s.

## Not checked
- Serial local validation that the 32 shard arg lists sum to exactly 8665/400/741 in the container.
- Host-side wall timing of the container (only in-container `date` and pytest's own time were recorded).
- Whether the isolate resets affected anything beyond the `py7s*` VMs (they are my own VMs, in my own account and deployment).
- n=3 prod runs and the negative control.
