#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# drive.py <bare-repo-dir> <job> [fanout=64] [noupload] [planonly]: run repack64 on the worker end to end.
#   upload src pack/idx (multipart over 90 MiB) [+ refs.txt], plan, fan out bucket requests (worker/sched.py), assemble,
#   download, git verify-pack -v, git fsck --full. Writes <R64_OUT>/raw/<job>/ (replies, drive.log, summary.json) and
#   <R64_OUT>/prod/<job>/ (the pack). Exit 0 only if every step passed.
# Env: PLANK (default 1: one plan request; 2..64: K parallel plan/scan requests + plan/merge), R64_URL (worker origin, required), R64_TOKEN_FILE (file holding RUN_TOKEN, required), R64_HEADERS (optional file of
#   extra "name: value" request header lines), R64_OUT (default ./r64-out), REFS (refs.txt for plan?gc=1), NOFSCK=1.
# Retries (bucket, assemble, download): at most RETRIES = 3 attempts per request, backoff 5 s / 15 s x jitter [0.5, 1.5),
# and only for a transient failure: curl error / timeout (HTTP 000), a 5xx without a JSON run reply, or a run whose
# io.blockFail shows a block fetch that failed all its tries. A run that fails for any other reason (wrong rc, trap,
# 4xx) is not retried. Retrying is safe: bucket and assemble only read /work and replace whole objects (R2 puts and
# multipart completes are atomic), and their output is deterministic. plan is never retried: it refuses a non-empty
# /work (rc 73), so a failed plan needs a new job name.
import json, os, sys, time, random, subprocess, glob, concurrent.futures as cf
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "worker")); from sched import schedule
U = os.environ["R64_URL"].rstrip("/"); TOK = open(os.environ["R64_TOKEN_FILE"]).read().strip()
OUT = os.path.abspath(os.environ.get("R64_OUT", "r64-out")); os.makedirs(OUT + "/tmp", exist_ok=True); os.environ["TMPDIR"] = OUT + "/tmp"
g, job = os.path.realpath(sys.argv[1]), sys.argv[2]; fan = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3].isdigit() else 64
RETRIES, CURL_MAX_S = 3, 1200
hdr = OUT + f"/tmp/h-{job}.txt"; fd = os.open(hdr, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, (f"authorization: Bearer {TOK}\n" + (open(os.environ["R64_HEADERS"]).read() if os.environ.get("R64_HEADERS") else "")).encode()); os.close(fd)
R = OUT + f"/raw/{job}"; os.makedirs(R, exist_ok=True); log = open(R + "/drive.log", "a")
def P(*a):
    s = " ".join(str(x) for x in a); print(s, flush=True); log.write(s + "\n"); log.flush()
def curl(method, path, out, data=None):
    cmd = ["curl", "-sS", "-m", str(CURL_MAX_S), "-X", method, U + path, "-H", "@" + hdr, "-o", out, "-w", "%{http_code}"]
    if data: cmd += ["--data-binary", "@" + data, "-H", "content-type: application/octet-stream"]
    t = time.time(); r = subprocess.run(cmd, capture_output=True, text=True); return r.stdout.strip() or "000", time.time() - t, r.stderr[-300:]
def reply(fn):
    try: return json.load(open(fn))
    except Exception: return {"raw": open(fn, errors="replace").read()[:400] if os.path.exists(fn) else ""}
def transient(code, d):
    if code == "000": return True
    if code.startswith("5") and "raw" in d: return True   # platform error page, not a run reply
    return bool((d.get("io") or {}).get("blockFail"))
def run(method, path, fn, data=None, label=""):
    """One request with bounded retries on transient failures; returns (code, seconds of the last try, reply, tries)."""
    for i in range(1, RETRIES + 1):
        code, s, e = curl(method, path, fn, data); d = reply(fn)
        if code == "200" or not transient(code, d) or i == RETRIES: return code, s, d, i
        bf = (d.get("io") or {}).get("blockFail"); w = 5 * 3 ** (i - 1) * (0.5 + random.random())
        P("retry", label or path, "try", i, "http", code, "rc", d.get("code"), "curl", e.strip()[-120:], "blockFail", json.dumps(bf)[:300] if bf else "", f"wait {w:.1f}s")
        os.replace(fn, fn + f".try{i}") if os.path.exists(fn) else None; time.sleep(w)
