#!/bin/bash
# benchA.sh: per-run warm time = (wall(R2 reps) - wall(R1 reps)) / (R2-R1), n=3, each command in its own request pair
cd "$(dirname "$0")"; . ./cmds.sh
P='export PATH=/data/wasm/lbin:$PATH; cd /data/r/commander;'
R1=1 R2=5
for n in 1 2 3; do for c in status log diff fsck repack; do
  eval "C=\$C_$c"
  for R in $R1 $R2; do
    args=("sudo sh /data/wasm/install.sh >/dev/null" "$P git status -s >/dev/null; echo prep")
    for i in $(seq $R); do args+=("$P $C"); done
    ./pr.py run kwn64 "A-$c-R$R-$n" "${args[@]}"
  done
done; done
./pr.py run kwn64 A-final "echo done"
