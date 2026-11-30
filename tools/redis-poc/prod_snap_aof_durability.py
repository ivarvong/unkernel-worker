#!/usr/bin/env python3
"""Production RAM-snapshot vs AOF, then mid-write crash durability. No secrets in output."""
from __future__ import annotations
import json, os, ssl, time, urllib.error, urllib.request
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

BASE = "https://unkernel-redis-poc.ivar.workers.dev"
OUT = Path("/workspace/unkernel-redis-poc/out/prod")
ET = ZoneInfo("America/New_York")
CTX = ssl.create_default_context()
UA = "unkernel-redis-poc-prod/1"

def now() -> str:
    return datetime.now(ET).strftime("%Y-%m-%d %I:%M:%S %p %Z")

def load_env() -> dict[str, str]:
    vals: dict[str, str] = {}
    p = Path("/workspace/unkernel-redis-poc/secrets/deploy.env")
    for line in p.read_text().splitlines():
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
VM = ENV["VM_TOKEN"]

def api(path: str, method: str = "GET", body=None, timeout: float = 300, token: str | None = None, query: str = "") -> dict:
    headers = {"User-Agent": UA, "Authorization": f"Bearer {token or RUN}"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    url = BASE + path + query
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=CTX) as resp:
            raw = resp.read()
            try:
                parsed = json.loads(raw.decode() or "null")
            except Exception:
                parsed = raw.decode("utf-8", "replace")[:2000]
            return {"ok": 200 <= resp.status < 300, "status": resp.status, "ms": int((time.perf_counter() - t0) * 1000), "body": parsed}
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            parsed = json.loads(raw.decode() or "null")
        except Exception:
            parsed = raw.decode("utf-8", "replace")[:2000]
        return {"ok": False, "status": e.code, "ms": int((time.perf_counter() - t0) * 1000), "error": True, "body": parsed}
    except Exception as e:
        msg = str(e)
        msg = __import__("re").sub(r"t=[A-Za-z0-9_-]+", "t=<redacted>", msg)
        return {"ok": False, "ms": int((time.perf_counter() - t0) * 1000), "error": True, "body": f"{type(e).__name__}: {msg}"}

def cmd(*args: str, timeout: float = 180) -> dict:
    r = api("/vm/redis96/redis/cmd", "POST", {"args": list(args)}, timeout=timeout)
    body = r.get("body") if isinstance(r.get("body"), dict) else {}
    reply = body.get("reply") if isinstance(body, dict) else None
    return {**r, "reply": reply, "cmd_ok": isinstance(body, dict) and body.get("ok") is True}

def status() -> dict:
    return api("/vm/redis96/redis", "GET", timeout=30)

def do_status() -> dict:
    """DO JSON (no WS): reports leftover #vm as running."""
    return api("/vm/redis96", "GET", timeout=30, token=None, query=f"?t={VM}")

def evict_term_if_any() -> dict:
    st = do_status()
    body = st.get("body") if isinstance(st.get("body"), dict) else {}
    out = {"before": {k: body.get(k) for k in ("running", "web", "sockets", "fromSnapshot") if isinstance(body, dict)}}
    if not (isinstance(body, dict) and body.get("running")):
        out["action"] = "none"
        out["after"] = out["before"]
        return out
    # Brief WS attach disposes leftover #boot kernel (X-Unkernel-Attach is set by the Worker).
    out["action"] = "ws-attach-to-dispose-term"
    try:
        import subprocess, tempfile, textwrap
        script = textwrap.dedent("""\
            const u = process.env.TERM_URL;
            const ws = new WebSocket(u);
            const t0 = Date.now();
            ws.addEventListener("open", () => { setTimeout(() => { try { ws.close(); } catch {} }, 1500); });
            ws.addEventListener("close", () => process.exit(0));
            ws.addEventListener("error", () => process.exit(0));
            setTimeout(() => process.exit(0), 8000);
        """)
        env = os.environ.copy()
        env["TERM_URL"] = f"wss://unkernel-redis-poc.ivar.workers.dev/vm/redis96?t={VM}&cols=80&rows=24"
        # do not log url
        r = subprocess.run(["/home/box/.local/node24/bin/node", "-e", script], env=env, capture_output=True, text=True, timeout=15)
        out["ws_rc"] = r.returncode
    except Exception as e:
        out["ws_error"] = f"{type(e).__name__}: {e}"
    time.sleep(1)
    st2 = do_status()
    b2 = st2.get("body") if isinstance(st2.get("body"), dict) else {}
    out["after"] = {k: b2.get(k) for k in ("running", "web", "sockets", "fromSnapshot") if isinstance(b2, dict)}
    return out

