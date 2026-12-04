#!/bin/sh
# Container side (w10lx = alpine:3.21.10 + coreutils, --cpus 1): warm-up + 3 timed runs each of zstd -3, zstd -d, qjs bench.js 3; prints s + output sha + maxrss
cd /o/lx; cp src.tar /run/src.tar 2>/dev/null; cd /run 2>/dev/null || cd /o/lx
t() { s=$(date +%s%N); "$@" >/run/out.txt 2>&1; rc=$?; e=$(date +%s%N); echo "$(( (e-s)/1000 )) us rc=$rc"; }
for i in 0 1 2 3; do
  echo "C$i $(t /o/lx/zstd.native -3 -q -f -o s.zst src.tar) $(sha256sum s.zst | cut -c1-16) $(ls -l s.zst | awk '{print $5}')"
  echo "D$i $(t /o/lx/zstd.native -d -q -f -o o.tar s.zst) $(sha256sum o.tar | cut -c1-16)"
  echo "Q$i $(t /o/lx/qjs.native /o/bench.js /o/lx/shell.c 3) $(cut -c1-40 /run/out.txt) $(sha256sum /run/out.txt | cut -c1-16)"
done
busybox time -v /o/lx/zstd.native -3 -q -f -o s.zst src.tar 2>&1 | grep Maximum
busybox time -v /o/lx/zstd.native -d -q -f -o o.tar s.zst 2>&1 | grep Maximum
