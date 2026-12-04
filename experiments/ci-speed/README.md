# experiments/ci-speed: a GitHub Actions workflow on unkernel, measured against GitHub Actions

All runs were on 2026-12-03 UTC on one Cloudflare account, with 64 MiB guest VMs. Each result below states its n,
commit and harness. "Measured" means the number came from a run whose raw output is in `data/`. Everything else is
labeled. The scope is narrow, and the caveats section is part of the result.

## Headline results

### 1. Host-side npm lockfile materializer (`src/ci-server/materialize.ts`), measured, n=1 per repo for npm

The materializer reads `package-lock.json`, fetches and verifies every tarball (SRI) on the host, untars it with
pacote's rules, and writes one deterministic `node_modules` tar. It is compared with real
`npm ci --ignore-scripts --os=linux --cpu=arm64` in a `node:24-bookworm-slim` Linux arm64 container.

| repo | ours | `npm ci` in container | manifest lines (ours = npm) | manifest sha256 (ours = npm) |
|---|---|---|---|---|
| `ivarvong/mpl` `8befb5c` (10 tarballs, 78 MB unpacked) | **1.53 s** | 1.79 s (**0.85x**) | 973 / 973, diff 0 | `ec4d2f80…5aaf4d` |
| `microsoft/TypeScript` `8f779bb` (298 tarballs, 496 MB unpacked) | **15.6 s** (13.6–25.4 s over 4 runs) | 7.28 s (**2.1x slower**) | 21 224 / 21 224, diff 0 | `15d37419…ad005e` |

- A manifest line is path, mode, and symlink target or sha256 for one file (`data/materialize-manifest.mjs`). Equal
  manifest hashes mean the same file list, modes, link targets and file contents.
- Conditions: ours ran in Node 24.20.0 on a macOS host with real registry fetches, not in workerd. `npm ci` ran in a
  local container. For TypeScript, the container needed `npm_config_strict_ssl=false` because of local TLS
  interception; npm still checked integrity.
