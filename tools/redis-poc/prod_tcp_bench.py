#!/usr/bin/env python3
"""Resolve via DoH (box stub DNS is 198.18.0.1), run redis-cli/benchmark against a raw IP. Never print REDISCLI_AUTH."""
from __future__ import annotations
import json, os, socket, ssl, subprocess, time, urllib.request, statistics
from datetime import datetime
from pathlib import Path

DOH = "https://1.1.1.1/dns-query"
OUT = Path("/workspace/unkernel-redis-poc/out/prod")

def now():
    return datetime.now().astimezone().isoformat()

def doh(name: str, typ: str = "A"):
    req = urllib.request.Request(
        f"{DOH}?name={name}&type={typ}",
        headers={"Accept": "application/dns-json", "User-Agent": "unkernel-redis-poc-tcp/1"},
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode())

def resolve_a(name: str) -> tuple[list[str], list[str]]:
    cname, addrs = [], []
    for typ in ("CNAME", "A"):
        d = doh(name, typ)
        for a in d.get("Answer") or []:
            if a.get("type") == 5:
                cname.append(a.get("data"))
            if a.get("type") == 1:
                addrs.append(a.get("data"))
    return cname, addrs

def tcp_recv(ip: str, port: int, wait=8.0) -> tuple[bytes, float, str]:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(wait)
    t0 = time.perf_counter()
    try:
        s.connect((ip, port))
        try:
            data = s.recv(256)
        except Exception as e:
            data = b""
            return data, (time.perf_counter()-t0)*1000, f"recv {type(e).__name__}: {e}"
        return data, (time.perf_counter()-t0)*1000, "ok"
    except Exception as e:
        return b"", (time.perf_counter()-t0)*1000, f"connect {type(e).__name__}: {e}"
    finally:
        s.close()

def ssh_banner(ip: str, port=22) -> dict:
    data, ms, st = tcp_recv(ip, port)
    return {"ip": ip, "port": port, "banner": data.decode("latin1", "replace"), "ms": round(ms,1), "status": st, "ok": data.startswith(b"SSH-2.0-sshw_0.1"), "at": now()}

def load_auth():
    p = Path("/workspace/unkernel-redis-poc/secrets/REDIS_REQUIREPASS")
    os.environ["REDISCLI_AUTH"] = p.read_text().strip()

def redis_cli(ip: str, port: int, *args: str, timeout=180) -> dict:
    t0 = time.perf_counter()
    cmd = ["redis-cli", "-h", ip, "-p", str(port), "--no-auth-warning", *args]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=os.environ)
        ms = (time.perf_counter()-t0)*1000
        out = (r.stdout or "").strip()
        err = (r.stderr or "").strip()
        # scrub any accidental password
        passwd = os.environ.get("REDISCLI_AUTH","")
        if passwd:
            out = out.replace(passwd, "[redacted]")
            err = err.replace(passwd, "[redacted]")
        return {"ok": r.returncode==0, "ms": round(ms,1), "stdout": out[:500], "stderr": err[:300], "rc": r.returncode}
    except Exception as e:
        return {"ok": False, "ms": round((time.perf_counter()-t0)*1000,1), "error": type(e).__name__+": "+str(e)[:200]}

def connect_times(ip: str, port: int, n=30) -> dict:
    xs = []
    pongs = 0
    for i in range(n):
        r = redis_cli(ip, port, "PING")
        xs.append(r["ms"])
        if r.get("ok") and r.get("stdout") == "PONG":
            pongs += 1
    xs_sorted = sorted(xs)
    def pct(p):
        if not xs_sorted: return None
        k = (p/100)*(len(xs_sorted)-1)
        lo=int(k); hi=min(lo+1,len(xs_sorted)-1); f=k-lo
        return round(xs_sorted[lo]*(1-f)+xs_sorted[hi]*f, 3)
    return {"n": n, "pongs": pongs, "p50": pct(50), "p90": pct(90), "p99": pct(99), "min": round(min(xs),3) if xs else None, "max": round(max(xs),3) if xs else None, "mean": round(sum(xs)/len(xs),3) if xs else None}

def parse_benchmark(text: str) -> dict:
    # redis-benchmark prints throughput and hist. Example:
    # SET: rps=...  or "throughput summary" depending on version 8
    out = {"raw_tail": text[-2000:]}
    rps = None
    p50 = p99 = None
    for line in text.splitlines():
        low = line.lower().strip()
        if "requests per second" in low:
            # "12345.67 requests per second"
            try:
                rps = float(line.strip().split()[0])
            except Exception:
                pass
        if low.startswith("summary:"):
            # Redis 7+ sometimes: summary: ...
            out["summary"] = line.strip()
        # percentile lines like "p50=0.1 p99=1.2" or "50.000% <= 0.5 ms"
        if "% <=" in line or "percentile" in low or line.strip().startswith("p50") or "latency" in low:
            out.setdefault("pct_lines", []).append(line.strip())
        if "50.000%" in line or line.strip().startswith("50%"):
            parts=line.replace("<="," ").replace("ms","").split()
            for x in reversed(parts):
                try:
                    p50=float(x); break
                except Exception:
                    pass
        if "99.000%" in line or line.strip().startswith("99%"):
            parts=line.replace("<="," ").replace("ms","").split()
            for x in reversed(parts):
                try:
                    p99=float(x); break
                except Exception:
                    pass
    out["rps"]=rps; out["p50_ms"]=p50; out["p99_ms"]=p99
    return out

def benchmark(ip: str, port: int, tests: str, n: int, c: int, P: int, timeout=300) -> dict:
    cmd = ["redis-benchmark", "-h", ip, "-p", str(port), "--no-auth-warning",
           "-t", tests, "-n", str(n), "-c", str(c), "-P", str(P), "-q"]
    # -q is quiet but still prints rps. Without --csv we get "SET: 1234.00 requests per second"
    # Need percentiles: drop -q and use --precision, or use -q still and lose p50?
    # redis-benchmark 8 supports --percentile
    # -a is required (REDISCLI_AUTH is a redis-cli-only env). Do not log argv.
    auth = os.environ.get("REDISCLI_AUTH") or ""
    cmd = ["redis-benchmark", "-h", ip, "-p", str(port), "-a", auth,
           "-t", tests, "-n", str(n), "-c", str(c), "-P", str(P)]
    t0 = time.perf_counter()
    passwd = os.environ.get("REDISCLI_AUTH","") or ""
    def scrub(s: str) -> str:
        return s.replace(passwd, "[redacted]") if passwd else s
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=os.environ)
        ms = (time.perf_counter()-t0)*1000
        text = scrub((r.stdout or "") + "\n" + (r.stderr or ""))
        parsed = parse_benchmark(text)
        return {"ok": r.returncode==0, "wall_ms": round(ms,1), "c": c, "P": P, "n": n, "tests": tests, "rc": r.returncode, **parsed}
    except subprocess.TimeoutExpired:
        ms = (time.perf_counter()-t0)*1000
        return {"ok": False, "wall_ms": round(ms,1), "c": c, "P": P, "n": n, "tests": tests, "rc": "timeout", "error": f"TimeoutExpired after {timeout}s", "rps": None, "p50_ms": None, "p99_ms": None}

if __name__ == "__main__":
    import sys
    print("helper module; not a CLI", file=sys.stderr)
