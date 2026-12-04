#!/usr/bin/env python3
# py.py TAG JSONBODY : POST /aot/py on unkernel-aot2, save raw/TAG.json, print a one-line summary (HTTP wall incl.)
import sys, json, os, time, urllib.request, urllib.error, subprocess, hashlib, re
URL = "https://unkernel-aot2.ivar-individual-account.workers.dev"
W = os.path.dirname(os.path.abspath(__file__))
env = dict(l.strip().split("=", 1) for l in open(os.path.join(W, ".env")) if "=" in l)
AT = subprocess.run(["cloudflared", "access", "token", "-app=" + URL], capture_output=True, text=True).stdout.strip()
tag, body = sys.argv[1], sys.argv[2].encode()
r = urllib.request.Request(URL + "/aot/py", data=body, method="POST", headers={"authorization": "Bearer " + env["RUN_TOKEN"], "user-agent": "curl/8.7.1", "cf-access-token": AT, "content-type": "application/json"})
t = time.time()
try: resp = urllib.request.urlopen(r, timeout=300); st = resp.status; raw = resp.read()
except urllib.error.HTTPError as e: st = e.code; raw = e.read()
http = time.time() - t
open(os.path.join(W, "raw", tag + ".json"), "wb").write(raw)
try: j = json.loads(raw)
except Exception: print(f"== {tag} http {http:.2f}s status {st} body {raw[:300]!r}"); sys.exit(1)
reps = j.get("reps", [])
def sh(rp):
    m = re.search(r"repr=(\[.*\])", rp.get("stdout", "")); return hashlib.sha256(m.group(1).encode()).hexdigest()[:12] if m else None
print(f"== {tag} status {st} http {http:.2f}s wallMs {j.get('wallMs')} iso {j.get('isolate')} run {j.get('isolateRun')} born {j.get('isolateBornMs')} ver {str(j.get('version'))[:8]} err {str(j.get('error'))[:300]}")
for rp in reps: print(f"   code {rp['code']} dateMs {rp['dateMs']} err {str(rp['error'])[:200]} out {rp['stdout'][:120]!r} errout {rp['stderr'][-160:]!r} sha {sh(rp)} peak {rp['stats'].get('peakMmap')}")
