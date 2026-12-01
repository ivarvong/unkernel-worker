#!/bin/bash
# wp.sh inst label mem conc n diskjson [wpswap=0]: one wp-bench point on a fresh lazy shard of wp-7.1.5-p1000-s1 (log layout).
# wpswap: the wp scripts' own swapfile (1024M = the baseline swapfile); 0 when the config's swap (disk json) provides swap.
S=$S
B=$S/memtier-devs; i=$1; L=$2; M=$3; C=$4; N=$5; X=$6; WS=${7:-0}; V=mt-wp-$L-$(date +%s | tail -c 6)
O=$B/wp/$L; mkdir -p $(dirname $O)
$B/c.sh $i POST /ci/vm/$V/prepare "{\"golden\":\"wp-7.1.5-p1000-s1\",\"disk\":{\"layout\":\"log\"}}" > $O-prep.json
python3 - "$S/chunks-sweep/wp-body-n100.json" "$M" "$C" "$N" "$X" "$WS" "$L" > $O-body.json <<'PY'
import json,sys,re
b=json.load(open(sys.argv[1])); M,C,N,X,WS,L=int(sys.argv[2]),sys.argv[3],sys.argv[4],json.loads(sys.argv[5]),sys.argv[6],sys.argv[7]
c=b['cmds'][1]
c=re.sub(r'WP_SWAP=\S+','WP_SWAP='+WS,c); c=re.sub(r'--n \d+','--n '+N,c); c=re.sub(r'--conc \d+','--conc '+C,c); c=re.sub(r'--label \S+','--label '+L,c)
if 'zswap' in X: c=re.sub(r'WP_ZSWAP=\S+','WP_ZSWAP='+('1' if X['zswap'] else '0'),c)
b['cmds'][1]=c; b['memoryMiB']=M; b['disk']={'layout':'log','swapMiB':0,'memoryMiB':M,**X}
print(json.dumps(b))
PY
T0=$(date +%s)
TMO=7200 $B/c.sh $i POST /run/$V @$O-body.json > $O.json
python3 - $O $L $N $(( $(date +%s) - T0 )) <<'PY'
import json,sys
O,L,N,W=sys.argv[1],sys.argv[2],int(sys.argv[3]),int(sys.argv[4])
t=open(O+".json").read().strip()
try: j=json.loads(t.split("\n")[-1])
except Exception: print("wp",L,"BADREPLY",t[:300]); sys.exit()
out=(j.get("results") or [{}])[-1].get("out","")
g=[l for l in out.split("\n") if l.startswith('{"bench"')]; g=json.loads(g[-1]) if g else {}
m=g.get("measured",{}); sw=g.get("swap",{}); pr=g.get("perRequestMs") or {}; mt=j.get("memtierStats") or {}
n=max(1,m.get("requests") or N)
res={"label":L,"done":j.get("done"),"err":(j.get("error") or g.get("error") or "")[:200],"rows":j.get("rowsWritten"),"rowsRead":j.get("rowsRead"),
 "rps":m.get("rps"),"p50":m.get("latencyMs",{}).get("p50"),"p95":m.get("latencyMs",{}).get("p95"),"p99":m.get("latencyMs",{}).get("p99"),"errors":m.get("errors"),
 "wallPerReq":pr.get("wall"),"iowait":pr.get("iowait"),"php":pr.get("php"),"mariadb":pr.get("mariadb"),
 "pswpin":round(sw.get("pswpin",0)/n,1),"pswpout":round(sw.get("pswpout",0)/n,1),"zswpin":round(sw.get("zswpin",0)/n,1),"zswpout":round(sw.get("zswpout",0)/n,1),"majflt":round(sw.get("pgmajfault",0)/n,1),
 "peakSwapMiB":sw.get("peakSwapUsedMiB"),"minAvail":(g.get("memory") or {}).get("minAvailableMiB"),
 "tier":{k:mt.get(k) for k in ("hitsRam","missStore","evictions","peakRamBytes","compIn","compOut","compMs","decompMs","storeReadMs")} if mt else None,
 "read":(j.get("disk") or {}).get("read"),"maxHostMB":round(((j.get("disk") or {}).get("maxHostBytes") or 0)/1e6,1),"elapsed":round((j.get("elapsedMs") or 0)/1000),"wall":W,"oom":"Out of memory" in (j.get("console") or "")}
open(O+"-summary.json","w").write(json.dumps(res)); print("wp",json.dumps(res))
PY
$B/c.sh $i POST /ci/vm/$V/wipe > /dev/null
