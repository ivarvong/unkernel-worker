#!/usr/bin/env python3
# aot.py TAG PROG REPS [args...] -> POST /aot, saves raw/TAG.json, prints per-rep summary + HTTP wall
import sys, json, os, time, urllib.request, subprocess
URL = "https://unkernel-aot2.ivar-individual-account.workers.dev"
W = os.path.dirname(os.path.abspath(__file__))
env = dict(l.strip().split("=", 1) for l in open(os.path.join(W, ".env")) if "=" in l)
AT = subprocess.run(["cloudflared", "access", "token", "-app=" + URL], capture_output=True, text=True).stdout.strip()
H = {"authorization": "Bearer " + env["RUN_TOKEN"], "user-agent": "curl/8.7.1", "cf-access-token": AT, "content-type": "application/json"}
tag, prog, reps, args = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4:]
r = urllib.request.Request(URL + "/aot", data=json.dumps({"prog": prog, "args": args, "reps": reps}).encode(), method="POST", headers=H)
t = time.time()
try:
    with urllib.request.urlopen(r, timeout=900) as f: txt = f.read().decode()
except urllib.error.HTTPError as e: txt = e.read().decode()
s = time.time() - t
open(os.path.join(W, "raw", tag + ".json"), "w").write(txt)
j = json.loads(txt)
print(f"== {tag} http {s:.3f}s wallMs={j.get('wallMs')} iso={j.get('isolate')} isolateRun={j.get('isolateRun')} err={str(j.get('error'))[:300]}")
for i, x in enumerate(j.get("reps", [])):
    print(f"  [{i}] code={x['code']} dateMs={x['dateMs']} perfMs={round(x['perfMs'],1)} err={str(x['error'])[:200]} st={json.dumps(x['st'])[:160]} out={x['out'].strip()!r}")