def used_memory() -> dict:
    r = cmd("INFO", "memory")
    text = r.get("reply") if isinstance(r.get("reply"), str) else ""
    vals = {}
    for line in text.splitlines():
        if line.startswith("#") or ":" not in line:
            continue
        k, v = line.split(":", 1)
        if k in ("used_memory", "used_memory_human", "used_memory_peak_human", "maxmemory", "maxmemory_human"):
            vals[k] = int(v) if v.isdigit() else v
    r.pop("body", None)  # drop bulky INFO
    return {**{k: r[k] for k in r if k != "reply"}, "memory": vals}

def verify(prefix: str, n: int) -> dict:
    first = f"{prefix}0"
    last = f"{prefix}{n-1}"
    mid = f"{prefix}{n // 2}"
    db = cmd("DBSIZE")
    g0 = cmd("GET", first)
    gm = cmd("GET", mid)
    gl = cmd("GET", last)
    # a second, independent HTTP request = fresh client
    fresh_ping = cmd("PING")
    fresh_last = cmd("GET", last)
    ok = (
        db.get("reply") == n
        and g0.get("reply") == first
        and gm.get("reply") == mid
        and gl.get("reply") == last
        and fresh_ping.get("reply") == "PONG"
        and fresh_last.get("reply") == last
    )
    return {
        "ok": ok,
        "dbsize": db.get("reply"),
        "dbsize_ms": db.get("ms"),
        "get_first": g0.get("reply"),
        "get_mid": gm.get("reply"),
        "get_last": gl.get("reply"),
        "fresh_client_ping": fresh_ping.get("reply"),
        "fresh_client_get_last": fresh_last.get("reply"),
        "fresh_client_ping_ms": fresh_ping.get("ms"),
    }

def log(msg: str) -> None:
    print(f"{now()} {msg}", flush=True)

