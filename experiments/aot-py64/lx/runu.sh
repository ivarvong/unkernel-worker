#!/bin/sh
# alpine:3.24 arm64, --cpus 1: same undici setup + same commands as prod; n=3 after a warm-up; RSS via time -v
set -e
cat /lx/cf-ca.pem >> /etc/ssl/certs/ca-certificates.crt
apk add -q --no-cache git coreutils time >/dev/null 2>&1
git --version; uname -m; nproc
cd /root && git -c init.defaultBranch=main init -q undici && cd undici
P=.git/objects/pack/pack-eaaa3e3b57abe3ab48f150f45ea46dadb126d382
cp /up/u.pack $P.pack; cp /up/u.idx $P.idx; cp /up/packed-refs .git/packed-refs
. /lx/cmds.sh
git $CF reset -q --hard main; git rev-parse HEAD; git count-objects -v | grep in-pack
for c in status log diff fsck; do
  eval "C=\$C_$c"; sh -c "$C" >/dev/null
  for n in 1 2 3; do s=$(date +%s.%N); o=$(sh -c "$C"); e=$(date +%s.%N); echo "LX $c n=$n s=$(echo "$e $s" | awk '{printf "%.4f", $1-$2}') out=$o"; done
done
for c in status log diff; do eval "C=\$C_$c"; /usr/bin/time -v sh -c "$C" 2>&1 >/dev/null | grep "Maximum resident" | sed "s/^/RSS $c /"; done
/usr/bin/time -v git $CF fsck --full 2>&1 | grep "Maximum resident" | sed 's/^/RSS fsck /'
for n in 1 2 3; do s=$(date +%s.%N); /usr/bin/time -v -o /root/rp$n.t git $CF repack -a -d -f -q; e=$(date +%s.%N); echo "LX repack n=$n s=$(echo "$e $s" | awk '{printf "%.4f", $1-$2}') out=$(git count-objects -v | grep in-pack) pack=$(ls .git/objects/pack/*.pack | xargs -n1 basename) $(grep 'Maximum resident' /root/rp$n.t)"; done
