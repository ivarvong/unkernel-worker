# kfault: deterministic, targeted fault injection in the unkernel kernel, invisible to userland

Local only (my own cf dev on :8983 and Node). Nothing was deployed or committed. kfault agent, 2026-11-29.

The host pushes a spec of rules. The kernel matches system calls, block requests and network frames against them,
and injects errors, delays, short reads and writes, lost frames, flipped bytes, clock steps and OOM kills. Guest
programs see only the effect. Every injection is logged with the instruction count at which it happened. With the
new **deterministic execution** mode (host side), the same spec and seed replay the same run exactly: same output,
same instruction count at every fault.

## What is in this drop

| File | What |
|---|---|
| `0060-wasm-kfault-fault-injection-for-the-host.diff` | The kernel change, on top of 0059 (kwtel): `diff -ruN` of the 11 files, apply with `patch -p1` in the kernel tree. Not a `git format-patch`: no commit was made. Commit message in `0060.msg`. |
| `kfault-update.diff` | Host side, against the shared tree (`patch -p1`):<br>• `js/core/faults.ts` (new): spec compiler, live rule changes, log drain and decoder.<br>• `js/core/det.ts` (new): deterministic clock and entropy.<br>• `kernel.ts`, `instance.ts`, `wasi.ts`, `block.ts`, `tty.ts`: options, quiesce, virtual host timers.<br>• `cf-worker/src/index.ts`: `/run/` options `faults` and `deterministic`, `GET/POST/DELETE /vm/<id>/faults`, local-only `/disk/<vm>/export/<name>` and golden copy. |
| `unkernel-kf.wasm` | The kfault bundle (the kernel above plus the shared bundle's initrd, cmdline and data disk). |
| `tools/` | `run.ts` (Node driver: boot, exec, print faults), `runone.sh`, `runc.sh` (/run/ drivers), `overhead.sh`, `kbuild.sh`, `kbuild-base.sh`, `rebundle.mjs`, `dev.sh`. |
| `evidence/` | The /run/ replies and bodies of every proof below. |

## The spec

`faults` is a list of rules, or `{ "seed": N, "allowCorrupt": false, "rules": [...] }` (at most 16 rules).
Each rule has exactly one match kind (`syscall`, `blk` or `net`), exactly one action, and optional filters
and a trigger. The first rule that matches and fires wins; the others are not counted for that event.

```jsonc
{
  "name": "label for the log",
  // ---- match kind (one) ----
  "syscall": "write" | 64 | ["read", "pread64"] | "reads" | "writes" | "sleeps" | "waits" | "opens" | "syncs" | "*",
  "blk": { "dev": 1, "op": "read" | ["read", "write", "flush", "discard"], "sectors": [lo, hi] },
  "net": { "dir": "tx" | "rx" | "lo" | [...], "proto": "tcp" | "udp", "port": 3306 },
  // ---- filters (all optional) ----
  "comm": "php-fpm*",            // exact, or a prefix with a trailing *
  "pid": 123,                    // tgid
  "path": "/data/",              // prefix of: the fd's file (d_path); an *at() call's path, made absolute against
                                 // the dirfd or cwd (not normalised); an AF_UNIX socket's bound address or its peer's
  "fd": "file" | "dir" | "pipe" | "socket" | "unix" | "tcp" | "udp" | "other" | [...],
  "port": 3306,                  // syscall rules: the fd's TCP/UDP port, either end
  "req": 17,                     // request id (kwaf attribution, kw_fault_req_of(); 0 here until kwaf lands)
  // ---- action (one) ----
  "errno": "ENOSPC" | 28,        // the call is not made and returns -errno; blk: the request completes with that error
  "delayMs": 1500,               // sleep that long in guest time (killable), then make the call
  "short": 1 | true,             // read/pread64/recvfrom/write/pwrite64/sendto: cap the count (true: half); x2 restored
  "drop": true,                  // net: the frame is lost; syscall: a write reports success without being made
  "corrupt": 0 | true,           // flip one byte of what a read returned (true: offset from the hash); needs allowCorrupt
  "clockJumpMs": 3600000,        // step CLOCK_REALTIME (do_settimeofday64), then make the call
  "oom": true,                   // SIGKILL the task's process with the OOM killer's message; vmstat oom_kill++
  // ---- trigger ----
  "nth": 150,                    // first unit that may fire (1-based; default 1)
  "times": 1,                    // most injections (0: unlimited; default 1 when nth is given without prob, else 0)
  "prob": 0.05,                  // per unit, fire if hash(seed, rule index, unit ordinal) < prob
  "per": "call" | "conn" | "req",// the unit: each matching call (default), each socket, each request id
  "afterInsns": 5e8,             // only once the CPU's user instruction count is at least this
  "seed": 42                     // this rule's seed (default: the spec's)
}
```

- **Syscall names** are arm64 (asm-generic) names, as in `faults.ts` `SYSCALLS`. The groups:
  - `reads`: read, readv, pread64, preadv, preadv2, recvfrom, recvmsg, recvmmsg.
  - `writes`: write, writev, pwrite64, pwritev, pwritev2, sendto, sendmsg, sendmmsg.
  - `sleeps`: nanosleep, clock_nanosleep.
  - `waits`: epoll_pwait, epoll_pwait2, ppoll, pselect6, futex.
  - `opens`: openat, openat2.
  - `syncs`: fsync, fdatasync, sync, sync_file_range, msync.
- **Errno names**: EIO, ENOSPC, EINTR, EAGAIN, ECONNRESET, ETIMEDOUT, ENOMEM and about 40 more (`ERRNO` in faults.ts),
  or a number.
- **`per: "conn"`** decides once per socket (its `sock_gen_cookie()`, unique for the life of the boot) at the socket's
  first match. Every later match of a chosen socket fails too, as a reset connection would. The unit ordinal is the
  count of distinct sockets the rule has seen, so the 5% are the same 5% every run. The kernel remembers the last 64
  units per spec generation.

## How it works

**Kernel (0060, on top of 0059 kwtel; `arch/wasm/kernel/kfault.c`, `asm/kfault.h`)**

- **Rules.** The host writes them into the exported `struct kw_fault` (16 rules of 296 bytes, layout checked with
  `BUILD_BUG_ON`) and sets `kw_fault.armed`. The host can do this before `_start`, or at any time later: on UP, host
  code only runs while the kernel is suspended, so a rule change is atomic for the kernel. Bumping `gen` resets the
  per-unit decisions.
- **Hooks.** Unarmed, each costs one load of `kw_fault.armed` and a branch:

  | Hook | What it can do |
  |---|---|
  | `do_syscall()` (traps.c), between kwtel's entry and exit records, so kwtel logs the injected result | answer instead of the call (errno, drop, oom), or act before it (delay, clock) or around it (short: x2 is restored after; corrupt: a byte of the returned buffer) |
  | `user_mode_loop()` around `kw_run()` | while armed, counts each task's user instructions (`thread.kf.insns`) for the log |
  | `kwblk_queue_rq()` | ends the request with the error, so it never reaches the host |
  | kwnet receive (after `eth_type_trans`) and transmit; `loopback_xmit()` | drops the frame |

- **Matching order:** cheap checks first (syscall bitmap, comm, pid, `afterInsns`). The fd and path are looked up
  once per call, only when a rule asks for them: `fget_raw` plus `d_path`, `strncpy_from_user` for *at() paths, the
  AF_UNIX address under `unix_state_lock`. Rule state is updated with interrupts off.
- **Log.** Each injection is a `KW_TEL_KFAULT` record (type 14, 192 bytes) in a 64 KiB ring (`kw_fault.log`, BSS),
  and also in kwtel's ring through `kw_tel_put()` when kwtel is armed. Record times come from kwtel's clock import, so
  they move nothing.
- **Request ids.** `kw_fault_req_of(task)` is `__weak` and returns 0. It is the hook point for kwaf's request
  attribution (S/kwaf did not exist yet, so it is not wired).

**Host**
- `js/core/faults.ts`: `FaultInjector` with attach, live `set`, `disarm` and drain, plus the decoder and
  `formatFault`.
  - Options: `CreateKernelOptions.faults`, `KernelInstance.faults()` and `KernelInstance.setFaults()`.
  - It is applied after a snapshot restore too.
- `js/core/det.ts` and the det paths in `wasi.ts`, `kernel.ts`, `block.ts` and `tty.ts`:
  `CreateKernelOptions.deterministic`.
- **Worker.** `POST /run/<vm>` takes `"faults": [...] | {seed, allowCorrupt, rules}` and `"deterministic": true |
  {seed, nsPerInsn, readNs, epochMs}`. The spec is validated (400 on error). The reply gets `faults: {stats, events,
  eventsTotal, lost}` and `deterministic: {warps, quiesces, clockReads}`.
- **Per-VM API** (Bearer RUN_TOKEN), `/vm/<id>/faults`:
  - `GET` returns the running kernel's events (`?since=N`), the per-rule counts and the det state.
  - `POST` with a spec replaces the rules live.
  - `DELETE` disarms.
  - The running kernel is the `/run/` in progress, else the web kernel, else the terminal. The live `GET` and `POST`
    were exercised during the WordPress runs.

## Proofs (all local cf dev, through `POST /run/`, except where noted)

### (a) ENOSPC on the 150th write under /data/proj during npm install: identical twice

- **Setup.** Golden `kf-npm-v1` holds Node 26.13.1 plus five local package tarballs (`tools/mkfix.sh`). It is
  re-imported before each run.
- **Command.** `npm install --offline --no-audit --no-fund`, then a `diff -rq` of every installed lib against its
  source.
- **Spec.** `{"syscall":"writes","path":"/data/proj/","errno":"ENOSPC","nth":150}`, with `"deterministic":{"seed":1}`.

| run | total user insns | the fault | output |
|---|---|---|---|
| det 1 (`a-run-1.json`) | 2,839,857,452 | icount 2,704,518,382, task 1,049,354 insns, libuv-worker tid 121, write(fd 22, 6089 bytes) of `node_modules/echo/lib/m28.js`, t = 27195.93 ms | `npm warn tar TAR_ENTRY_ERROR ENOSPC ...`, `added 5 packages in 23s`, rc 0, `echo/lib/m28.js differ` |
| det 2 (`a-run-2.json`) | 2,839,857,452 | identical | identical |
| det 3 and 4, final code (`a-final-{1,2}.json`) | 2,839,857,452 | identical | identical (sha256 of results, faults and det state equal) |
| no det 1 (`a-nodet-1.json`) | 3,058,687,888 | icount 2,920,957,101, `delta/lib/m27.js` | `added 5 packages in 1m` |
| no det 2 (`a-nodet-2.json`) | 3,063,323,968 | icount 2,925,671,939, `delta/lib/m27.js` | `added 5 packages in 56s` |

- **Node driver.** The same reproduction also ran in Node (`tools/run.ts` with a CoW data image, `a-det-{1,2}.json`):
  identical across runs there too. It hit the same file (m28.js) at a different icount than workerd, because the
  boots differ.
- **Finding.** npm treats ENOSPC on a tar entry as a warning (`TAR_ENTRY_ERROR`). It exits 0 and reports success,
  leaving a missing or short file in node_modules that only the diff catches.

### (b) ECONNRESET on MariaDB socket reads for 5% of connections (seeded), on WordPress

- **Bench.** The wp agent's bench, unchanged: 96 MiB, 1 GiB swapfile plus zswap, conc 1, 100 measured plus 10 warm-up
  requests, golden `wp-7.1.5-p1000-s1`. The only change is that nginx logs `$msec $status $request_time $request`
  (`tools/wp-start.sh`).
- **Spec.**
  `{"seed":42,"rules":[{"syscall":"reads","comm":"php-fpm*","fd":"unix","path":"/run/mysqld/mysqld.sock","per":"conn","prob":0.05,"errno":"ECONNRESET"}]}`.
  This is a real-clock run; see the limits for deterministic mode on this stack.

| | control (no rules, `b96-control.json`) | faults (`b96-fault.json`) |
|---|---|---|
| measured | 100: 88 × 200, 12 × 302, **0 errors**, 0.477 req/s | 100: 78 × 200, 12 × 302, **10 × 500**, 0.53 req/s |
| all 110 requests (nginx) | 96 × 200, 14 × 302 | 85 × 200, 14 × 302, 11 × 500 |
| after the bench: 30 page views, the rule still armed | 0 failed | 4 failed |
| php-fpm connections to MariaDB | | 140 counted, 15 reset |

**WordPress's behaviour.**
- The reset hits php's first read of the MySQL handshake. mysqli reports "MySQL server has gone away" (2006; seen in
  the probe below).
