#!/usr/bin/env python3
# ci.py <label> [sha] : run mpl CI on unkernel-mpl /run/ VMs (64 MiB) with knode; writes <label>.json
import json, subprocess, sys, threading, time, re, os
W=os.environ.get("WORK") or os.path.dirname(os.path.abspath(__file__)); lab=sys.argv[1]; SHA=sys.argv[2] if len(sys.argv)>2 else "8befb5cddc461d9d3a29b4b8270efe2d559f9d00"
PATCH=os.environ.get("PATCH","")  # extra shell run after checkout (negative test / edit)
K=os.path.expanduser("~/.pi/agent/worktrees.noindex/unkernel-ci-beat-gha/tools/knode/knode")
oracle=re.findall(r"node (?:--expose-gc --test )?(test/[\w.-]+\.ts)", json.load(open(W+"/pkg.json"))["scripts"]["test:oracle"])
tests=[t for t in oracle if t!="test/compare.ts"]
FALLBACK={"test/png-mem.test.ts":"node --expose-gc --test test/png-mem.test.ts","test/issue14.test.ts":"node test/issue14.test.ts"}
NSL=int(os.environ.get("NSL","24")); FIX=477; per=-(-FIX//NSL)
SED="""mkdir -p test/scratch && sed -e "s#'\\\\.\\\\./#'../../#g" -e "s#from '\\\\./#from '../#" -e 's/^for (const name of names) {/for (const name of names.slice(Number(process.env["S"] ?? 0), Number(process.env["E"] ?? names.length))) {/' test/compare.ts > test/scratch/compare_slice.ts"""
def job(name,cmd): return (name, f"cd ~/mpl && {cmd} > ~/o 2>&1; rc=$?; echo \"JOB {name} RC=$rc\"; tail -c 700 ~/o")
shards=[]; kn=[t for t in tests if t not in FALLBACK]
G=int(os.environ.get("NT","8"))
for i in range(G): shards.append([job("test:"+t[5:-3],"knode "+t) for t in kn[i::G]])
for i in range(NSL): shards.append([job(f"compare[{i*per}:{min(FIX,(i+1)*per)}]",f"S={i*per} E={min(FIX,(i+1)*per)} knode test/scratch/compare_slice.ts")])
shards.append([job("check:strict","knode scripts/check_strict.ts")])
for t,c in (FALLBACK.items() if os.environ.get("FB","1")=="1" else []): shards.append([("apk","sudo sed -i 's#^https://#http://#' /etc/apk/repositories; sudo apk add -q nodejs >/dev/null 2>&1; node -v"),job("test:"+t[5:-3]+"(guest-node)",c)])
setup=("mkdir -p ~/.local/bin; sudo cp ~/.local/bin/knode /usr/local/bin/knode; sudo chmod +x /usr/local/bin/knode; rm -rf ~/mpl; mkdir -p ~/mpl && cd ~/mpl && "
 f"wget -qO- https://codeload.github.com/ivarvong/mpl/tar.gz/{SHA} | tar xz --strip-components=1 && sudo mount -t tmpfs -o mode=1777 tmpfs fixtures/out 2>/dev/null; mkdir -p fixtures/out; {SED}; {PATCH} echo setup-ok")
res=[None]*len(shards); t0=time.time()
def run(i):
    vm=f"{lab}-{i}"; a=time.time()
    up=subprocess.run([W+"/uk.sh","PUT",f"/run/{vm}/file?path=/home/user/.local/bin/knode",K],capture_output=True,text=True,env={**os.environ,"TO":"120"}).stdout
    body={"cmds":[setup]+[c for _,c in shards[i]],"memoryMiB":64,"timeoutSec":600}
    f=f"{W}/tmp/{lab}-{i}.json"; json.dump(body,open(f,"w"))
    out=subprocess.run([W+"/uk.sh","POST",f"/run/{vm}",f],capture_output=True,text=True,env={**os.environ,"TO":"700"}).stdout
    try: j=json.loads(out)
    except Exception: j={"raw":out[:3000]}
    res[i]={"vm":vm,"put":up[:200],"start":a-t0,"end":time.time()-t0,"r":j}
    json.dump(res[i],open(f"{W}/tmp/{vm}.res.json","w"))
ths=[threading.Thread(target=run,args=(i,)) for i in range(len(shards))]
for t in ths: t.start()
for t in ths: t.join()
wall=time.time()-t0
jobs=[]; resets=0
for i,s in enumerate(res):
    j=s["r"]; rs=j.get("results",[]); kn=j.get("knode",[])
    if "reset" in json.dumps(j.get("error",""))+s["r"].get("raw",""): resets+=1
    for k,(name,_) in enumerate(shards[i]):
        r=rs[k+1] if len(rs)>k+1 else None
        m=re.search(r"RC=(\d+)",r["out"]) if r else None
        jobs.append({"name":name,"shard":i,"ms":r["ms"] if r else None,"rc":int(m.group(1)) if m else None,"tail":(r["out"][-400:] if r else json.dumps(j)[:400])})
    s["setupMs"]=rs[0]["ms"] if rs else None; s["setupOut"]=rs[0]["out"][-300:] if rs else None; s["wasmMiB"]=j.get("isolate",{}).get("wasmMiB"); s["error"]=j.get("error")
json.dump({"label":lab,"sha":SHA,"wall":wall,"shards":res,"jobs":jobs},open(f"{W}/{lab}.json","w"),indent=1)
ok=sum(1 for x in jobs if x["rc"]==0); bad=[x for x in jobs if x["rc"]!=0]
print(f"{lab}: wall {wall:.1f}s shards {len(shards)} jobs {len(jobs)} pass {ok} fail {len(bad)} resetsHint {resets}")
print("wasmMiB", sorted(set(str(s['wasmMiB']) for s in res)), "errors", [s["error"] for s in res if s["error"]][:5])
print("setup ms max", max((s["setupMs"] or 0) for s in res), "shard end max", max(s["end"] for s in res))
for x in sorted(jobs,key=lambda x:-(x["ms"] or 0))[:8]: print(" slow",x["name"],x["ms"],x["rc"])
for x in bad: print(" FAIL",x["name"],x["rc"],x["tail"][-300:].replace("\n"," | "))
sys.exit(1 if bad else 0)
