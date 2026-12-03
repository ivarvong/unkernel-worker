#!/bin/bash
# run.sh <vm> <memMiB> <json-extra-or-{}> cmd... : POST /run/<vm> against the local dev server
W=${W:?set W to the dev dir}; vm=$1; mem=$2; extra=$3; shift 3
body=$(node -e 'const [m,x,...c]=process.argv.slice(1); console.log(JSON.stringify({ memoryMiB: Number(m), cmds: c, timeoutSec: 900, ...JSON.parse(x) }))' "$mem" "$extra" "$@")
curl -sS --noproxy '*' -m 1000 -X POST "http://127.0.0.1:$(cat $W/port)/run/$vm" -H "authorization: Bearer $(cat $W/run_token)" -H "content-type: application/json" --data "$body"
