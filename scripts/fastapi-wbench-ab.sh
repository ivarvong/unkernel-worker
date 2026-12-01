#!/bin/bash
# SPDX-License-Identifier: MIT
# Prod/local A/B on the Worker's clock (POST /vm/<vm>/web/bench, docs/fastapi/README.md "Speed"), arms interleaved
# per repeat. ARMS: name=json-headers pairs separated by spaces. URL and RUN_TOKEN from env, never printed.
# usage: ARMS='off={"x-uk-defer":"0"} on={"x-uk-defer":"1"}' scripts/fastapi-wbench-ab.sh <vm> <out.jsonl> [R=3] [n=100] [cases]
set -euo pipefail
vm=$1; out=$2; R=${3:-3}; n=${4:-100}; cases=${5:-"health:1 get:1 post:1 health:8 get:8 post:8"}
: > "$out"
for r in $(seq 1 "$R"); do for cs in $cases; do for a in $ARMS; do
  name=${a%%=*}; hdr=${a#*=}
  line=$(curl -s -m 120 -X POST -H "authorization: Bearer $RUN_TOKEN" -H 'content-type: application/json' \
    -d "{\"kind\":\"${cs%:*}\",\"c\":${cs#*:},\"n\":$n,\"headers\":$hdr}" "$URL/vm/$vm/web/bench")
  echo "{\"rep\":$r,\"arm\":\"$name\",\"bench\":$line}" | tee -a "$out"
done; done; done
