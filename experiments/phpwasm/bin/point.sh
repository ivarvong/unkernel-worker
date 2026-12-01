#!/bin/sh
# point.sh <base> <label>: prime with 100 requests of seed 2 (unique comments, JIT tier-up, OPcache fill),
# then the standard measured point: seed 1, 20 warm-up, 100 measured (the guest's request set).
B=$1; L=$2; D=$(dirname $0)/..
node $D/bin/bench.mjs $B $D/site/bench --seed 2 --warm 100 --n 1 --label prime > /dev/null
node $D/bin/bench.mjs $B $D/site/bench --seed 1 --warm 20 --n 100 --label $L | tee $D/runs/final-$L.json