def snapshot_vs_aof_one(n: int, prefix: str) -> dict:
    rec: dict = {"n": n, "prefix": prefix, "started": now()}
    rec["preflight"] = evict_term_if_any()
    log(f"==== snapshot vs AOF n={n} preflight={rec['preflight']}")
    rec["status0"] = status()
    rec["drop_old_snap"] = api("/vm/redis96/redis/drop-snap", "POST", {}, timeout=60)
    rec["flush"] = cmd("FLUSHDB")
    rec["maxmemory"] = cmd("CONFIG", "SET", "maxmemory", "64mb")
    rec["fsync_always_for_load"] = api("/vm/redis96/redis/fsync", "POST", {"mode": "always"}, timeout=60)
    log(f"  load {n} ...")
    rec["load"] = api("/vm/redis96/redis/load", "POST", {"n": n, "prefix": prefix}, timeout=300)
    log(f"  load done {rec['load'].get('ms')}ms ok={rec['load'].get('ok')} body_ok={isinstance(rec['load'].get('body'), dict) and rec['load']['body'].get('ok')}")
    rec["mem_after_load"] = used_memory()
    rec["verify_after_load"] = verify(prefix, n)
    log(f"  verify after load {rec['verify_after_load']}")
    if not rec["verify_after_load"].get("ok"):
        rec["aborted"] = "load verify failed"
        rec["ended"] = now()
        return rec

    # --- RAM snapshot resume ---
    log("  RAM snapshot hold=stop ...")
    rec["snapshot"] = api("/vm/redis96/redis/snapshot", "POST", {"hold": "stop"}, timeout=300)
    log(f"  snapshot {rec['snapshot']}")
    rec["status_after_snap"] = status()
    log("  restore from RAM snapshot ...")
    rec["restore"] = api("/vm/redis96/redis/restore", "POST", {}, timeout=300)
    log(f"  restore {rec['restore']}")
    rec["status_after_restore"] = status()
    rec["verify_after_restore"] = verify(prefix, n)
    rec["mem_after_restore"] = used_memory()
    rec["snapshot_ok"] = bool(
        rec["verify_after_restore"].get("ok")
        and isinstance(rec["restore"].get("body"), dict)
        and rec["restore"]["body"].get("restored") is True
    )
    log(f"  snapshot_ok={rec['snapshot_ok']} verify={rec['verify_after_restore']}")

    # --- AOF replay: persist, drop RAM snap, stop.sh+sync, cold boot ---
    rec["aof_rewrite"] = cmd("BGREWRITEAOF", timeout=180)
    # wait until rewrite not in progress
    t_wait = time.perf_counter()
    rewrite_wait = []
    for _ in range(30):
        info = cmd("INFO", "persistence")
        text = info.get("reply") if isinstance(info.get("reply"), str) else ""
        inprog = "aof_rewrite_in_progress:1" in text
        rewrite_wait.append({"ms": info.get("ms"), "in_progress": inprog})
        if not inprog:
            break
        time.sleep(1)
    rec["aof_rewrite_wait_s"] = round(time.perf_counter() - t_wait, 3)
    rec["aof_rewrite_polls"] = rewrite_wait[-3:]
    rec["drop_snap_for_aof"] = api("/vm/redis96/redis/drop-snap", "POST", {}, timeout=60)
    log("  stop.sh+sync (no RAM snap) for AOF path ...")
    rec["stop_for_aof"] = api("/vm/redis96/redis/stop", "POST", {"dropSnapshot": True}, timeout=180)
    log(f"  stop {rec['stop_for_aof']}")
    rec["status_after_stop"] = status()
    t_boot = time.perf_counter()
    rec["aof_boot_ping"] = cmd("PING", timeout=300)
    rec["aof_boot_ms"] = int((time.perf_counter() - t_boot) * 1000)
    rec["status_after_aof_boot"] = status()
    rec["verify_after_aof"] = verify(prefix, n)
    rec["mem_after_aof"] = used_memory()
    rec["aof_ok"] = bool(
        rec["verify_after_aof"].get("ok")
        and rec["aof_boot_ping"].get("reply") == "PONG"
        and isinstance(rec["status_after_aof_boot"].get("body"), dict)
        and rec["status_after_aof_boot"]["body"].get("fromSnapshot") is not True
    )
    log(f"  aof_ok={rec['aof_ok']} boot_ms={rec['aof_boot_ms']} verify={rec['verify_after_aof']} fromSnap={rec.get('status_after_aof_boot',{}).get('body')}")
    rec["ended"] = now()
    return rec

def fit_1m(row_100k: dict) -> tuple[bool, str]:
    mem = (row_100k.get("mem_after_load") or {}).get("memory") or {}
    used = mem.get("used_memory")
    if not isinstance(used, int) or used <= 0:
        return False, "no used_memory after 100k"
    # linear projection + 16 MiB guest/redis baseline headroom vs 64 MiB cap
    projected = int(used * 10)
    cap = 64 * 1024 * 1024
    if projected > cap - 8 * 1024 * 1024:
        return False, f"projected {projected} bytes would exceed 64mb cap (100k used_memory={used})"
    return True, f"projected {projected} bytes from 100k used_memory={used}"