- WordPress has no retry. It renders its `Database Error` page "Error establishing a database connection" with HTTP
  500 in 9 to 24 ms, against about 2 s for a normal page. Nothing goes to php.err.
- The next request is fine: the stack recovers at once. MariaDB counts each reset as `Aborted_connects_preauth` and
  serves the next connection.
- Comment POSTs (12 × 302) were never hit in this seed.

**Probe of the mechanism** (`b-probe.json`): php-cli, 24 connects, 20% per connection, seed 42. Connects 2, 6, 9,
10, 11, 12, 14, 18 and 21 fail with "2006 MySQL server has gone away" and the rest succeed. MariaDB shows
`Aborted_connects_preauth 9`, and the server never stops accepting.

**The requests affected.** Each 500 in the nginx log pairs with an injection 0 to 15 ms after it. That offset is the
skew between nginx's CLOCK_REALTIME and the record clock.

| request | took | connection # (unit) | php-fpm pid | CPU icount at the fault |
|---|---|---|---|---|
| GET /2025/08/tower-flint-crystal/ | 9 ms | 9 | 287 | 4,992,672,244 |
| GET / | 9 ms | 18 | 287 | 7,026,566,016 |
| GET /2024/09/flint-galaxy-forest-mist-vertex-cotton/ | 11 ms | 26 | 288 | 9,126,943,772 |
| GET /2025/09/garden-slate-candle-saffron-trail-castle/ | 14 ms | 33 | 287 | 10,767,646,605 |
| GET /wp-json/wp/v2/posts?per_page=10&page=7 | 16 ms | 41 | 288 | 12,478,989,050 |
| GET / | 13 ms | 55 | 288 | 16,320,711,037 |
| GET /2025/12/needle-cedar-pillar-walnut-hazel/ | 10 ms | 76 | 287 | 21,463,922,870 |
| GET / | 11 ms | 93 | 288 | 25,710,858,814 |
| GET / | 24 ms | 98 | 287 | 26,694,771,815 |
| GET /2024/09/pebble-satellite-ember-carbon-saffron/ | 9 ms | 102 | 287 | 28,000,731,954 |
| GET /2025/06/prairie-topaz-forest-nebula/ | 13 ms | 109 | 288 | 29,906,467,948 |

