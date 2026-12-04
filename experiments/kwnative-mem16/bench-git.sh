#!/bin/bash
# bench-git.sh: undici on kwn64 at MEM MiB guest; per-run = (wall(R2) - wall(R1)) / (R2-R1), n=3, each in its own request
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp; . lx/cmds.sh
P='export PATH=/data/wasm/lbin:$PATH; cd /data/r/undici;'
for c in ${CMDS:-status log diff fsck repack}; do
  eval "C=\$C_$c"; R1=1; R2=11; [ $c = fsck ] && R2=4; [ $c = repack ] && R2=3
  for n in 1 2 3; do for R in $R1 $R2; do
    args=("sudo sh /data/wasm/install.sh >/dev/null" "$P git status -s >/dev/null; echo prep")
    for i in $(seq $R); do args+=("$P $C"); done
    ./pr.py run kwn64 "U$MEM-$c-R$R-$n" "${args[@]}"
  done; done
done
