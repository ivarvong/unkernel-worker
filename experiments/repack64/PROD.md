# repack64 in production on Workers + R2, with a name-hash pass (2026-12-03)

Branch `repack64-prod` (from `origin/repack64` 1b92bd7). Worker `unkernel-repack` on ivar-individual-account, version
`98fc51f1` (deploy5.log). All numbers below were measured once (n=1) on 2026-12-03. Raw data: `data/prod/<job>/*.json` (one reply per
wasm run), `data/prod/<job>/drive.log`, `data/prod/local/*.err`, `data/prod/container/*.time`. Chronology: `LOG.md`.

## Verdict

**Partial PASS.** All three repos were repacked in production. Every output passes `git verify-pack -v` and `git fsck --full`.
Each production pack has the same SHA-1 as the local native and wasm run on the same input. 0 of 198 production wasm runs
exited non-zero, and peak wasm memory was 769 pages (48.1 MiB) under a 1024-page cap. Three goals were **missed**:

- **Compression.** The name-hash pass closes most of the gap on commander.js (1.13 → 1.05x) and undici (1.18 → 1.08x). It does
  **not** help zstd (1.11 → 1.11x). neon is at 1.15x. The ~1.00-1.05x target was not met.
- **Speed.** Production is 24x (undici) to 29x (neon) slower than stock git in the container. On neon, 729 s of the 893 s
  total is the plan phase thrashing the block cache.
- **Fan-out.** 64 parallel bucket requests landed on only 4-7 isolates, so they ran 4-7 wide, not 32-64 wide (details below).

### PROD vs LINUX CONTAINER

Stock = `git -c pack.threads=1 repack -a -d -f --window=10 --depth=50` in `alpine:3.24` arm64 (colima `pi-ci`, git 2.54.1,
`--cpus 1`, GNU `time -v` max RSS of the largest child). Prod = upload excluded; plan + 64 bucket requests (4 buckets each,
64 at once from the laptop) + assemble, wall time on the laptop clock. Same input packs (2026-12-02 clones).

| repo | objects | input pack B | container stock: wall s / max RSS / pack B | prod repack64: wall s (plan / buckets / assemble) | prod peak wasm | ours / stock | verify-pack | fsck --full | wasm runs rc≠0 | isolates used |
|---|---|---|---|---|---|---|---|---|---|---|
| nodejs/undici | 43,388 | 20,141,691 | 4.69 / 158.8 MiB / 13,665,738 | **112.6** (21.5 / 45.3 / 45.8) | 769 pages = 48.1 MiB | 14,740,861 = **1.079** | rc=0 | rc=0, 0 lines | 0 / 66 | 6 |
| facebook/zstd | 67,341 | 43,097,454 | 13.70 / 211.0 MiB / 26,904,058 | **177.0** (36.0 / 84.7 / 56.4) | 769 pages | 29,947,568 = **1.113** | rc=0 | rc=0, 29 `badFilemode` warnings (the original clone has the same 29) | 0 / 66 | 7 |
| neondatabase/neon | 155,412 | 84,677,870 | 30.43 / 297.7 MiB / 51,950,004 | **892.9** (729.5 / 106.1 / 57.3) | 769 pages | 59,908,754 = **1.153** | rc=0 | rc=0, 0 lines | 0 / 66 | 4 |

Prod pack SHA-1s are equal to the local runs: undici `6130568304…`, zstd `f7acdce6…`, neon `8ba5189e…` (`data/prod/local/all.txt`).
neon is the repo that failed on `unkernel-repack` on 2026-12-02 (CPU kill at 392 s during clone). It now completes, slowly.
"Isolate resets": no request failed and no run trapped. Each reply carries the isolate id and its run counter. This is not
a platform-side reset counter, so resets that do not fail a request are **not observed**.

## 1. Name-hash pass (local, Apple M5 Pro, native + wasm)

What `repack64.c plan` now does:

1. While it k-way merges the idx files, it writes descriptors in oid order to `all.desc`.
2. It loads every tree (bounded `load()`; a tree that is more than 4 MiB at any chain step stays unnamed and is counted) and
   spills `(oid, pack_name_hash(entry name))` to sorted runs of 131,072 × 24 B (3 MiB).
3. It merge-joins the runs into `all.desc`. Where an oid has several names, the lowest hash wins.
4. Named objects go to bucket (type, nh >> 26), so each bucket is a contiguous range of git's (type, nh) order, and are
   sorted by (nh, size desc). Unnamed objects (commits, root trees) keep the old bucketing by source chain root.

The hash is git's, but it is applied to the **entry basename, not the full path**: no reachability walk means no parent
path, and that is what keeps RAM at O(1). This is an analyzed reason for part of the remaining gap, not a measured one.

