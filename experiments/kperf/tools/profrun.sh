#!/bin/bash
# profrun.sh <label> <cmdfile|wp>: one run with kprof (period 100k) and a V8 CPU profile of workerd at the same time.
S=$S
K=$S/kperf; L=$1 C=$2
rm -f $K/runs/$L.done
node $K/tools-kperf/v8prof.mjs $K/runs/$L.done $K/runs/$L.cpuprofile 500 > $K/runs/$L.v8.txt 2>&1 &
PROF=$!
if [ "$C" = wp ]; then $K/tools-kperf/wprun.sh $L 100000 0; else $K/tools-kperf/run.sh kp2-node $L 112 100000 0 $C | cut -c1-140; fi
touch $K/runs/$L.done; wait $PROF
node $K/tools-kperf/v8cat.mjs $K/runs/$L.cpuprofile | head -12
