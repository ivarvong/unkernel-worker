#!/bin/bash
# mpl.sh inst label mem diskjson: mpl test:hidpi as one /run/ on a fresh lazy shard of the mpl golden. With swapDev host,
# the job's own swapfile line is dropped (the config's swap is /dev/wdc); otherwise the job's 512M swapfile stays.
S=$S
B=$S/memtier-devs; i=$1; L=$2; M=$3; X=$4; V=mt-mpl-$L-$(date +%s | tail -c 6); O=$B/mpl/$L; mkdir -p $B/mpl
$B/c.sh $i POST /ci/vm/$V/prepare '{"golden":"mpl-8befb5c-v3s","disk":{"layout":"log"}}' > $O-prep.json
python3 - "$M" "$X" "$S/chunks-sweep/mpl-jobs.json" > $O-body.json <<'PY'
import json,sys,re
M,X=int(sys.argv[1]),json.loads(sys.argv[2])
j=[x for x in json.load(open(sys.argv[3])) if x['name']=='test:hidpi'][0]; c=j['cmd']
if X.get('swapDev')=='host': c=c.replace("test -f /data/swap-512M || { fallocate -l 512M /data/swap-512M && chmod 600 /data/swap-512M && mkswap /data/swap-512M >/dev/null; }; swapon /data/swap-512M 2>/dev/null; ","")
c=c.replace("free -m | tail -2","free -m | tail -2; cat /proc/swaps")
c+="; grep -E 'pswp(in|out)|zswp(in|out|wb)|pgmajfault' /proc/vmstat | tr '\\n' ' '"
print(json.dumps({"memoryMiB":M,"timeoutSec":3600,"outMax":20000,"disk":{"layout":"log","memoryMiB":M,"swapMiB":0,**X},"cmds":[c]}))
PY
T0=$(date +%s)
TMO=4000 $B/c.sh $i POST /run/$V @$O-body.json > $O.json
python3 - $O $L $(( $(date +%s) - T0 )) <<'PY'
import json,sys,re
O,L,W=sys.argv[1],sys.argv[2],int(sys.argv[3])
t=open(O+".json").read().strip()
try: j=json.loads(t.split("\n")[-1])
except Exception: print("mpl",L,"BADREPLY",t[:300]); sys.exit()
r=(j.get("results") or [{}])[-1]; out=r.get("out","")
vm={k:int(v) for k,v in re.findall(r'(pswpin|pswpout|zswpin|zswpout|zswpwb|pgmajfault) (\d+)',out)}
m=re.search(r'\[ci\] exit (\d+) after (\d+) s',out)
mt=j.get("memtierStats") or {}
res={"label":L,"done":j.get("done"),"exit":m and int(m.group(1)),"testS":m and int(m.group(2)),"cmdMs":r.get("ms"),"rows":j.get("rowsWritten"),"rowsRead":j.get("rowsRead"),**vm,
 "tier":{k:mt.get(k) for k in ("hitsRam","missStore","evictions","peakRamBytes","peakHostBytes","compIn","compOut")} if mt else None,
 "maxHostMB":round(((j.get("disk") or {}).get("maxHostBytes") or 0)/1e6,1),"wall":W,"oom":"Out of memory" in (j.get("console") or ""),"err":(j.get("error") or "")[:200],"tail":out[-300:]}
open(O+"-summary.json","w").write(json.dumps(res)); print("mpl",json.dumps(res))
PY
$B/c.sh $i POST /ci/vm/$V/wipe > /dev/null
