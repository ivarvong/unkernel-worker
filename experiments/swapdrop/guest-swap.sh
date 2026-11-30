# Guest swap setup: run once per boot as root, before the workload (e.g. as the first /run/ cmd or job cmd:
#   sudo sh -c '<this file's body>').  Tested 2026-11-28 locally on the 0057 kernel at 64/80 MiB guest RAM.
# 1. Swapfile on the journaled /data disk (so it is checkpointed with the disk by snapshotSeal + the undo journal).
#    fallocate: no data rows are written to SQLite until a slot is actually used. Created once, kept on the disk.
test -f /data/swapfile || { fallocate -l 256M /data/swapfile && chmod 600 /data/swapfile && mkswap /data/swapfile >/dev/null; }
swapon /data/swapfile
# 2. zswap in front (optional, recommended): compressed cache in guest RAM, lz4, at most 20% of RAM;
#    cut disk swap-outs for npm from 122,670 to 50,584 pages. The pool is guest RAM, so it is in the memory snapshot.
echo 1 > /sys/module/zswap/parameters/enabled
echo 20 > /sys/module/zswap/parameters/max_pool_percent
# Check: cat /proc/swaps; grep -E '^(pswpin|pswpout|zswpout|zswpwb) ' /proc/vmstat
