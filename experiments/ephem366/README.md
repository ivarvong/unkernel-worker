# ephem 366-day crossing in an unkernel guest: data (2026-12-02)

Everything measured for the issue on profiling a CPU-bound Node workload in the guest (ephem's 366-day crossing), as
produced, except that build-machine paths in esbuild's source comments and in the CPU profile's script URLs were replaced
(`./`, `ephem/`); no code changed. Records, not maintained code (experiments/README.md).

Licences: `inputs/*.ts`, `*.mjs` and the diff are MIT ([ivarvong/ephem](https://github.com/ivarvong/ephem)); the DE440
records (JPL) and the EGM96 band (NGA) are US government works in the public domain.

## inputs/

| file | what |
| --- | --- |
| `bench.ts` | the workload: ephem's `crossingRequest` (Moon, upper limb, apparent altitude 0, 40.7 −74), windows of 30 and 366 days from 2026-11-21, DE440 blocks read from `./blocks`; prints wall, `process.cpuUsage()` and block reads. Geoid from the bundled grid. Imports `./ephem/...` (an ephem checkout at github.com/ivarvong/ephem, main 9eb8b6e). |
| `bench2.ts` | the same, geoid band 12 read from `./geoid/12.bin` (as the Worker reads bands from R2): 53 KB bundle instead of 437 KB |
| `bench.mjs`, `bench2.mjs` | esbuild bundles of the above (ephem main 9eb8b6e) |
| `bench3.mjs` | `bench2.ts` bundled with `ephem-looker-memo-cap.diff` applied (ephem PR #14, 4816579) |
| `ephem-looker-memo-cap.diff` | the fix: `looker`'s memo cleared at 8192 entries |
| `blocks/5442..5454.bin` | the 13 DE440 records the year needs (JPL linux_p1550p2650.440, 8144 B each; public domain) |
| `geoid/10..14.bin` | EGM96 bands, encoded as ephem stores them in R2 (NGA; public domain); the run reads band 12 |
| `dump-bands.ts` | wrote `geoid/` from ephem's bundled grid |

## guest/ (unkernel-worker 36f1631, submodule b7d4d8d, kernel 0ae94b94, local `cf dev`, 112 MiB, swap 1024 MiB zswap)

| file | run |
| --- | --- |
| `run-r1.json` | `apk add nodejs` (http mirror) → Node v24.22.3 aarch64 |
| `run-rA.json` | baseline: tar, `node -e 0`, bench 30, bench 366, memory |
| `run-rB.json` | bench 366 with kprof (`telemetry: {period: 100000}`) |
| `run-rG.json` | bench 366 with `--trace-gc` (log gzipped+base64 in `out`) |
| `run-rC.json` | bench3 (bounded memo) 366 with kprof |
| `trace-gc-unbounded.log` | the `--trace-gc` log of rG, decoded |
| `kprof-366-unbounded.{folded.gz,svg}` | kprof of rB (80,132 samples) |
| `kprof-366-bounded.{folded.gz,svg}` | kprof of rC (63,452 samples) |

The V8 flag runs (`--single-threaded`, `--single-threaded-gc`, `--no-concurrent-recompilation`, default) and bench2/bench3 side by side were read from the replies at the time; their numbers are in the issue (replies not kept).

## native/ (Node v22.23.5, x64, Intel Xeon @ 2.10 GHz, 4 vCPU, 15 GiB)

| file | what |
| --- | --- |
| `trace-gc-bench.log` | `node --trace-gc bench.mjs blocks 366` |
| `trace-gc-n-bench{,2,3}-{1,2,3}.log` | `--trace-gc`, three runs each of bench (bundled geoid), bench2 (band file), bench3 (bounded memo); bench2/3 run `30,366` |
| `cpuprofile-bounded.cpuprofile` | `node --cpu-prof --cpu-prof-interval 200 bench3.mjs blocks 366` |

## local-dev/

| file | what |
| --- | --- |
| `cloudflare.config.ts` | `dev-local/cloudflare.config.ts` with paths made absolute (as e2e.sh does) |
| `run.sh` | the POST /run/ helper used (`W` = the dev dir holding `port` and `run_token`) |
| `dev.log` | the `cf dev` log |

`.dev.vars` (throwaway tokens) is not included: `VM_TOKEN`, `RUN_TOKEN`, `ISOLATE_BUDGET_MIB=1024`, `KPROF_LOCAL=1`.
