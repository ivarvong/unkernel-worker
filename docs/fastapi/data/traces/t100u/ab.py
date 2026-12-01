#!/usr/bin/env python3
"""Prod A/B: bridge-keep off vs on after-idle, and /docs TTL. No secrets in output."""
import json, os, time, urllib.request, urllib.error, statistics
from pathlib import Path

OUT = Path("/workspace/unkernel-fastapi/docs/fastapi/data/traces/t100u")
url = os.environ["URL"].rstrip("/")
tok = os.environ["RUN_TOKEN"]

def call(method, path, body=None, timeout=180, auth=True, headers=None):
    data = None if body is None else json.dumps(body).encode()
    h = {"User-Agent": "curl/8.5.0", "Accept": "application/json"}
    if auth:
        h["Authorization"] = "Bearer " + tok
    if body is not None:
        h["Content-Type"] = "application/json"
    if headers:
        h.update(headers)
    t0 = time.perf_counter()
    req = urllib.request.Request(url + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            ms = (time.perf_counter() - t0) * 1000
            hdrs = {k.lower(): r.headers.get(k) for k in r.headers}
            cf = hdrs.get("cf-ray") or ""
            colo = cf.split("-")[-1] if cf else "?"
            try:
                j = json.loads(raw.decode())
            except Exception:
                j = {"_len": len(raw)}
            return r.status, colo, ms, j, hdrs
    except urllib.error.HTTPError as e:
        raw = e.read()[:600]
        ms = (time.perf_counter() - t0) * 1000
        raise RuntimeError(f"HTTP {e.code} {path} {ms:.0f}ms {raw[:300]!r}") from e

def pct(xs, p):
    if not xs:
        return None
    s = sorted(xs)
    return s[min(len(s) - 1, int(len(s) * p))]

results = {"bridge": [], "docs": [], "warm_post": [], "notes": []}

# --- warmup ---
st, colo, ms, j, h = call("GET", "/vm/fastapi/http/health", auth=False)
results["notes"].append({"warm_health": {"status": st, "colo": colo, "ms": round(ms, 1), "cache": h.get("cf-cache-status")}})
st, colo, ms, j, h = call("GET", "/vm/fastapi/web")
results["notes"].append({"web_after_warm": {"colo": colo, "fromSnapshot": j.get("fromSnapshot"), "bridgeKeep": j.get("bridgeKeep")}})

# --- bridge keep A/B ---
# 3 repeats, off then on, health then get, Worker-clock idleBench
for rep in range(1, 4):
    for arm, on in (("off", False), ("on", True)):
        st, colo, ms, j, _ = call("POST", "/vm/fastapi/web/bridge-keep", {"on": on})
        results["notes"].append({"set_keep": {"rep": rep, "arm": arm, "resp": j, "entry": colo, "ms": round(ms, 1)}})
        # one request so arm-from-fetch runs (on) or a connection exists then goes idle (off)
        call("GET", "/vm/fastapi/http/health", auth=False)
        time.sleep(1.0)
        for kind in ("health", "get"):
            body = {"kind": kind, "n": 6, "idleMs": 5200}
            st, colo, ms, j, _ = call("POST", "/vm/fastapi/web/bench", body, timeout=180)
            rec = {
                "rep": rep,
                "arm": arm,
                "kind": kind,
                "entry": colo,
                "clientMs": round(ms, 1),
                "bench": {k: j.get(k) for k in (
                    "case", "c", "n", "idleMs", "codes", "p50Ms", "p90Ms", "p99Ms",
                    "wallMs", "rps", "opened", "reused", "retried", "closedIdle",
                    "bridgeKeep", "workerColo", "doColo", "doLoc",
                )},
            }
            results["bridge"].append(rec)
            print("BRIDGE", json.dumps(rec), flush=True)

# leave keep ON
call("POST", "/vm/fastapi/web/bridge-keep", {"on": True})

# --- /docs TTL, 3 repeats of a serial burst, group by entry colo ---
for rep in range(1, 4):
    burst = []
    for i in range(8):
        st, colo, ms, j, h = call("GET", "/vm/fastapi/http/docs", auth=False, timeout=60)
        rec = {
            "rep": rep, "i": i, "status": st, "colo": colo, "ms": round(ms, 1),
            "cache": h.get("cf-cache-status"), "cc": h.get("cache-control"),
            "age": h.get("age"),
        }
        burst.append(rec)
        print("DOCS", json.dumps(rec), flush=True)
        time.sleep(0.15)
    results["docs"].append(burst)
    time.sleep(1.0)

# --- warm POST Worker-clock (3 repeats, n=20, c=1) for waterfall "after" baseline ---
for rep in range(1, 4):
    st, colo, ms, j, _ = call("POST", "/vm/fastapi/web/bench", {"kind": "post", "c": 1, "n": 20}, timeout=120)
    rec = {"rep": rep, "entry": colo, "clientMs": round(ms, 1),
           "bench": {k: j.get(k) for k in ("case","c","n","codes","p50Ms","p90Ms","p99Ms","wallMs","rps","workerColo","doColo","pingMs")}}
    results["warm_post"].append(rec)
    print("POST", json.dumps(rec), flush=True)

# --- after-idle GET public (keep on) for waterfall; then a warm POST public ---
# idle > 5.2s would have been a reconnect without keep; with keep should reuse
print("waiting 6s for public after-idle GET (keep should still be warm)", flush=True)
time.sleep(6.0)
st, colo, ms, j, h = call("GET", "/vm/fastapi/http/health", auth=False)
results["notes"].append({"after_idle_public_health": {"status": st, "colo": colo, "ms": round(ms, 1), "cache": h.get("cf-cache-status")}})
print("AFTER_IDLE_PUBLIC", st, colo, round(ms,1), h.get("cf-cache-status"), flush=True)
# warm POST public
body = {"name": "t100u-ab", "price": 1.0}
st, colo, ms, j, h = call("POST", "/vm/fastapi/http/items", body, auth=False)
results["notes"].append({"warm_post_public": {"status": st, "colo": colo, "ms": round(ms, 1), "id": j.get("id") if isinstance(j, dict) else None}})
print("WARM_POST_PUBLIC", st, colo, round(ms,1), flush=True)

# latest traces list (ids only)
st, colo, ms, j, h = call("GET", "/vm/fastapi/traces?limit=20", auth=False)
# traces list might be HTML; try json API if any
results["notes"].append({"traces_list_ctype": h.get("content-type"), "traces_len": (j.get("_len") if isinstance(j, dict) else None)})

(OUT / "ab.json").write_text(json.dumps(results, indent=2))
print("WROTE", OUT / "ab.json", flush=True)

# summary
print("\n=== BRIDGE SUMMARY ===")
from collections import defaultdict
by = defaultdict(list)
for r in results["bridge"]:
    b = r["bench"]
    by[(r["arm"], r["kind"], b.get("workerColo"), b.get("doColo"))].append(b)
    print(f"  rep={r['rep']} {r['arm']:3} {r['kind']:6} p50={b.get('p50Ms')} p90={b.get('p90Ms')} opened={b.get('opened')} reused={b.get('reused')} closedIdle={b.get('closedIdle')} w={b.get('workerColo')} do={b.get('doColo')} keep={b.get('bridgeKeep')}")

print("\n=== DOCS SUMMARY ===")
for burst in results["docs"]:
    for rec in burst:
        print(f"  rep={rec['rep']} i={rec['i']} colo={rec['colo']} cache={rec['cache']} ms={rec['ms']} cc={rec['cc']} age={rec['age']}")
