#!/usr/bin/env python3
# ci.py <label> [sha] : run mpl CI on unkernel-mpl /run/ VMs (64 MiB) with knode; writes <label>.json
import json, subprocess, sys, threading, time, re, os
W=os.environ.get("CI_WORK") or os.path.dirname(os.path.abspath(__file__)); lab=sys.argv[1]; SHA=sys.argv[2] if len(sys.argv)>2 else "8befb5cddc461d9d3a29b4b8270efe2d559f9d00"
UK=os.environ.get("UK") or W+"/uk.sh"
PATCH=os.environ.get("PATCH","")  # extra shell run after checkout (negative test / edit)
K=os.path.join(os.path.dirname(os.path.abspath(__file__)),"..","knode","knode")
oracle=re.findall(r"node (?:--expose-gc --test )?(test/[\w.-]+\.ts)", json.load(open(os.environ.get("PKG_JSON") or W+"/pkg.json"))["scripts"]["test:oracle"])
tests=[t for t in oracle if t!="test/compare.ts"]
FALLBACK={"test/png-mem.test.ts":"node --expose-gc --test test/png-mem.test.ts"} if os.environ.get("FB","0")!="x" else {}
NSL=int(os.environ.get("NSL","24")); FIX=477; per=-(-FIX//NSL)
SED="""mkdir -p test/scratch && sed -e "s#'\\\\.\\\\./#'../../#g" -e "s#from '\\\\./#from '../#" -e 's/^for (const name of names) {/for (const name of names.slice(Number(process.env["S"] ?? 0), Number(process.env["E"] ?? names.length))) {/' test/compare.ts > test/scratch/compare_slice.ts"""
CKV=os.environ.get("KNODE_CHECKOUT","")  # <tree>@/home/user/mpl: knode reads the checkout from CheckoutCache (tools/prod-bench.mjs)
CKX=f"export KNODE_CHECKOUT={CKV}; " if CKV else ""
def job(name,cmd): return (name, f"cd ~/mpl && {CKX}{cmd} > ~/o 2>&1; rc=$?; echo \"JOB {name} RC=$rc\"; tail -c 700 ~/o")
shards=[]; kn=[t for t in tests if t not in FALLBACK]
G=int(os.environ.get("NT","8"))
for i in range(G): shards.append([job("test:"+t[5:-3],"knode "+t) for t in kn[i::G]])
for i in range(NSL): shards.append([job(f"compare[{i*per}:{min(FIX,(i+1)*per)}]",f"S={i*per} E={min(FIX,(i+1)*per)} knode test/scratch/compare_slice.ts")])
shards.append([job("check:strict","knode scripts/check_strict.ts")])
for t,c in (FALLBACK.items() if os.environ.get("FB","1")=="1" else []): shards.append([("apk","sudo sed -i 's#^https://#http://#' /etc/apk/repositories; sudo apk add -q nodejs >/dev/null 2>&1; node -v"),job("test:"+t[5:-3]+"(guest-node)",c)])

# --- Workers Cache memo (GET /memo/<key>, JobMemo entrypoint): key = sha256(cmd, input digest) ---
import hashlib, base64
MPL=os.path.expanduser("~/code/personal/mpl")
EDIT_FILE=os.environ.get("EDIT_FILE",""); EDIT_APPEND=os.environ.get("EDIT_APPEND","")
if EDIT_FILE: PATCH=f"printf '%s' '{base64.b64encode(EDIT_APPEND.encode()).decode()}' | base64 -d >> {EDIT_FILE};"+PATCH
# setup after EDIT_FILE has extended PATCH (it was built before, so the edit never reached the guest)
setup=("mkdir -p ~/.local/bin; sudo cp ~/.local/bin/knode /usr/local/bin/knode; sudo chmod +x /usr/local/bin/knode; rm -rf ~/mpl; mkdir -p ~/mpl && cd ~/mpl && "
 f"wget -qO- https://codeload.github.com/ivarvong/mpl/tar.gz/{SHA} | tar xz --strip-components=1 && sudo mount -t tmpfs -o mode=1777 tmpfs fixtures/out 2>/dev/null; mkdir -p fixtures/out; {SED}; {PATCH} echo setup-ok")
tree={}
for ln in subprocess.run(["git","-C",MPL,"ls-tree","-r",SHA],capture_output=True,text=True).stdout.splitlines():
    meta,p=ln.split("\t",1); tree[p]=meta.split()[2]
if EDIT_FILE: tree[EDIT_FILE]=hashlib.sha256(subprocess.run(["git","-C",MPL,"show",f"{SHA}:{EDIT_FILE}"],capture_output=True).stdout+EDIT_APPEND.encode()).hexdigest()
ENTRY=set(oracle)  # the oracle's entry scripts: a job's input is the tree minus the other jobs' entry scripts
def digest(own):
    h=hashlib.sha256()
    for p in sorted(tree):
        if p in ENTRY and p not in own: continue
        h.update(f"{p}\0{tree[p]}\n".encode())
    return h.hexdigest()
def own_of(name):
    if name.startswith("compare["): return {"test/compare.ts"}
    if name.startswith("test:"): return {"test/"+name[5:].replace("(guest-node)","")+".ts"}
    return set(ENTRY)  # checks read everything
MEMO=os.environ.get("MEMO","1")=="1"; SALT=os.environ.get("MEMO_SALT","v1")
def mkey(name,cmd): return hashlib.sha256(f"{SALT}\0{name}\0{cmd}\0{digest(own_of(name))}".encode()).hexdigest()
def memo_get(k):
    out=subprocess.run([UK,"GET",f"/memo/{k}"],capture_output=True,text=True,env={**os.environ,"TO":"30","HDRS":"1"}).stdout
    hit="x-memo: HIT" in out
    body=out.split("\r\n\r\n",1)[-1] if "\r\n\r\n" in out else out
    try: return hit,json.loads(body) if hit else None
    except Exception: return False,None
def memo_put(k,val):
    subprocess.run([UK,"GET",f"/memo/{k}"],capture_output=True,text=True,env={**os.environ,"TO":"30","MEMO_PUT":base64.b64encode(json.dumps(val).encode()).decode()})
memo_hits={}; tm0=time.time()
if MEMO:
    keys={}
    for i,sh in enumerate(shards):
        for name,cmd in sh: keys[name]=mkey(name,cmd)
    lk={}
    def look(n,k): lk[n]=memo_get(k)
    th=[threading.Thread(target=look,args=(n,k)) for n,k in keys.items()]
    for t in th: t.start()
    for t in th: t.join()
    memo_hits={n:v for n,(h,v) in lk.items() if h and v}
    shards=[[j for j in sh if j[0] not in memo_hits] for sh in shards]; shards=[sh for sh in shards if sh]
print(f"memo: {len(memo_hits)} hits, lookup {time.time()-tm0:.1f}s, {sum(len(s) for s in shards)} jobs to run on {len(shards)} VMs", flush=True)
res=[None]*len(shards); t0=time.time()
print('shards',len(shards),flush=True)
def run(i):
    vm=f"{lab}-{i}"; a=time.time()
    up=subprocess.run([UK,"PUT",f"/run/{vm}/file?path=/home/user/.local/bin/knode&memoryMiB=64",K],capture_output=True,text=True,env={**os.environ,"TO":"120"}).stdout
    body={"cmds":[setup]+[c for _,c in shards[i]],"memoryMiB":64,"timeoutSec":600}
    f=f"{W}/tmp/{lab}-{i}.json"; json.dump(body,open(f,"w"))
    out=subprocess.run([UK,"POST",f"/run/{vm}",f],capture_output=True,text=True,env={**os.environ,"TO":"700"}).stdout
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
    full=json.dumps(s)
    s["resets"]=full.count("exceeded its memory")+full.count("exceeded its CPU")+full.count("was reset")
    s["recycles"]=j.get("recycles"); s["replays"]=j.get("replays")
    s["fsMax"]=max([k.get("fsBytes") or 0 for k in kn]+[0]); s["bufPeak"]=max([k.get("bufPeak") or 0 for k in kn]+[0])
    if s["resets"] or j.get("recycles") or j.get("replays"): resets+=1
    for k,(name,_) in enumerate(shards[i]):
        r=rs[k+1] if len(rs)>k+1 else None
        m=re.search(r"RC=(\d+)",r["out"]) if r else None
        jobs.append({"name":name,"shard":i,"ms":r["ms"] if r else None,"rc":int(m.group(1)) if m else None,"tail":(r["out"][-400:] if r else json.dumps(j)[:400])})
    s["setupMs"]=rs[0]["ms"] if rs else None; s["setupOut"]=rs[0]["out"][-300:] if rs else None; s["wasmMiB"]=j.get("isolate",{}).get("wasmMiB"); s["error"]=j.get("error")
for n,v in memo_hits.items(): jobs.append({**v,"name":n,"shard":-1,"memo":"HIT"})
if MEMO:
    fills=[x for x in jobs if x.get("memo")!="HIT" and x["rc"]==0]
    th=[threading.Thread(target=memo_put,args=(keys[x["name"]],{"rc":0,"ms":x["ms"],"tail":x["tail"][-300:]})) for x in fills]
    for t in th: t.start()
    for t in th: t.join()
wall_total=time.time()-tm0
json.dump({"label":lab,"wallTotal":wall_total,"memoHits":len(memo_hits),"sha":SHA,"wall":wall,"shards":res,"jobs":jobs},open(f"{W}/{lab}.json","w"),indent=1)
ok=sum(1 for x in jobs if x["rc"]==0); bad=[x for x in jobs if x["rc"]!=0]
print("fsMax MB", round(max(s["fsMax"] for s in res)/1e6,1), "bufPeak MB", round(max(s["bufPeak"] for s in res)/1e6,1), "putFails", sum(1 for s in res if '"code":0' not in s["put"].replace(" ","")))
print(f"{lab}: TOTAL {wall_total:.1f}s (memo lookup+run+fill) run-wall {wall:.1f}s memoHits {len(memo_hits)} shards {len(shards)} jobs {len(jobs)} pass {ok} fail {len(bad)} shardsWithResetOrRecycle {resets}")
print("wasmMiB", sorted(set(str(s['wasmMiB']) for s in res)), "errors", [s["error"] for s in res if s["error"]][:5])
print("setup ms max", max((s["setupMs"] or 0) for s in res), "shard end max", max(s["end"] for s in res))
for x in sorted(jobs,key=lambda x:-(x["ms"] or 0))[:8]: print(" slow",x["name"],x["ms"],x["rc"])
for x in bad: print(" FAIL",x["name"],x["rc"],x["tail"][-300:].replace("\n"," | "))
sys.exit(1 if bad else 0)
