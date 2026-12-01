#!/usr/bin/env python3
"""Time-boxed Spectrum swap -> TCP benches -> always restore ssh. Never prints secrets."""
from __future__ import annotations
import json, os, subprocess, sys, time, urllib.request
from datetime import datetime
from pathlib import Path
from paths import out_dir, secrets_dir

# Make helpers importable
sys.path.insert(0, str(Path(__file__).resolve().parent))
from prod_tcp_bench import (  # type: ignore
    resolve_a, ssh_banner, load_auth, redis_cli, connect_times, benchmark, now, doh
)

ZONE = "d6a9cbd57bd82c92fb0e153547e195ab"
APP = "905665e8ad27446a9442fb8aba317684"
REDIS_WORKER = "846dd316bcae4ac1ba64fa85c99aa552"
SSH_WORKER = "4d55bed42c7f46a1bc9e51bf870ec278"
HOST = "redis.softref.com"
SSH_HOST = "ssh.softref.com"
KNOWN_SSH_IP = "172.65.116.160"
OUT = out_dir() / "06-tcp-spectrum.json"
LOG = Path(os.environ.get("REDIS_POC_LOG", str(out_dir().parent.parent / "logs" / "spectrum-swap.log")))
LOG.parent.mkdir(parents=True, exist_ok=True)
# Start restore this many seconds after swap begins, no matter what. Leave margin inside 10 min.
RESTORE_DEADLINE_S = 480
RESTORE_MARGIN_S = 40  # min time reserved to restore + banner check
CF = os.environ.get("CF", "cf")
PATH_PREFIX = "/home/box/.local/node24/bin:/home/box/.local/bin:" + os.environ.get("PATH", "")

def log(msg: str):
    line = f"{now()} {msg}"
    print(line, flush=True)
    with LOG.open("a") as f:
        f.write(line + "\n")

def cf(*args: str, timeout=60) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env["PATH"] = PATH_PREFIX
    return subprocess.run(["cf", *args], capture_output=True, text=True, timeout=timeout, env=env)

def spectrum_update(body: dict) -> dict:
    r = cf("spectrum", "apps", "update", APP, "-z", ZONE, "--body", json.dumps(body), timeout=90)
    return {"ok": r.returncode == 0, "rc": r.returncode, "stdout": (r.stdout or "")[-2000:], "stderr": (r.stderr or "")[-2000:]}

def spectrum_get() -> dict:
    r = cf("spectrum", "apps", "get", APP, "-z", ZONE, timeout=60)
    try:
        return json.loads(r.stdout)
    except Exception:
        return {"_raw": (r.stdout or r.stderr or "")[-2000:], "rc": r.returncode}

def http_stop():
    token = (secrets_dir() / "RUN_TOKEN").read_text().strip()
    req = urllib.request.Request(
        "https://unkernel-redis-poc.ivar.workers.dev/vm/redis96/redis/stop",
        data=b"{}",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "unkernel-redis-poc-tcp/1"},
        method="POST",
    )
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            body = resp.read()
            return {"ok": True, "status": resp.status, "ms": round((time.perf_counter()-t0)*1000,1), "body": json.loads(body)}
    except Exception as e:
        return {"ok": False, "ms": round((time.perf_counter()-t0)*1000,1), "error": type(e).__name__+": "+str(e)[:200]}

def wait_for_redis_ip(timeout=90) -> tuple[str | None, dict]:
    t0 = time.time()
    last = {}
    while time.time() - t0 < timeout:
        try:
            cname, addrs = resolve_a(HOST)
            last = {"cname": cname, "addrs": addrs, "at": now()}
            # Prefer a pacloudflare-style spectrum IP, not the zone apex (104.26/172.67 website IPs)
            for ip in addrs:
                if ip.startswith("172.65.") or ip.startswith("162.159.") or ip.startswith("104.16"):
                    # 172.65 is typical Spectrum anycast (ssh was 172.65.116.160)
                    return ip, last
            if addrs and any(".pacloudflare.com" in (c or "") for c in cname):
                return addrs[0], last
        except Exception as e:
            last = {"error": type(e).__name__+": "+str(e)[:200], "at": now()}
        time.sleep(2)
    return None, last

