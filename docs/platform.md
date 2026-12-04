# unkernel CI platform (src/platform)

The layer above ci.ts that makes the CI engine a CI service: pipeline configs, triggers, a run registry keyed by
sha, a shadow comparison against GitHub Actions, a lockfile-keyed dependency cache, full logs and artifacts, a UI,
quotas, GC and per-repo secrets. ci.ts still runs each fan-out (one `CI` object per CI run); everything here lives in
one more Durable Object, `Platform` (registry.ts), in the same Worker (`unkernel-ci`). Nothing writes to GitHub: no webhooks, no statuses, no repo settings.

| file | what |
| --- | --- |
| config.ts | the config format, BUILTIN_CONFIGS lookup, the job generators, the golden key and build steps, the per-job guest command |
| github.ts | read-only GitHub: heads (git smart HTTP), files (raw), tree, Actions runs |
| registry.ts | the `Platform` object: repos, runs, attempts, goldens, logs, secrets, quotas, the cron |
| routes.ts | HTTP routes and the cron entry, in front of ci.ts's routes |
| ui.ts | the pages |
| gc.ts | the GC policy, dry run and execution |

## Pipeline config: `.unkernel-ci.json`

A repo can carry its own file at its root; it is read at the run's sha. Without one, the config the BUILTIN_CONFIGS var
maps the repo to is used (JSON `{"owner/name": <config>}`; worked examples for three real repos are in
[docs/examples/](examples/): `mpl`, `tape`, `ply`). A run can also be
given a config inline (`POST /ci/run {config}`) to try one without committing it.

```jsonc
{
  "version": 1,
  "branch": "main",                    // what the cron watches
  "workdir": "/data/w/mpl",            // default /data/w/<repo>
  "shards": 32,                        // capped by MAX_SHARDS
  "regions": ["wnam", "enam", "weur", "eeur", "apac", "oc"],
  "cache": {                           // the golden disk
    "key": ["package-lock.json"],      // rebuilt when these files (or this section) change
    "apk": ["git", "nodejs", "npm"],
    "install": ["npm ci --ignore-scripts --no-audit --no-fund --maxsockets=1"],   // one VM invocation each
    "warm": ["node test/rc-svg.test.ts"],   // run with NODE_COMPILE_CACHE=/data/w/cc, copied to tmpfs per job
    "filter": "blob:none"              // git fetch --filter
  },
  "setup": ["mkdir -p fixtures/out && sudo mount -t tmpfs -o mode=1777 tmpfs fixtures/out"],   // before every job
  "defaults": { "memoryMiB": 96, "swap": "512M", "timeoutSec": 420, "env": {}, "weight": 60 },
  "autoJobModeAbove": 275,             // weight (est. guest s) over which a job starts with save-and-resume
  "jobs": [
    { "name": "check:lint", "run": "oxlint src test" },
    { "generate": "script", "script": "test:oracle", "name": "test:{stem}", "exclude": ["node test/compare.ts"] },
    { "generate": "files", "glob": "test/*.ts", "run": "node {file}" },
    { "generate": "node-test", "glob": "test/**/*.test.mjs" },
    { "generate": "vitest", "glob": "test/**/*.test.js", "weights": "test/durations.json" },
    { "generate": "vitest", "shards": 8 },
    { "generate": "slices", "list": "fixtures/ref/_index.json", "budget": 900, "weights": {"case": 82.5},
      "run": "S={start} E={end} node test/scratch/compare_slice.ts", "name": "compare[{start}:{end}]" }
  ],
  "overrides": { "test:issue14": { "mode": "job", "memoryMiB": 128, "swap": "2048M", "env": { "NODE_OPTIONS": "--max-old-space-size=1100" } } },
  "artifacts": { "paths": ["fixtures/out"], "when": "failure", "maxMiB": 16 },
  "secrets": ["NPM_TOKEN"],
  "actions": { "workflow": "ci.yml", "job": "test" }   // what the shadow comparison compares with
}
```

Per job: `memoryMiB` (32..128; ci.ts steps it up on a guest OOM kill), `swap` (at least this much swap; every VM boot already has a 1 GiB /data/swapfile with zswap, src/swap.ts),
`timeoutSec`, `mode` (`run`: one invocation, moved to the job API when it hits 300 s CPU; `job`: save-and-resume
from the start), `maxHops`, `env`, `weight` (jobs run heaviest first; job-API jobs first). Templates: `{file}`,
`{stem}` (file name without `.test.ts` etc.), `{cmd}`, `{start}`, `{end}`, `{i}`, `{n}`. Generators read the repo at
the sha: `package.json` and listed files through raw.githubusercontent.com, the file list through one REST call.

`GET /ci/plan?repo=<owner>/<name>&sha=<sha>[&only=a,b*]` shows the resolved config, cache key and every generated job,
without starting anything. The mpl example generates 123 jobs (the measured 123/123 run in docs/results.md).

## Runs

A run is repo + sha (+ trigger). States: queued -> building (its golden is being built) -> ready (waiting for a
quota or the pool) -> running -> done | cancelled | error. Result: pass (every job passed), fail (a job failed or hit
a limit), infra (only platform failures), cancelled. A rerun (one job, or every job that did not pass) is a new
attempt of the same run: a new CI run with those jobs, on the repo's pool; the run page merges attempts by job name
(the latest decides).

