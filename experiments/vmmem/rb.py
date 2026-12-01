#!/usr/bin/env python3
# rb.py <tag> <rounds> <variant,...> [idle]: per round, per variant: clone <image> (range) -> vm, A (warm-up, traced), setup (untraced),
# B (traced, guest probe before/after), optional C after <idle> s (traced). One NDJSON line per B/C into r3.ndjson.
import json, os, subprocess, sys, time
W = os.environ.get("VMMEM_DIR", os.getcwd()); os.chdir(W)
sys.path.insert(0, W); from s3 import S, parse
os.environ["PROD"] = "1"; os.environ["TMPDIR"] = W + "/tmp"
ZR = "echo 48M | doas tee /sys/block/zram0/disksize >/dev/null && doas mkswap /dev/zram0 >/dev/null && doas swapon -p 10 /dev/zram0"
V = {
  "base": ("pi2", "true"),
  "swp1": ("pi2", "doas sysctl -w vm.swappiness=1"),
  "swp10": ("pi2", "doas sysctl -w vm.swappiness=10"),
  "zonly": ("pi2", ZR + " && doas swapoff /data/swapfile"),
  "m112": ("pi112", "true"), "m128": ("pi128", "true"), "n96": ("pn96", "true"), "k112": ("pk112", "true"),
  "k112z": ("pk112", ZR + " && doas swapoff /data/swapfile"), "m112z": ("pi112", ZR + " && doas swapoff /data/swapfile"),
  "m128z": ("pi128", ZR + " && doas swapoff /data/swapfile"), "z128": ("pz128", "true"), "m128rt": ("pi128", "true", '{"range":true,"fill":false,"readThrough":true}'),
}
tag, rounds, vs = sys.argv[1], int(sys.argv[2]), sys.argv[3].split(",")
idle = int(sys.argv[4]) if len(sys.argv) > 4 else 0
for v in vs: assert v in V, v
def tr(*a):
    p = subprocess.run(["python3", "tr.py", *a], capture_output=True, text=True); return json.loads(p.stdout.strip().splitlines()[-1]) if p.stdout.strip() else {"err": p.stderr[-300:]}
ASK = "sh ~/ask.sh 'Say hello in five words'"
for i in range(1, rounds + 1):
    for v in vs:
        img, setup = V[v][0], V[v][1]; vm = f"{tag}{v}{i}"
        c = tr("clone", f"c-{vm}", img, vm, V[v][2] if len(V[v]) > 2 else '{"range":true,"fill":false,"readThrough":false}')
        rec = {"tag": tag, "variant": v, "vm": vm, "i": i, "at": time.strftime("%H:%M:%SZ", time.gmtime()), "clone": {k: c.get(k) for k in ("http", "ok", "failed", "ms", "copyMs", "clientWallMs")}}
        if c.get("ok") is not True:
            open("r3.ndjson", "a").write(json.dumps({**rec, "prompt": "X"}) + "\n"); continue
        a = tr("exec", f"A-{vm}", vm, f"{S}; {ASK}; {S}", "1")
        open("r3.ndjson", "a").write(json.dumps({**rec, "prompt": "A", **a, **parse(f"raw/A-{vm}.ndjson")}) + "\n")
        s = tr("exec", f"S-{vm}", vm, setup + "; cat /proc/swaps; sysctl vm.swappiness", "0")
        b = tr("exec", f"B-{vm}", vm, f"{S}; {ASK}; {S}", "1")
        open("r3.ndjson", "a").write(json.dumps({**rec, "prompt": "B", "setupHttp": s.get("http"), **b, **parse(f"raw/B-{vm}.ndjson")}) + "\n")
        if idle:
            time.sleep(idle)
            cc = tr("exec", f"C-{vm}", vm, f"{S}; {ASK}; {S}", "1")
            open("r3.ndjson", "a").write(json.dumps({**rec, "prompt": "C", **cc, **parse(f"raw/C-{vm}.ndjson")}) + "\n")
open("r3.ndjson", "a").write(json.dumps({"tag": tag, "done": 1}) + "\n")
