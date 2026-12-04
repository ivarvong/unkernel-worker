import subprocess as sp, time, shutil, os, hashlib, statistics as st
# Inputs copied to the container's own filesystem (/w) so the bind mount is not on the timed path.
os.makedirs("/w",exist_ok=True); shutil.copy("/in/payload-1mb.json","/w/"); shutil.copy("/in/tree.tgz","/w/"); os.chdir("/w")
sp.run(["gcc","-O2","-o","sc","/in/sc.c"],check=True)
for f in ["payload-1mb.json","tree.tgz"]: print(f, os.path.getsize(f), hashlib.sha256(open(f,"rb").read()).hexdigest()[:16])
print(sp.run(["jq","--version"],capture_output=True,text=True).stdout.strip(), sp.run(["bsdtar","--version"],capture_output=True,text=True).stdout.strip())
def tree_sha():
  return sp.run("cd x && find tree -type f | sort | xargs sha256sum | sha256sum | cut -c1-16",shell=True,capture_output=True,text=True).stdout.strip()
R={"jq":[], "tarx":[], "tarc":[], "getppid_us":[]}
for i in range(3):
  t=time.perf_counter(); out=sp.run(["jq",".","payload-1mb.json"],capture_output=True,check=True).stdout; R["jq"].append(time.perf_counter()-t); sha=hashlib.sha256(out).hexdigest()[:16]
  shutil.rmtree("x",ignore_errors=True); os.mkdir("x")
  t=time.perf_counter(); sp.run(["bsdtar","--no-xattrs","-xzf","tree.tgz","-C","x"],check=True); R["tarx"].append(time.perf_counter()-t)
  t=time.perf_counter(); sp.run(["bsdtar","czf","t2.tgz","-C","x","tree"],check=True); R["tarc"].append(time.perf_counter()-t)
  R["getppid_us"].append(float(sp.run(["./sc","2000000"],capture_output=True,text=True).stdout))
  print(i, "jq_sha", sha, "tree_sha", tree_sha(), "files", sum(len(f) for _,_,f in os.walk("x")), "t2_bytes", os.path.getsize("t2.tgz"), {k: round(v[-1],4) for k,v in R.items()})
print("median", {k: round(st.median(v),4) for k,v in R.items()})
