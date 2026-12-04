#!/usr/bin/env python3
# drive.py <repo-dir-name> <job> [fanout=64]: upload src pack/idx, plan, fan out buckets, assemble, download, verify-pack, fsck
import json, os, sys, time, subprocess, glob, concurrent.futures as cf
W = os.path.expanduser("~/.pi/agent/work/2026-12-03-unkernel-repack64-prod"); os.environ["TMPDIR"] = W + "/tmp"
U = "https://unkernel-repack.ivar-individual-account.workers.dev"
name, job = sys.argv[1], sys.argv[2]; fan = int(sys.argv[3]) if len(sys.argv) > 3 else 64
tok = open(W + "/secrets.env").read().strip().split("=", 1)[1]
AT = subprocess.run(["cloudflared", "access", "token", "-app=" + U], capture_output=True, text=True).stdout.strip()
hdr = W + "/tmp/h.txt"; open(hdr, "w").write(f"authorization: Bearer {tok}\ncf-access-token: {AT}\n"); os.chmod(hdr, 0o600)
R = W + f"/raw/{job}"; os.makedirs(R, exist_ok=True)
log = open(R + "/drive.log", "a")
def P(*a):
    s = " ".join(str(x) for x in a); print(s, flush=True); log.write(s + "\n"); log.flush()
def curl(method, path, out, data=None):
    cmd = ["curl", "-sS", "-m", "1200", "-X", method, U + path, "-H", "@" + hdr, "-o", out, "-w", "%{http_code}"]
    if data: cmd += ["--data-binary", "@" + data, "-H", "content-type: application/octet-stream"]
    t = time.time(); r = subprocess.run(cmd, capture_output=True, text=True); return r.stdout.strip(), time.time() - t, r.stderr[-300:]
g = os.path.realpath(W + f"/repos/{name}.git")
src = [f for f in glob.glob(g + "/objects/pack/pack-*") if f.endswith((".pack", ".idx"))]
if "noupload" not in sys.argv:
    t = time.time()
    for f in sorted(src):
        code, s, e = curl("PUT", f"/r64/{job}/src/{os.path.basename(f)}", R + "/put.json", f); P("put", os.path.basename(f), os.path.getsize(f), code, f"{s:.1f}s", e)
        assert code == "200", open(R + "/put.json").read()
    P(f"upload_s {time.time()-t:.1f}")
T0 = time.time()
code, s, e = curl("POST", f"/r64/{job}/plan", R + "/plan.json"); d = json.load(open(R + "/plan.json"))
P("plan", code, f"{s:.1f}s", "rc", d.get("code"), "peak", d.get("peakPages"), "isolate", d.get("isolate"), d.get("stderr", "")[-700:], d.get("trap") or "", d.get("io"))
assert code == "200"
n = 256 // fan; ranges = [(i, min(256, i + n)) for i in range(0, 256, n)]
def one(r):
    a, b = r; code, s, e = curl("POST", f"/r64/{job}/bucket/{a}/{b}", R + f"/bucket{a:03d}.json")
    try: d = json.load(open(R + f"/bucket{a:03d}.json"))
    except Exception: d = {"raw": open(R + f"/bucket{a:03d}.json").read()[:400]}
    return a, b, code, s, d
TB = time.time(); res = []
with cf.ThreadPoolExecutor(max_workers=fan) as ex:
    for a, b, code, s, d in ex.map(one, ranges):
        res.append((a, b, code, s, d))
        P("bucket", a, b, code, f"{s:.1f}s", "rc", d.get("code"), "peak", d.get("peakPages"), "iso", d.get("isolate"), "run", d.get("isolateRun"), "q", d.get("queuedMs"), "colo", d.get("colo"), (d.get("stderr") or "").strip()[-200:], d.get("trap") or "", d.get("raw", ""), json.dumps(d.get("io")))
bwall = time.time() - TB
ok = all(c == "200" for _, _, c, _, _ in res)
isos = sorted(set(d.get("isolate") for *_, d in res if d.get("isolate")))
P(f"buckets_wall_s {bwall:.1f} requests {len(res)} ok {ok} isolates {len(isos)} max_peak {max((d.get('peakPages') or 0) for *_, d in res)}")
assert ok
code, s, e = curl("POST", f"/r64/{job}/assemble", R + "/assemble.json"); d = json.load(open(R + "/assemble.json"))
P("assemble", code, f"{s:.1f}s", "rc", d.get("code"), "peak", d.get("peakPages"), d.get("stdout"), d.get("stderr", "")[-400:], d.get("renames"), d.get("trap") or "")
assert code == "200"
total = time.time() - T0; P(f"prod_total_s {total:.1f} (plan+buckets+assemble, excl upload)")
pk = d["stdout"].strip(); O = W + f"/prod/{job}"; os.makedirs(O, exist_ok=True)
for ext in ("pack", "idx"):
    code, s, e = curl("GET", f"/r64/{job}/out/tmp.{ext}", O + f"/{pk}.{ext}"); P("get", ext, code, os.path.getsize(O + f"/{pk}.{ext}"), f"{s:.1f}s")
vp = subprocess.run(["git", "verify-pack", "-v", O + f"/{pk}.idx"], capture_output=True, text=True)
open(R + "/vp.tail", "w").write("\n".join(vp.stdout.strip().splitlines()[-3:]) + "\n" + vp.stderr)
P("verify-pack rc", vp.returncode, vp.stdout.strip().splitlines()[-3:] if vp.stdout else vp.stderr[-300:])
f = W + f"/tmp/fsck-{job}"; subprocess.run(["rm", "-rf", f]); os.makedirs(f + "/objects/pack"); os.makedirs(f + "/objects/info")
subprocess.run(f"cp -R '{g}/HEAD' '{g}/config' '{g}/refs' '{f}/' && ( [ ! -f '{g}/packed-refs' ] || cp '{g}/packed-refs' '{f}/' ) && cp '{O}/{pk}'.* '{f}/objects/pack/'", shell=True, check=True)
fs = subprocess.run(["git", "--git-dir=" + f, "fsck", "--full", "--no-dangling"], capture_output=True, text=True)
open(R + "/fsck.txt", "w").write(fs.stdout + fs.stderr)
cnt = subprocess.run(["git", "--git-dir=" + f, "count-objects", "-v"], capture_output=True, text=True).stdout
P("fsck rc", fs.returncode, "lines", len((fs.stdout + fs.stderr).splitlines()), cnt.replace("\n", " "))
subprocess.run(["rm", "-rf", f])
json.dump({"repo": name, "job": job, "fan": fan, "prod_total_s": total, "buckets_wall_s": bwall, "isolates": len(isos), "pack": pk, "pack_bytes": os.path.getsize(O + f"/{pk}.pack"), "vp_rc": vp.returncode, "fsck_rc": fs.returncode}, open(R + "/summary.json", "w"))
