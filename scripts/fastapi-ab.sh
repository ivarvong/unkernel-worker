#!/bin/bash
# A/B of the Worker -> guest bridge (docs/fastapi/README.md "One request, hop by hop"): the same tree and VM,
# keep-alive (POOL=1) vs a kwtty CONNECT per request (POOL=0, x-uk-pool: 0), interleaved, R repeats of
# GET /health c=1, POST /items c=1 and c=8. URL/RUN_TOKEN from env. Prints JSON lines with arm and repeat.
# usage: scripts/fastapi-ab.sh <vm> <out.jsonl> [R=3] [n=300]
set -euo pipefail
vm=$1; out=$2; R=${3:-3}; n=${4:-300}
cd "$(dirname "$0")/.."
: > "$out"
for r in $(seq 1 "$R"); do
  for arm in 1 0; do
    for cs in "health 1" "post 1" "post 8"; do
      set -- $cs
      line=$(POOL=$arm AUTH=1 node scripts/fastapi-bench.mjs "$URL/vm/$vm/http" "$1" "$2" "$n")
      echo "{\"rep\":$r,\"pool\":$arm,\"bench\":$line}" | tee -a "$out"
    done
  done
done
