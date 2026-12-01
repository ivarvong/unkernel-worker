# unkernel-worker

Linux running inside a Durable Object. unkernel-worker hosts [unkernel](https://github.com/pithings/unkernel), a
Linux kernel compiled to WebAssembly with a software aarch64 CPU, on Cloudflare Workers. Each VM is one Durable
Object. Its disk lives in the object's SQLite storage, and long jobs are saved and resumed across invocations. On
top of that sits a small CI service that fans a repository's test suite out over many VMs.

**A personal project, not affiliated with or endorsed by Cloudflare** or by the unkernel project. It runs on
Cloudflare Workers and Durable Objects as a platform, and that is the only connection.

**Status: experimental. Not for untrusted code.** Read [Security](#security) before you point it at code you didn't
write, and [SECURITY.md](SECURITY.md) to report a problem.

## What it does

- **Terminal VMs:** `/vm/<id>` is an xterm page and a WebSocket to an Alpine Linux guest. Files and installed
  packages persist per `<id>`.
- **Scripted runs:** `POST /run/<vm>` boots a kernel on that VM's disk, runs commands, syncs the disk and returns
  one JSON document.
- **Save-and-resume jobs:** `POST /job/<vm>` runs work longer than one invocation's CPU limit. The machine is
  snapshotted into SQLite at a checkpoint and restored in the next invocation (a "hop").
- **Inbound HTTP:** `/vm/<id>/http/*` is proxied to a server in the guest (for example nginx, PHP and MariaDB
  running WordPress).
- **CI:** `/ci/` runs a repository's jobs over up to 64 VM shards. It uses golden disks with the dependencies
  installed, pipeline configs (`.unkernel-ci.json`), a run registry, logs and artifacts in R2, and a UI
  (src/platform/README.md).
- **kprof:** a kernel-level profiler that the guest can't see. It produces sampled user stacks, system calls,
  faults and swap traffic, served as a flame graph at `/vm/<id>/prof.svg`.

## Architecture

```
               ┌──────────────── Worker "unkernel" ────────────────┐      ┌──── Worker "unkernel-ci" ────┐
 browser ──ws──┤ fetch: /vm /run /job /disk /vm/<id>/http  ──► VM DO├◄─RPC─┤ CI DO (one per run)          │
 curl ─────────┤        /ci/* ──service binding──────────────────────┼─────►│ Platform DO (registry, cron) │
               │ VM DO: kernel (wasm) + data disk in SQLite          │      │ R2: golden disks, logs       │
               └─────────────────────────────────────────────────────┘      └──────────────────────────────┘
```

- **VM Durable Object** (`src/index.ts`): the kernel runs in the object's isolate through the unkernel SDK
  (`unkernel/js/core`, a git submodule). The kernel is a static `import` of `src/unkernel.wasm`. workerd can't
  compile wasm at run time, so the SDK's aarch64 JIT is off and user space runs on kwemu's interpreter. The Alpine
  image (4 MiB erofs) is fetched from upstream release v0.3.0-261129-61519ce once per boot. Guest TCP goes out through
  `connect()`, DNS over DoH, and HTTPS through a gateway on an allowlist (`src/net.ts`).
- **Disk** (`src/store.ts`): the guest's `/data` (ext4, also the root overlay's upper layer) is stored in the
  object's SQLite. A new disk is log-structured: each flush appends its blocks as packed segment rows of up to
  1 MiB (layout `log`; `DISK_LAYOUT` picks another). A job checkpoint is a high-water mark, and a rollback deletes
  the segments after it. CI shards read untouched chunks of their golden disk from R2 and reset by deleting their
  own rows. Disks written by older versions (4 KiB rows, then in-place chunks) are still read. A write waits once
  4 MiB of dirty blocks are in JS memory.
- **Jobs** (`src/job.ts`): each hop runs in an alarm with its own CPU budget. At the budget it parks the guest at a
  safe point and streams the memory snapshot into SQLite rows (no full-size copy), then commits. A hop that dies
  (deploy, reset) is detected by a watchdog, the disk is rolled back to the checkpoint, and the hop is replayed.
- **Clock:** workerd's `Date.now()`/`performance.now()` move only at I/O, so a CPU-bound guest would freeze its
  own timers and the host's. The SDK's guest clock steps on every read (`vclock`). The host gates the guest's
  yields on pending storage syncs (`yieldGate`), and every 5,000 clock reads without a host turn writes one row
  to force a real I/O round trip (`ioPulse`, per object).
- **Isolate budget** (`src/isolate.ts`): one isolate (128 MB) can hold several objects, and their kernels share
  it. Before a boot, idle terminal kernels are stopped. If the guest still doesn't fit it is shrunk (to at least
  64 MiB). Failing that, the request answers 503. `Kernel.dispose()` frees a kernel's memory as soon as it stops.