- `node_modules/.package-lock.json` (npm's hidden lockfile) is not emitted and not compared.
- Install scripts are not run; they are reported (`esbuild` postinstall for mpl).
- Raw data: `data/materialize-*.json`, `data/materialize-manifests.txt`, `data/materialize-mpl-npm.manifest.gz`,
  `data/materialize-compare.sh`.

### 2. `ivarvong/mpl` `8befb5c` oracle suite in production, measured, n=3 per suite

Harness: `tools/prod-bench.mjs` driving `tools/ci-knode/ci.py`. It runs one task per test file over `/run/` VMs
with knode, the `CheckoutCache` view and the `JobMemo` cache. **This is not the `POST /ci/runs` server**; see
result 3 and the caveats for that path on mpl. Worker version `1d7fcce0`, checked before and after every suite.

| suite | runs (s) | median | pass/total | memo hits / jobs run | VM DO resets | Loader resets | peak VMs |
|---|---|---|---|---|---|---|---|
| cold (fresh memo salt) | 60.8, 61.0, 88.1 | **61.0 s** | 95/97 | 0 / 97 | 0 | 1 | 57 |
| warm (1-file edit to `test/grid.test.ts`) | 36.6, 36.7, 37.9 | **36.7 s** | 95/97 | 93 / 4 | 0 | 1 | 3 |
| negative control (`throw` appended to `test/pie.test.ts`) | 36.1, 37.1, 44.8 | 37.1 s | 94/97, pie rc=1 | 93 / 4 | 0 | 1 | 4 |

GitHub Actions on the same commit (run 45232586943, `.github/workflows/ci.yml`): **154 s** for the whole run. The
`test` job took 151 s on one runner, and its test:oracle step took 136 s (`data/mpl-gha-*.tsv`).

- Warm: the 4 jobs that ran were the edited file, `check:strict` (its key covers every entry script) and the 2 failing
  jobs (failures are never memoized). All 93 unchanged, passing jobs hit Workers Cache.
- Negative control: 3/3 runs exited 1 with pie as the only new failure (`negOk=true`).
- Anti-cheat checks:
  - in every cold run the fastest job took at least 73 ms, and short jobs print real check counts
    (e.g. `view model: 164381/164381 checks`);
  - the guest checks the `knode` binary's sha256 and fails closed, and a job only counts as passed if its shard
    printed `setup-ok`. An earlier run where an empty `knode` "passed" 17 jobs in 0 ms was found this way and thrown
    out;
  - the Worker version is recorded before and after every suite.
- The 2 failures in every run: `test:issue14` (Loader isolate memory, below) and `test:examples` (one example imports
  `esbuild`, which has a native binary; another needs `node:module` `stripTypeScriptTypes`, which knode lacks).
- Raw data: `data/mpl-oracle-agg.md`, `data/mpl-oracle-f{2,3,4}-results.{md,json}`.

### 3. A second public repo through `POST /ci/runs`: `mapbox/delaunator` `74849d0`, measured, n=1 cold, n=1 warm

The jobs are discovered from the repo's own `.github/workflows/node.yml`. There is no delaunator-specific code or config in
`src/`, and the request body is only repo, sha and salt (`requests/delaunator.json`).

| run | server wall | tasks | VM DO resets | Loader resets | memo |
|---|---|---|---|---|---|
| cold | **412.9 s** | 4/4 pass (`rollup -c`, `tsc`, `eslint`, `node test/test.js`) | 0 | 0 | 0/4 hits |
| warm (same salt and sha) | **0.46 s** | 4/4 pass | 0 | 0 | 4/4 hits |

GitHub Actions on the same commit (run 41216162758, workflow "Node"): the `test` job took 9 s and the run took 13 s
(`data/delaunator-gha-steps.tsv`).

- **Cold is about 46x slower than GHA.** The tools are real Node in the emulated guest. `eslint` fails on knode (ajv's
  `new Function` is not allowed in a dynamic worker), so it reruns in a guest shard, which adds about 160 s.
- Warm is fast only because nothing changed and every task hit the memo. That is a cache result, not a compute result.
- Worker version `e4bc61e2` (the code at this PR's head before the cleanup commit) at start and end of each run.
- Raw data: `data/delaunator-del4-*` (cold), `data/delaunator-del5-*` (warm).

## Caveats

- **The speedup comes from parallelism.** GHA ran mpl's `test` job on one runner. We ran up to 57 VMs at once. A
  single guest VM is much slower than a GHA runner for native tools.
- **Two harnesses.** The mpl numbers (result 2) come from `ci.py` over `/run/`, with hand-written task splits. On the
  `POST /ci/runs` server, mpl is **not green** (`data/ci-server-mpl-*.out`): the guest shard that runs `tsc`, `oxlint`,
  png-mem and build+import hits the 660 s `/job` cap in every run. Cold took 734.6 s and failed.
- **Parity with mpl's GHA workflow is partial.** We cover test:oracle except png-mem, plus `check:strict`.

  | GHA job / step | GHA time | covered here |
  |---|---|---|
  | test: test:oracle (compare.ts + 47 tests) | 136 s | yes, except png-mem; issue14 and examples fail |
  | test: `npm run check` (tsc, strict, oxlint) | ≤2 s | only `check:strict`. tsc and oxlint run only on the server path, where they hit the 660 s cap |
  | test: png-mem (`node --expose-gc --test`) | in 136 s | no. knode has no `node:test` or gc; a guest probe hit a VM DO CPU reset |
  | test: npm ci, build + import smoke | 2 s + 1 s | no (server path only, not green) |
  | browser (Playwright Chromium) | 56 s | no |
  | workers (workerd via `cf`) | 21 s | no |
  | size | 11 s | no |

- **test:issue14 cannot fit as written.** It draws a 200 000-point scatter. It peaks at 1.06 GB RSS natively and
  dies of heap OOM at every `--max-old-space-size` up to 800 MiB. The Loader isolate limit is 128 MB and the guest
  has 64 MiB.
- **An unexplained cold outlier.** One cold run took 88.1 s because 10-fixture compare slices took 46–53 s, against
  about 10 s in the other two. Re-routes (4) and setup time (29.4 s max) do not explain it.
- **Resets on the server path for mpl.** One warm run had one shard report `disk not synced … saveErrors=3`, with 18 VM
  resets counted on that shard. The cold run had 12 Loader resets, 11 of them `Worker exceeded memory limit` on compare
  slices with the `node_modules` overlay. Both causes are unknown.
- **Not checked:** Workers Observability, traces and isolate memory for these runs. Counts come from reply text.
- **Materializer memory:** the peak was about 52 MB of live heap plus array buffers on TypeScript (one 23 MB tarball
  held whole for SubtleCrypto). That is under 64 MiB, but not by much. It was measured in Node, not workerd.

## Reproduce

You need a Cloudflare account with Workers, Durable Objects, R2 and Worker Loader, plus `node`, `python3`, `curl`,
`git`, and Docker (or another container runtime) for the npm comparison.

1. **Deploy your own Worker.** Follow the repo README's "Deploy (with the `cf` CLI)" section with
   `cloudflare.config.unkernel-upstream.ts`, which now declares the CI server's entrypoints (`JobMemo`,
   `CheckoutCache`, `DepCache`, `CIRun`) and knode (`LOADER`, `KNODE="1"`). Keep `RUN_TOKEN` in a local file, e.g.
   `.env` with a `RUN_TOKEN=` line, and never on the command line.
2. **Materializer vs npm.** Run
   `node scripts/materialize-run.ts <name>-lock.json <name>.tar <name>-report.json linux arm64 glibc` to get the tar
   and a report (wall time, bytes, memory). Then run
   `data/materialize-compare.sh <name>` inside `node:24-bookworm-slim` with the lockfile, `package.json`, the tar and
   `data/materialize-manifest.mjs` mounted at `/w`. It writes both manifests. Compare them with
   `shasum -a 256 /w/<name>-*.manifest` and `diff`.
3. **Submit a run with plain curl.**
   ```sh
   export UK_URL=https://<your-worker-host> UK_ENV=$PWD/.env   # extra proxy headers: UK_EXTRA_HEADERS=<file>
   tools/ci-knode/uk.sh POST /ci/runs experiments/ci-speed/requests/delaunator.json   # -> {"runId": ...}
   tools/ci-knode/uk.sh GET /ci/runs/<runId>          # status, totals, per-task state
   tools/ci-knode/uk.sh GET /ci/runs/<runId>/events   # SSE progress
   # or, to poll to completion and print a summary:
   OUT=. experiments/ci-speed/ci-run.sh del-cold experiments/ci-speed/requests/delaunator.json
   OUT=. experiments/ci-speed/ci-run.sh del-warm experiments/ci-speed/requests/delaunator.json   # same salt: memo hits
   OUT=. experiments/ci-speed/ci-run.sh mpl-cold experiments/ci-speed/requests/mpl.json
   ```
   Change `salt` in the request body to start with a cold memo.
4. **Negative control.** `requests/mpl-neg.json` is `mpl.json` plus a `patch` that appends a `throw` to
   `test/pie.test.ts`. The run must exit failed, with pie rc=1 and no other new failure:
   `OUT=. experiments/ci-speed/ci-run.sh mpl-neg experiments/ci-speed/requests/mpl-neg.json`.
5. **The mpl oracle harness (result 2).**
   `node tools/prod-bench.mjs --url https://<your-worker-host> --env-file .env --mpl <clone of ivarvong/mpl> --uk tools/ci-knode/uk.sh --out <dir> --suites ci-cold,ci-warm,ci-neg`
   (with `UK_URL` and `UK_ENV` exported). It writes `results.json` and `results.md` to `<dir>`.