src = [f for f in glob.glob(g + "/objects/pack/pack-*") if f.endswith((".pack", ".idx"))]
assert src, f"no packs in {g}/objects/pack"
if "noupload" not in sys.argv:
    t = time.time()
    for f in sorted(src):
        bn = os.path.basename(f)
        if os.path.getsize(f) <= 90 << 20:
            code, s, e = curl("PUT", f"/r64/{job}/src/{bn}", R + "/put.json", f); P("put", bn, os.path.getsize(f), code, f"{s:.1f}s", e)
            assert code == "200", open(R + "/put.json").read(); continue
        # over the request body limit: R2 multipart across requests, 64 MiB parts (scratch part file in OUT/tmp, deleted)
        code, s, e = curl("POST", f"/r64/{job}/srcmp/{bn}/create", R + "/mp.json"); assert code == "200", open(R + "/mp.json").read()
        uid = json.load(open(R + "/mp.json"))["uploadId"]; parts = []; pf = OUT + f"/tmp/part-{job}.bin"
        with open(f, "rb") as fh:
            n = 0
            while True:
                chunk = fh.read(64 << 20)
                if not chunk: break
                n += 1; open(pf, "wb").write(chunk)
                for _try in range(RETRIES):   # a part PUT replaces the part: safe to repeat
                    code, s, e = curl("PUT", f"/r64/{job}/srcmp/{bn}/{uid}/{n}", R + "/mpp.json", pf)
                    if code == "200": break
                assert code == "200", open(R + "/mpp.json").read()
                parts.append(json.load(open(R + "/mpp.json"))["part"]); P("put part", bn, n, len(chunk), code, f"{s:.1f}s")
        os.remove(pf); json.dump(parts, open(R + "/parts.json", "w"))
        code, s, e = curl("POST", f"/r64/{job}/srcmp/{bn}/{uid}/complete", R + "/put.json", R + "/parts.json")
        P("put", bn, os.path.getsize(f), code, open(R + "/put.json").read().strip()); assert code == "200"
        assert json.load(open(R + "/put.json"))["size"] == os.path.getsize(f)
    if os.environ.get("REFS"):   # GC ref tips for plan?gc=1
        code, s, e = curl("PUT", f"/r64/{job}/src/refs.txt", R + "/put.json", os.environ["REFS"]); P("put refs.txt", os.path.getsize(os.environ["REFS"]), code, open(R + "/put.json").read().strip()); assert code == "200"
    P(f"upload_s {time.time()-t:.1f}")
T0 = time.time(); retried = 0
K = int(os.environ.get("PLANK", "1")); assert K == 1 or (2 <= K <= 64 and not os.environ.get("REFS")), "PLANK is 1 or 2..64, and not with REFS"
peaks = []
if K > 1:   # plan as K parallel slice scans (each in its own BucketShard isolate) + one merge; scans are not retried either
    def scan(i):
        fn = R + f"/plan_scan_{i}.json"; code, s, e = curl("POST", f"/r64/{job}/plan/scan/{i}/{K}", fn); return i, code, s, reply(fn), e
    with cf.ThreadPoolExecutor(max_workers=K) as ex: sres = list(ex.map(scan, range(K)))
    for i, code, s, d, e in sres:
        peaks.append(d.get("peakPages") or 0)
        P("plan-scan", i, code, f"{s:.1f}s", "rc", d.get("code"), "peak", d.get("peakPages"), "iso", d.get("isolate"), "q", d.get("queuedMs"), (d.get("stderr") or "").strip()[-300:], d.get("trap") or "", d.get("raw", ""), json.dumps(d.get("io")))
    scan_s = time.time() - T0; isos = len(set(x[3].get("isolate") for x in sres if x[3].get("isolate")))
    P(f"plan_scan_wall_s {scan_s:.1f} isolates {isos} max_scan_s {max(x[2] for x in sres):.1f}")
    if any(x[1] != "200" or x[3].get("code") != 0 for x in sres): P("FAIL plan-scan (not retried; rerun with a new job name)"); sys.exit(1)
    code, s, e = curl("POST", f"/r64/{job}/plan/merge/{K}", R + "/plan.json")
else:
    code, s, e = curl("POST", f"/r64/{job}/plan" + ("?gc=1" if os.environ.get("REFS") else ""), R + "/plan.json")
d = reply(R + "/plan.json"); plan_s = time.time() - T0; plan_io = d.get("io"); peaks.append(d.get("peakPages") or 0)
P("plan", code, f"{s:.1f}s", f"plan_total_s {plan_s:.1f}", "rc", d.get("code"), "peak", d.get("peakPages"), "isolate", d.get("isolate"), (d.get("stderr") or "")[-700:], d.get("trap") or "", d.get("raw", ""), d.get("io"))
if code != "200": P("FAIL plan (not retried: plan refuses a non-empty /work; rerun with a new job name)", e); sys.exit(1)
if "planonly" in sys.argv: sys.exit(0)
ranges = [p for p, w in schedule(d["stdout"], fan)]; P("schedule", len(ranges), "requests", sum("/sub/" in p for p in ranges), "subs", ranges[:3])
def one(p):
    fn = R + "/" + p.replace("/", "_") + ".json"; code, s, d, n = run("POST", f"/r64/{job}/{p}", fn, label=p)
    return p, n, code, s, d
