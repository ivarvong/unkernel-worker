#!/bin/bash
# bench.sh: prod per-run warm time = (wall(R2 reps) - wall(R1 reps)) / (R2-R1), n=3, each command in its own request pair
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp; PY=/data/py/bin/python3 D=/data/py/w; . lx/cmds.sh
I="sudo sh /data/wasm/install.sh >/dev/null"; PREP="$PY -c pass; echo prep"
./pr.py run kwn64 warm "$I" "$PREP" "$C_cpu"
for n in 1 2 3; do for c in pass smoke imports cpu; do
  eval "C=\$C_$c"; R1=1; R2=11; [ $c = cpu ] && R2=4
  for R in $R1 $R2; do
    args=("$I" "$PREP"); for i in $(seq $R); do args+=("$C"); done
    ./pr.py run kwn64 "B-$c-R$R-$n" "${args[@]}"
  done
done; done
# 20 consecutive python3 processes in one boot (smoke), three boots
for n in 1 2 3; do args=("$I"); for i in $(seq 20); do args+=("$C_smoke"); done; ./pr.py run kwn64 "bis-py20-$n" "${args[@]}"; done
./pr.py run kwn64 B-final "$PY /data/py/w/smoke.py"
