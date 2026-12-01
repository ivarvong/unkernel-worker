#!/bin/bash
# wpab.sh <prefix> <rounds> <mem> <name=wasm:SYNC>...: interleaved WordPress A/B (order rotated per round).
S=$S
K=$S/kperf; P=$1 N=$2 M=$3; shift 3; V=("$@")
for r in $(seq 1 $N); do
  for k in $(seq 0 $((${#V[@]}-1))); do
    i=$(( (k + r) % ${#V[@]} )); name=${V[$i]%%=*}; rest=${V[$i]#*=}; w=${rest%%:*}; sy=${rest##*:}
    $K/tools-kperf/sync.sh $w > /dev/null
    SYNC=$sy $K/tools-kperf/wprun.sh $P-$name-$r 0 ${KP:-0} --mem $M | head -1
  done
done
for v in "${V[@]}"; do name=${v%%=*}; for r in $(seq 1 $N); do node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1]));const m=j.measured||{};console.log(process.argv[2], m.rps, m.latencyMs&&m.latencyMs.mean, "php", j.perRequestMs&&j.perRequestMs.php, "iowait", j.perRequestMs&&j.perRequestMs.iowait, "insns", j.host&&j.host.insns)' $K/runs/$P-$name-$r.json $name-$r; done; done
