#!/usr/bin/env python3
# mk.py <name> <mib> <dropCaches 1|0> [NODE_OPTIONS]: source vm = disk-only clone of pi2 at <mib> MiB guest RAM, cold boot + pistart, one warm-up prompt, guest probe, warm image <name>.
import json, os, subprocess, sys, time
W = os.environ.get("VMMEM_DIR", os.getcwd()); os.chdir(W); sys.path.insert(0, W); from s3 import S
os.environ["PROD"] = "1"; os.environ["TMPDIR"] = W + "/tmp"
name, mib, drop = sys.argv[1], int(sys.argv[2]), sys.argv[3] == "1"; no = sys.argv[4] if len(sys.argv) > 4 else ""
def tr(*a):
    t = time.time(); p = subprocess.run(["python3", "tr.py", *a], capture_output=True, text=True)
    r = json.loads(p.stdout.strip().splitlines()[-1]) if p.stdout.strip() else {"err": p.stderr[-300:]}
    r["clientS"] = round(time.time() - t, 1); open("mk.ndjson", "a").write(json.dumps({"image": name, **r}) + "\n"); return r
src = f"src{name}"
tr("post", f"d-{src}", "/warm/pi2/clone", json.dumps({"vm": src, "diskOnly": mib}))
env = f"NODE_OPTIONS='{no}' " if no else ""
tr("exec", f"P-{src}", src, f"{env}sh ~/pistart.sh; cat /proc/meminfo | head -3", "0")
tr("exec", f"W-{src}", src, f"sh ~/ask.sh 'Say hello in five words'; {S}", "1")
pre = os.environ.get("PRE", "")
if pre: tr("exec", f"Z-{src}", src, pre + f"; {S}", "0")
tr("post", f"m-{name}", f"/warm/{name}", json.dumps({"vm": src, "dropCaches": drop}))
