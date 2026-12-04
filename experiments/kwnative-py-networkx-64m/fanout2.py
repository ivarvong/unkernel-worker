#!/usr/bin/env python3
# fanout2.py TAG NSHARDS K: networkx 3.7 suite over NSHARDS VMs (py8sNN, 64 MiB guest), each shard = sequential pytest processes of <=K args
# (one python3.kwlibc.wasm per chunk, so each process collects few modules). DESEL items are deselected everywhere (memory-infeasible, see RESULT.md).
import json, sys, subprocess, time, re, os
os.chdir(os.path.dirname(os.path.abspath(__file__))); os.environ["TMPDIR"] = os.getcwd() + "/tmp"
T, N, K = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]); sh = json.load(open(f"shards{N}.json"))
DESEL = ["readwrite/tests/test_sparse6.py::TestWriteSparse6::test_very_large_empty_graph",
         "algorithms/connectivity/edge_augmentation.py::networkx.algorithms.connectivity.edge_augmentation.complement_edges"]
VMS = open("vms.txt").read().split() if os.path.exists("vms.txt") else [f"py8s{i:02d}" for i in range(N)]
PT = "PYTHONPATH=/data/shim:/data/sp /data/py/bin/python3 -B -m pytest -q -p no:cacheprovider --rootdir=. --doctest-modules " + " ".join("--deselect '" + d + "'" for d in DESEL)
ps = []; s = time.time()
for i, args in enumerate(sh):
    V = VMS[i]; ch = [args[k:k + K] for k in range(0, len(args), K)]
    C = "cd /data/sp/networkx && RC=0; " + " ".join(
        f"{PT} {' '.join(chr(39) + a + chr(39) for a in c)} > /tmp/pt{k}.out 2>&1; r=$?; echo \"C{k} rc=$r $(tail -1 /tmp/pt{k}.out)\"; grep -E '^(FAILED|ERROR) ' /tmp/pt{k}.out | head -5; [ $r -ne 0 ] && [ $r -ne 5 ] && RC=$r;"
        for k, c in enumerate(ch)) + " exit $RC"
    ps.append(subprocess.Popen(["./pr.py", "run", V, f"{T}-{V}", "sudo sh /data/wasm/install.sh >/dev/null", C], stdout=open(f"raw/{T}-{V}.txt", "w"), stderr=subprocess.STDOUT))
for p in ps: p.wait()
e = time.time()
tot = dict.fromkeys(["passed", "skipped", "xfailed", "failed", "error", "errors", "deselected", "xpassed"], 0); codes = []; se = rec = ml = 0; isos = set(); mem = []; nproc = 0
for i in range(len(sh)):
    j = json.load(open(f"raw/{T}-{VMS[i]}.json")); r = j.get("results", [])
    c = r[1].get("code") if len(r) > 1 else None; codes.append(c); out = str(r[1].get("out", "")) if len(r) > 1 else str(j.get("error"))
    for line in re.findall(r"^C\d+ rc=.*$", out, re.M):
        for n, k in re.findall(r"(\d+) (passed|skipped|xfailed|xpassed|failed|deselected|errors?)", line): tot[k] += int(n)
    runs = [x for rr in r for x in (rr.get("wasmExec") or {}).get("runs", []) if isinstance(x, dict) and "python3" in str(x.get("argv0"))]
    nproc += len(runs); mem += [x.get("memEnd") or 0 for x in runs]
    se += (j.get("disk") or {}).get("saveErrors") or 0; rec += (j.get("recycles") or 0) + (j.get("replays") or 0)
    ml += sum("exceeded its memory limit" in str(l) for l in j.get("logs", [])); isos.add((j.get("isolate") or {}).get("id"))
    if c != 0 or j.get("error"): print(" shard", i, "code", c, str(j.get("error"))[:120], out[-300:])
res = {"tag": T, "wall_s": round(e - s, 3), "shards": len(sh), "K": K, **tot, "codes_nonzero": sum(c != 0 for c in codes), "saveErrors": se, "memLimitLogs": ml, "recycles_replays": rec,
       "isolates": len(isos), "pyProcs": nproc, "memEndMax": max(mem) if mem else None, "rc": 0 if all(c == 0 for c in codes) and se == 0 and ml == 0 else 1}
print(json.dumps(res)); open("fanout.ndjson", "a").write(json.dumps(res) + "\n"); sys.exit(res["rc"])