- **The chosen connections are a pure function of the seed.** The same ordinals (9, 18, 26, 33, 41 ...) were chosen
  in all three runs with this spec, including two at 128 MiB. Recomputing the kernel's hash in JS predicts exactly
  `9,18,26,33,41,55,76,93,98,102,109,111,112,130,138`.
- **The rate.** Over 20 seeds × 5000 units the rate is 5.09%. Seed 42 happens to give 15 of the first 140 (10.7%).
- **Which request a unit is depends on scheduling.** Without deterministic mode, which request gets connection #9
  follows timing. At conc 1 it was the same URL in each run here.
- **Caught along the way.** At 128 MiB without swap, the stack fails without any fault: the OOM killer kills
  mariadbd and 94 of 110 requests are 500 (`b-control-128m-noswap-oom.json`). The control run caught this before any
  conclusion was drawn.

### (c) EIO on block reads: ext4's reaction

- **Disk.** A fresh /data (wiped, then deterministic mode). Setup writes `a.bin` (1 MiB) and copies /etc. Each step
  drops the caches first.
- **Rules.** They are keyed by sector range and by `afterInsns`, not by comm: retries and the directory reads are
  issued from `kworker/0:1H` (seen in the log). The marker rules are an `openat` of `/data/kf/M1..3` with `delayMs: 0`,
  which only log.
