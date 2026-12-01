#!/bin/bash
# wp.sh <instance> <layout> [extra disk json]: wp-bench (drops/wp contract) on a lazy shard of wp-7.1.5-p1000-s1: a --n 0 run
# and a --n 100 run, each after a reset to the golden; rows per measured request = (rows n100 - rows n0) / 100.
D=$S/chunks-sweep
B=$D/../chunks-devs; i=$1; L=$2; X=${3:-'{}'}; V=chunks-local-wp-$L-$(date +%s | tail -c 5); mkdir -p $D/wp
for n in 0 100; do
  $B/c.sh $i POST /ci/vm/$V/prepare "{\"golden\":\"wp-7.1.5-p1000-s1\",\"disk\":{\"layout\":\"$L\"}}" > $D/wp/$L-n$n-prep.json
  python3 -c "import json,sys;b=json.load(open(sys.argv[1]));b['disk']={'layout':sys.argv[2],'swapMiB':0,'memoryMiB':b['memoryMiB'],**json.loads(sys.argv[3])};print(json.dumps(b))" $D/wp-body-n$n.json $L "$X" > $D/wp/$L-n$n-body.json
  TMO=7200 curl -s --noproxy "*" -m 7200 -X POST -H "authorization: Bearer $(grep RUN_TOKEN $B/tok.vars | cut -d= -f2)" -H 'content-type: application/json' --data-binary @$D/wp/$L-n$n-body.json http://127.0.0.1:$((9170+i))/run/$V > $D/wp/$L-n$n.json
done
python3 - $D/wp $L <<'PY'
import json,sys
d,L=sys.argv[1:]
def load(n):
    j=json.loads(open(f"{d}/{L}-n{n}.json").read().strip().split("\n")[-1])
    out=(j.get("results") or [{}])[-1].get("out","")
    g=[l for l in out.split("\n") if l.startswith('{"bench"')]
    return j, (json.loads(g[-1]) if g else {})
j0,g0=load(0); j1,g1=load(100)
m=g1.get("measured",{}); sw=g1.get("swap",{})
res={"layout":L,"done":[j0.get("done"),j1.get("done")],"rows_n0":j0.get("rowsWritten"),"rows_n100":j1.get("rowsWritten"),
 "rows_per_req":round(((j1.get("rowsWritten") or 0)-(j0.get("rowsWritten") or 0))/100,1),
 "p50_ms":m.get("latencyMs",{}).get("p50"),"p95_ms":m.get("latencyMs",{}).get("p95"),"p99_ms":m.get("latencyMs",{}).get("p99"),"errors":m.get("errors"),"rps":m.get("rps"),
 "pswpin_per_req":round(sw.get("pswpin",0)/100,1),"pswpout_per_req":round(sw.get("pswpout",0)/100,1),"iowait_ms_per_req":(g1.get("perRequestMs") or {}).get("iowait"),
 "store_read_p50_p99":(j1.get("disk") or {}).get("read"),"sync":(j1.get("disk") or {}).get("sync"),"r2_chunks":((j1.get("disk") or {}).get("store") or {}).get("r2Chunks"),
 "host_disk_peak_mb":round(((j1.get("disk") or {}).get("maxHostBytes") or 0)/1e6,1),"elapsed_s":round((j1.get("elapsedMs") or 0)/1000)}
json.dump(res,open(f"{d}/{L}-summary.json","w")); print("wp",json.dumps(res))
PY