def main():
    load_auth()
    result = {"label": "production", "started": now(), "swap": {}, "benches": [], "restore": {}, "verify": {}}
    swap_started = False
    t_window = time.perf_counter()
    try:
        before = spectrum_get()
        result["before"] = {k: before.get(k) for k in ("id","protocol","dns","traffic_type","origin_worker_id","origin_worker_name")}
        log(f"before {result['before']}")

        log("SWAP update redis.softref.com tcp/6379 -> unkernel-redis-poc")
        swap_started = True
        upd = spectrum_update({
            "dns": {"type": "CNAME", "name": HOST},
            "protocol": "tcp/6379",
            "traffic_type": "worker",
            "origin_worker_id": REDIS_WORKER,
        })
        result["swap"]["update"] = {k: upd[k] for k in ("ok","rc")}
        result["swap"]["update_err"] = upd.get("stderr","")[-500:]
        result["swap"]["after"] = spectrum_get()
        log(f"swap update ok={upd['ok']} after={ {k: result['swap']['after'].get(k) for k in ('protocol','dns','origin_worker_name','origin_worker_id')} }")
        if not upd["ok"]:
            raise RuntimeError("spectrum update failed: " + (upd.get("stderr") or upd.get("stdout") or "")[:400])

        # Resolve + also probe known previous Spectrum IP on 6379
        ip, dns = wait_for_redis_ip(90)
        result["swap"]["dns"] = dns
        candidates = []
        if ip:
            candidates.append(ip)
        for extra in (KNOWN_SSH_IP,):
            if extra not in candidates:
                candidates.append(extra)
        log(f"dns {dns} candidates {candidates}")

        target = None
        probe = []
        for cand in candidates:
            # PING with auth
            r = redis_cli(cand, 6379, "PING", timeout=60)
            probe.append({"ip": cand, **r})
            log(f"probe {cand}: ok={r.get('ok')} out={r.get('stdout')!r} err={r.get('stderr') or r.get('error')} {r.get('ms')}ms")
            if r.get("ok") and r.get("stdout") == "PONG":
                target = cand
                break
        result["swap"]["probes"] = probe
        if not target:
            # maybe kernel not up and first PING timed out — try stop/boot via one long PING per cand
            log("no immediate PONG; HTTP stop then long PING")
            result["swap"]["prestop"] = http_stop()
            for cand in candidates:
                r = redis_cli(cand, 6379, "PING", timeout=180)
                probe.append({"ip": cand, "after_stop": True, **r})
                log(f"cold probe {cand}: ok={r.get('ok')} out={r.get('stdout')!r} {r.get('ms')}ms")
                if r.get("ok") and r.get("stdout") == "PONG":
                    target = cand
                    break
        result["swap"]["target_ip"] = target
        if not target:
            raise RuntimeError("no Redis PONG on any Spectrum IP:6379")

        # AUTH check: without password should fail
        env_auth = os.environ.pop("REDISCLI_AUTH", "")
        noauth = redis_cli(target, 6379, "PING", timeout=15)
        os.environ["REDISCLI_AUTH"] = env_auth
        result["swap"]["ping_without_auth"] = {k: noauth.get(k) for k in ("ok","stdout","stderr","ms")}
        log(f"noauth PING ok={noauth.get('ok')} out={noauth.get('stdout')!r}")

        # Cold: stop, then first PING
        result["swap"]["stop_for_cold"] = http_stop()
        log(f"stopped for cold {result['swap']['stop_for_cold']}")
        cold = redis_cli(target, 6379, "PING", timeout=180)
        result["cold_ping"] = cold
        log(f"COLD PING ok={cold.get('ok')} out={cold.get('stdout')!r} {cold.get('ms')}ms")

        # Warm connect times (new connection each PING)
        ct = connect_times(target, 6379, n=30)
        result["connect_times_ms"] = ct
        log(f"connect times {ct}")

        # Benchmark matrix. n=2000 so each combo can finish (~20s at ~100 rps P=1).
        skipped = []
        for c in (1, 16, 50):
            for P in (1, 16):
                for tests in ("set", "get"):
                    used = time.perf_counter() - t_window
                    remain = RESTORE_DEADLINE_S - used
                    if remain <= RESTORE_MARGIN_S:
                        skipped.append({"c": c, "P": P, "tests": tests, "reason": f"deadline; {round(remain,1)}s left"})
                        log(f"SKIP bench c={c} P={P} {tests}: restore deadline ({round(remain,1)}s left)")
                        continue
                    timeout = max(15, min(240, int(remain - RESTORE_MARGIN_S)))
                    n = 2_000
                    log(f"bench c={c} P={P} n={n} {tests} start (timeout {timeout}s, used {round(used,1)}s)")
                    try:
                        b = benchmark(target, 6379, tests, n=n, c=c, P=P, timeout=timeout)
                    except Exception as e:
                        b = {"ok": False, "c": c, "P": P, "n": n, "tests": tests, "error": type(e).__name__ + ": " + str(e)[:200]}
                    # If 20k cannot finish, retry a smaller n so the matrix still produces numbers.
                    if not b.get("ok") and (b.get("rc") == "timeout" or b.get("rps") is None):
                        used = time.perf_counter() - t_window
                        remain = RESTORE_DEADLINE_S - used
                        if remain > RESTORE_MARGIN_S + 20:
                            n2 = 2_000
                            timeout2 = max(15, min(60, int(remain - RESTORE_MARGIN_S)))
                            log(f"retry bench c={c} P={P} n={n2} {tests} (timeout {timeout2}s)")
                            try:
                                b2 = benchmark(target, 6379, tests, n=n2, c=c, P=P, timeout=timeout2)
                            except Exception as e:
                                b2 = {"ok": False, "c": c, "P": P, "n": n2, "tests": tests, "error": type(e).__name__ + ": " + str(e)[:200]}
                            b2["retried_from"] = n
                            b = b2
                    result["benches"].append(b)
                    log(f"bench c={c} P={P} n={b.get('n')} {tests} ok={b.get('ok')} rps={b.get('rps')} p50={b.get('p50_ms')} p99={b.get('p99_ms')} wall={b.get('wall_ms')}ms")
        result["swap"]["skipped_benches"] = skipped
        result["swap"]["window_s_before_restore"] = round(time.perf_counter()-t_window, 1)
    except Exception as e:
        result["error"] = type(e).__name__ + ": " + str(e)[:500]
        log(f"ERROR {result['error']}")
    finally:
        log("RESTORE ssh beginning")
        rest = spectrum_update({
            "dns": {"type": "CNAME", "name": SSH_HOST},
            "protocol": "tcp/22",
            "traffic_type": "worker",
            "origin_worker_id": SSH_WORKER,
        })
        result["restore"]["update"] = {k: rest[k] for k in ("ok","rc")}
        result["restore"]["update_err"] = rest.get("stderr","")[-500:]
        result["restore"]["app"] = spectrum_get()
        log(f"restore update ok={rest['ok']} app={ {k: result['restore']['app'].get(k) for k in ('protocol','dns','origin_worker_name','origin_worker_id','id')} }")

        # Verify banner: resolve ssh + known IP, wait up to 60s
        banners = []
        ok_banner = False
        for _ in range(20):
            ips = [KNOWN_SSH_IP]
            try:
                _, addrs = resolve_a(SSH_HOST)
                for a in addrs:
                    if a not in ips:
                        ips.append(a)
            except Exception:
                pass
            for ip in ips:
                b = ssh_banner(ip, 22)
                banners.append(b)
                log(f"banner {ip}: ok={b['ok']} {b['banner']!r} {b['ms']}ms")
                if b["ok"]:
                    ok_banner = True
                    break
            if ok_banner:
                break
            time.sleep(3)
        result["verify"]["banners"] = banners[-6:]
        result["verify"]["banner_ok"] = ok_banner
        app = result["restore"]["app"]
        result["verify"]["app_matches_backup"] = (
            app.get("id") == APP
            and app.get("protocol") == "tcp/22"
            and (app.get("dns") or {}).get("name") == SSH_HOST
            and app.get("origin_worker_id") == SSH_WORKER
            and app.get("traffic_type") == "worker"
        )
        result["window_s"] = round(time.perf_counter()-t_window, 1)
        result["finished"] = now()
        OUT.write_text(json.dumps(result, indent=2))
        log(f"done window_s={result['window_s']} banner_ok={ok_banner} app_ok={result['verify']['app_matches_backup']} wrote {OUT}")
        if not rest["ok"] or not ok_banner or not result["verify"]["app_matches_backup"]:
            sys.exit(2)

if __name__ == "__main__":
    main()
