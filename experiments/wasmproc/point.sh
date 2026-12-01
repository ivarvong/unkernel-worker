#!/bin/bash
# point.sh <vm> <native 0|1> <label>: import the golden, run one wp-bench point (96 MiB, 1 GiB swap, conc 1, n 100, warm 20, seed 1, fpm 2).
set -u
vm=$1; nat=$2; label=$3
TOK=$(grep RUN_TOKEN $S/wasmproc-work/dev/.dev.vars | cut -d= -f2)
mkdir -p $S/wasmproc-work/dev/runs
curl -sS --noproxy '*' -m 900 -X POST http://127.0.0.1:9561/disk/$vm/import/wp-7.1.5-p1000-s1 -H "authorization: Bearer $TOK" > $S/wasmproc-work/dev/runs/$label.import.json
$S/drops/wp/host/wp-run.sh body bench --mem 96 --swap 1024M --conc 1 --n 100 --warm 20 --seed 1 --label $label | python3 -c 'import json,sys; j=json.load(sys.stdin); j["native"]=sys.argv[1]=="1"; print(json.dumps(j))' $nat > $S/wasmproc-work/dev/runs/$label.body.json
t0=$(date +%s)
curl -sS --noproxy '*' -m 4000 -X POST http://127.0.0.1:9561/run/$vm -H "authorization: Bearer $TOK" -H 'content-type: application/json' --data @$S/wasmproc-work/dev/runs/$label.body.json > $S/wasmproc-work/dev/runs/$label.reply.json
echo "$label wall $(( $(date +%s) - t0 ))s"
python3 - $S/wasmproc-work/dev/runs/$label.reply.json <<'P'
import json,sys
r=json.load(open(sys.argv[1])); last=(r.get("results") or [{}])[-1]
line=[l for l in str(last.get("out","")).split("\n") if l.startswith('{"bench"')]
b=json.loads(line[-1]) if line else None
n=r.get("native") or {}; print(json.dumps({"done":r.get("done"),"error":r.get("error"),"code":last.get("code"),"native":{k:v for k,v in n.items() if k!="byNr"} if n else n,"topNr":sorted((n.get("byNr") or {}).items(), key=lambda x:-x[1])[:14]}))
if b:
  m=b["measured"]; print(json.dumps({"p50":m["latencyMs"]["p50"],"p95":m["latencyMs"]["p95"],"mean":m["latencyMs"]["mean"],"rps":m["rps"],"errors":m["errors"],"codes":m["codes"],"byType":{k:v["p50"] for k,v in m["byType"].items()},"perRequestMs":b.get("perRequestMs"),"warm":b["warmup"]["latencyMs"], "mem":b.get("memory")}))
else: print(str(last.get("out",""))[-1500:])
P
