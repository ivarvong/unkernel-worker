#!/bin/bash
# per-run warm time = (wall(R21) - wall(R1)) / 20, n=3, each command in its own request pair; undici
cd "$(dirname "$0")"; . ./cmds.sh; export TMPDIR=$PWD/tmp
P='export PATH=/data/wasm/lbin:$PATH; cd /data/r/undici;'
for n in 1 2 3; do for c in status log diff; do
  eval "C=\$C_$c"
  for R in 1 21; do
    args=("sudo sh /data/wasm/install.sh >/dev/null" "$P git status -s >/dev/null; echo prep")
    for i in $(seq $R); do args+=("$P $C"); done
    ./pr.py run kwn64 "U-$c-R$R-$n" "${args[@]}"
  done
done; done
./pr.py run kwn64 U-final "echo done"
