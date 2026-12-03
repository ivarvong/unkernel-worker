import json,glob,os,re,statistics as st
W=os.path.dirname(os.path.abspath(__file__)); R={}
out=open(W+"/suite1b.out").read()
for m in re.finditer(r"== (\S+) http ([0-9.]+)s", out): R[m.group(1)]=float(m.group(2))
if os.path.exists(W+"/ijq.out"):
  for m in re.finditer(r"== (\S+) http ([0-9.]+)s", open(W+"/ijq.out").read()): R[m.group(1)]=float(m.group(2))
def med(k): v=[R[f"{k}-{r}"] for r in (1,2,3) if f"{k}-{r}" in R]; return (st.median(v) if v else None, v)
for k in ["b-base","b-basep","b-sys0","b-sys2m","b-njq","b-ijq","b-ntx","b-itx","b-ntc","b-itc"]: print(k, med(k))
resets=[]
for f in sorted(glob.glob(W+"/raw/*.json"), key=os.path.getmtime):
  try: j=json.load(open(f))
  except Exception: continue
  n=sum('isolate exceeded its memory limit' in l for l in j.get("logs",[]))
  if n: resets.append(os.path.basename(f))
print("requests with isolate-memory-reset logs:", resets)