- **Finding the instruction counts.** A first deterministic run gives each step's icount. A run with rules stops
  being the same run at its first injection, so the step-3 count was taken from a second pass with steps 1 and 2
  armed (`c-run-pass2.json`), then used in `c-run.json`.

| step | rule | what happened |
|---|---|---|
| 1 | a.bin's sectors [4460544, 4462592), once, after M1 | The 128 KiB readahead request fails (`I/O error, dev wdb, sector 4460544`). The page cache retries with single-page reads, which succeed: `md5sum -c` prints OK, rc 0. One transient error is invisible to the application. |
| 2 | a.bin's sectors, always, after M2 | The readahead fails, then three 4 KiB retries fail (from kworker/0:1H). `cat: read error: I/O error`, rc 1. `md5sum: can't read ... I/O error`, `FAILED`. |
| 3 | every read of wdb, after M3 | Directory block 4260152 fails. `EXT4-fs error (device wdb): __ext4_find_entry:1617: inode #131083: comm stat: reading directory lblock 0`: stat and cat get EIO. ls gets `EXT4-fs warning ... htree_dirblock_to_tree ... error -EIO reading directory block`, prints nothing and **exits 0** (busybox ls). |
| 4 | still on | Writes and `sync` succeed. The fs stays mounted `rw` (errors=continue: the data disk's default): ext4 records the error and goes on. The host's own `sudo` after the commands then fails with `cannot become root: I/O error`, because root's overlay is on that disk. |

### (d) A flaky-style test made to fail deterministically by delaying a timer

- **The test** (`flaky.sh`): a background worker process sleeps 200 ms (`env sleep 0.2`, comm `sleep`), then
  touches a file. The test polls with `usleep` and allows 1 s. This is the shape of a test that fails on a slow CI
  machine.
- **The rule:** `{"syscall":"sleeps","comm":"sleep","delayMs":1500}`. busybox's `usleep` runs inside sh (NOFORK), so
  only the worker's timer is delayed.

| run (deterministic, /run/) | result | faults |
|---|---|---|
| control | 3 of 3 PASS, `ready after 230/230/220 ms` | none |
| delay, run 1 | 3 of 3 `FAIL: worker not ready within 1 s (1040 ms)`, rc 1 | 3 × nanosleep delayed 1500 ms (icount 11,987,804, 21,607,547, 31,055,172) |
| delay, run 2 | identical: same output, 39,106,051 insns, same three fault points | identical |

The same pair also ran in Node: the same results, at other icounts (another boot).

## Overhead with no rules armed

- **Setup.** Node 24 with the interpreter (as /run/: no JIT), on the shared, loaded machine (load average 20 to 30 on
  16 cores). The baseline is the same kernel tree and kwemu built without the kfault changes (`kbuild-base.sh`:
  `git stash` of the kfault files). The three kernels were alternated over 8 rounds. Each value is the host wall time
  of the guest command, from `run.ts`. The user instruction counts were identical across kernels: for example
  82,231,xxx for dd.

| workload | baseline ms | kfault unarmed | kfault armed, 1 rule checked on every syscall |
|---|---|---|---|
| syscalls: `dd bs=1 count=300000` (600k read and write calls) | 502 | 503 (+0.2%) | 517 (+3.0%) |
| CPU: sh arithmetic loop | 10270 | 10438 (+1.6%) | 10336 (+0.6%) |
| file I/O: find, xargs cat, md5sum, ×4 | 1177 | 1178 (+0.1%) | 1178.5 (+0.1%) |
| total | 11968 | 12119 (+1.3%) | 12051 (+0.7%) |

- **The syscall and file paths, where the hooks sit, are at +0.2% and +0.1%.**
- **The CPU loop's +1.6% is noise.**
  - The CPU loop makes almost no syscalls, so the kfault code it runs is the one load per `kw_run()` return.
  - The armed kernel, which does strictly more work, measured +0.6% on the same loop.
  - A further 10 alternating rounds of just this loop ran while the machine's load rose: they swung from 10.4 to
    28 s, and the median came out at −3.4%.
- **Not proven to 1% on the CPU loop.** It needs a quiet machine. The syscall micro-benchmark is the honest upper
  bound for the hooks: +0.2% on 600k syscalls.

## Guarantees, and what they rest on

1. **The trigger is a pure function of the guest's own history.** A rule's decision uses only:
   - its match ordinal (how many units it has counted);
   - `hash(seed, rule index, ordinal)` (splitmix64);
   - the CPU's user instruction count (`kw_cpu.icount`, for `afterInsns`).

   It never reads time, the host or anything random. The same rules on the same instruction stream inject at the
   same call, every time.
2. **The instruction stream is the same every run only in deterministic mode** (`"deterministic": true` or
   `{seed}`; js/core/det.ts). Without it, guest time follows the host clock, so preemption points, timer races and
   the RNG (hence ASLR) differ. A single-threaded task's own instruction count at the fault stays the same
   (`taskInsns`), but which task reaches the Nth match first can change. Measured on npm install without it: the
   150th write hit `delta/lib/m27.js` in one run and `echo/lib/m28.js` in the next, and total instructions differed
   by 0.4%. Deterministic mode does the following:
   - The monotonic clock is `icount × 10 ns + clock reads × 1 µs + warps`. Realtime is a fixed epoch plus that.
   - `random_get` comes from a seeded splitmix64.
   - At each idle and each 20 ms yield, the host settles before the guest goes on: every block request in flight
     completes, the event loop takes three more turns, and completions are handed over in submission order.
   - An idle guest with a timeout jumps its clock to the deadline (a warp) instead of waiting.
   - Host retry timers the guest depends on (tty.ts's connect retry) run on the guest's clock (`detSleep`).
   - kwemu's JIT is off (its compiles finish on the host's schedule).
3. **Reproduction needs the same starting disk.** In /run/, re-import the golden before each run. A VM's /data
   carries the previous run's writes. With the CLI driver, use a snapshot (copy-on-write) data disk.
4. **The guest cannot see or stop kfault.** There is no file, sysctl, syscall or boot option. The rules live in an
   exported struct that only the host writes. What a guest sees is the effect: the errno, the delay, the short count,
   the lost frame, the OOM message.
5. **Every injection is logged** (`KW_TEL_KFAULT`) with: the guest time; the CPU's and the task's user instruction
   counts; tid, tgid and comm; the rule and the ordinal it fired at; the syscall and x0 to x3 (or blk dev, sector,
   bytes and op; or net dir, proto and ports); the path (its last 64 bytes); the action and its argument; and what
   the caller got. The kernel's ring is 64 KiB (340 records). The host drains it every 20 ms and in band every 64
   clock reads of the telemetry clock. A full ring is counted in `stats.dropped`, never silently. With telemetry on,
   the same records also go into kwtel's ring, interleaved with the syscall, socket, block and switch records.

## Limits

- **UP only.** The rule state is updated with interrupts off, and the host writes rules while the kernel is
  suspended. The SMP kernel would need a lock or per-CPU state. Deterministic mode is UP only too.
- **Determinism ends at the network edge.** Frames from the outside world (egress to the internet, inbound HTTP)
  arrive on the host's schedule. Everything inside the guest is deterministic, loopback and unix sockets included.
  A cf dev /run/ also needs a re-imported golden. vclock is per process, so one deterministic kernel per isolate.
  Do not run two deterministic /run/s at once in one dev server.
- **Path matching** uses `d_path` and the user's string made absolute against the dirfd or cwd, without resolving
  `..` or symlinks. Prefix matching is byte-wise, so `/data/` and `/data` differ. AF_UNIX sockets match their bound
  address or their peer's (so a client's reads match the server's socket path). Abstract sockets have no path.
- **Short reads and writes** apply to read, pread64, recvfrom, write, pwrite64 and sendto: calls with a count in x2.
  The iovec calls are not cut. `corrupt` applies to the same reads, and only with `allowCorrupt`.
- **Block rules** take errno actions only, applied at `queue_rq`: the request is ended with that status and never
  reaches the host. `queue_rq` often runs in `kworker/0:1H` (blk-mq's dispatch, retries, directory reads), so a
  comm/pid filter on a blk rule is unreliable. Use `sectors`, `dev` and `afterInsns`, as (c) does.
  - The fix is to match at `submit_bio()` (block/blk-core.c), in the submitter's context, and end the bio with the
    error. I had started it when Docker went down. It is not built.
- **Net rules** take `drop` only. They see kwnet (eth0) both ways and loopback. Unix sockets are syscall rules.
- **`oom`** kills the matching task's whole process with SIGKILL, prints the OOM killer's line and counts `oom_kill`.
  It does not run the OOM killer's victim selection, the memcg OOM events or the reaper.
- **Request ids** (`req`, `per: "req"`) read `kw_fault_req_of()`, a weak function that returns 0. kwaf's request
  attribution should override it. That is the shared hook point. Until then, `per: "conn"` gives per-connection units.
- **Deterministic mode is slow under workerd for I/O-heavy guests.** Every idle settles the host with at least one
  timer turn (about 1 ms in workerd, setImmediate in Node). npm install ran at about the same speed as without it.
  WordPress at 96 MiB with swap was not run to completion in deterministic mode: one attempt at 128 MiB made about
  4 s of guest time per minute, and its 500s turned out to be the OOM kill of mariadbd, not deterministic mode.
  Proof (b) is therefore a real-clock run. Its per-connection decisions are still seeded and repeat, but which
  request lands on a given connection is not guaranteed.
- **The deterministic clock is virtual.** Kernel-mode work costs no guest time. A guest that measures itself sees
  instruction time, not wall time. In-guest timeouts are therefore stable, but they are not the production numbers.

## With snapshots and forks: parallel chaos sweeps

- **The workload's starting point is a snapshot.** Take it after boot and setup, with the guest idle
  (`vm.snapshot()`, or a golden disk image). `CreateKernelOptions.faults` is applied after a restore too: the
  snapshot's `kw_fault` (rules and counts) is replaced before `kw_resume`. One snapshot can therefore start any number
  of runs, each with its own spec.
- **A sweep is a map over specs**, for example `nth` from 1 to 286 for every write of npm install, or 100 seeds of
  `prob: 0.05`. Each run is deterministic, so each result is reproducible from its (snapshot, spec, det seed) triple
  alone. A failure found in a sweep replays on a laptop with the same three values, and every fault is in its log.
- **Runs are independent processes or isolates**, so they parallelize with no coordination: one
  /run/<vm> per VM id in cf dev or production (each VM its own DO and disk), or one Node process per run with a
  copy-on-write data disk (`tools-kf/run.ts --data img --snapshot`).
- **Bisecting a failure.** Since a run is deterministic, `afterInsns` and `nth` can be bisected to find the first
  injection that changes the output. Live `setFaults()` / `POST /vm/<id>/faults` can also arm a rule mid-run, at a
  point the host chose. That run is deterministic only if the host acts at a deterministic point: between commands,
  or from an exec result.
- **Forking mid-run** (snapshot at instruction count X, then N children with different specs) makes each child
  re-execute only the suffix after X. Snapshots already carry the guest clock (`monoOffset`). The deterministic
  clock's state (warp, reads, the RNG) is not in the snapshot yet, so a restored deterministic run is deterministic
  from the restore on, but not identical to the parent's continuation. That is the next step.
