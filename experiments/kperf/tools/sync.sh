#!/bin/bash
# sync.sh [wasm]: copy the edited host sources (js/, cf-worker/src) into the serving tree kperf-run, and the given
# kernel bundle as its cf-worker/src/unkernel.wasm (cf dev reloads); waits for the reload.
S=$S
K=$S/kperf R=$S/kperf-run
rsync -a --exclude unkernel.wasm $K/js/ $R/js/; rsync -a --exclude 'unkernel*.wasm' $K/cf-worker/src/ $R/cf-worker/src/
[ -n "$1" ] && cp "$1" $R/cf-worker/.unkernel.wasm.tmp && mv $R/cf-worker/.unkernel.wasm.tmp $R/cf-worker/src/unkernel.wasm
n=$(grep -c "Local server updated" $R/dev.log)
for i in $(seq 1 120); do perl -e 'select(undef,undef,undef,0.5)'; m=$(grep -c "Local server updated" $R/dev.log); [ "$m" -gt "$n" ] && break; done
echo "serving $(shasum -a256 $R/cf-worker/src/unkernel.wasm | cut -c1-12) (reloads $n -> $m)"
