#!/usr/bin/env python3
# fanout.py TAG [SHARDS.json]: run each shard of networkx's suite in its own 64 MiB VM (py7sNN) in parallel via pr.py; wall = first send -> last reply
import json, sys, subprocess, time, re, glob, os
os.chdir(os.path.dirname(os.path.abspath(__file__))); os.environ["TMPDIR"] = os.getcwd() + "/tmp"
T = sys.argv[1]; sh = json.load(open(sys.argv[2] if len(sys.argv) > 2 else "shards32.json"))
ps = []; s = time.time()
for i, args in enumerate(sh):
    V = f"py7s{i:02d}"
    C = ("cd /data/sp/networkx && PYTHONPATH=/data/shim:/data/sp /data/py/bin/python3 -B -m pytest -q -p no:cacheprovider --rootdir=. --doctest-modules --durations=10 "
         + " ".join("'" + a + "'" for a in args) + " > /data/sp/pt.out 2>&1; rc=$?; grep -E '(passed|failed|error)' /data/sp/pt.out | tail -3; grep -E '^(FAILED|ERROR) ' /data/sp/pt.out | head -5; exit $rc")
    ps.append(subprocess.Popen(["./pr.py", "run", V, f"{T}-{V}", "sudo sh /data/wasm/install.sh >/dev/null", C], stdout=open(f"raw/{T}-{V}.txt", "w"), stderr=subprocess.STDOUT))
for p in ps: p.wait()
e = time.time()
tot = {"passed": 0, "skipped": 0, "xfailed": 0, "failed": 0, "error": 0, "errors": 0}; codes = []; se = rec = ml = 0; isos = set(); fresh = 0; mx = []
for i in range(len(sh)):
    j = json.load(open(f"raw/{T}-py7s{i:02d}.json")); r = j.get("results", [])
    c = r[1].get("code") if len(r) > 1 else None; codes.append(c); out = str(r[1].get("out", "")) if len(r) > 1 else str(j.get("error"))
    line = [l for l in out.splitlines() if re.search(r" in [\d.]+s", l)]
    for n, k in re.findall(r"(\d+) (passed|skipped|xfailed|failed|errors?)", line[-1] if line else ""): tot[k] += int(n)
    se += (j.get("disk") or {}).get("saveErrors") or 0; rec += (j.get("recycles") or 0) + (j.get("replays") or 0)
    ml += sum("exceeded its memory limit" in str(l) for l in j.get("logs", [])); isos.add((j.get("isolate") or {}).get("id")); fresh += j.get("isolateRun") == 1
    if c != 0: print(" shard", i, "code", c, out[-400:])
http = [json.loads(l)["http"] for l in open("timings.ndjson") if json.loads(l)["tag"].startswith(T + "-")]
res = {"tag": T, "wall_s": round(e - s, 3), "shards": len(sh), **tot, "codes_nonzero": sum(c != 0 for c in codes), "saveErrors": se, "memLimitLogs": ml, "recycles_replays": rec, "isolates": len(isos), "freshIsolates": fresh, "maxShardHttp": max(http) if http else None, "rc": 0 if all(c == 0 for c in codes) else 1}
print(json.dumps(res)); open("fanout.ndjson", "a").write(json.dumps(res) + "\n"); sys.exit(res["rc"])