def durability_one(mode: str, n: int, prefix: str) -> dict:
    rec: dict = {"mode": mode, "n": n, "prefix": prefix, "started": now()}
    rec["preflight"] = evict_term_if_any()
    log(f"==== flood-crash mode={mode} n={n} preflight={rec['preflight']}")
    rec["drop_snap"] = api("/vm/redis96/redis/drop-snap", "POST", {}, timeout=60)
    rec["flush"] = cmd("FLUSHDB")
    rec["flood"] = api("/vm/redis96/redis/flood-crash", "POST", {"n": n, "mode": mode, "prefix": prefix}, timeout=180)
    log(f"  flood {rec['flood']}")
    body = rec["flood"].get("body") if isinstance(rec["flood"].get("body"), dict) else {}
    rec["acked"] = body.get("acked")
    rec["crashed"] = body.get("crashed")
    rec["status_after_crash"] = status()
    t_boot = time.perf_counter()
    rec["boot_ping"] = cmd("PING", timeout=300)
    rec["boot_ms"] = int((time.perf_counter() - t_boot) * 1000)
    rec["status_after_boot"] = status()
    rec["dbsize"] = cmd("DBSIZE")
    surviving = rec["dbsize"].get("reply")
    rec["surviving"] = surviving
    rec["get_first"] = cmd("GET", f"{prefix}0")
    last_i = n - 1
    rec["get_last"] = cmd("GET", f"{prefix}{last_i}")
    # sample a few early/late keys
    samples = {}
    for i in (0, 1, n // 4, n // 2, n - 2, n - 1):
        if i < 0:
            continue
        g = cmd("GET", f"{prefix}{i}")
        samples[str(i)] = g.get("reply")
    rec["samples"] = samples
    rec["fresh_client_ping"] = cmd("PING")
    acked = rec["acked"] if isinstance(rec["acked"], int) else None
    rec["surviving_vs_acked"] = {
        "acked": acked,
        "surviving": surviving,
        "lost_among_acked": (acked - surviving) if isinstance(acked, int) and isinstance(surviving, int) else None,
    }
    rec["from_snapshot"] = (rec["status_after_boot"].get("body") or {}).get("fromSnapshot") if isinstance(rec["status_after_boot"].get("body"), dict) else None
    rec["ok"] = rec["boot_ping"].get("reply") == "PONG" and rec["crashed"] is True and rec["fresh_client_ping"].get("reply") == "PONG"
    rec["ended"] = now()
    log(f"  mode={mode} acked={acked} surviving={surviving} boot_ms={rec['boot_ms']} ok={rec['ok']}")
    return rec

def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    summary: dict = {"label": "production", "started": now(), "worker": "unkernel-redis-poc", "endpoint": BASE}
    log("preflight start")
    summary["initial_status"] = status()
    summary["initial_do"] = evict_term_if_any()
    log(f"initial {summary['initial_status']} do={summary['initial_do']}")

    sizes = [10_000, 100_000]
    snap_rows = []
    for n in sizes:
        row = snapshot_vs_aof_one(n, f"s{n}:")
        snap_rows.append(row)
        (OUT / f"08-snap-aof-{n}.json").write_text(json.dumps(row, indent=2, default=str) + "\n")
        if not row.get("snapshot_ok") and not row.get("aof_ok"):
            log(f"both paths failed at n={n}; not going larger")
            break
    # 1M only if 100k fit
    row100 = next((r for r in snap_rows if r.get("n") == 100_000), None)
    if row100 and (row100.get("snapshot_ok") or row100.get("aof_ok")):
        ok, reason = fit_1m(row100)
        summary["one_million_decision"] = {"attempt": ok, "reason": reason}
        log(f"1M decision: {summary['one_million_decision']}")
        if ok:
            row = snapshot_vs_aof_one(1_000_000, "s1000000:")
            snap_rows.append(row)
            (OUT / "08-snap-aof-1000000.json").write_text(json.dumps(row, indent=2, default=str) + "\n")
    else:
        summary["one_million_decision"] = {"attempt": False, "reason": "100k did not complete successfully"}
    summary["snapshot_vs_aof"] = snap_rows
    (OUT / "08-snapshot-vs-aof.json").write_text(json.dumps({"label": "production", "started": summary["started"], "one_million_decision": summary.get("one_million_decision"), "results": snap_rows}, indent=2, default=str) + "\n")

    dur_n = 20_000
    dur_rows = []
    for mode in ("always", "everysec", "no"):
        row = durability_one(mode, dur_n, f"c{mode[:3]}:")
        dur_rows.append(row)
        (OUT / f"09-durability-{mode}.json").write_text(json.dumps(row, indent=2, default=str) + "\n")
    summary["durability"] = dur_rows
    summary["ended"] = now()
    (OUT / "09-durability.json").write_text(json.dumps({"label": "production", "n": dur_n, "results": dur_rows, "ended": summary["ended"]}, indent=2, default=str) + "\n")
    (OUT / "08-09-summary.json").write_text(json.dumps({k: summary[k] for k in summary if k not in ("snapshot_vs_aof", "durability")}, indent=2, default=str) + "\n")
    log("done")

if __name__ == "__main__":
    main()
