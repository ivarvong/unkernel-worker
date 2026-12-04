#!/bin/bash
# bench-sq.sh: sqlite3.kwlibc.wasm on kwn64 (MEM MiB guest); per-run = (wall(R=6) - wall(R=1)) / 5, n=3; then 20 runs in one request
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp
C=${SQC:-'cd /data/b && rm -f t.db t.db-journal && /data/wasm/lbin/sqlite3 t.db < work.sql | sha256sum | cut -c1-16'}
for n in 1 2 3; do for R in 1 6; do
  args=("sudo sh /data/wasm/install.sh >/dev/null" "/data/wasm/lbin/sqlite3 :memory: 'select 1'")
  for i in $(seq $R); do args+=("$C"); done
  ./pr.py run kwn64 "S$MEM-R$R-$n" "${args[@]}"
done; done
args=("sudo sh /data/wasm/install.sh >/dev/null"); for i in $(seq 20); do args+=("$C"); done
./pr.py run kwn64 "S$MEM-x20" "${args[@]}"
