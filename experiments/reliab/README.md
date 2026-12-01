# reliab drop: CI hop deaths, Kernel.dispose, deploy-safe CI (2026-11-29)

Scratchpad paths below are relative to
`$S/`.

## Diffs (unified, `patch -p1` from the tree root)

| file | from | to | use |
|---|---|---|---|
| `reliab-on-sec.diff` | base-d9a5fa5a + current `drops/sec/sec.diff` | reliab | **my changes only**, on top of sec |
| `reliab.diff` | base-d9a5fa5a | reliab (= sec + mine) | standalone |
| `merged-sec-speed-reliab.diff` | base-d9a5fa5a | sec + speed + reliab, conflicts resolved | **the integration tree** |

- All three apply cleanly. I checked each in a fresh copy (scratchpad `vt/a`, `vt/b` and `vt/c`).
- Type checks:
  - `tsc` over `js/core`: same errors as base, and no new ones.
  - `tsc` over `cf-worker/src` with `@cloudflare/workers-types`: the same 4 errors as base, for both reliab and merged (`reliab-ev/tsc-*.txt`).
- The merged tree runs locally under `cf dev`: a /run/ syncs, and a 6-hop job finishes with every kernel disposed.

**Merging with speed.diff**: apply sec, then speed, then mine. `merged-sec-speed-reliab.diff` already does this. I resolved 15 conflicts in `ci.ts`, `index.ts`, `job.ts` and `golden.ts` (script: `reliab-tools/remerge.sh`). How each conflict was settled:
- **Polling: speed's design wins.**
  - Job ends are pushed with `notify`/`jobDone`, plus a 15-minute fallback poll.
  - My 30 s poll limit is dropped.
  - My `#track` change stays: a poll finishing no longer kicks a tick. That kick was the poll storm.
- **Budget:**
  - Speed's run-level `jobBudgetMs` (180 s) is kept.
  - A job's own `budgetMs` overrides it. I used that for the stress tests.
- **`vmPrefix`:** speed's format, `<prefix>-<pool>-<k>`, with `[a-z0-9]{1,16}`. My validation now matches it.
- **Memory recycle:** speed's `DEV_NO_RECYCLE` / `noRecycle` is removed, because the recycle no longer exists.
- **Disk state:** speed's pool journal (`blk_pool`, `resetPool`) and my /run/ journal (`blk_undo` plus meta `runbase`) work together:
  - `resetPool` and `importGolden` clear `blk_undo`.
  - My `#settleRun` then drops the stale `runbase`.
- **Bindings:** the VM Worker needs `VERSION: { type: "version-metadata" }`, which is in `cf-worker/cloudflare.config.ts`. Speed's `CI_DO` binding still has to be added to that config; speed.diff doesn't add it.

The sec drop changed during my work: its block.ts FLUSH bug, which I reported, is fixed there. `reliab-on-sec.diff` is built against the current sec.diff.

## Root causes, with evidence

### 1. Hop deaths: workerd's clock stops while a guest computes

- **What happens.** In a Durable Object, workerd's clock moves forward only while the isolate waits on real I/O. That clock drives `Date.now`, `performance.now` and every `setTimeout`. A guest that computes and yields only to timers (`setTimeout(0/1)` in yieldToEventLoop) freezes the clock for minutes. This happens in hops that write nothing to disk: retries, restored hops, swap-in and read-bound work. Three things follow:
  - **(a)** The hop loop's 1 s timer never fires, so there is no checkpoint, no watchdog re-arm and no `[job]` line. These are the "19-48 s gaps".
  - **(b)** The hop's CPU estimate is based on `Date.now`, so it reads far too low. The hop runs into the platform's 300 s limit: alarm `exceededCpu` with wall 304-326 s, while the estimate said 15-24 s.
  - **(c)** Storage confirmations starve: "storage operation exceeded timeout". The hop died 55 s into a restore with no `[job]` line, and a `jobStatus` RPC that arrived meanwhile shows `cpu≈wall≈50 s`.
