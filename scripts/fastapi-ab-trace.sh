#!/bin/bash
# SPDX-License-Identifier: MIT
# Overhead of always-on public tracing: the same requests public (no auth: traced into /vm/<vm>/traces) vs with the
# bearer (untraced), interleaved, R repeats. usage: scripts/fastapi-ab-trace.sh <vm> <out.jsonl> [R=3] [n=200] [cases]
set -euo pipefail
vm=$1; out=$2; R=${3:-3}; n=${4:-200}; cases=${5:-"health:1 get:1 post:1 post:8"}
cd "$(dirname "$0")/.."
: > "$out"
for r in $(seq 1 "$R"); do
  for cs in $cases; do
    for arm in untraced traced; do
      line=$(AUTH=$([ $arm = untraced ] && echo 1 || echo 0) node scripts/fastapi-bench.mjs "$URL/vm/$vm/http" "${cs%:*}" "${cs#*:}" "$n")
      echo "{\"rep\":$r,\"arm\":\"$arm\",\"bench\":$line}" | tee -a "$out"
    done
  done
done
