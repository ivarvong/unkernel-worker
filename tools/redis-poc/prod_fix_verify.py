#!/usr/bin/env python3
"""HTTP-side durability + 100k restore after the fix deploy. No secrets in output."""
from __future__ import annotations
import json, ssl, time, urllib.error, urllib.request
from datetime import datetime
from pathlib import Path
from paths import out_dir, secrets_dir
from zoneinfo import ZoneInfo

BASE = "https://unkernel-redis-poc.ivar.workers.dev"
OUT = out_dir()
ET = ZoneInfo("America/New_York")
CTX = ssl.create_default_context()
UA = "unkernel-redis-poc-fix/1"

def now():
    return datetime.now(ET).strftime("%Y-%m-%d %I:%M:%S %p %Z")

def load_env():
    vals = {}
    for line in (secrets_dir() / "deploy.env").read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[7:]
        k, v = line.split("=", 1)
        vals.setdefault(k, v.strip().strip('"').strip("'"))
    return vals

ENV = load_env()
RUN = ENV["RUN_TOKEN"]

def log(msg):
    print(f"{now()} {msg}", flush=True)

def api(path, method="GET", body=None, timeout=300):
    headers = {"User-Agent": UA, "Authorization": f"Bearer {RUN}"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=CTX) as resp:
            raw = resp.read()
            try:
                parsed = json.loads(raw.decode() or "null")
            except Exception:
                parsed = raw.decode("utf-8", "replace")[:2000]
            return {"ok": 200 <= resp.status < 300, "status": resp.status, "ms": int((time.perf_counter()-t0)*1000), "body": parsed}
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            parsed = json.loads(raw.decode() or "null")
        except Exception:
            parsed = raw.decode("utf-8", "replace")[:2000]
        return {"ok": False, "status": e.code, "ms": int((time.perf_counter()-t0)*1000), "error": True, "body": parsed}
    except Exception as e:
        return {"ok": False, "ms": int((time.perf_counter()-t0)*1000), "error": True, "body": f"{type(e).__name__}: {e}"}

def cmd(*args, timeout=180):
    r = api("/vm/redis96/redis/cmd", "POST", {"args": list(args)}, timeout=timeout)
    body = r.get("body") if isinstance(r.get("body"), dict) else {}
    return {**r, "reply": body.get("reply") if isinstance(body, dict) else None}

def durability(mode, n, prefix):
    rec = {"mode": mode, "n": n, "prefix": prefix, "started": now()}
    rec["drop_snap"] = api("/vm/redis96/redis/drop-snap", "POST", {}, timeout=60)
    rec["flush"] = cmd("FLUSHDB")
    log(f"flood-crash {mode} n={n}")
    rec["flood"] = api("/vm/redis96/redis/flood-crash", "POST", {"n": n, "mode": mode, "prefix": prefix}, timeout=300)
    body = rec["flood"].get("body") if isinstance(rec["flood"].get("body"), dict) else {}
    rec["acked"] = body.get("acked")
    rec["disk"] = body.get("disk")
    rec["writeMs"] = body.get("writeMs")
    rec["crashed"] = body.get("crashed")
    log(f"  flood {rec['flood'].get('status')} acked={rec['acked']} writeMs={rec['writeMs']} disk={rec['disk']}")
    t = time.perf_counter()
    rec["boot_ping"] = cmd("PING", timeout=300)
    rec["boot_ms"] = int((time.perf_counter()-t)*1000)
    rec["dbsize"] = cmd("DBSIZE")
    rec["surviving"] = rec["dbsize"].get("reply")
    rec["get_first"] = cmd("GET", f"{prefix}0").get("reply")
    rec["get_last"] = cmd("GET", f"{prefix}{n-1}").get("reply")
    rec["fresh_ping"] = cmd("PING").get("reply")
    acked = rec["acked"] if isinstance(rec["acked"], int) else None
    surv = rec["surviving"] if isinstance(rec["surviving"], int) else None
    rec["lost_among_acked"] = (acked - surv) if acked is not None and surv is not None else None
    rec["invariant"] = None
    if mode == "always" and acked is not None and surv is not None:
        rec["invariant"] = surv >= acked
    rec["ended"] = now()
    log(f"  {mode} acked={acked} surviving={surv} lost={rec['lost_among_acked']} boot_ms={rec['boot_ms']} inv={rec['invariant']}")
    return rec

def restore_100k():
    rec = {"n": 100000, "started": now()}
    rec["drop"] = api("/vm/redis96/redis/drop-snap", "POST", {}, timeout=60)
    rec["flush"] = cmd("FLUSHDB")
    rec["fsync"] = api("/vm/redis96/redis/fsync", "POST", {"mode": "always"}, timeout=60)
    log("load 100000")
    rec["load"] = api("/vm/redis96/redis/load", "POST", {"n": 100000, "prefix": "r100k:"}, timeout=300)
    rec["db_before"] = cmd("DBSIZE").get("reply")
    rec["get_last_before"] = cmd("GET", "r100k:99999").get("reply")
    log(f"  loaded dbsize={rec['db_before']} last={rec['get_last_before']} load={rec['load'].get('ms')}ms")
    rec["snapshot"] = api("/vm/redis96/redis/snapshot", "POST", {"hold": "stop"}, timeout=300)
    log(f"  snapshot {rec['snapshot']}")
    rec["restore"] = api("/vm/redis96/redis/restore", "POST", {}, timeout=300)
    log(f"  restore {rec['restore']}")
    rec["db_after"] = cmd("DBSIZE").get("reply")
    rec["get_last_after"] = cmd("GET", "r100k:99999").get("reply")
    rec["fresh_ping"] = cmd("PING").get("reply")
    rec["ok"] = rec["db_after"] == 100000 and rec["get_last_after"] == "r100k:99999" and rec["fresh_ping"] == "PONG" and isinstance(rec["restore"].get("body"), dict) and rec["restore"]["body"].get("restored") is True and rec["restore"].get("ok")
    rec["ended"] = now()
    log(f"  restore_ok={rec['ok']} db={rec['db_after']} last={rec['get_last_after']}")
    return rec

def main():
    OUT.mkdir(parents=True, exist_ok=True)
    # wake redis
    log("wake " + str(cmd("PING", timeout=180)))
    rows = []
    for mode in ("always", "everysec", "no"):
        row = durability(mode, 20_000, f"f{mode[:3]}:")
        rows.append(row)
        (OUT / f"10-durability-{mode}.json").write_text(json.dumps(row, indent=2, default=str)+"\n")
    snap = restore_100k()
    (OUT / "10-restore-100k.json").write_text(json.dumps(snap, indent=2, default=str)+"\n")
    out = {"label": "production", "started": rows[0]["started"] if rows else now(), "ended": now(), "durability": rows, "restore_100k": snap}
    (OUT / "10-fix-verify.json").write_text(json.dumps(out, indent=2, default=str)+"\n")
    log("done")

if __name__ == "__main__":
    main()