- **Trace.** I added a guest-side counter that logs every 50,000 guest clock reads; guest clock reads keep happening when nothing else does (`[reads]` lines, wasi.ts `starve`). On `reliab-c-3`, hop 1 (o11y 08:28:06):
  - Each 50,000-read step: about 123 guest yields, while `performance.now` moved 30 ms and the guest clock moved 2.5 s.
  - My 100 ms host timer ran once (`turns` 44 to 45) across 350,000 reads.
  - The hop ended: `alarm exceededCpu wall=321887 cpu=18318`.
  - Same pattern on `reliab-c-7` and `reliab-a-13`, and in the baseline: `reliab-b-5` hops 2-5 had no turn for 55 s, then a storage timeout, 4 times in a row (`reliab-ev/b-0b35.json`).
- **Not the cause.**
  - The restore's memory copy and SQLite reads. Restore takes 0.1-0.5 s; the `[hop] restored` stage lines show it.
  - Rollback: 39-55 blocks.
  - yieldGate: when it was set (`yieldGated`), the guest did wait. The problem is that the guest is almost never gated, because nothing writes.
- **The speed agent's two findings are this same mechanism:**
  - The `jobStatus` RPC that stays open about 303 s and is billed `cpu=302500`. I see it too, in production full run 2 (`reliab-ev/full2-errors.txt`, ci-f2-1 three times) and in my run c. The RPC is delivered into a frozen hop and is billed the hop's CPU. Pushing job ends (speed) removes the RPC; my fix removes the freeze.
  - "The estimate reads low": it reads about 10x low (24 s against 300 s), so lowering the budget to 180 s does not protect the hop. I kept speed's 180 s, but only the pulse below fixes it.
- **The poll storm made it worse.** In base `ci.ts`, every finished poll kicked a tick 200 ms later, and that tick polled again. That was 2-5 `jobStatus` RPCs a second into each running hop (o11y, b6007e, 04:17).

### 2. "Durable Object reset because its code was updated", with no deploy

There are two separate causes.
- **Neighbour recycles (fixed).**
  - The `isolateRuns` memory exhaustion reset every object sharing the isolate.
  - Baseline stress run: 145 isolate-memory resets, 26 storage timeouts, 18 code-updated.
  - With Kernel.dispose and no recycle: 2 memory resets, 1 storage timeout.
- **A platform behaviour (not ours).** A fresh object, and every object after a deploy, is reset once or twice in its first minutes, usually during its first long event. The retry runs in a new isolate and is fine. I measured this without a kernel, using `reliab/probe.ts` (pure-JS CPU slices in an alarm):

| probe | resets |
|---|---|
| new objects, about 8 min after a deploy | 6/6 at about 1.4 s of CPU |
| the same objects again, 90 s later | 0/6 |
| existing objects right after a deploy | 3/3 |
| a 3 s CPU warm-up first | still reset, about 1 s after real work began |

  - In the final stress runs, every remaining hop death was this reset, 30 s to 5 min after the object started under the version. I checked each one against o11y, per Durable Object.

### 3. /run/ reports done with synced:false

- `#selftest` returned `done:true` whatever `vm.sync()` said.
- This also caught a real regression: sec.diff as first delivered rejected every guest FLUSH, giving 0 saves and `synced:false`. Before my change, every /run/ "passed" anyway.

## Fixes

- **js/core: `Kernel.dispose()` / `KernelInstance.dispose()`** (kernel.ts, instance.ts, wasi.ts, block.ts).
  - Every place that parks a stack for good now uses `park()`/`parkWith()`, which record the reject. That covers the idle wait seeing an exit, `sched_yield`, `proc_exit`, `wasm_switch_to` after an exit, and a committed snapshot point.
  - `dispose()` stops the kernel, then:
    - rejects every parked promise with `STACK_DROPPED`, so the stacks unwind without running kernel code;
    - drops every resumer;
    - swaps in a 0-page memory;
    - drops the exports, the JIT table and the WASI caches.
  - Block completions after a dispose are ignored.
  - With the runner/secret split in mind: dispose is local to the kernel and needs no binding or secret, so it works the same in a runner Worker with no secrets.
- **The isolate-recycle hog is deleted** from index.ts (selftest) and job.ts (hop start).
  - Every /run/ and every hop now disposes its kernel in `finally`.
  - The reply and hop log report `kernelsFreed`, a FinalizationRegistry on each kernel's memory.
