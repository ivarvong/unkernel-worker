#!/usr/bin/env python3
# ci.py <label> [sha] : run ivarvong/mpl's oracle suite on an unkernel Worker's /run/ VMs (64 MiB) with knode; writes <label>.json
import json, subprocess, sys, threading, time, re, os, collections, hashlib, base64
W=os.environ.get("CI_WORK") or os.path.dirname(os.path.abspath(__file__)); lab=sys.argv[1]; SHA=sys.argv[2] if len(sys.argv)>2 else "8befb5cddc461d9d3a29b4b8270efe2d559f9d00"
UK=os.environ.get("UK") or os.path.join(os.path.dirname(os.path.abspath(__file__)),"uk.sh")
PATCH=os.environ.get("PATCH","")  # extra shell run after checkout (negative test / edit)
K=os.path.join(os.path.dirname(os.path.abspath(__file__)),"..","knode","knode")
oracle=re.findall(r"node (?:--expose-gc --test )?(test/[\w.-]+\.ts)", json.load(open(os.environ.get("PKG_JSON") or W+"/pkg.json"))["scripts"]["test:oracle"])
tests=[t for t in oracle if t!="test/compare.ts"]
FALLBACK={"test/png-mem.test.ts":"node --expose-gc --test test/png-mem.test.ts"} if os.environ.get("FB","0")!="x" else {}
# 48 slices of <=10 fixtures: compare[220:240] (20 fixtures) hit the Loader CPU limit in prod f1
NSL=int(os.environ.get("NSL","48")); FIX=477; per=-(-FIX//NSL)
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
MPL=os.environ["MPL"]  # local clone of ivarvong/mpl
EDIT_FILE=os.environ.get("EDIT_FILE",""); EDIT_APPEND=os.environ.get("EDIT_APPEND","")
if EDIT_FILE: PATCH=f"printf '%s' '{base64.b64encode(EDIT_APPEND.encode()).decode()}' | base64 -d >> {EDIT_FILE};"+PATCH
# setup after EDIT_FILE has extended PATCH (it was built before, so the edit never reached the guest)
# knode arrives as setup's stdin (/run inputB64): one boot per shard, no PUT /file boot (r7: 1-3 PUTs per run refused isolateBusy -> rc=127)
# Fail closed: the bytes must be knode's (sha256). A Worker version without inputB64 gives empty stdin, and an empty
# executable runs as an empty shell script with rc=0 (prod b1 shard 22: compare[280:300] "passed" in 0 ms).
KSHA=hashlib.sha256(open(K,"rb").read()).hexdigest()
setup=(f"mkdir -p ~/.local/bin && cat > ~/.local/bin/knode.part && echo '{KSHA}  /home/user/.local/bin/knode.part' | sha256sum -c -s || {{ echo knode-sha-mismatch; exit 97; }}; chmod 755 ~/.local/bin/knode.part && mv ~/.local/bin/knode.part ~/.local/bin/knode && sudo cp ~/.local/bin/knode /usr/local/bin/knode || exit 97; rm -rf ~/mpl; mkdir -p ~/mpl && cd ~/mpl && "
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
    # text=True turns curl's \r\n into \n: split headers from body on a blank line (splitting on \r\n\r\n never
    # matched, so every HIT failed to parse and counted as a miss: 0 memo hits in prod r5-r7).
    head,_,body=out.partition("\n\n")
    hit="x-memo: HIT" in head
    if not hit: return False,None
    try: return True,json.loads(body)
    except ValueError: memo_bad.append(k); return False,None
def memo_put(k,val):
    o=subprocess.run([UK,"GET",f"/memo/{k}"],capture_output=True,text=True,env={**os.environ,"TO":"30","HDRS":"1","MEMO_PUT":base64.b64encode(json.dumps(val).encode()).decode()})
    fill_st[k]=o.stdout.split("\n",1)[0].strip() or ("ERR "+o.stderr[:80])
memo_bad=[]; fill_st={}; memo_hits={}; tm0=time.time()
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
if MEMO: json.dump({"salt":SALT,"keys":keys,"hit":sorted(memo_hits)},open(f"{W}/{lab}.memokeys.json","w"),indent=1)
if os.environ.get("MEMO_DRY")=="fill":  # probe: fill every key with a marker result, no VMs
    th=[threading.Thread(target=memo_put,args=(k,{"rc":0,"ms":0,"tail":"memo-dry-fill"})) for k in keys.values()]
    for t in th: t.start()
    for t in th: t.join()
    import collections; print("memo dry fill", collections.Counter(fill_st.values())); sys.exit(0)
if os.environ.get("MEMO_DRY")=="1": print(f"memo dry: {len(memo_hits)}/{len(keys)} hits, {len(memo_bad)} unparsable"); sys.exit(0)
print(f"memo: {len(memo_hits)} hits ({len(memo_bad)} HIT bodies unparsable), lookup {time.time()-tm0:.1f}s, {sum(len(s) for s in shards)} jobs to run on {len(shards)} VMs", flush=True)
res=[None]*len(shards); t0=time.time()
print('shards',len(shards),flush=True)
KB64=base64.b64encode(open(K,"rb").read()).decode()
REROUTES=int(os.environ.get("REROUTES","8"))  # isolateBusy: re-route the shard to a fresh VM name at most this often, then wait (180 s)
def run(i):
    a=time.time(); rr=[]
    for n in range(REROUTES+1):
        vm=f"{lab}-{i}"+(f"-r{n}" if n else "")
        body={"cmds":[setup]+[c for _,c in shards[i]],"memoryMiB":64,"timeoutSec":600,"inputB64":KB64,"busy":"fail" if n<REROUTES else "wait"}
        f=f"{W}/tmp/{lab}-{i}.json"; json.dump(body,open(f,"w"))
        out=subprocess.run([UK,"POST",f"/run/{vm}",f],capture_output=True,text=True,env={**os.environ,"TO":"700"}).stdout
        try: j=json.loads(out)
        except Exception: j={"raw":out[:3000]}
        if not j.get("isolateBusy"): break
        rr.append({"vm":vm,"isolate":j.get("isolate")})
    res[i]={"vm":vm,"put":"none (inputB64)","reroutes":rr,"start":a-t0,"end":time.time()-t0,"r":j}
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
        # A job passes only on a shard whose setup printed setup-ok (knode's sha256 matched): else rc 96 (b1: an empty
        # knode made 17 jobs "pass" in 0 ms).
        setup_ok=bool(rs) and "setup-ok" in (rs[0].get("out") or "")
        rc=(int(m.group(1)) if m else None) if setup_ok else 96
        jobs.append({"name":name,"shard":i,"ms":r["ms"] if r else None,"rc":rc,"tail":(r["out"][-400:] if r else json.dumps(j)[:400])})
    s["setupMs"]=rs[0]["ms"] if rs else None; s["setupOut"]=rs[0]["out"][-300:] if rs else None; s["wasmMiB"]=j.get("isolate",{}).get("wasmMiB"); s["error"]=j.get("error")
for n,v in memo_hits.items(): jobs.append({**v,"name":n,"shard":-1,"memo":"HIT"})
if MEMO:
    fills=[x for x in jobs if x.get("memo")!="HIT" and x["rc"]==0]
    th=[threading.Thread(target=memo_put,args=(keys[x["name"]],{"rc":0,"ms":x["ms"],"tail":x["tail"][-300:]})) for x in fills]
    for t in th: t.start()
    for t in th: t.join()
    import collections; print("memo fills", collections.Counter(fill_st.values()), flush=True)
wall_total=time.time()-tm0
json.dump({"label":lab,"wallTotal":wall_total,"memoHits":len(memo_hits),"memoMiss":sum(len(x) for x in shards),"memoFills":dict(collections.Counter(fill_st.values())) if MEMO else {},"sha":SHA,"wall":wall,"shards":res,"jobs":jobs},open(f"{W}/{lab}.json","w"),indent=1)
ok=sum(1 for x in jobs if x["rc"]==0); bad=[x for x in jobs if x["rc"]!=0]
ev=sorted([(s["start"],1) for s in res]+[(s["end"],-1) for s in res]); cur=peak=0
for _,d in ev: cur+=d; peak=max(peak,cur)
print("fsMax MB", round(max(s["fsMax"] for s in res)/1e6,1), "bufPeak MB", round(max(s["bufPeak"] for s in res)/1e6,1), "reroutes", sum(len(s["reroutes"]) for s in res), "recycles", sum((s["recycles"] or 0) for s in res), "peakVMs", peak, "setupFails", sum(1 for s in res if "setup-ok" not in (s["setupOut"] or "")))
print(f"{lab}: TOTAL {wall_total:.1f}s (memo lookup+run+fill) run-wall {wall:.1f}s memoHits {len(memo_hits)} shards {len(shards)} jobs {len(jobs)} pass {ok} fail {len(bad)} shardsWithResetOrRecycle {resets}")
print("wasmMiB", sorted(set(str(s['wasmMiB']) for s in res)), "errors", [s["error"] for s in res if s["error"]][:5])
print("setup ms max", max((s["setupMs"] or 0) for s in res), "shard end max", max(s["end"] for s in res))
for x in sorted(jobs,key=lambda x:-(x["ms"] or 0))[:8]: print(" slow",x["name"],x["ms"],x["rc"])
for x in bad: print(" FAIL",x["name"],x["rc"],x["tail"][-300:].replace("\n"," | "))
sys.exit(1 if bad else 0)
