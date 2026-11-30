#!/bin/bash
# wprun.sh <label> <mem> <period|0> <otel 0|1> [wp-run bench options]: import the golden, run the wp bench
# (unchanged) on the kotel cf dev (8975) with telemetry at <period> (0: off) and kotel on or off; save the
# reply, the bench JSON and the kotel summary in kotel-runs/; wipe the VM.
S=$S
L=$1 MEM=$2 P=$3 OT=$4; shift 4
BASE=http://127.0.0.1:8975; OUT=$S/kotel-runs; mkdir -p $OUT
tok=$(grep '^RUN_TOKEN=' $S/kotel/cf-worker/dev-local/.dev.vars | cut -d= -f2)
vm=ot-wp-$MEM
curl -sS --noproxy '*' -m 900 -X POST "$BASE/disk/$vm/import/wp-7.1.5-p1000-s1" -H "authorization: Bearer $tok" > $OUT/$L.import.json
body=$($S/kotel/tools-ot/wp/host/wp-run.sh body bench --mem $MEM --swap 1024M --label $L "$@" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s);b.swap=0;const p=Number(process.argv[1]);if(p)b.telemetry={period:p,key:process.argv[2],otel:process.argv[3]==="1"};process.stdout.write(JSON.stringify(b))})' "$P" "$L" "$OT")
t0=$(date +%s)
curl -sS --noproxy '*' -m 4000 -X POST "$BASE/run/$vm" -H "authorization: Bearer $tok" -H 'content-type: application/json' --data "$body" | tr -d '\n' > $OUT/$L.reply.json
node -e '
const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const last=(r.results||[]).at(-1)||{};
const line=String(last.out||"").split("\n").reverse().find(l=>l.startsWith("{\"bench\""));
let g=null; try{g=JSON.parse(line)}catch{}
const o={...(g||{error:"no guest JSON", tail:String(last.out||"").slice(-800), err:r.error, failed:r.failed}), host:{done:r.done, code:last.code, mips:last.mips, ms:last.ms, telemetry:r.telemetry, kotel:r.kotel&&{...r.kotel, first:undefined}}};
require("fs").writeFileSync(process.argv[2], JSON.stringify(o)); console.log(JSON.stringify({rps:g?.measured?.rps, lat:g?.measured?.latencyMs, err:g?.measured?.errors, mips:last.mips, tel:r.telemetry && {samples:r.telemetry.samples, dropped:r.telemetry.dropped, gz:r.telemetry.gzBytes}, kotel:r.kotel?.stats, error: o.error, failed: r.failed}))
if (r.kotel?.first) require("fs").writeFileSync(process.argv[3], r.kotel.first)' $OUT/$L.reply.json $OUT/$L.json $OUT/$L.first.txt
for f in $L.kwtel.gz $L.kotel.json $L.syms.json; do curl -sS --noproxy '*' -f "$BASE/kprof/$f" -H "authorization: Bearer $tok" -o $OUT/$f 2>/dev/null || rm -f $OUT/$f; done
curl -sS --noproxy '*' -m 120 -X POST "$BASE/disk/$vm/wipe" -H "authorization: Bearer $tok" > /dev/null
echo "$L wall=$(( $(date +%s) - t0 ))s"
