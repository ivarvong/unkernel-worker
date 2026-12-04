#!/bin/bash
# diag.sh: where zstd -d's prod time goes (n=1, R1 vs R11): to /dev/null, and to disk with --no-sparse
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp MEM=48
I="sudo sh /data/wasm/install.sh >/dev/null; echo ok"
for v in "N|cd /data/b && /data/wasm/lbin/zstd -d -q -c s.zst > /dev/null" "S|cd /data/b && /data/wasm/lbin/zstd -d -q -f --no-sparse -o o.tar s.zst"; do
  k=${v%%|*}; c=${v#*|}
  for R in 1 11; do args=("$I"); for i in $(seq $R); do args+=("$c"); done; args+=("cd /data/b && ls -l o.tar | cut -c1-60"); python3 pr.py run kwn64 "diag$k-R$R" "${args[@]}"; done
done