- **Swap** (`src/swap.ts`): every boot gets a 1 GiB `/data/swapfile` (fallocated, so it uses no rows until
  touched) with zswap (lz4, 10% pool) in front. That lets a 64-96 MiB guest run workloads that need more. Swap
  I/O is ordinary data-disk I/O, so checkpoints and rollback cover it. How it works: [docs/swap.md](docs/swap.md).
- **CI** (`src/ci.ts`, `src/platform/`): a separate Worker, so CI objects never share an isolate with VMs. A run
  builds or reuses a golden disk (R2), assigns jobs to shards across location hints (heaviest first), runs short
  jobs with `/run/` and long ones with the job API, and retries infrastructure failures.
- **kprof** (`src/kprof.ts`): the fork's kwtel kernel patch and kwemu's shadow call stack. It is off
  unless `KPROF_PERIOD` is set.
- **kotel** (`src/kotel.ts`, `unkernel/js/core/kotel.ts`): live OpenTelemetry traces of unmodified guest
  servers, built from kernel events alone (kwtel v2) and exported as OTLP/HTTP JSON. Off unless `KOTEL=1`. See
  [kotel](#kotel-live-traces).

Design notes: [docs/design.md](docs/design.md). Measured results: [docs/results.md](docs/results.md).

## Repository layout

| path | what |
| --- | --- |
| `unkernel/` | submodule: [ivarvong/unkernel](https://github.com/ivarvong/unkernel), a fork of pithings/unkernel with the SDK fixes, kernel patches and kwemu changes this Worker needs |
| `src/` | the VM Worker (`index.ts`, `store.ts`, `job.ts`, `net.ts`, `swap.ts`, `isolate.ts`, `kprof.ts`, `golden.ts`) and the CI Worker (`ci-entry.ts`, `ci.ts`, `platform/`) |
| `cloudflare.config.unkernel-upstream.ts` | the VM Worker `unkernel`: start here (see [Deploy](#deploy-with-the-cf-cli)) |
| `cloudflare.config.ts` | the author's Redis PoC deployment (`unkernel-redis-poc`, [docs/redis-poc.md](docs/redis-poc.md)); not the one to copy |
| `ci-worker/cloudflare.config.ts` | the CI Worker `unkernel-ci` |
| `dev-local/` | local only: VM, CI and Platform in one Worker for `cf dev` and e2e |
| `fetch-kernel.sh` | downloads `src/unkernel.wasm` (sha256 pinned) |
| `e2e.sh`, `tools/` | end-to-end test, `run.sh` (POST /run/), `wsclient.mjs` (scripted terminal), `nativefn/` (optional native functions for git) |
| `docs/`, `hillclimb/`, `scripts/`, `README-kotel.md` | design notes, measured results, and the experiments below, with their scripts and raw output |
| `tools/kotel/` | `otlp-recv.mjs` (a validating OTLP/HTTP JSON receiver), `replay.ts` (a stored kwtel log through kotel offline) |

## Setup

You need Node 24, git, and a Workers Paid account (the 300 s CPU limit and cron triggers need it).

```sh
git clone --recurse-submodules https://github.com/ivarvong/unkernel-worker
cd unkernel-worker
npm ci
./fetch-kernel.sh          # src/unkernel.wasm from the fork's release, sha256 checked
npm run typecheck
```

`npm run typecheck` is not clean yet: on main it reports 67 errors, 2 in `src/` (`job.ts`, `platform/registry.ts`)
and 65 in the submodule's browser-only SDK files (`unkernel/js/core`). The Worker builds and the e2e test passes
regardless; a change should not add to that set.

`src/unkernel.wasm` isn't in git. It is the bundle (UP kernel, base initramfs, data disk template) that the fork's
`KWEMU_JIT=0 KW_SMP=0 kernel/build.sh kernel` (then `datadisk`, then `base`; one target per invocation) builds.
`KWEMU_JIT=0` compiles the JIT hooks out: workerd cannot compile wasm from bytes at runtime, so they would be unused.
Its kernel patch series adds swap and kwtel to
upstream's. `./fetch-kernel.sh release`
fetches the stock upstream kernel instead, which has no swap and no kprof.

## Deploy (with the `cf` CLI)

The committed `cloudflare.config.ts` is the author's Redis PoC deployment (Worker `unkernel-redis-poc`, its own
bucket, a TCP trigger). Don't deploy it as is. `cf` reads `cloudflare.config.ts`, so copy the general VM Worker
config over it in your checkout:

```sh
cp cloudflare.config.unkernel-upstream.ts cloudflare.config.ts
```

Then set your names. They are the Worker names, the R2 bucket, and the CI repos. Both config files have a "set
your names here" header: `cloudflare.config.ts` (now the copy) and `ci-worker/cloudflare.config.ts`. The Worker
names must match across the two (`unkernel`, `unkernel-ci`). The account is the one you log in with.

```sh
npx cf auth login
npx cf r2 buckets create --name unkernel-golden       # golden disks, CI logs and artifacts
cat > .env <<EOF
VM_TOKEN=$(openssl rand -hex 24)
RUN_TOKEN=$(openssl rand -hex 24)
EOF
chmod 600 .env
(cd ci-worker && npx cf deploy --secrets-file ../.env)  # first: unkernel binds its CI class
npx cf deploy --secrets-file .env
```

Seed the guest's base image into the bucket (optional, recommended before the first boot):

```sh
tools/seed-base-image.sh unkernel-golden    # alpine.erofs -> base/sha256/<hex>, verified after upload
```

Every boot path (`/run/`, jobs, the terminal, `/vm/<id>/http/`) gets the base image from `src/base-image.ts`, where
each image is pinned by sha256 and size. Read order: this isolate's memory (one shared copy per image, 3.9 MiB in
total), then R2 at `base/sha256/<hex>`, then the upstream release URL as a last resort. Bytes from R2 or upstream are
used only if they match the pin. A mismatching R2 object is deleted and the image is fetched upstream. A mismatching
upstream download fails the boot with an error. An upstream load is written to R2 once, so a Worker with an empty
bucket seeds it on its first boot, and later boots no longer depend on upstream. `/run/` replies report the load
in `baseImage` (`source`: memory, r2 or upstream; `ms`; `verified`).

Open `https://unkernel.<your-subdomain>.workers.dev/?t=<VM_TOKEN>&vm=<id>` for a terminal, or run commands:

```sh
URL=https://unkernel.<your-subdomain>.workers.dev RUN_TOKEN=... tools/run.sh b1 96 "sudo apk add git" "git --version"
```

A deploy resets every live Durable Object. Jobs replay from their last checkpoint, but a `/run/` in flight fails.
`POST /ci/drain {on: true}` checkpoints live CI hops before a deploy.

## Tokens and secrets

| name | kind | where | what |
| --- | --- | --- | --- |
| `VM_TOKEN` | secret | unkernel | gates `/vm/<id>` (the terminal WebSocket, `?t=`). Without it every `/vm/` request is 401 |
| `RUN_TOKEN` | secret | both Workers | bearer for `/run/`, `/job/`, `/disk/`, `/ci/`. Pages use derived HMAC view keys, never the token. Without it those routes are 404 |
| `GITHUB_TOKEN` | secret, optional | unkernel-ci | raises the GitHub API rate limit for the shadow comparison with Actions |
| CI secrets | `PUT /ci/secrets/<owner>/<name>/<NAME>` | Platform DO | handed to `/run/` jobs as environment and redacted from logs |
| `EGRESS` | var, optional | unkernel | guest egress. Unset means the strict allowlist (npm, GitHub, Alpine CDN, Node downloads; ports 80/443; gateway GET/HEAD). `open` is for trusted operator Workers only |
| `LLM_GATEWAY`, `LLM_UPSTREAM`, `LLM_API_KEY`, `LLM_AUTH_HEADER`, `LLM_BUDGET` | var + secrets, optional | unkernel | the LLM gateway, off unless `LLM_GATEWAY=1` with an upstream origin and key: see [LLM gateway](#llm-gateway-optional-off-by-default) |
| `SWAP_MIB`, `ISOLATE_BUDGET_MIB`, `KPROF_PERIOD` | vars, optional | unkernel | swapfile size (1024), isolate memory budget (110), kprof sample period (off) |
| `DISK_LAYOUT` | var, optional | unkernel | layout of disks created from now on: `log` (default, 1 MiB segments), `log4`, or in-place chunks `c64` ... `c1024`. Existing disks keep theirs |
| `NATIVE_FN` | var, optional | unkernel | `1` turns on native functions for git (needs `src/nativefn.wasm`, see below). Off by default |
| `OTEL_EXPORTER_OTLP_HEADERS` | secret, optional | unkernel | kotel's export headers, `k=v,k2=v2` with URL-encoded values (e.g. `authorization=Bearer%20...`) |
| `KOTEL`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `KOTEL_*` | vars, optional | unkernel | kotel on (`1`), the OTLP/HTTP base URL, and the tuning vars in [kotel](#kotel-live-traces) |
| `WATCH`, `BUILTIN_CONFIGS`, `MAX_SHARDS`, `MAX_CONCURRENT_RUNS`, `GC_EXECUTE` | vars | unkernel-ci | watched repos, example configs for repos without a `.unkernel-ci.json`, quotas, and GC (a dry run unless `GC_EXECUTE=1`) |

Keep the tokens in `.env` (gitignored) and pass the file with `--secrets-file`. `E2E_HOOKS` turns on test-only hooks.
Never set it on a deployed Worker.

## kotel (live traces)

With `KOTEL=1`, every HTTP request a guest server answers becomes a trace, with nothing in the guest changed,
configured or preloaded. The kernel (kwtel v2, the fork's `wasm-kwtel-payload-heads-...` patch) adds two records
to the forced-telemetry ring: DATA, the first bytes of each socket read and write, and PATH, the file of each slow
file call. The host (`unkernel/js/core/kotel.ts`) builds spans live as the ring drains: the request (method,
route, status, sizes, the caller's `traceparent`, `client.address` from X-Forwarded-For), FastCGI and the PHP
execution behind it, each SQL command (normalized text, rows, the server's CPU), slow file I/O with its path,
outbound connects and HTTP calls, swap-in waits and slow system calls. Spans are exported as OTLP/HTTP JSON in
batches (up to 1000 spans or every 2 s, one POST in flight, a 10 s timeout, one retry).

| variable | default | what |
| --- | --- | --- |
| `KOTEL` | off | `1` turns kotel on for the web kernel (`/vm/<id>/http/`); the sample period is `KPROF_PERIOD`, else 100000 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | OTLP/HTTP base URL; `/v1/traces` is appended. Unset: spans are built and counted, not sent |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | none | the full traces URL (takes precedence) |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | **a secret**: `k=v,k2=v2`, URL-encoded values |
| `OTEL_RESOURCE_ATTRIBUTES` | none | `k=v,...` added to every resource |
| `KOTEL_SAMPLE` | 1 | head sampling ratio (parent-based when the caller sends `traceparent`) |
| `KOTEL_SLOW_MS` | 1000 | requests at least this slow are always kept (so are 5xx and error spans) |
| `KOTEL_SYSCALL_MS` | 10 | system calls at least this slow become spans |
| `KOTEL_FILE_MS` | 1 | file calls at least this slow become spans with their path (the kernel's `path_ns`) |
| `KOTEL_DATA_CAP` | 1024 | bytes of each socket read and write the kernel copies (max 4096; the kernel's `data_cap`) |

Set the header secret with the `cf` CLI's secret command, never in a config file. Locally, `.dev.vars` (gitignored)
holds it. To check an export without a collector: `node tools/kotel/otlp-recv.mjs 24319 out.jsonl` and point
`OTEL_EXPORTER_OTLP_ENDPOINT` at `http://127.0.0.1:24319`. It answers 400 with every error for a request that
breaks the OTLP proto3 JSON mapping.

Limits:
- Node's (and any single-process server's) own JavaScript time is not split into spans; it is the root's
  `kotel.cpu.ms`, so tree coverage is low for such servers. WordPress behind FastCGI covers at least 99.5%.
- Payload heads are capped at `KOTEL_DATA_CAP` (1 KiB by default, 4 KiB at most): a late header or long SQL text
  is cut (and flagged).
- Privacy: SQL literals are replaced by `?`, but the kernel copies payload heads of every socket read and write
  into the host, and HTTP heads (paths, queries, user agents) end up in spans. That is why kotel is off by default.
- TLS inside the guest is opaque; HTTP/2 and gRPC are not parsed. UP kernel only.

## End-to-end test

```sh
./e2e.sh                     # local: cf dev on dev-local/ in a temp dir, throwaway tokens, removed at exit
./e2e.sh --only run+sync,swap/job
./e2e.sh --kprof             # adds the profiler stage (prof)
./e2e.sh --nativefn          # adds the native-functions stage (needs tools/nativefn built)
./e2e.sh --url https://unkernel.<your-subdomain>.workers.dev --secrets-file .env   # against a deployed Worker
```

The default stages are auth, run+sync, net, node, reset, reset/data, clock, swap/run, job, swap/job, http,
isolate, terminal and ci. Opt-in: swap/terminal (`--full`), prof (`--kprof`) and nativefn (`--nativefn`). Each
prints one PASS/FAIL line, and the script exits 0 only if all pass. A local run takes about 3 minutes on an M3 Max. Don't edit `src/` or `unkernel/js` while it runs, because `cf dev` reloads and kills the runs in flight.

## Limits

- **128 MB per isolate, wasm memory included.** The guest gets 64-112 MiB, with swap for the rest. Processes that
  need hundreds of MB resident still fail: tsc 7 (Go) needs about 290 MB, and some Node tests are OOM-killed.
- **About 100x slower than native.** workerd won't compile wasm at run time, so user space runs on the
  interpreter at 88-101 MIPS in production (about 197 locally). An mpl test file that takes 1 s natively takes
  minutes here.
- **300 s CPU per invocation.** `/run/` stops there. The job API checkpoints at a budget (180-240 s) and resumes
  in the next alarm. A checkpoint is 20-100 MB and takes a few seconds, and a restore takes 11-85 ms.
- **10 GB of SQLite per object**, so the largest disk is under 10 GB. Rows written are billed, and swap-heavy jobs
  write many.
- **Deploys and fresh objects get reset.** A deploy resets every object, and new objects are sometimes reset
  within seconds of their first long event. Jobs replay, CI retries, and a `/run/` fails loudly
  (`synced:false`).
- One CPU per guest. No UDP beyond DNS. `connect()` can't reach Cloudflare-proxied addresses or port 25.

## Security

The guest is a full Linux system with root, and the code inside it is the thing being protected against.

What is in place:

- tokens on every route;
- strict egress by default: no raw TCP outside the DNS-pinned allowlist, private ranges always refused, the
  gateway GET/HEAD only with bounded request bodies;
- bounds checks on every guest-supplied length the host reads (block, net, vsock, WASI; in the fork's SDK);
- CI specs validated and clamped;
- golden disks immutable and atomic, with exports from CI shards refused;
- per-run view keys instead of tokens in URLs;
- a strict CSP on the pages;
- secrets kept out of commands, specs, storage and URLs, and redacted from logs.

**Not for untrusted code yet.** The open item from the security review is architectural. Untrusted guests share
isolates with each other and with the Worker's secrets (`RUN_TOKEN`, `VM_TOKEN`), the `GOLDEN` R2 write binding
and the CI service binding. Any escape from wasm into the host JavaScript is a total compromise, and any host-side
memory blowup resets the neighbours. The fix is to split out a runner Worker with no secrets and no write
bindings (VMs get golden data streamed over RPC from the CI Worker) before running untrusted PRs. Until then, run
only code you would run on your own machine with your tokens in its environment.

## LLM gateway (optional, off by default)

A guest can call an LLM API without ever holding the key. With `LLM_GATEWAY=1`, the secret `LLM_UPSTREAM` (a fixed
`https://` or `http://` origin) and the secret `LLM_API_KEY`, the guest speaks plain HTTP/1.1 to `192.0.2.81:80`
(`src/net.ts` `handleLlm`). The Worker allows only `POST /v1/messages`, `POST /v1/chat/completions` and
`GET /v1/models` (exact origin-form targets: no absolute URIs, CONNECT, queries, encodings or dot segments), caps the
body at 8 MiB, drops every guest header that could carry a credential (`authorization`, `cookie`, `*api-key`,
`*auth*`, `*token*`, `proxy-*`, ...), sets `LLM_AUTH_HEADER` (default `authorization: Bearer`; a bare name such as
`x-api-key` sends the key as the value), sends to the fixed origin (Host rewritten), refuses redirects, keeps only
`content-type`, `cache-control`, `retry-after`, request ids and rate-limit headers in the answer, streams the body
back (SSE flows as it arrives) and masks every copy of the key's bytes in it (an upstream that echoes the request).
`LLM_BUDGET` (default 200) caps requests per kernel boot; past it the answer is 429. One request per connection.
Stock clients work with a dummy key, for example pi's `models.json`:
`{"providers":{"gw":{"baseUrl":"http://192.0.2.81/v1","api":"openai-completions","apiKey":"dummy","models":[{"id":"<model>"}]}}}`.
`./e2e.sh --llmgw --only llmgw` checks injection, the refusals, the budget and that the key is in no reply, log or
storage, against `tools/llmgw-mock.mjs` with a random key.

## Experiments in this repository

These are dated experiments with their scripts and raw output. They are records, not maintained features.

- **Redis as a service** (production PoC, Worker `unkernel-redis-poc`): [docs/redis-poc.md](docs/redis-poc.md) and
  the report [docs/redis-prod-REPORT.md](docs/redis-prod-REPORT.md). Its code is in `src/` (`src/redis-bootstrap.ts`,
  the `REDIS_*` vars, the `connect` handler for its TCP trigger, the one-time terminal sign-in link at
  `/terminal/code`).
- **git repack in the guest**: [docs/repack/README.md](docs/repack/README.md).
- **2026-11-28/29 workstreams** (wasm-native processes, guest Node on the host, kprof, kotel, kfault, kwaf, chunks,
  memtier, PHP as wasm and the reviews): diffs, patches and results in [experiments/](experiments/README.md), with
  which of them have since landed on `main`.

### Local hillclimb (CI-shaped benches)

Measured limits, experiments and repro commands for a CI-shaped workload (compile, tar/gzip, awk/sed, jq) live in [`hillclimb/README.md`](hillclimb/README.md). The interpreter-CPU pass (host profiles of `kw_run`, instruction-mix micros, a fused-pair experiment that was reverted) is in the same file, section "Hillclimb #1: interpreter CPU". The jq bundled-AOT experiment (interp vs unchained vs chained, local, 30 Nov 2026, America/New_York) and its disposition — stop as a CPU-win path — are in the section "Exceptional-CPU / jq AOT experiment". Local miniflare only; the shipped `src/unkernel.wasm` pin is unchanged.

### WordPress SQL via kwtel (local)

A kernel-trace capture of every SQL query for one WordPress post render (34 queries, matched MariaDB's own log 34/34) is documented in [README-kotel.md](README-kotel.md). Results and images live in [docs/kotel/](docs/kotel/). Local miniflare only; the `/kotel` route is gated by `KOTEL_LOCAL=1`, and the SQL payloads come from the kernel's DATA records, so it also needs `KOTEL=1`.

## Native functions for git (optional, off by default)

A guest git (v2.54.1 plus [`tools/nativefn/git.diff`](tools/nativefn/git.diff)) can run its hot buffer functions on
the host: the delta window search, deflate and inflate of pack entries, SHA-1 (sha1dc, collision detection on) and
crc32. They go over AF_VSOCK to `src/nativefn.ts`, which runs the same C as wasm. The git process stays a normal
guest process. Off unless the `NATIVE_FN` var is `1` and `src/nativefn.wasm` is built. On commander.js, a forced
`git repack -f` took 3.7-4.3 s instead of 29.6-32.0 s with the same patched git computing locally (same pack bytes;
local `cf dev`, n=3 each).
Build, enable, measurements and limits: [`tools/nativefn/README.md`](tools/nativefn/README.md).

## License

This repository is MIT ([LICENSE](LICENSE)). The `unkernel/` submodule is the fork of pithings/unkernel under its
own licenses: GPL-2.0 for the Linux kernel and the kernel patches, GPL-2.0-or-later for kwemu, and MIT for the
JavaScript SDK. `src/unkernel.wasm`, which this Worker imports and a deploy bundles, is a GPL-2.0 kernel binary.
Its source is the fork's `kernel/patches/linux` applied to Linux v7.3.4, plus the fork's `src/` for kwemu.
`tools/nativefn/` holds GPL-2.0 files (a patch to git and host C built with git's code; see its README), and the
optional `src/nativefn.wasm` it builds is GPL-2.0; neither build output is in git.
`hillclimb/patches/fuse-adds-bcond.patch` is a patch to kwemu and so GPL-2.0-or-later. Each file says which
licence it is under in its SPDX header; files in this repository without one are MIT. The terminal page
(`public/index.html`) loads xterm.js (MIT) from a CDN at run time; nothing third-party is vendored.
