# Wave 8: networkx 3.7 suite on unkernel-native with 64 MiB guests (2026-12-04, ~45 min box)

## Verdict: NOT DONE. No win, and resets remain.
All 9,720 items ran in prod, and the counts match the container except for 3 items. But the wall time was 44–62 s against the container's 63.78 s, and isolates still reset. The goal of guest + python ≤ 64 MiB **cannot be met**: `import networkx, pytest` alone ends at 56.0 MB of wasm memory (measured in prod), and one test needs about 146 MB of heap on its own (measured natively).

| | PROD P1 (32 DOs) | PROD P2 (47 DOs) | REAL LINUX ARM64 CONTAINER (`--cpus 1`) |
|---|---|---|---|
| passed / skipped / xfailed | **8662 / 400 / 741**, 1 failed, 2 deselected | **8662 / 400 / 741**, 1 failed, 2 deselected | **8665 / 400 / 741**, 0 failed |
| wall s (first send → last reply) | 61.6 (shard HTTP median 28.6 s, max 60.4 s) | 43.9 (shard median 21.7 s, max 42.8 s) | 63.78 (pytest-reported median, n=3, wave 7) |
| speedup | 1.04x | 1.45x | — |
| DOs, python processes | 32 VMs on 30 isolates, 192 processes | 47 VMs on 46 isolates, 222 processes | 1 CPU, 1 process |
| python `memEnd` max | 89,915,392 B | 89,915,392 B (126 processes at 71.0 MB, 63 at 79.9 MB, 2 at 89.9 MB) | maxrss 66–215 MB per wave-7 shard |
| guest memory | 64 MiB, the minimum: `src/index.ts:851` clamps `memoryMiB` to [64, 128] | 64 MiB | — |
| isolate resets | **1 shard** (6 memLimitLogs, 2 saveErrors, 7 recycles) | **14 shards** (84 memLimitLogs, 28 saveErrors) | — |
| negative control | **not run** (out of time) | not run | — |
| n | 1 | 1 | 3 |

What the 3 differing items are:
- **Deselected, cannot fit in the isolate:** `readwrite/tests/test_sparse6.py::TestWriteSparse6::test_very_large_empty_graph` builds `nx.empty_graph(258049)`, which added 146,124 KiB of maxrss in the container. The `complement_edges` doctest in `edge_augmentation.py` builds `complete_graph(1000)`, which added 55,156 KiB. Both pass in the container.
- **Fails in prod:** `utils/tests/test_decorators.py::TestArgmap::test_lazy_compile_thread_safety`. `python3.kwlibc.wasm` has no threads: `clone` returns ENOSYS in `kwsys.c`, as found in wave 6.
- Both prod runs report exactly the same counts. They were cold, with no memo, and every test executed. The `_bz2.py` shim from wave 7 is still on `PYTHONPATH`; real `libbz2` was not built.

## Root cause of the memory (measured unless marked otherwise)
- **The memory is CPython's own use, not a kwlibc leak.** Native maxrss in the container, Python 3.12.16: 31.7 MB for `import pytest`, 36.1 MB for `import networkx`, 53 MB for pytest on one file, and about 66 MB after collecting a 70-file shard (every wave-7 shard was at 66–79 MB after its first test). Wasm `memEnd` runs about 1.2–1.3x the native figure.
- **Prod floors, with a 64 MiB guest:** pytest on one file ends at `memEnd` 63,045,632 B with 0 resets. With `PYTHONMALLOC=malloc` it ends at 70,975,488 B, which is worse; that setting is also worse natively (shard 23: 138 MB against 123 MB).
- **`kwsys.c` grows memory in steps of 1/8** (56.0 → 63.0 → 71.0 → 79.9 → 89.9 MB), so `memEnd` can overshoot the real need by up to 12.5%. A range freed by `munmap` is reused first-fit. `give()` joins only one neighbour (analyzed, not measured as a cost).
- **The limit in prod:** wave-7 shard 0 run alone, a single DO, ended at 89.9 MB and the isolate reset. In P2, 14 shards reset even though only 2 processes reached 89.9 MB. So the isolate dies at 79.9 MB as well, probably once a previous process's memory has not yet been collected or the save path needs memory (hypothesis, not checked).

## What was changed this wave
- Each shard now runs as sequential pytest processes of at most 12 file arguments each (`fanout2.py`), so each process collects fewer modules. On 2 shards this gave 0 resets (T1: 729 passed, `memEnd` 79.9 MB). At 32–47 shards it did not hold.
- Each pytest process costs about 2.3 s of startup in prod, so this multiplies the wall time. That cost is why P1 and P2 are slow.

## Next steps (not done)
1. Allow guest `memoryMiB` below 64 (16/24) in `index.ts:851`, after checking that the kernel boots and how warm snapshots are keyed. Deploy `unkernel-native`.
2. In `kwsys.c`, grow in 1 MiB steps and join both neighbours. Rebuild kwlibc and python3, and redeploy slot09.
3. Count `test_very_large_empty_graph` as infeasible under 128 MB, or ask for a larger isolate.
4. Get one pytest process per shard below about 71 MB.
5. Build real libbz2.
6. Run the negative control.

## Not checked
The negative control, n=3 prod runs, the `libbz2` build, the 16 MiB guest boot, and whether a finished process's wasm memory is released before the next process starts.
