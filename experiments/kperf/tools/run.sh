#!/bin/bash
# run.sh <vm> <label> <mem> <period|0> <kperf 0|1> <cmdfile>: POST /run/<vm> with the commands of cmdfile (one per
# line), save runs/<label>.reply.json, print a per-command summary; fetch kprof outputs when period > 0.
S=$S
K=$S/kperf; VM=$1 L=$2 MEM=$3 P=$4 KP=$5 CF=$6
BASE=http://127.0.0.1:8971; OUT=$K/runs; mkdir -p $OUT
tok=$(grep '^RUN_TOKEN=' $K/cf-worker/dev-local/.dev.vars | cut -d= -f2)
body=$(node -e '
const fs=require("fs"); const [mem,p,key,kp,cf]=process.argv.slice(1);
const cmds=fs.readFileSync(cf,"utf8").split("\n").filter(l=>l.trim()&&!l.startsWith("#"));
const b={memoryMiB:Number(mem),timeoutSec:3600,outMax:4000,cmds}; if(Number(p)) b.telemetry={period:Number(p),key}; if(kp==="1") b.kperf=true; if(process.env.SYNC==="0") b.syncReads=false; if(process.env.ALT==="1") b.alt=true;
process.stdout.write(JSON.stringify(b))' "$MEM" "$P" "$L" "$KP" "$CF")
t0=$(date +%s)
curl -sS --noproxy '*' -m 4000 -X POST "$BASE/run/$VM" -H "authorization: Bearer $tok" -H 'content-type: application/json' --data "$body" > $OUT/$L.reply.json
node -e '
const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
if(r.error) console.log("ERROR", r.error);
for (const e of r.results||[]) console.log(JSON.stringify({cmd:e.cmd.slice(0,60), st:e.state, code:e.code, ms:e.ms, insns:e.insns, mips:e.mips, out:String(e.out||"").slice(-160)}));' $OUT/$L.reply.json
if [ "$P" != 0 ]; then for f in $L.svg $L.folded $L.kwtel.gz $L.syms.json; do curl -sS --noproxy '*' -f "$BASE/kprof/$f" -H "authorization: Bearer $tok" -o $OUT/$f 2>/dev/null || rm -f $OUT/$f; done; fi
echo "$L wall=$(( $(date +%s) - t0 ))s"
