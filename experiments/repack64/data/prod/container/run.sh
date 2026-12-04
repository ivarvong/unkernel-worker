#!/bin/sh
# runs inside alpine:3.24 arm64: stock git repack -a -d -f (threads=1, window 10, depth 50) per repo; GNU time -v
set -u
sed -i "s/https/http/" /etc/apk/repositories; apk add -q git time >/dev/null 2>&1 || { echo "apk failed"; exit 1; }
git --version; uname -m; nproc
for r in tj_commander.js nodejs_undici facebook_zstd neondatabase_neon; do
  rm -rf /w/$r.git; cp -R /repos/$r.git /w/$r.git
  ( cd /w/$r.git && /usr/bin/time -v git -c pack.threads=1 repack -a -d -f --window=10 --depth=50 -q ) > /out/$r.stock.time 2>&1
  echo "rc=$?" >> /out/$r.stock.time
  ls -l /w/$r.git/objects/pack/*.pack >> /out/$r.stock.time
  echo "$r $(grep -E 'Elapsed|Maximum resident' /out/$r.stock.time | tr -s ' ' | tr '\n' ' ') $(ls -l /w/$r.git/objects/pack/*.pack | awk '{print $5}')"
  rm -rf /w/$r.git
done
