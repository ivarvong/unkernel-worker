#!/bin/bash
# bench3.sh: tighter zstd timing, per run = (wall(R=11) - wall(R=1)) / 10, n=3; then the 20-run proofs (zstd C+D, qjs), one request each. MEM=48.
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp MEM=48
I="sudo sh /data/wasm/install.sh >/dev/null; echo ok"
PREP='cd /data/b && /data/wasm/lbin/zstd -3 -q -f -o s.zst src.tar; echo prep'
cmd() { case $1 in C) echo 'cd /data/b && /data/wasm/lbin/zstd -3 -q -f -o s.zst src.tar';; D) echo 'cd /data/b && /data/wasm/lbin/zstd -d -q -f -o o.tar s.zst';; esac; }
sha() { case $1 in C) echo 'cd /data/b && sha256sum s.zst | cut -c1-16';; D) echo 'cd /data/b && sha256sum o.tar | cut -c1-16';; esac; }
for n in 1 2 3; do for k in C D; do for R in 1 11; do
  args=("$I" "$PREP"); for i in $(seq $R); do args+=("$(cmd $k)"); done; args+=("$(sha $k)")
  python3 pr.py run kwn64 "${k}11-R$R-$n" "${args[@]}"
done; done; done
args=("$I"); for i in $(seq 20); do args+=('cd /data/b && /data/wasm/lbin/zstd -3 -q -f -o s.zst src.tar && /data/wasm/lbin/zstd -d -q -f -o o.tar s.zst && sha256sum s.zst o.tar | cut -c1-16 | tr "\n" " "'); done
python3 pr.py run kwn64 "Z-x20" "${args[@]}"
args=("$I"); for i in $(seq 20); do args+=('cd /data/b && /data/wasm/lbin/qjs bench.js shell.c 3 | sha256sum | cut -c1-16'); done
python3 pr.py run kwn64 "Q-x20" "${args[@]}"
