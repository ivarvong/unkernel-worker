#!/usr/bin/env python3
# client.py run VM TAG CMD...: POST /run/VM (memoryMiB 64) to the deployed Worker at $UK_URL, save raw/TAG.json,
# print per-command ms/code/out and the isolate fields. Extra request headers your deployment needs (JSON object) go
# in $UK_HEADERS. The *.out files in this folder are this script's output from the prod runs.
import sys, json, os, time, urllib.request
URL = os.environ["UK_URL"].rstrip("/")
H = {"user-agent": "curl/8.7.1", **json.loads(os.environ.get("UK_HEADERS", "{}"))}
W = os.path.dirname(os.path.abspath(__file__))
def req(method, path, body, ctype):
    r = urllib.request.Request(URL + path, data=body, method=method, headers={**H, "content-type": ctype})
    t = time.time()
    with urllib.request.urlopen(r, timeout=900) as f: return f.read().decode(), time.time() - t
vm, tag, cmds = sys.argv[2], sys.argv[3], sys.argv[4:]
txt, s = req("POST", f"/run/{vm}", json.dumps({"cmds": cmds, "memoryMiB": 64, "timeoutSec": 600, "outMax": 20000}).encode(), "application/json")
open(os.path.join(W, "raw", tag + ".json"), "w").write(txt)
j = json.loads(txt)
iso = j.get("isolate", {})
ml = sum("exceeded its memory limit" in str(l) for l in j.get("logs", []))
print(f"== {tag} http {s:.2f}s mem={j.get('memoryMiB')} iso={iso.get('id')} isolateRun={j.get('isolateRun')} recycles={j.get('recycles')} replays={j.get('replays')} synced={j.get('synced')} saveErrors={j.get('disk', {}).get('saveErrors')} memLimitLogs={ml} err={str(j.get('error'))[:200]}")
for i, r in enumerate(j.get("results", [])):
    o = str(r.get("out", "")).strip().replace("\n", " | ")
    runs = [(x.get("argv0"), x.get("end"), x.get("code"), x.get("memEnd")) for x in (r.get("wasmExec") or {}).get("runs", []) if isinstance(x, dict)]
    print(f"  [{i}] ms={r.get('ms')} code={r.get('code')} runs={runs} out={o[-300:]}")
