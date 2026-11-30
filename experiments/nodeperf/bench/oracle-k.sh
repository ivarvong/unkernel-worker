#!/bin/bash
# runs the knode oracle commands in batches of 10 (one /run/ each), results in runs/oracle-kb<b>.json
N=$(cd "$(dirname "$0")" && pwd); cd $N
for b in 0 1 2 3 4; do
  node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1])); const b=+process.argv[2]; console.log(JSON.stringify({cmds: [c[0], ...c.slice(1+b*10, 11+b*10)], timeoutSec: 3000, outMax: 800}))' oracle/kcmds.json $b | NP_PORT=8897 NP_W=m1/w node run.mjs np-m1 runs/oracle-${TAG:-kd}$b.json > runs/oracle-${TAG:-kd}$b.txt 2>&1
done
echo done