Triggers: the cron (every 5 min) reads each watched branch head through git smart HTTP (`info/refs`; not the REST
API, so no rate limit) and queues a run for a new head of a repo with autorun on; `POST /ci/run {repo, sha}`.
Watched repos: WATCH (JSON, default none); `POST /ci/repos/<o>/<n> {autorun}`.

## Shadow comparison

For each run's sha the registry fetches `actions/runs?head_sha=<sha>` (unauthenticated, with ETags; 304s do not count
against the 60/hour limit) and, when the config names a job, that job's timing. `/ci/ui/agreement` and
`GET /ci/agreement` list our verdict and wall time against Actions'. A GITHUB_TOKEN secret is used if set (not set).

## Dependency cache (golden disks)

Key: sha-256 over the config's `cache` section and each `cache.key` file at the sha (12 hex). A run uses the repo's
current golden for that key, else its candidate, else builds one: a fresh builder VM (`<prefix>-build-<repo>-<t>`)
runs pkgs, npmrc, clone at the sha, each install and warm step (each one VM invocation, retried 4x, checked for its
marker and for `synced`), prep, then `diskExport` to R2 as `plat-<repo>-<key>-<t>`. The new golden is a candidate;
when a run on it passes it becomes current and the previous current one is retired (kept until GC). Each job checks
out its run's sha on top of the golden (`git fetch --depth 1 <sha>` only when the disk has another one).

## Logs, artifacts, secrets

Trust model (security review; README.md, Security): the guest VMs run untrusted code; only `unkernel-ci` holds R2 and tokens.
Nothing here needs the guest to reach the network or the VM Worker to hold anything: the guest gateway allows only
GET/HEAD to the package hosts, and the platform does not add a route there.

- Logs: each job's output goes to /tmp/ci.job in the guest; at the end the command prints the log (its last 620 KB;
  a line says how much was cut) to /tmp/ci.out, which ci.ts returns in the VM's RPC reply (`fullLogs`: VM.selftest
  `opts.outMax`, job.ts `outMax`, under the 1 MiB exec cap). ci.ts keeps each attempt's output in its `logs` table;
  the Platform object moves them to R2 (`logs/<run>/<ciRun>/<job>/<n>.log` in the golden bucket) on every poll,
  redacted, and drops them from the CI object. Every attempt that returned output has a log, failed ones included.
- Artifacts: on failure (or always), the config's paths are tarred and printed base64 between markers before the log
  (300 KB of base64, about 220 KB of tgz, at most); the Platform object splits them out into
  `logs/.../<n>.tgz`. The run page links both.
- Secrets: `PUT /ci/secrets/<owner>/<name>/<NAME>` (body = value; `GET` lists names and lengths only; `DELETE`). A
  config lists the names its jobs get. They go from the Platform object to the CI object as an RPC argument
  (`start(runId, spec, secrets)`, kept apart from the spec, never in summary(), deleted when the run ends), and from
  there to `VM.selftest(..., {env})`, which hands them to the exec as environment: not in the command, the spec, the
  runner's storage or any URL. Logs (when stored) and tails/notes (in every view) have each value and its base64
  replaced with `***`. Limits: only `/run/` jobs get secrets (a job-API job's spec and memory snapshot are stored in
  the VM object, so it gets none); a test that prints a transformed secret is not caught; values sit in the
  Platform object's SQLite, readable by whoever can deploy unkernel-ci.
- Remaining runner-side R2 use: shards import, and the golden builder exports, golden disks through the VM Worker's
  GOLDEN binding (golden.ts). Streaming golden data over RPC from unkernel-ci is the runner-split work, not done here.

## Access

RUN_TOKEN as a bearer header for every API call; never in a URL. Pages take read-only view keys
(`?v=HMAC(RUN_TOKEN, "view:" + scope)`): one run (`p-...`, which also covers its logs and artifacts), one repo's list
(`repo:owner/name`), or the index (`index`, which signs the links it shows). `GET /ci/ui/links` (bearer) prints
them. A rerun button posts the token in the form body (a password field). Pages carry a strict CSP (no script, forms
only to this origin), no-referrer, nosniff and no-store; logs are served with `CSP: sandbox`.

## Budgets

Per run, over all its attempts: `budget.busyMinutes` (default 360 shard-minutes) and `budget.hops` (job-API hops,
default 400). Past either, the queued jobs are cancelled (the running ones finish) and the run says why. ci.ts no
longer retries a "guest disk error" that only the guest's output reports (no host-side save error) more than once.

## Ops

- Quotas: run budgets (above), MAX_CONCURRENT_RUNS (default 2; others wait in `ready`), MAX_SHARDS per run (default 32, max 64), one run
  per repo pool at a time (ci.ts pool lock).
- `GET /ci/health`: cron and tick times, run counts, current goldens, quotas, GitHub rate limit, R2 and VM binding
  checks, recent errors; `{ok}` only without a token.
- GC (`GET /ci/gc?format=json`, dry run; bearer): platform pools and builder VMs (sized with `VM.diskInfo()`),
  `plat-*` goldens and `logs/` in R2. Keeps every repo's current pool, pools in use, current and candidate goldens,
  goldens in use, anything younger than maxAgeDays (3) / logDays (30); goldens not built by the platform are
  report-only. Deleting needs GC_EXECUTE=1 on the Worker and `POST /ci/gc {execute: true}`; VM disks are deleted
  with `VM.diskWipe()` (index.ts). `POST /ci/gc/foreign {inventory}` applies the same policy to pools of another
  namespace (the hand-run production pools), report only.