TB = time.time(); res = []
with cf.ThreadPoolExecutor(max_workers=min(fan, 128)) as ex:
    for p, n, code, s, d in ex.map(one, ranges):
        res.append((p, n, code, s, d)); retried += n - 1
        P("bucket", p, code, f"{s:.1f}s", "tries", n, "rc", d.get("code"), "peak", d.get("peakPages"), "iso", d.get("isolate"), "run", d.get("isolateRun"), "q", d.get("queuedMs"), "shard", d.get("shard"), "colo", d.get("colo"), (d.get("stderr") or "").strip()[-200:], d.get("trap") or "", d.get("raw", ""), json.dumps(d.get("io")))
bwall = time.time() - TB
bad = [p for p, _, c, _, d in res if c != "200" or d.get("code") != 0]
isos = sorted(set(d.get("isolate") for *_, d in res if d.get("isolate")))
P(f"buckets_wall_s {bwall:.1f} requests {len(res)} failed {len(bad)} isolates {len(isos)} max_peak {max((d.get('peakPages') or 0) for *_, d in res)}")
if bad: P("FAIL buckets", bad[:10]); sys.exit(1)
code, s, d, n = run("POST", f"/r64/{job}/assemble", R + "/assemble.json", label="assemble"); asm_s = s; retried += n - 1; peaks += [d.get("peakPages") or 0] + [(x[4].get("peakPages") or 0) for x in res]
P("assemble", code, f"{s:.1f}s", "tries", n, "rc", d.get("code"), "peak", d.get("peakPages"), d.get("stdout"), (d.get("stderr") or "")[-400:], d.get("renames"), d.get("trap") or "", d.get("raw", ""))
if code != "200" or d.get("code") != 0: P("FAIL assemble"); sys.exit(1)
total = time.time() - T0; P(f"prod_total_s {total:.1f} (plan+buckets+assemble, excl upload) retried_requests {retried}")
pk = d["stdout"].strip(); O = OUT + f"/prod/{job}"; os.makedirs(O, exist_ok=True)
for ext in ("pack", "idx"):
    for i in range(1, RETRIES + 1):
        code, s, e = curl("GET", f"/r64/{job}/out/tmp.{ext}", O + f"/{pk}.{ext}")
        if code == "200": break
        P("retry get", ext, "try", i, code, e.strip()[-120:]); time.sleep(5 * i)
    P("get", ext, code, os.path.getsize(O + f"/{pk}.{ext}"), f"{s:.1f}s")
    if code != "200": P("FAIL get", ext); sys.exit(1)
if os.environ.get("NOFSCK"): P("pack", O, pk); sys.exit(0)   # caller verifies (GC runs: refs differ per case)
vp = subprocess.run(["git", "verify-pack", "-v", O + f"/{pk}.idx"], capture_output=True, text=True)
open(R + "/vp.tail", "w").write("\n".join(vp.stdout.strip().splitlines()[-3:]) + "\n" + vp.stderr)
P("verify-pack rc", vp.returncode, vp.stdout.strip().splitlines()[-3:] if vp.stdout else vp.stderr[-300:])
f = OUT + f"/tmp/fsck-{job}"; subprocess.run(["rm", "-rf", f]); os.makedirs(f + "/objects/pack"); os.makedirs(f + "/objects/info")
subprocess.run(f"cp -R '{g}/HEAD' '{g}/config' '{g}/refs' '{f}/' && ( [ ! -f '{g}/packed-refs' ] || cp '{g}/packed-refs' '{f}/' ) && cp '{O}/{pk}'.* '{f}/objects/pack/'", shell=True, check=True)
fs = subprocess.run(["git", "--git-dir=" + f, "fsck", "--full", "--no-dangling"], capture_output=True, text=True)
open(R + "/fsck.txt", "w").write(fs.stdout + fs.stderr)
cnt = subprocess.run(["git", "--git-dir=" + f, "count-objects", "-v"], capture_output=True, text=True).stdout
P("fsck rc", fs.returncode, "lines", len((fs.stdout + fs.stderr).splitlines()), cnt.replace("\n", " "))
subprocess.run(["rm", "-rf", f])
json.dump({"job": job, "fan": fan, "plank": K, "prod_total_s": total, "plan_s": plan_s, "buckets_wall_s": bwall, "assemble_s": asm_s, "plan_io": plan_io, "max_peak_pages": max(peaks), "rc_nonzero": sum(1 for x in res if x[4].get("code") != 0), "retried_requests": retried, "isolates": len(isos), "pack": pk, "pack_bytes": os.path.getsize(O + f"/{pk}.pack"), "vp_rc": vp.returncode, "fsck_rc": fs.returncode}, open(R + "/summary.json", "w"))
sys.exit(0 if vp.returncode == 0 and fs.returncode == 0 else 1)
