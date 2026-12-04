#!/bin/sh
# in alpine arm64 container: per-command single-run wall, n=3 (after a warm-up run), same commands as prod
set -e
cat /lx/cf-ca.pem >> /etc/ssl/certs/ca-certificates.crt
apk add -q --no-cache git coreutils >/dev/null 2>&1
cat /etc/ssl/certs/ca-certificates.crt /lx/cf-ca.pem > /lx/all-ca.crt; git --version; uname -m; nproc
cd /r; [ -d commander ] || git -c http.sslCAInfo=/lx/all-ca.crt clone -q https://github.com/tj/commander.js commander
cp -a /r/commander /root/c; cd /root/c; git rev-parse HEAD; df -h /root | tail -1
. /lx/cmds.sh
git status -s >/dev/null
for c in status log diff fsck repack; do
  eval "C=\$C_$c"; sh -c "$C" >/dev/null
  for n in 1 2 3; do s=$(date +%s.%N); o=$(sh -c "$C"); e=$(date +%s.%N); echo "LX $c n=$n s=$(echo "$e $s" | awk '{printf "%.4f", $1-$2}') out=$o"; done
done
/usr/bin/time -v git $CF fsck --full 2>&1 | grep -E "Maximum resident"
/usr/bin/time -v git $CF repack -a -d -f -q 2>&1 | grep -E "Maximum resident"
