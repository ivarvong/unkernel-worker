# knode: guest Node.js on the host's V8

Design note and prototype, nodeperf agent, 2026-11-29. Everything here ran locally only, under `cf dev` on the
M3 Max. Nothing was deployed or committed. The code is in this directory (file list at the end).

## The result in one table

All guest numbers come from the same guest: Alpine 3.24, 96 MiB plus 1 GiB swap, jit:false, through `/run/`.
"Interpreted" is Alpine's node v24.22.3 running on kwemu. "knode" is the same command with `node` replaced by the
knode agent, so the JS runs in a Worker Loader isolate and every file, process and socket is still the guest's.
Native is node v24.18.0 on macOS.

| workload | native | interpreted guest | knode in the guest | knode vs interpreted |
|---|---|---|---|---|
| CPU microbench (JSON, regex, loop, strings, Map; JS-internal ms) | 61 | 5,876 | 51-57 | about 100x |
| `tsc -p .`, TypeScript 5.9, 7 files (wall) | 300 ms | 43-47 s | 627 ms cold, 181-199 ms warm | 70-250x |
| mpl `test/rc-svg.test.ts` | 220 ms | 24.5 s | 360-440 ms | 55-70x |
| mpl oracle suite, 50 files | 83.8 s (25.0 s without compare.ts) | not run (hours) | 53.6 s warm, 65.5 s cold | n/a |
| node:http server, 200 keep-alive GETs in the guest | 4,838 req/s, p50 0.16 ms | 47-51 req/s, p50 12-13 ms | 1,105-1,342 req/s, p50 about 1 ms | about 25x |
| express 5.1, same | 4,151 req/s | 40-42 req/s, p50 16 ms | 1,408-1,428 req/s, p50 about 1 ms | about 35x |
| server start (http / express) | 49 / 85 ms | 3.7-4.0 s / 6.3-6.4 s | 9-37 / 91-101 ms (warm) | 60-100x |
| the same server behind `/vm/<id>/http/`, 200 GETs from the host | n/a | 62 req/s, p50 12.8 ms | 102 req/s, p50 8.3 ms | 1.6x (the proxy and guest TCP path bounds it) |
| `fsbench` (walk, read and stat 119 files, write 1) | n/a | 1,499 ms | 66 ms | 23x |

Correctness checks:
- tsc output is byte-identical to interpreted node's (`diff -r`), also after an edit to a source file, which the
  content cache picks up.
- In the mpl oracle suite, 48 of 50 files give stdout identical to native (md5). The two exceptions:
  - libm.test: host V8's Math.log10 and Math.exp differ from guest and macOS node (see Fidelity).
  - png-mem.test: it needs `node --test`.
  - examples.test fails the same way on native and on knode (it needs a built dist/).
- The child_process test matches interpreted node except for the order of two concurrent async completions.
- HTTP bodies are identical (same byte counts and the same body as interpreted node behind the proxy).

