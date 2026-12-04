#!/bin/bash
# bench.sh: zstd -3 / zstd -d / qjs bench.js on kwn64 (MEM=48 MiB guest). Per run = (wall(R=6) - wall(R=1)) / 5, n=3.
# Timed commands do no hashing; each request ends with one sha256sum (same in R1 and R6, cancels in the difference).
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp MEM=48
I="sudo sh /data/wasm/install.sh >/dev/null; echo ok"
cmd() { case $1 in C) echo 'cd /data/b && /data/wasm/lbin/zstd -3 -q -f -o s.zst src.tar';; D) echo 'cd /data/b && /data/wasm/lbin/zstd -d -q -f -o o.tar s.zst';; Q) echo 'cd /data/b && /data/wasm/lbin/qjs bench.js shell.c 3 > q.out';; esac; }  # bash 3.2: no declare -A
sha() { case $1 in C) echo 'cd /data/b && sha256sum s.zst | cut -c1-16';; D) echo 'cd /data/b && sha256sum o.tar | cut -c1-16';; Q) echo 'cd /data/b && sha256sum q.out | cut -c1-16';; esac; }
PREP='cd /data/b && /data/wasm/lbin/zstd -3 -q -f -o s.zst src.tar; echo prep'
for n in 1 2 3; do for k in ${KEYS:-C D Q}; do for R in 1 6; do
  args=("$I" "$PREP"); for i in $(seq $R); do args+=("$(cmd $k)"); done; args+=("$(sha $k)")
  python3 pr.py run kwn64 "$k-R$R-$n" "${args[@]}"
done; done; done
