#!/bin/bash
# m1run.sh <label> <cmd>... : /run/ on the M1 worker (np-m1), prints results and knode stats
N=$(cd "$(dirname "$0")" && pwd); L=$1; shift
node -e 'console.log(JSON.stringify({ cmds: process.argv.slice(1), timeoutSec: 1800, outMax: 1500 }))' "$@" | NP_PORT=8897 NP_W=m1/w node $N/run.mjs np-m1 $N/runs/$L.json
node -e 'const j=require(process.argv[1]); for (const k of j.knode??[]) console.log("knode", JSON.stringify({...k, argv: k.argv.slice(1,3).join(" ").slice(0,60)})); for (const l of (j.logs??[]).filter(l=>/knode\] error/.test(l))) console.log(l)' $N/runs/$L.json