- **`ioPulse` (store.ts)**, installed for every hop and every /run/:
  - Every 5,000 guest clock reads (about 2 s of guest CPU) with no host-timer turn since the last pulse, it writes 1 small row and holds the guest at its next yield until the row is durable (`yieldGate`). That is a real storage round trip, after which the clock is right and due timers fire.
  - It cost 1-21 rows per hop in the final run; pulses fired in 113 of 165 hops.
- **job.ts:**
  - Each hop records the Worker version (`env.VERSION.id`).
  - A death that is not the job's fault is replayed without counting toward `MAX_RETRIES`, capped at `MAX_FREE_RESETS` = 12 per job (`died-deploy` / `died-early`, `counted:false`). That means:
    - a deploy: the version changed;
    - a death within 20 s of the hop's start;
    - a death within 6 min of the object's first hop under this version.
  - **Drain:** a `jobctl` row, which the hop's own job-row writes cannot overwrite. The running hop checkpoints at its next poll (`trigger: "drain"`), and no hop starts while draining. Starve and `[hop]` stage diagnostics are included.
- **index.ts:**
  - **/run/ is replay-safe.** It journals its disk writes from the generation it started at (meta `runbase`). A run that died (deploy, reset, `synced:false`) is rolled back at the start of the next run, or job, on that disk.
  - **synced:false fails loudly.** It is an error, `notSynced:true`, and the journal is kept for rollback.
  - New routes: `PATCH /job/<vm> {drain}` and `VM.jobDrain()`.
- **ci.ts:**
  - Platform resets on /run/ (code updated, connection lost, object reset, overloaded) are requeued as `reset`, up to `RESET_RETRIES`, and not counted as infra.
  - A poll no longer kicks a tick.
  - **Drain:**
    - `POST /ci/drain {on}` sets an `ops` CI object.
    - Ticks stop seeding and handing out jobs, and send `jobDrain(true)` to running job-API jobs.
    - `GET /ci/drain` returns `{safe, runJobs, liveHops, ...}`.
    - Procedure: drain on, wait for `safe:true`, deploy, drain off.
  - Per-job `budgetMs` and `vmPrefix` (test harness).
- **Test harness, not for production:** `cf-worker/reliab/` (Worker `unkernel-reliab`: VM, CI and Probe in one Worker) and `probe.ts`.

## Numbers

Every stress run used 20 job-API mpl jobs on golden `mpl-8befb5c-v2`, the full-run-2 setup (swap), 96 MiB, 6 regions, and `budgetMs` 45 s (30 s for the last run) so that jobs restore many times. All runs were on my Worker `unkernel-reliab`, VM ids `reliab-*`. Raw data is in `reliab-runs/` (tables `*-table.txt`, hop logs `*/x-*.json`) and `reliab-ev/` (o11y).

| run | code | hops | restores | hop deaths | deaths counted | hop errors | jobs lost | jobs that failed | wall |
|---|---|---|---|---|---|---|---|---|---|
| r-mx1ih12g-9c5k | **base d9a5fa5a** (+ budget/vmPrefix harness) | 149 | 80 | **41 (27.5%)** | 41 | 5 | 4 | 0 (but png-palette was on its 3rd attempt at 33 min) | >1,965 s |
| r-mx1jpg41-xu0b | dispose, no recycle, poll fix, replay-safe /run/ (no ioPulse) | 121 | 77 | 24 (19.8%): 17 fresh-object resets, 7 CPU-limit (frozen clock) | 24 | 0 | 2 | 0 | 1,669 s |
| r-mx1kqzqk-123p | diagnostic: 6 png-palette + 4 png-mem; pre-pulse code, deployed over mid-run | 117 | 66 | 38 | 15 | 3 | 3 | 0 | 2,298 s |
| **r-mx1lfscn-tvlh** | **all fixes** | **165** | **128** | 17 (10.3%), **all platform fresh-object resets**; 0 CPU-limit, 0 storage-timeout, 0 memory | 4 | **0** | **0** | **0** (20/20 pass on the first attempt) | **844 s** |
| **r-mx1mlndr-th0q** | **all fixes**, 20 heavy jobs, 30 s budget, VMs from the run above | **269** | **234** | 15 (5.6%), **all "code was updated"** (o11y: only that error, 15 times) | 3 | **0** | **0** | **0** (20/20 pass on the first attempt; **all 20 restored 6-23 times**) | 1,049 s |