| repo | before (1b92bd7) | after | stock | after / stock | trees walked | tuples | named / unnamed | native s | wasm s / peak | verify-pack | fsck |
|---|---|---|---|---|---|---|---|---|---|---|---|
| commander.js | 3,246,346 (1.13) | 3,013,261 | 2,870,277 | **1.050** | 2,510 | 50,511 | 4,763 / 3,111 | 2.34 | 5.59 / 770 pages | rc=0 | rc=0 |
| undici | 16,093,396 (1.18) | 14,740,861 | 13,665,738 | **1.079** | 19,760 | 579,507 | 32,703 / 10,685 | 6.51 | 13.75 / 770 | rc=0 | rc=0 |
| zstd | 29,794,479 (1.11) | 29,947,568 | 26,904,058 | **1.113** | 32,377 | 567,901 | 43,857 / 23,484 | 14.81 | 36.9 / 770 | rc=0 | rc=0 (29 badFilemode, as original) |
| neon | - | 59,908,754 | 51,950,004 | **1.153** | 82,562 | 1,799,643 | 118,693 / 36,719 | 33.45 | 77.0 / 770 | rc=0 | rc=0 |

Peak wasm memory is unchanged at 770 pages (48.1 MiB; ≤ 770 required). Two variants were tried on undici and dropped (LOG.md):
64 hash-chain tries instead of 16 gave 14,738,382 B, no gain; all unnamed objects in one bucket per type gave 14,966,881 B, worse.
zstd's gap is **not explained**. Its 23,484 unnamed objects (12,286 commits plus root trees) are a candidate. That is a hypothesis.

## 2. Worker (`experiments/repack64/worker/`, deployed as `unkernel-repack`)

- `POST /r64/<job>/plan | bucket/<from>/<to> | assemble`, `PUT …/src/<pack>`, `GET …/out/<file>`. Every route needs a Bearer
  `RUN_TOKEN` and fails closed without it (the hostname is also behind Access).
- Each run gets a **fresh** `WebAssembly.Memory({initial: 723, maximum: 1024})` and runs alone in its isolate (a promise
  mutex). Reusing one memory was measured to fail: wasi-libc `sbrk` grows from the current end of memory, so pages climbed
  767 → 1024 across runs in one isolate and 40 of 64 requests exited rc 70 (job c1, LOG.md).
- The guest has a virtual FS. `/src` is read through the `PackBlocks` entrypoint with Workers Caching on (256 KiB blocks;
  the block size is in the URL, so it is part of the cache key) plus a 44 MiB in-isolate LRU. `/work` and `/out` are R2 objects:
  writes of 8 MiB or more go to equal-size R2 multipart parts, smaller files get a single put. The idx goes through a
  memory file (64 MiB budget, EFBIG at the limit). The Cache API is not used.
- `strip-zero.mjs` removes the zero-filled 44 MiB `.bss` data segment, so the module shrinks from 46.4 MB to 134 KB.
- To avoid deleting the previous Worker's DO data, `VM` is kept as a stub Durable Object class that answers 410.

## Gaps and anomalies (not hidden)

- **Fan-out was 4-7 isolates, not 32-64.** Cloudflare put the 64 concurrent requests from one client (colo EWR) on 4-7
  isolates. The per-isolate mutex then queued them, with queue p50/max of 37.7/104.8 s on neon. Forcing one isolate per
  bucket would need, for example, Worker Loader isolates. That was **not built**.
- **Plan thrashes on large packs.** On neon the plan made 95,653 PackBlocks fetches and pulled 25.0 GB of blocks for an 85 MB
  pack. The cause is random header reads in oid order against a 44 MiB cache. Before the fix, zstd's plan hit
  "Too many API requests by single Worker invocation" at 9,994 fetches. That was fixed with `limits.subrequests: 200000`,
  256 KiB blocks and a 44 MiB cache. neon used 107,552 fetches in total, about half of that 200,000 limit, so a repo about 2x
  neon's size would hit it. The next step is to read pack headers in offset order, or to resolve types once in a sequential pass.
- **One unexplained failure.** neon's first plan (n1, deploy3) failed with `fatal: bad type`. The hypothesis, **not
  verified**: deploy4 went live mid-run, and `ctx.exports.PackBlocks` answered a 512 KiB-block caller with 256 KiB blocks.
  Since deploy5, PackBlocks rejects any block-size mismatch with a 400, so the run fails closed. The rerun passed.
- Times inside the replies (`ms`, C-side `%.2fs`) use the Worker clock, which does not advance during compute. Only the
  laptop wall times in the table are used.
- Prod time is laptop-to-EWR wall time. The container numbers are local with one CPU. The comparison is the same input and
  the same flags, not the same hardware.
- Not done: `npm run check` (the standalone worker does not use the repo's TS build; `node --check` only); README update;
  teardown.

## Resources left

- Worker `unkernel-repack` = version 98fc51f1 (repack64). The unkernel VM version before this was e7117e58. Roll back with
  `npx wrangler rollback e7117e58 --name unkernel-repack`.
- R2 `unkernel-repack-golden/repack64/{c1,c2,c3,u1,z1,n1}/…`: sources, work files and outputs, about 0.5 GB.
- Local: `repos/`, `prod/` (downloaded packs), and the worktree `~/.pi/agent/worktrees.noindex/unkernel-repack64-prod`.
