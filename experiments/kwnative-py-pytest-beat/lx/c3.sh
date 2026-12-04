#!/bin/sh
# container n=3: exact networkx test-base command minus -n auto (xdist; 1 CPU)
for i in 1 2 3; do cd /r/empty && s=$(date +%s.%N); PYTHONPATH=/r/spnx python3 -B -m pytest -q --doctest-modules --durations=10 --pyargs networkx > /o/c3-$i.txt 2>&1; rc=$?; e=$(date +%s.%N); echo "run=$i rc=$rc wall=$(echo "$e $s" | awk '{printf "%.3f", $1-$2}') $(tail -1 /o/c3-$i.txt)"; done
