#!/bin/sh
# Linux arm64 container: undici from the same bundle, per-command single-run wall (date +%s.%N), warm-up then n=3; /usr/bin/time maxrss
set -e
cat /lx/cf-ca.pem >> /etc/ssl/certs/ca-certificates.crt
apk add -q --no-cache git coreutils >/dev/null 2>&1
git --version; uname -m; nproc; cat /etc/alpine-release
cd /root && git -c pack.threads=1 clone -q /repos/undici.bundle undici && cd undici && git rev-parse HEAD && git count-objects -v | grep in-pack
. /lx/cmds.sh
for c in ${CMDS:-status log diff fsck repack}; do
  eval "C=\$C_$c"; sh -c "$C" >/dev/null
  for n in 1 2 3; do s=$(date +%s.%N); o=$(/usr/bin/time -f "%e %U %S" -o /root/t sh -c "$C" | tr '\n' ' '); e=$(date +%s.%N); echo "LX $c n=$n s=$(echo "$e $s" | awk '{printf "%.4f", $1-$2}') time=[$(cat /root/t)] out=$o"; done
  /usr/bin/time -v sh -c "$C" 2>&1 >/dev/null | grep "Maximum resident" | sed "s/^/LX $c /"
done