The guest's instruction count per command drops accordingly. tsc runs in 3.1-3.7M guest instructions under knode
(the agent's syscalls plus the kernel) against 5.3-5.8G interpreted, and the CPU microbench in 0.7M against 1.4G.

## Phase 1: baselines

M3 Max. Guest wall time is from `/run/`'s per-command `ms`; guest instructions are `insns` (struct kw_cpu icount).

| workload | native | guest wall (insns) | guest / native | workerd isolate (`cf dev`) |
|---|---|---|---|---|
| `node -e 0` | 34 ms | 794 ms cold, 677-699 warm (124-127M) | 20x | n/a |
| micro (JS-internal ms) | 61 | 5,876-6,590 (1.40-1.50G; 7.4-8.1 s wall) | 96x | 58 main isolate, 48 Worker Loader isolate |
| node:http, 200 seq keep-alive GETs | 4,838 req/s, p50 0.16 ms, start 49 ms | 51 req/s, p50 12 ms, start 3.7 s (1.35G) | 95x | handler about 1 ms per request (wrangler log); client through the cf dev proxy 20-235 req/s (noisy) |
| express 5.1, same | 4,151 req/s, p50 0.19 ms, start 85 ms | 42 req/s, p50 16 ms, start 6.3 s (1.69G) | 99x | n/a |
| `npm install express`, cold cache | 1.44 s | 55.8 s (5.79G) | 39x | n/a |
| `npm install express`, warm cache (`--offline`) | 0.54 s | 35.1 s (3.66G) | 65x | n/a |
| `tsc -p .` (7 files) | 0.30 s | 43.2-47.1 s (5.3-5.8G) | 150x | n/a |
| mpl rc-svg.test.ts | 0.22 s | 24.5-24.7 s (3.7G) | 110x | n/a |

The guest interprets at 120-190 MIPS here.

## Phase 2: V8 flags

At the coordinator's direction this was cut to what was already known, and the sweep was not run. What I did
establish:
- **Most of the candidate flags cannot go in NODE_OPTIONS.** Node 24 rejects `--max-opt`, `--no-opt`,
  `--single-threaded`, `--single-threaded-gc` and `--no-lazy-feedback-allocation` there ("is not allowed in
  NODE_OPTIONS"). Only `--jitless`, `--max-semi-space-size` and `--v8-pool-size` are accepted. A guest default would
  need a wrapper or the shim, not an environment variable.
- **Earlier measurements say none of them wins broadly.**
  - aot agent: on the interpreter, base 6.78 s; `--jitless` 6.78; `--single-threaded` 6.78; `--no-opt` 6.80; `--v8-pool-size=0` 6.90. `node -e 0` was 0.65-0.68 s under every flag.
  - speed agent: "nothing near 2x (±5-13%)".
- **Recommended NODE_OPTIONS: none.** The one broad win on record is an environment variable, not a flag:
  `NODE_COMPILE_CACHE` on /data. It gave 3.3-3.7x on TypeScript tests (aot and speed agents). The base profile
  should export `NODE_COMPILE_CACHE=/data/.cache/node-compile-cache`. I did not re-measure this.
- knode makes the question mostly moot for JS-heavy work.

## What was built

### Guest side: `knode` (guest/knode.c, static aarch64 musl, 52 KB)

`knode [node options] script|-e code|-p code [args]` connects over AF_VSOCK to the host (CID 2, port 1030). It sends
argv, cwd and environ. Then it serves the host's requests as itself, with its own uid, cwd, mounts and fd limits:
- files: read, stat, lstat, readdir, write, mkdir, unlink, rmdir, rename, realpath;
- processes: spawn with pipes or inherit, stdin, kill, exit status;
- TCP: listen/accept, connect, send, shutdown;
- stdio and the exit code.

It is one poll loop. Frames are `u32 len`, then:
- host to guest: `u32 id, u8 op, args`;
- guest to host: `u8 kind, u32 id`, then a status plus data (a reply) or a type plus data (an event on a handle).

Children, listeners and connections are handles. The host never touches the guest's file systems directly, so
the page cache, overlayfs, /data and permissions stay authoritative.

### Host side: `knode/host.ts` (in the VM Durable Object)

`serveKnode(vm, env.LOADER)` listens on vsock port 1030, in both `/run/` kernels and the web kernel. Per session:
1. It parses the node command line and fetches the entry. ESM is used for .mjs/.mts, for .js/.ts under
   `"type": "module"`, and when module syntax is detected (node 24 semantics).
2. It builds a dynamic worker with `env.LOADER.get(id, …)`. The worker has `globalOutbound: null` and no bindings.
   Its modules are rt.js (the runtime) plus one factory per guest module, and `id` is a digest of the module set,
   so a warm isolate is reused.
3. It calls `run(input)` over RPC. The input carries argv, env, cwd, the fs view, and two RpcTargets: the view in
   chunks under the 32 MiB RPC cap, and the Bridge.
4. If the run reports misses, it fetches them (see below) and runs again. When the run finishes it applies the
   remaining effects in the guest and sends EXIT.

### The runtime: `knode/rt.txt` (rt.js in the isolate)

- **fs.** It is synchronous over the fetched view plus this run's own writes, and supports the sync, callback and
  promise forms, including open/read/write/close fds.
- **Module loading.** It implements node's CommonJS loader and resolution. ESM is turned into async factories
  (below). Builtins are either bridged (fs, process, os, child_process, net, http, timers, module) or workerd's
  own (path, util, events, buffer, crypto, stream, zlib, url, assert, …).
- **process.** argv, env, cwd/chdir, exit, exitCode, nextTick, hrtime, stdout/stderr, events.
- **console.** Formatting with util.format.
- **Event loop.** Tracked timers, child processes and sockets keep it alive. Unhandled rejections are fatal, as
  in node.

### ESM: `knode/esm.ts`

The host builds the graph:
- sucrase strips types (the subset node runs, with unused imports kept);
- es-module-lexer finds the specifiers;
- node's ESM resolution runs: exact relative paths, package `exports` with the import condition, `*` patterns,
  self-reference, builtins and CommonJS interop.

Each module then becomes an async function, `export default async function (exports, __r, …) { body }`. The
imports become `await __r(name)` (sucrase's imports transform keeps live bindings through property access), and
`import.meta` and computed `import()` are bridged.

Why not native ESM in the loader? I built that first. It works, but:
- (a) workerd treats a dynamically imported module's top-level evaluation as global scope, where
  CompressionStream, Response bodies and timers are forbidden. mpl's png tests threw there.
- (b) Module instances belong to the isolate, so every restart needs a new isolate. 110 isolates of 2.5 MB of code
  crashed the local workerd with "allocation failed: JavaScript heap out of memory", which took the guest kernel
  down with it.

### Synchronous fs over an async bridge: restart-on-miss

This is the core problem. The guest's file system is only reachable asynchronously (vsock through the DO). Node's
`readFileSync`, `require` and `existsSync` must return now. The options I considered:

| option | verdict |
|---|---|
| Atomics.wait on a SharedArrayBuffer | not available: the isolate's main thread cannot block, and RPC cannot share memory between the DO's isolate and the loaded one |
| JSPI: suspend on a promise | it suspends wasm frames only, and user JS frames sit between the export and the import |
| Reading the guest's disks on the host synchronously (ext4, erofs, overlay) | it misses the guest's dirty page cache and permissions; the isolate is still another isolate, and running user JS in the DO isolate itself gives up isolation |
| Run the JS in an interpreter compiled to wasm (QuickJS), which could block | loses V8's speed, which is the whole point |
| **Restart-on-miss (chosen)** | a run is a deterministic function of its inputs; a miss records what it needs and throws; the host fetches it and runs the program again from the start |

How restart-on-miss works:
- **Effects are recorded, not performed.** Output, writes, mkdir and unlink are applied by the host, in order,
  after a run that had no miss. A write followed by a read in the same run sees its own write through an overlay.
- **Garbage after a miss.** A program that catches the Miss (try/catch around `require`) runs on with wrong data.
  So only the effects before the first miss count, and output records are sealed at that point.
- **Committed effects.** Effects that are streamed out (below), or applied before a sync spawn, are skipped on the
  next attempt by per-fd character counts and an op count.
- **Nondeterminism is harmless as long as the miss set converges.** Date and Math.random only matter for what has
  already been committed.

What keeps the number of restarts low:
- **Batched, pipelined fetches.** On a miss, the parent directory's listing comes first. Every name not in it is
  answered ENOENT on the host, and every entry is stat'ed in the same round trip. That turns node's resolution
  probes and tsc's fileExists storms into one round.
- **Sibling prefetch.** A read in a directory pulls its same-extension siblings, within 8 MB (all of `lib.*.d.ts`
  on tsc's first lib read).
- **Escalation.** A directory that misses reads twice is fetched whole, within 96 MB. compare.ts reads 477 PNGs
  one per test case; it went from 110+ attempts to 6.
- **Require-graph prefetch.** String-literal `require()` calls in fetched modules are resolved node-style on the
  host before the next attempt. ESM graphs are complete before the first run.
- **Learned prefetch.** What a command (cwd plus argv) fetched or had decided as ENOENT last time is fetched first,
  in one batch. A repeat run is then usually one attempt: tsc goes from 6 attempts to 1.
- **Content cache.** File bytes are kept in the DO isolate, keyed by path and revalidated by stat
  (dev:ino:size:mtime:ctime), within 64 MB. A warm tsc moves 32 KB over vsock instead of 8.7 MB.

Where it breaks down:
- **A cold first run re-executes.** tsc's 6 attempts spend 152 + 191 ms in the last two; compare.ts reruns 5 short
  prefixes.
- **Sync calls after the program went live** (opened sockets) cannot be replayed, because the replay would listen
  again. knode exits 70 with a message and learns the path, so the next run prefetches it. Async fs results would
  need the same recording before such programs can restart. The learned hints live in the DO isolate today. They
  belong in DO storage or on /data, so a fresh DO or a golden disk starts warm.
- **Sync spawns** (execSync, spawnSync) are a restart point each: the effects so far are applied, the process runs
  to its end in the guest, and its result feeds the next attempt. After the k-th spawn, reads use a fresh fs layer
  (epoch k), because the child may have changed files.

### Processes, streaming, sockets

The Bridge RpcTarget handles:
- `emit(effects, counts)`: streamed output and writes, applied now.
- `spawn(i, spec, sink)` plus stdin/kill: an async child process. Its events go into an RpcTarget Sink in the
  isolate. Index i is the program's i-th spawn, so a restart re-attaches to the running process and replays its
  events.
- `listen` and `connect` plus `send`, `shut` and `close`: guest TCP. Deliveries keep their order per sink.
- `idle()`: a long poll the isolate keeps open while it waits on events. Without it, workerd cancels the run as
  "hung", since incoming RPC calls are not pending I/O.

`node` children, including `process.execPath`, are mapped to knode, so a test runner's subprocesses also run on
host V8 as nested sessions. `KNODE_REAL_NODE=1` turns that off.

HTTP is a small HTTP/1.1 implementation over net:
- IncomingMessage extends stream.Readable, ServerResponse is provided, and express extends both;
- keep-alive, chunked encoding and HEAD/204/304;
- a client with a keep-alive Agent.

Writes in one microtask go out as one send. That, plus TCP_NODELAY in the agent, removed a 40 ms delayed-ACK stall:
p50 went from 50 ms to 1 ms.

## Findings worth knowing outside knode

1. **workerd's `{cjs}` module type runs hot code about 25x slower than the same code in an ESM module.** Measured in
   a throwaway Worker Loader A/B (wd/): an mpl pixel loop took 4,069-4,513 ms as `{cjs}` and 116-161 ms as `{js}`.
   A plain typed-array loop and the JSON/regex microbench showed no difference, so it depends on the code shape.
   knode puts strict sources in `{js}`, and a sloppy CommonJS file keeps `{cjs}` and is slow. This is worth a
   workerd bug.
2. **mpl's compare.ts spends 51% of its native time in the test's own `compare()` pixel loop.** Native takes 59-63 s
   for compare.ts, and knode 25-29 s with identical output. In isolation that loop runs at 3.5 ns per pixel; in the
   full run it is about 70 ns, because the `ref.px` and `ours.px` loads go megamorphic. Hoisting the arrays into
   locals in test/png-oracle.ts `compare` and `readPNG` should take about 40 s off native compare.ts. Not done:
   mpl isn't mine.
3. **A dynamic isolate cannot be cancelled from the host.** A runaway run keeps spinning until workerd restarts
   (seen locally). Production CPU limits bound it, but knode needs its own limit (see Risks).

## Design questions

**Native addons.** A `.node` addon cannot load in the isolate, and knode reports it. Native tools that ship as ELF
(esbuild, oxlint, TypeScript 7's tsgo, swc, rollup's native parts) stay interpreted guest processes. They work
through child_process, but at interpreter speed. That is why mpl's `check` stage (tsgo, oxlint) gets nothing from
knode. Two remedies:
- prefer their wasm builds where they exist (esbuild-wasm, @oxc wasm);
- the phpwasm note's wasm-native processes (precompiled modules bundled with the Worker).

**worker_threads.** Not supported. The design is a second dynamic isolate per Worker, with `postMessage` over RPC and
a MessagePort RpcTarget per side. SharedArrayBuffer and Atomics cannot span isolates, so code that depends on
shared memory (some WASM threading, piscina with Atomics) needs the interpreted node. That calls for a fallback
policy: knode re-execs `/usr/bin/node` on ERR_KNODE_UNSUPPORTED before any effect is committed. That policy is not
built yet.

**Memory.**
- The loaded isolate is subject to the platform's isolate limit (128 MB in production), and the fs view counts
  against it. compare.ts holds 44 MB of PNGs in the view.
- The view is chunked under the 32 MiB RPC cap. The content cache is capped at 64 MB in the DO isolate, which
  already holds the kernel's memory, so it has to share isolate.ts's budget.
- Locally a heap OOM in one isolate kills the whole workerd process. I saw it twice, with the ESM-per-attempt
  design. A production design needs view eviction: drop read bytes the run no longer needs, and refetch on miss.

**Security.**
- Guest code runs in its own isolate with no bindings and no network (`globalOutbound: null`). Its only capability
  is the Bridge, which can only reach the guest's own agent. Every file, process and socket operation happens in
  the guest, as the guest user, through the kernel's permission checks. knode adds no host capability that the
  guest process didn't already have.
- What needs hardening:
  - (1) The host parses frames from the guest. They must be length-checked: a guest can send anything on port
    1030, so this is the same trust boundary as the other vsock services.
  - (2) Module names come from guest paths. They are only used as names inside the loader's own module map, but they
    must stay free of `..` games: esm.ts normalises them.
  - (3) CPU: a guest can make the host run arbitrary JS, so per-session CPU and wall limits, a cap on concurrent
    sessions, and an isolate count cap are needed. The loader keys isolates by module digest, so a guest could
    churn isolates.
  - (4) The content and learned caches are per DO, so tenants cannot read each other's files. They must stay per DO.

**Fidelity against nodejs_compat.**
- **Math.** Host V8 uses the host libm. Math.log10 and Math.exp agree with numpy on 2665/2691 and 2774/2900 inputs,
  against 2520-2522 and 2627 in guest and macOS node. Production (x86-64 Linux) may differ again. Code that
  depends on exact transcendental results (mpl tests that, and fixed it with its own libm) sees it.
- **Time.** In production workerd, `Date.now` and `performance.now` do not advance during synchronous execution
  (Spectre mitigation), and timers have coarse resolution. Busy-wait loops and in-process benchmarks behave
  differently. The local numbers above did advance.
- **Code generation.** `eval` and `new Function` are disallowed in Workers. Packages that generate code (ajv's
  compiler, some templating, `vm`) fail, and need the fallback to interpreted node.
- **WebAssembly.compile at run time** is disallowed in production. Node's own amaro is wasm, which is why knode strips
  types on the host. Packages that compile wasm at run time (esbuild-wasm, the sql.js family) need bundled modules
  or the fallback.
- **Missing:** node:test, vm, worker_threads, inspector, https/tls, fs.watch, signals, a TTY, REPL and stdin
  streaming (the agent has the op; the runtime does not use it), `process.binding`.
- **Partial:**
  - net and http: IPv4, HTTP/1.1, no upgrade;
  - child_process: no IPC for fork;
  - ESM: sucrase's live bindings are property-based, and knode snapshots a module's exports for later importers,
    so a later rebinding of an exported `let` isn't seen;
  - `{cjs}` speed (above).
- **Global-scope restrictions** apply only to module top level, and knode's factories avoid them.

## Effort and the next milestones

The prototype (M1 to M4 below) took about one agent-day. What exists works for: scripts, tsc 5, test files in the
mpl style, node:http and express servers, child_process, and streaming output.

| step | what | estimate |
|---|---|---|
| M5 | Fallback to `/usr/bin/node` before the first commit, on unsupported APIs or code generation; knode installed as the `node` shim in the base image (`/usr/lib/kw/bin/node`) behind a flag | 2-3 days |
| M6 | Persist learned hints and the content-cache index in DO storage, or under /data, so CI goldens start warm; per-session CPU and wall limits; isolate count cap; frame validation | 3-4 days |
| M7 | Async fs through the Bridge (no restart for fs.promises or callbacks); recorded async results, so live programs can restart; stdin streaming | 1 week |
| M8 | npm itself (https through the Worker's egress, or an agent connect plus TLS in the isolate), node:test, worker_threads as a second isolate | 1-2 weeks |
| M9 | Production measurement: Worker Loader limits and pricing, isolate CPU at 87 MIPS-class hosts, cold isolate start, DO memory with the kernel plus caches | 2-3 days, on the account |

Risks, in order:
1. **Production behaviour of Worker Loader inside a Durable Object** (limits, pricing, cold start, CPU accounting
   per loaded isolate). Unmeasured. Everything above is local.
2. **Fidelity drift** (Math, time, code generation, missing modules). It needs the fallback, or users see different
   results than with interpreted node.
3. **Restart-on-miss for programs that go live early** (servers that require lazily, watchers). Learned hints
   cover repeat runs. A first run can still end with the exit-70 message.
4. **Memory.** The isolate limit and the DO's kernel share the budget. The fs view must be evicted, not grown.
5. **The `{cjs}` slowdown** hits sloppy CommonJS packages until workerd fixes it.

## Files

| path | what |
|---|---|
| `knode/host.ts` | DO side: the session, fetch batching and prefetch, caches, Bridge, effects, spawn, sockets |
| `knode/esm.ts` | ESM graph, resolution, sucrase transforms; needs `sucrase@3.35.0` and `es-module-lexer@1.7.0` (imported from a local deps/ in the prototype) |
| `knode/rt.txt` | the runtime loaded into the isolate as rt.js: fs, the CJS loader, ESM factories, process, console, timers, child_process, net, http (`makeEsmEntry` is the dead native-ESM variant, kept for reference) |
| `guest/knode.c`, `guest/knode` (+ `.sha256`) | the guest agent (`zig cc -target aarch64-linux-musl -Os -static -s`) |
| `index.ts.diff` | cf-worker/src/index.ts: serveKnode in the `/run/` kernel and the web kernel |
| `dev-local-config.diff` | the LOADER binding (`bindings.workerLoader()`) in the dev-local config |
| `wd/` | the throwaway Worker Loader bench (the `{cjs}` vs `{js}` A/B, workerd microbench) |
| `bench/` | workloads (micro, http, express, tsproj, fsbench, cp.cjs, stream.cjs, pixmin, np-pixbench) and drivers (run.mjs, m1run.sh, oracle-k.sh, orep.js, tim.mjs) |
| `results/` | native.jsonl, p1-guest-1.txt (Phase 1 guest), wd.txt, kd-report.txt and ke-report.txt (oracle suite, cold and warm, per file against native), oracle-native-summary.json |
