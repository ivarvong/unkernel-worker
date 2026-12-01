#!/bin/bash
# wprun.sh <label> <period|0> <kperf 0|1> [extra wp-run bench options]: import the golden into VM kp2-wp, run the
# unchanged WordPress bench (96 MiB, 1 GiB swapfile + zswap, c1, n=50, 20 warm-up), save reply + bench JSON in
# runs/, fetch kprof outputs when period > 0, wipe the VM.
S=$S
K=$S/kperf; L=$1 P=$2 KP=$3; shift 3
BASE=http://127.0.0.1:8971; OUT=$K/runs; mkdir -p $OUT
tok=$(grep '^RUN_TOKEN=' $K/cf-worker/dev-local/.dev.vars | cut -d= -f2)
vm=kp2-wp
curl -sS --noproxy '*' -m 120 -X POST "$BASE/disk/$vm/wipe" -H "authorization: Bearer $tok" > /dev/null; perl -e "select(undef,undef,undef,1)"
curl -sS --noproxy '*' -m 900 -X POST "$BASE/disk/$vm/import/wp-7.1.5-p1000-s1" -H "authorization: Bearer $tok" > $OUT/$L.import.json
body=$($K/tools-kperf/wp/host/wp-run.sh body bench --mem 96 --swap 1024M --n 50 --warm 20 --conc 1 --label $L "$@" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s);b.swap=0;const p=Number(process.argv[1]);if(p)b.telemetry={period:p,key:process.argv[2]};if(process.argv[3]==="1")b.kperf=true;if(process.env.SYNC==="0")b.syncReads=false;process.stdout.write(JSON.stringify(b))})' "$P" "$L" "$KP")
t0=$(date +%s)
curl -sS --noproxy '*' -m 4000 -X POST "$BASE/run/$vm" -H "authorization: Bearer $tok" -H 'content-type: application/json' --data "$body" | tr -d '\n' > $OUT/$L.reply.json
node -e '
const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const last=(r.results||[]).at(-1)||{};
const line=String(last.out||"").split("\n").reverse().find(l=>l.startsWith("{\"bench\""));
let g=null; try{g=JSON.parse(line)}catch{}
const o={...(g||{error:"no guest JSON", tail:String(last.out||"").slice(-800), err:r.error, failed:r.failed}), host:{done:r.done, code:last.code, mips:last.mips, ms:last.ms, insns:last.insns, kperf:last.kperf, kwemu:last.kwemu, telemetry:r.telemetry}};
require("fs").writeFileSync(process.argv[2], JSON.stringify(o)); console.log(JSON.stringify({rps:g?.measured?.rps, lat:g?.measured?.latencyMs, err:g?.measured?.errors, mips:last.mips, insns:last.insns, error: o.error, failed: r.failed}))' $OUT/$L.reply.json $OUT/$L.json
if [ "$P" != 0 ]; then for f in $L.svg $L.folded $L.kwtel.gz $L.syms.json; do curl -sS --noproxy '*' -f "$BASE/kprof/$f" -H "authorization: Bearer $tok" -o $OUT/$f 2>/dev/null || rm -f $OUT/$f; done; fi
curl -sS --noproxy '*' -m 120 -X POST "$BASE/disk/$vm/wipe" -H "authorization: Bearer $tok" > /dev/null
echo "$L wall=$(( $(date +%s) - t0 ))s"
