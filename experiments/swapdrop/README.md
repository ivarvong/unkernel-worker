# Guest swap drop (swap agent, 2026-11-28): local proof only, NOT deployed

## Files
- `unkernel.wasm` (sha256 1bf835768f0764f03ae33a23c58b42b344abd77a8763b802fb26f8e98947cca8, 10,011,341 bytes):
  the 0057 kernel (vmlinux32.wasm 8,431,001 bytes) bundled with the RELEASE v0.2.0-261127-3b71fa5 base initramfs,
  cmdline and data disk template (extracted from cf-worker/src/unkernel.wasm, so the disk identity `kwdata:<size>` is
  unchanged: existing /data disks need no migration). Built in Docker (ubuntu 24.04 arm64, clang 22.1.8, zig 0.16.0)
  from HEAD c7ad163's kernel/patches/linux + 0057. Control: the same build without 0057 bundles to 9,867,698 bytes,
  the release's exact size, differing in 164 bytes (build id, LLD hash), so HEAD's series = the release's.
  How the worker loads it: `import kernelModule from "./unkernel.wasm"` (cf-worker/src/index.ts) — replace
  cf-worker/src/unkernel.wasm with this file. Also update the sha256 in cf-worker/fetch-kernel.sh (or note it).
  The distro image stays the release alpine.erofs (RELEASE in index.ts), unchanged.
- `0057-wasm-enable-swap-zswap-and-zram-in-kw_defconfig.patch`: goes into kernel/patches/linux/. kw_defconfig:
  SWAP, ZSWAP (+COMPRESSOR_DEFAULT_LZ4), CRYPTO_LZ4, ZRAM (+BACKEND_LZ4, DEF_COMP_LZ4). Config only; no new host
  imports (56 = 56); +143,643 bytes raw / +52,281 gzip -9 lowered. (Author line says kernel-wasm@localhost: fix if wanted.)
- `index-dataDisk.diff`: against the shared tree's index.ts as of ~21:10 ET (the `#dataDisk` wrapper and DIRTY_MAX
  only). `index.ts` is that file with the diff applied. The change: gate BEFORE the write on `disk.mem.size`
  (dirty + blocks held by the save in flight), DIRTY_MAX 4096 -> 1024.
  Why: the current wrapper flushes after accepting the write; swap-out then piled 10,634 blocks (41.5 MiB) in JS
  (64 MiB guest, 100 MiB hog). Gate-before-write: 4,209 blocks (16 MiB) at 4096, 1,144 (4.5 MiB) at 1024, readahead
  adds <= 1024 (4 MiB, CowDisk.AHEAD_MAX). Cost: hog 4.73 s -> 5.64 s at 1024 vs 4096.
  NOTE `discard` writes zeros through #zero (not write()): `rm -rf` of 77 MB put 19,718 ZERO entries in mem
  (shared ZERO buffer, ~no bytes) — harmless, but they count toward the gate.
- `guest-swap.sh`: per-boot guest setup (run as root before the workload, e.g. first /run/ or job cmd).

## Guest setup (exact)
```
test -f /data/swapfile || { fallocate -l 256M /data/swapfile && chmod 600 /data/swapfile && mkswap /data/swapfile >/dev/null; }
swapon /data/swapfile
echo 1 > /sys/module/zswap/parameters/enabled          # optional, recommended (lz4 is the built-in default)
echo 20 > /sys/module/zswap/parameters/max_pool_percent
```
Swap state lives in the kernel, so a job's restored kernel keeps it; only fresh boots need swapon.
Do NOT use zram alone: npm OOMs at 64 and 80 MiB (lz4 ~1.8x on node memory: 96 MiB swapped held 53 MiB of RAM).
zram's disksize write can also fail with ENOMEM later in a boot (vmalloc-flat wants contiguous memory).

## Local results (cf dev, workerd, 2026-11-28)
| test | guest RAM | swap | result | wall |
|---|---|---|---|---|
| hog 80 MiB, release kernel | 64 | none | mmap ENOMEM | - |
| hog 100 MiB r x2 verify | 64 | /data file | OK, 0 bad words | 4.7-5.6 s (in RAM @160: 4.56 s) |
| hog 100 MiB r, 8 repeats (disk / zswap) | 64 | file | 8/8 OK | |
| npm install typescript esbuild (by name), release kernel | 96 / 112 | none | OOM (anon-rss 56 / 84 MB) | 28 / 17 s |
| same | 64 | file | PASS, peak swap 110 MiB | 101 s |
| same | 80 | file | PASS, peak swap 75 MiB | 59 s |
| same | 64 | zswap+file | PASS, disk swap-outs 50,584 vs 122,670 | 95 s |
| same | 80 / 64 | zram only | OOM | |
| same (control) | 256 | none | PASS | 51 s |
| mpl 8befb5c `node test/hidpi.test.ts` | 112 | none | OOM (anon-rss 88.5 MB) | 67 s |
| same | 64 | zswap+file | PASS ("hidpi: ... ok"), peak swap 78 MiB, disk swap-outs 7,018 (zswap 73,710) | 47 s |
| same | 80 | zswap+file | PASS, peak swap 85 MiB | 42 s |
| job, hog 100 MiB x30 passes, budget 20 s | 64 | file | done rc 0, 3 hops, 2 checkpoints with ~50 MiB swapped, all 30 passes OK; snapshots 58 MB (101 MB at 112 MiB guest); restore 75-84 ms | 61 s |
| job, 2 hogs, hop 1 killed mid-swap (crashAtMs) | 64 | file | hop 1 died, rolled back 7,405 blocks, replay from checkpoint, both hogs OK, rc 0 | 136 s |

## Risks / open
- One OOM kill in ~20 hog runs (zswap+file, 64 MiB): kthreadd order-2 (16 KiB stack) allocation while 29 MiB was in
  writeback behind the host's dirty gate. 8/8 repeats passed after. Possible mitigations, untested: more guest RAM
  (80 MiB), larger DIRTY_MAX, vm.min_free_kbytes.
- Prod storage latency is untested: local SQLite is fast (swap cost locally 1.0-2x). yieldGate (wasi.ts) is in this
  build's js/core; the CI agent's cpuw2 reset predates it.
- Storage: the swapfile's used slots become SQLite rows (up to 256 MiB per VM); no discard of freed slots is set up.
- A deploy with a new kernel makes running jobs' snapshots unrestorable (linux_banner/build id check): drain jobs first.
