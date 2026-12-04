# Wave 5: a real public Python suite fanned out across 64 MiB DOs (unkernel-aot2 `8e55f643`) vs a Linux arm64 container (2026-12-04 ~05:00–05:20 UTC)

## Verdict: prod did NOT beat the container
Prod ran the full suite correctly: 1329 tests across 16 parallel 64 MiB DOs, 0 failures, 0 resets, 0 saveErrors, and the negative control returned rc=1. On wall-clock it was **1.47x slower** than one container CPU: **5.85 s vs 3.99 s** (medians, n=3).

The cause is one test, `TestParsers.test_lexer_token_limit`. It takes 0.88 s in the container and about **4.3 s on its own in prod**, which is already slower than the container's whole suite. So no sharding of this suite can win at the current per-process speed (measured, below).

| | PROD (64 MiB DOs, `python3.kwlibc.wasm`) | REAL LINUX ARM64 CONTAINER (`alpine:3.21.10`, `--cpus 1`, Python 3.12.16) |
|---|---|---|
| repo | [lark-parser/lark](https://github.com/lark-parser/lark) `70200c75a1905f2dd7568ff49859f3de54e406d1` (2026-11-29) | same |
| suite | the official runner's suite (`tests/__main__.py` = `unittest.main`), split by TestCase class into 16 LPT shards, each shard one `python3 -B -m unittest <classes>` | `python3 -B -m tests` |
| tests run (N) | **1329** (sum over 16 shards, every run) | **1329**, `OK (skipped=181)` |
| wall s, n=3 | **7.279 / 5.755 / 5.852 → median 5.852** | 20.465 (anomaly) / 3.987 / 3.961 → **median 3.987** |
| prod ÷ container | **1.47x slower** (0.68x "speedup") | — |
| peak DOs | 16 VMs in 16 distinct isolates, every run | 1 CPU |
| failures | 0 | 0 |
| isolate resets / recycles / replays | 0 / 0 / 0 (memory-limit logs 0) | — |
| saveErrors | 0 | — |
| negative control | `assertEqual(1, 2)` injected into `tests/test_trees.py::test_deepcopy` on shard 12 → that shard exited with code 1 (`FAIL: test_deepcopy`), **runner rc=1**, Ran 1329 | — |

- **What the wall times cover.** Prod: from the first request sent to the last reply received, by the client (`fanout.sh`); this includes each `pr.py`'s `cloudflared access token` call. Container: `date +%s.%N` around `python3 -B -m tests`, after one warm-up.
- **Cold or warm.** Every test executed on every run; there is no result memo anywhere. Run F1 had 9 of 16 shards in fresh isolates (`isolateRun`=1). In F2/F3 all isolates were warm (module already compiled).
- **Container anomaly (measured, not explained).** n=1 took 20.465 s of wall, but unittest reported `Ran 1329 tests in 3.754s`, so about 16.7 s was spent outside the tests (likely colima/IO). It did not recur in n=2/3. It is included in the median.
- **Prod's `Ran ... in 0.00Xs` is not a timing.** The DO clock does not advance during native compute (same as wave 4). Use the HTTP wall times.

## Why it can't win (measured on warm isolate `ci16s01`, n=2)
| probe | prod HTTP s | container s |
|---|---|---|
| install binfmt + `python3 -B -c 'import lark, tests.test_parser'` (shard floor) | 1.17, 1.27 | — |
| `test_lexer_token_limit` alone | **4.32, 4.24** | 0.878 (`o/methods.json`) |
| whole suite | 5.85 (16 shards) | **3.99** |

- In F3 the slowest shard (only `TestParsers`, 17 tests) took 5.43 s HTTP. The other 15 shards took 1.81–3.97 s.
- Splitting down to one test per DO still leaves a critical path of about 4.3 s, which is more than 3.99 s. That is analyzed from the probe above; a 32-shard run was not done.
- To win on lark, prod needs either a faster per-process python (about 3.5x the container on this test; `cpu.py` was 3.2x) or a suite with no single test above ~0.25 s of container time.

## Repo selection (measured, one run each, `--cpus 1`, Python 3.12.16, zero pip installs)
| repo | result | s |
|---|---|---|
| simplejson | 623 OK | 0.6 |
| pyflakes | 796 OK | 0.6 |
| python-chess | 354 OK | 1.6 |
| pyfakefs (`-m pyfakefs.tests.all_tests`) | 2573 OK | 1.5 |
| **lark (`-m tests`)** | **1329 OK** | **4.0** (picked: the largest suite that passed 100%) |
| docutils `test/alltests.py` | 2174, 1 failure | 1.6 |
| pyparsing 3.3.3 | 1917 tests, 12 failures and 7 errors (needs pytest, jinja2/railroad, matplotlib) | 21.6 |
| Python-Markdown | 452 errors (extensions need an installed dist) | 2.5 |
| dnspython, pycparser | errors and failures (network, cpp) | — |

None of the candidates that passed 100% with zero installs reached the 5–25 s target. The only suite with enough runtime, pyparsing, does not pass without pip installs. lark at 4.0 s was the best candidate that passed.

## Setup (not timed; the analog of building the container image)
- 16 VMs, `ci16s00..15`, at `memoryMiB: 64`. Each got:
  - `/data/wasm/kwrun` `dab33cc7…` and `install.sh` `18e48cf8…`, from `2026-12-03-unkernel-prod-kwnative/wx`
  - `/data/py/bin/python3` `5529ff60…` (equals bundled slot09, so it runs wasm-native)
  - `pylib.tar.gz` `d8b9db27…`
  - `lark.tgz` `771cfd3e…` (the repo without `.git`)
- Each was uploaded via `PUT /run/<vm>/file` and extracted with the guest `tar`. `import lark` gave `1.3.1` rc=0 on all 16.
- No deploy. No code change to the Worker. No Cache API.

## Not done / not checked
- No 32-shard or per-method split run (analysis above says it cannot get below ~4.3 s).
- Workers Observability and traces were not queried. The checks were the per-response `isolate`, `recycles`, `replays`, `disk.saveErrors` and `logs` fields.
- No heavier suite was found that passes 100% with zero installs. pyparsing (21.6 s) would need pytest, jinja2 and railroad-diagrams.
