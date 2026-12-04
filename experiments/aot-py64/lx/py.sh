#!/bin/sh
# run the SAME Alpine 3.21.9 rootfs's python3 (unmodified, dynamically linked) natively, arm64, --cpus 1
cd /; uname -m
for n in 1 2 3; do s=$(date +%s%N); /usr/bin/python3 -c 'print(1)' >/dev/null; e=$(date +%s%N); echo "LXP p1 n=$n ms=$(( (e-s)/1000000 ))"; done
for n in 1 2 3; do s=$(date +%s%N); o=$(/usr/bin/python3 /bench/cpu_nohash.py); e=$(date +%s%N); echo "LXP cpu n=$n ms=$(( (e-s)/1000000 )) $o"; done
