#!/usr/bin/env python3
# wb.py MB KIB [drop]: POST /run/wbench1/wbench (scratch DO, not kwn64); prints reply and wall
import sys, json, os, time, urllib.request, subprocess
URL = "https://unkernel-aot2.ivar-individual-account.workers.dev"; W = os.path.dirname(os.path.abspath(__file__))
env = dict(l.strip().split("=", 1) for l in open(os.path.join(W, ".env")) if "=" in l)
AT = subprocess.run(["cloudflared", "access", "token", "-app=" + URL], capture_output=True, text=True).stdout.strip()
q = f"mb={sys.argv[1]}&kib={sys.argv[2]}" + ("&drop=1" if len(sys.argv) > 3 else "")
r = urllib.request.Request(URL + "/run/wbench1/wbench?" + q, data=b"", method="POST", headers={"authorization": "Bearer " + env["RUN_TOKEN"], "user-agent": "curl/8.7.1", "cf-access-token": AT})
t = time.time(); out = urllib.request.urlopen(r, timeout=300).read().decode(); print(round(time.time() - t, 2), q, out)
