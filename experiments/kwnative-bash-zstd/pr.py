#!/usr/bin/env python3
# pr.py run VM TAG CMD...   -> POST /run/VM (memoryMiB 64), saves raw/TAG.json, prints per-cmd ms/code/out tail + isolate
# pr.py put VM LOCAL GUESTPATH
import sys, json, os, time, urllib.request
URL = "https://unkernel-aot2.ivar-individual-account.workers.dev"
W = os.path.dirname(os.path.abspath(__file__))
env = dict(l.strip().split("=", 1) for l in open(os.path.join(W, ".env")) if "=" in l)
import subprocess
AT = subprocess.run(["cloudflared", "access", "token", "-app=" + URL], capture_output=True, text=True).stdout.strip()
H = {"authorization": "Bearer " + env["RUN_TOKEN"], "user-agent": "curl/8.7.1", "cf-access-token": AT}
def req(method, path, body, ctype):
    r = urllib.request.Request(URL + path, data=body, method=method, headers={**H, "content-type": ctype})
    t = time.time()
    with urllib.request.urlopen(r, timeout=900) as f: return f.read().decode(), time.time() - t
op, vm = sys.argv[1], sys.argv[2]
if op == "put":
    txt, s = req("PUT", f"/run/{vm}/file?path={sys.argv[4]}", open(sys.argv[3], "rb").read(), "application/octet-stream")
    print("put", sys.argv[4], round(s, 2), "s", txt[-160:]); sys.exit(0 if '"code":0' in txt else 1)
tag, cmds = sys.argv[3], sys.argv[4:]
txt, s = req("POST", f"/run/{vm}", json.dumps({"cmds": cmds, "memoryMiB": int(os.environ.get("MEM", "16")), "swap": int(os.environ.get("SWAP", "0")), "timeoutSec": 600, "outMax": 20000}).encode(), "application/json")
open(os.path.join(W, "raw", tag + ".json"), "w").write(txt)
j = json.loads(txt)
iso = j.get("isolate", {})
open(os.path.join(W, "timings.ndjson"), "a").write(json.dumps({"tag": tag, "http": round(s, 3), "iso": iso.get("id"), "isolateRun": j.get("isolateRun"), "recycles": j.get("recycles"), "n": len(cmds), "codes": [r.get("code") for r in j.get("results", [])]}) + "\n")
ml = sum("exceeded its memory limit" in str(l) for l in j.get("logs", []))
print(f"== {tag} http {s:.2f}s mem={j.get('memoryMiB')} asked={j.get('memoryAsked')} boot={j.get('bootMs')} iso={iso.get('id')} isolateRun={j.get('isolateRun')} recycles={j.get('recycles')} replays={j.get('replays')} synced={j.get('synced')} saveErrors={j.get('disk', {}).get('saveErrors')} memLimitLogs={ml} err={str(j.get('error'))[:200]}")
for i, r in enumerate(j.get("results", [])):
    o = str(r.get("out", "")).strip().replace("\n", " | ")
    runs = [(x.get("argv0"), x.get("end"), x.get("code"), x.get("memEnd")) for x in (r.get("wasmExec") or {}).get("runs", []) if isinstance(x, dict)]
    print(f"  [{i}] ms={r.get('ms')} code={r.get('code')} runs={runs} out={o[-300:]}")
