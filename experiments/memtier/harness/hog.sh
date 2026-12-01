#!/bin/bash
# hog.sh inst label mem ws diskjson [golden]: the chunks hog (random-access working set ws MiB, verifies every page) on a fresh lazy
# shard of the mpl golden (has node), swap from the disk config (swapMiB file, or swapDev host).
S=$S
B=$S/memtier-devs; i=$1; L=$2; M=$3; WS=$4; X=$5; G=${6:-mpl-8befb5c-v3s}; V=mt-hog-$L-$(date +%s | tail -c 6); O=$B/hog/$L
$B/c.sh $i POST /ci/vm/$V/prepare "{\"golden\":\"$G\",\"disk\":{\"layout\":\"log\"}}" > $O-prep.json
python3 - "$M" "$WS" "$X" > $O-body.json <<'PY'
import json,sys,base64
M,WS,X=int(sys.argv[1]),int(sys.argv[2]),json.loads(sys.argv[3])
hog=f'''const W={WS}, T=50000; let x=1; const r=()=>{{x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;return x>>>=0;}};
const P=W*256, buf=Buffer.allocUnsafe(W<<20), tpl=Buffer.alloc(65536); for(let i=0;i<65536;i+=4) tpl.writeUInt32LE(r(),i);
const t0=Date.now(); for(let p=0;p<P;p++){{ tpl.copy(buf,p*4096,(p%16)*4096,(p%16)*4096+4096); buf.writeUInt32LE(p,p*4096); }}
const t1=Date.now(); let bad=0; for(let i=0;i<T;i++){{ const p=r()%P, o=p*4096; if(buf.readUInt32LE(o)!==p) bad++; buf.writeUInt32LE(0xfeedf00d,o+4); }}
const t2=Date.now(); let ok=0; for(let p=0;p<P;p++) if(buf.readUInt32LE(p*4096)===p) ok++;
console.log(JSON.stringify({{hog:{{ws:W,pages:P,touches:T,fillMs:t1-t0,touchMs:t2-t1,verifyMs:Date.now()-t2,bad,ok,okAll:ok===P&&bad===0}}}}));'''
b64=base64.b64encode(hog.encode()).decode()
cmd=f"echo {b64} | base64 -d > /tmp/hog.js && t0=$(date +%s); node /tmp/hog.js; rc=$?; echo wall $(( $(date +%s)-t0 )); grep -E 'pswp(in|out)|zswp(in|out|wb)|pgmajfault' /proc/vmstat | tr '\\n' ' '; exit $rc"
print(json.dumps({"memoryMiB":M,"timeoutSec":3600,"outMax":20000,"disk":{"layout":"log","memoryMiB":M,**X},"cmds":[cmd]}))
PY
T0=$(date +%s)
TMO=4000 $B/c.sh $i POST /run/$V @$O-body.json > $O.json
python3 - $O $L $(( $(date +%s) - T0 )) <<'PY'
import json,sys,re
O,L,W=sys.argv[1],sys.argv[2],int(sys.argv[3])
t=open(O+".json").read().strip()
try: j=json.loads(t.split("\n")[-1])
except Exception: print("hog",L,"BADREPLY",t[:300]); sys.exit()
r=(j.get("results") or [{}])[-1]; out=r.get("out","")
h=[l for l in out.split("\n") if l.startswith('{"hog"')]; h=json.loads(h[-1])["hog"] if h else {}
vm={k:int(v) for k,v in re.findall(r'(\w+) (\d+)',out.split("\n")[-1])}
mt=j.get("memtierStats") or {}
res={"label":L,"done":j.get("done"),"code":r.get("code"),"ok":h.get("okAll"),"cmdMs":r.get("ms"),"fillMs":h.get("fillMs"),"touchMs":h.get("touchMs"),"verifyMs":h.get("verifyMs"),
 "rows":j.get("rowsWritten"),"rowsRead":j.get("rowsRead"),**{k:vm.get(k) for k in ("pswpin","pswpout","zswpin","zswpout","zswpwb","pgmajfault")},
 "tier":{k:mt.get(k) for k in ("hitsRam","missStore","evictions","peakRamBytes","peakHostBytes","compIn","compOut","compMs","decompMs","storeReadMs")} if mt else None,
 "read":(j.get("disk") or {}).get("read"),"maxHostMB":round(((j.get("disk") or {}).get("maxHostBytes") or 0)/1e6,1),"wall":W,"oom":"Out of memory" in (j.get("console") or ""),"err":(j.get("error") or "")[:200]}
open(O+"-summary.json","w").write(json.dumps(res)); print("hog",json.dumps(res))
PY
$B/c.sh $i POST /ci/vm/$V/wipe > /dev/null
