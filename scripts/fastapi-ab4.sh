#!/bin/bash
# SPDX-License-Identifier: MIT
# A/B of the request-path changes (docs/fastapi/README.md "Speed"), same tree and VM, interleaved arms per repeat:
#   base  = x-bench-arm: old (asyncpg reset on release, FastAPI serialization) + x-uk-defer: 0 (disk save in-request)
#   defer = deferred disk save only; app = orjson + no-reset pool only; both = the new default.
# usage: scripts/fastapi-ab4.sh <vm> <out.jsonl> [R=3] [n=200] [cases="health:1 get:1 post:1 health:8 get:8 post:8"]
set -euo pipefail
vm=$1; out=$2; R=${3:-3}; n=${4:-200}; cases=${5:-"health:1 get:1 post:1 health:8 get:8 post:8"}
cd "$(dirname "$0")/.."
: > "$out"
declare -A H=( [base]='{"x-bench-arm":"old","x-uk-defer":"0"}' [defer]='{"x-bench-arm":"old"}' [app]='{"x-uk-defer":"0"}' [both]='{}' )
for r in $(seq 1 "$R"); do
  for cs in $cases; do
    for arm in base defer app both; do
      line=$(HDR="${H[$arm]}" AUTH=${AUTH:-1} node scripts/fastapi-bench.mjs "$URL/vm/$vm/http" "${cs%:*}" "${cs#*:}" "$n")
      echo "{\"rep\":$r,\"arm\":\"$arm\",\"bench\":$line}" | tee -a "$out"
    done
  done
done
