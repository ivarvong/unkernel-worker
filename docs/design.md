# Design notes

## Job API (save and resume)

`POST /job/<vm> {cmds, memoryMiB, budgetMs, timeoutSec, maxHops}` → `202 {id}`. `GET /job/<vm>[/<id>]` returns the
state, rc, hops, a per-hop log (CPU estimate, wall time, snapshot and restore times, clock samples) and the
output's tail. `DELETE` cancels it, and `PATCH /job/<vm>` drains it. A job uses the same object (`run-<vm>`) and disk
as `/run/`, and `/run/` refuses while a job runs.

- Every hop runs in an alarm. The guest's commands run detached (`setsid`) and write `/data/job/{out,rc}`,
  because vsock exec and TCP don't survive a restore.
- Checkpoint: `Kernel.snapshot({commit, hold, liveMemory: true})` parks every task at the kernel's safe point.
  `encodeSnapshotParts()` streams the live memory, without its free pages, into 1 MiB rows of an A/B slot. One
  transaction then makes that slot current and clears the disk's undo journal. The generation is written with the
  first part of a save, so a partial save can never pass the restore's generation check.
- Restore: `streamedSnapshot()` fills the fresh instance's memory straight from the rows, so no buffer the size of
  the machine is needed.
- Crash safety: on the default log layout a checkpoint records the last segment (`undo_seg`), and a rollback
  deletes the segments written after it. On an in-place chunk layout the first change to each chunk since the
  last checkpoint keeps the old row (`chk_undo`) in the same transaction. A watchdog alarm, re-armed every 20 s, finds a hop that died. The disk is rolled back and the
  hop replayed with a short budget. A job is "lost" after four deaths without progress. Deaths right after a
  deploy, or on a fresh object, aren't counted (`env.VERSION`).
- CPU estimate: workerd doesn't expose CPU time. The estimate is the wall time since the hop started minus the
  wall time the guest spent in idle waits (`vclock.idleWallMs`). Checked against the invocation's billed CPU
  in production, it was within 2% and on the safe side.

## Clocks in workerd

`Date.now()` and `performance.now()` advance only while the isolate waits on I/O. Under a CPU-bound guest:

1. The guest clock stood still, so its timers never fired, and the kernel (which yields only after its clock has
   moved 20 ms) never let the host run. Fix: `vclock.minStepMs`. Each guest read moves the clock at least that far
   and never behind the host clock, and the lead is absorbed at the next real move.
2. The host's own timers and storage confirmations stalled for tens of seconds, ending in "storage operation
   exceeded timeout" resets. Fixes: `yieldGate` (while a storage sync is pending, the guest's next yield waits
   for it), a timer-based yield in workerd with a 1 ms wait every fourth time, and `ioPulse`. Every 5,000 guest
   clock reads with no host timer turn, ioPulse writes one row and holds the guest until it is durable. Pulses
   are per object, since kernels of several objects can share an isolate.

## Idle-wake bug (fixed in the fork)

workerd settles `Atomics.waitAsync` outside the request's I/O context. The idle wait's `done()` set `settled` and
then threw on `clearTimeout`, so the wait never resolved, every later wake was ignored, and the guest stalled
forever with interrupts pending. The SDK no longer uses the short waitAsync wait in workerd.

## Disk

The data disk (`src/store.ts`) is in the object's SQLite, and rows written are what it costs. A new disk is
log-structured (layout `log`, the default; `DISK_LAYOUT` picks another): each flush appends its 4 KiB blocks,
whatever their locality, as packed segment rows of up to 1 MiB, and the newest segment with a block wins. The
index (block to segment and slot) is rebuilt from the segments at open. There is no read-modify-write, so rows
written are about bytes flushed / 1 MiB. Space held by overwritten blocks comes back by `compactLog()` between
runs and jobs. A CI shard reads its golden disk's untouched chunks from R2 on demand, so resetting it is
deleting its own rows. Disks written by older versions (in-place chunks, and before that one 4 KiB block per row)
keep their layout and are still read.

## Memory

The isolate holds the guest's RAM, the kernel code, the SDK, the block cache and anything in flight. The disk
gate counts dirty blocks plus the blocks held by the save in flight, before a write is accepted, and stops at
4 MiB. `Kernel.dispose()` unwinds a stopped kernel's suspended stacks so its memory can be collected. Before it
existed, every hop burned an alarm attempt on a deliberate out-of-memory recycle. `src/isolate.ts` keeps a
per-isolate budget (110 MiB by default) across the objects that share it.

## Swap

Swap in the kernel is a configuration change (in the fork's `kw_defconfig`): SWAP, ZSWAP with lz4, and ZRAM. The arch already had a swap
entry format and software accessed/dirty bits. The host side is a fallocated swapfile on the journaled `/data`
ext4, `swapon` at every boot, and zswap in front. Swap-outs are ordinary data-disk writes, so a checkpoint seals
them and a rollback undoes them. Under slow storage, zswap's writeback could OOM a small guest. The settings that
held are a 64 MiB minimum guest, `min_free_kbytes` = MemTotal/12 (clamped to 4-8 MiB), `watermark_scale_factor`
200, swappiness 100, and a 10% zswap pool with the shrinker off.

## kprof

The kwtel kernel patch records into a 1 MiB ring once the host arms it before boot. It records samples every N
user instructions with the task's user stack, task switches, exec and executable mappings, system calls (with
duration and socket), faults with the swap traffic they caused, and block requests. kwemu keeps a shadow call
stack per task on BL, BLR and RET, so stacks are exact without frame pointers or DWARF. Off, no op is marked and
the generated code is unchanged. The host drains the ring every 20 ms and every 2048 records, and
`kwtel-report.ts` folds the samples into flame graphs. Record times come from their own import
(`wasm_tel_clock`), because reading the guest clock would step it.

## Native functions (opt-in)

With `NATIVE_FN=1` and a built `src/nativefn.wasm`, a patched guest git sends its hot buffer functions (delta
window search, zlib, SHA-1, crc32) over AF_VSOCK to the host, which runs the same C as wasm and answers. It is
off by default, and git falls back to computing locally when the host side is off. Details and measurements:
[tools/nativefn/README.md](../tools/nativefn/README.md).