- **o11y errors** (count of each kind):

| | memory resets | storage timeouts | code updated | CPU limit |
|---|---|---|---|---|
| base run | 145 | 26 | 18 | 2 |
| final run (all fixes) | 0 | 0 | 17 + 3 (the 3 on objects of other runs) | 0 |

- **Infra failures:** 0 of 20 jobs needed a CI-level retry in the final run, against 4 lost jobs in the base run.
- **Restores:**
  - r-mx1lfscn-tvlh: 16 of 20 jobs restored at least 3 times. The other 4 (hidpi, compare slices) are shorter than 4 budgets.
  - r-mx1mlndr-th0q: all 20 jobs restored at least 6 times.
  - Across both runs: 434 hops, 362 restores, 0 hop deaths from CPU, storage or memory, 0 errors, 0 lost jobs, 0 CI retries.
  - Not quite "0 hop deaths": 32 hops died of the platform's "code was updated" reset. All were replayed, and 7 of them counted toward `MAX_RETRIES`. That reset also strikes later than the first minutes: one came at hop 12, about 12 min after the object's first hop.
- **Kernel.dispose, local cf dev, 96 MiB guest touching 60 MB per run:**
  - stop only (control, `nohog/`): workerd RSS 314 MB to 1,009 MB over 10 runs, +77 MB per run, `reliab-ev/local-nodispose-10.txt`.
  - dispose: 30 runs in one isolate with RSS 321 to 347 MB (`reliab-ev/local-dispose-30.txt`); then 10 more at kernels 62-95 in the same isolate, RSS 400-459 MB (`local-dispose-10.txt`). `kernelsFreed` follows the booted count, 2 behind.
  - In prod hop logs, `isolateKernelsFreed` rises across hops in one isolate.
- **Drain across a real deploy** (r-mx1m7h34-t5de, 4 jobs):
  - `POST /ci/drain {on:true}`: all 4 hops checkpointed with `trigger:"drain"`, and `GET /ci/drain` said `safe:true` within 1 s.
  - Deployed 7aae051c while drained, then `{on:false}`.
  - 0 hops cut by the deploy.
  - 3 of the 4 next hops hit the platform's post-deploy fresh-version reset, classified `died-early`, `counted:false`.
  - 4/4 pass.
- **/run/ replay safety, local:** I killed workerd mid-run after a synced write of 4 MiB plus a file. The next run reported `rolledBackBlocks: 1049`: the new files were gone and the earlier file was kept.

## What's left

1. **The platform's "code was updated" reset** still kills about 1 hop in 18: 15 of 269 in the last run, 0.75 per job, mostly the first hops of a new object or after a deploy, but not only those. It is now replayed and not counted, but it still costs a replay of up to one budget, plus about 90 s of watchdog. I found no way to avoid it:
   - a warm-up alarm did not help;
   - CPU-only warm-up did not help.

   The 6-minute settle window is a heuristic; `MAX_FREE_RESETS` (12) bounds it.
2. **`vclock`, `yieldGate` and `starve` are module globals.** With the recycle gone, two VM objects in one isolate can run kernels at the same time and share them. The effects:
   - `vclock.reset()` at a hop start skews a neighbour's CPU estimate;
   - pulses can chain out of order on uninstall.

   I have not seen it break anything; per-Kernel state (notebook item "Left 1") is the real fix.
3. **`ioPulse` is a host-side workaround.** The root fix belongs in js/core: a yield that the event loop cannot satisfy without I/O when no host turn has happened, or a CPU estimate based on work rather than `Date.now`.
4. Platform `Internal error in Durable Object storage` resets still happen at about 1 per run. issue14 at 128 MiB was not in my stress set.
5. I did not test the 6-minute settle and drain code together on a 32-shard full mpl run. Not deployed to `unkernel` or `unkernel-ci`.
