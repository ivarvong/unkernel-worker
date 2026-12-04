#!/bin/sh
# Linux arm64 container: sqlite3 3.48.0 (apk) on sq/work.sql, file db on the overlay fs; warm-up then n=3; GNU time
set -e
cat /lx/cf-ca.pem >> /etc/ssl/certs/ca-certificates.crt
apk add -q --no-cache sqlite coreutils >/dev/null 2>&1
sqlite3 --version; uname -m; cat /etc/alpine-release
C="rm -f /root/t.db /root/t.db-journal; sqlite3 /root/t.db < /sq/work.sql | sha256sum | cut -c1-16"
sh -c "rm -f /root/t.db; sqlite3 /root/t.db < /sq/work.sql" > /sq/lx.out
for n in 1 2 3; do s=$(date +%s.%N); o=$(/usr/bin/time -f "%e %U %S %MkB" -o /root/t sh -c "$C"); e=$(date +%s.%N); echo "LX sq n=$n s=$(echo "$e $s" | awk '{printf "%.4f", $1-$2}') time=[$(cat /root/t)] out=$o"; done
ls -l /root/t.db
