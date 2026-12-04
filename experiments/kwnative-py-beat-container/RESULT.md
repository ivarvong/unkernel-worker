# Wave 6: beat a Linux arm64 container on a 12–45 s public Python suite (2026-12-04, ~35 min box)

## Verdict: NOT DONE. No prod suite run. No repo found that meets every constraint.
The one candidate that met the container criteria is **tornado** ([tornadoweb/tornado](https://github.com/tornadoweb/tornado) `378bb5b97d3d5e32d31e92df43114c705315dc5b`). Its official runner, `python3 -B -m tornado.test.runtests`, gave `Ran 1799 tests in 29.022s`, `OK (skipped=136)` (n=1, `alpine:3.21.10` plus apk python3 3.12.16, `--cpus 1`, zero pip installs).

It cannot pass in prod. On `unkernel-native` (64 MiB VM `ci16s00`), `python3.kwlibc.wasm` raises **`RuntimeError: can't start new thread`** on `threading.Thread.start()` (measured, `raw/sockprobe.json`). Loopback sockets worked in the same probe. tornado's suite relies on threads: asyncio `getaddrinfo` goes through `run_in_executor`, and 8 test files use threading or executors (grep, `tornado/test/*`). So 0 failures is not reachable (analyzed, not run).

**Blocker for this whole class:** without threads in the kwlibc python, every zero-install unittest suite we found at ≥12 s either uses threads (tornado, more-itertools, dulwich) or has a single test over 1.5 s (more-itertools, sqlglot).

## PROD vs CONTAINER table: not produced
| | PROD (64 MiB DOs, `python3.kwlibc.wasm`) | REAL LINUX ARM64 CONTAINER (`--cpus 1`, Python 3.12.16) |
|---|---|---|
| repo / SHA | — (not run) | tornado `378bb5b9` |
| N | — | 1799 (`OK`, skipped=136) |
| wall s | — | 29.4 (n=1 only, not n=3) |
| speedup / peak DOs / resets / negative control | not run | — |

## Candidates (measured, `--cpus 1`, one run each, zero pip installs)
| repo @ SHA | runner | result | s | why rejected |
|---|---|---|---|---|
| tornado `378bb5b9` | `-m tornado.test.runtests` | 1799 OK | 29.4 | needs threads (prod has none) |
| more-itertools `4d6bc06f` | `-m unittest` | 940 OK | 23.2 | `TestSerialize.test_concurrent_calls` 9.99 s, `test_primes` 6.33 s; also threads |
| sqlglot `3eb5f2c2` | `SKIP_INTEGRATION=1 -m unittest` | 1538, 5 F / 6 E | 22.3 | needs duckdb/pytz/tzdata/setuptools; `test_max_nodes` 15.5 s |
| dulwich `ebb45134` | `-m unittest tests.test_suite` | 4995, 2 F / 115 E | 36.6 | needs urllib3 (102 errors), gpg, ssh-keygen |
| elementpath `62f1f7f5` | `-m unittest` | 2615, 4 F | 2.6 | too small, has failures |
| pyyaml legacy | `tests/legacy_tests/test_all.py` | 1280 | 1.9 | too small |
| pyelftools | `test/run_all_unittests.py` | 153 OK | 1.6 | too small |
| asn1crypto / pyasn1 | `run.py tests` / `-m unittest discover` | 813 OK / 1280 OK | 0.5 / 0.5 | too small |
| mpmath master and 1.3.0, cbor2, inflect, sqlparse, tomli, packaging, babel | — | — | — | need pytest (mpmath 1.3.0 `runtests.py` imports pytest in `test_linalg`) |

Raw outputs are in `o/` (`dulwich-try1.txt`, `sqlglot-try2.txt`, `tornado-try1.txt`).

## Next steps (not done)
1. **Threads in `python3.kwlibc.wasm`** (pthread support in kwlibc). This is the change that unblocks tornado. After it, run tornado over 24–32 DOs: 29 s × ~4x per-process slowdown ÷ 32 shards ≈ 3.6 s, plus a ~1.2 s shard floor (analyzed from wave 5), so about 5 s vs 29 s.
2. **Or relax "zero pip installs"**: put the same pure-Python deps on `PYTHONPATH` in both environments (e.g. urllib3 for dulwich). dulwich still needs threads and gpg, so this alone does not unblock it.

## Not checked
- Container numbers are n=1, not n=3.
- No prod fanout, no negative control, no 24–32 DO provisioning this wave.
- Only the sockets/threads probe ran in prod (1 request, `isolateRun`=1, 0 recycles, 0 saveErrors).
