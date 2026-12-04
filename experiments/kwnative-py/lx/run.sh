#!/bin/sh
# Linux arm64 Alpine container: per-command single-run wall (date +%s.%N), warm-up then n=3; plus 20 runs in a row
set -e
cat /lx/cf-ca.pem >> /etc/ssl/certs/ca-certificates.crt
apk add -q --no-cache python3 coreutils >/dev/null 2>&1
PY=python3 D=/lx/py; . /lx/cmds.sh
python3 -VV; uname -m; nproc; cat /etc/alpine-release
for c in pass smoke imports cpu; do
  eval "C=\$C_$c"; sh -c "$C" >/dev/null
  for n in 1 2 3; do s=$(date +%s.%N); o=$(sh -c "$C" | tr '\n' ' '); e=$(date +%s.%N); echo "LX $c n=$n s=$(echo "$e $s" | awk '{printf "%.4f", $1-$2}') out=$o"; done
done
for n in 1 2 3; do s=$(date +%s.%N); for i in $(seq 20); do sh -c "$C_smoke" >/dev/null; done; e=$(date +%s.%N); echo "LX smoke20 n=$n s=$(echo "$e $s" | awk '{printf "%.4f", $1-$2}')"; done
python3 /lx/py/smoke.py
python3 /lx/py/cpu.py
/usr/bin/time -v python3 /lx/py/cpu.py 2>&1 | grep -E "Maximum resident"
