import subprocess as sp, time, shutil, os, hashlib, statistics as st
O="/Users/ivar/.pi/agent/work/2026-12-03-unkernel-prod-kwnative/wl"; R={"jq":[], "tarx":[], "tarc":[], "getppid_us":[]}
for i in range(3):
  t=time.perf_counter(); out=sp.run(["jq",".",O+"/payload-1mb.json"],capture_output=True,check=True).stdout; R["jq"].append(time.perf_counter()-t); sha=hashlib.sha256(out).hexdigest()[:16]
  shutil.rmtree("x",ignore_errors=True); os.mkdir("x")
  t=time.perf_counter(); sp.run(["bsdtar","xzf",O+"/tree.tgz","-C","x"],check=True); R["tarx"].append(time.perf_counter()-t)
  t=time.perf_counter(); sp.run(["bsdtar","czf","t2.tgz","-C","x","tree"],check=True); R["tarc"].append(time.perf_counter()-t)
  R["getppid_us"].append(float(sp.run(["./sc","2000000"],capture_output=True,text=True).stdout))
  print(i, sha, {k: round(v[-1],4) for k,v in R.items()})
print("median", {k: round(st.median(v),4) for k,v in R.items()})
