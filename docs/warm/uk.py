#!/usr/bin/env python3
# uk.py: client for the warm-image routes. Never prints tokens. Client-side timer: t=0 when the request is sent.
#   uk.py exec <name> <vm> <cmd> [timeoutMs]   POST /vm/<vm>/web/exec, streamed; raw lines -> raw/<name>.ndjson (client ms prefix)
#   uk.py warm <name> <image> <vm> [tamper]     POST /warm/<image> {vm}
#   uk.py clone <name> <image> <vm>             POST /warm/<image>/clone {vm}
#   uk.py post <name> <path> <json>             any POST
# ENV: UK_RUN_TOKEN; PROD=1 -> UK_URL through Cloudflare Access (cf-access-token); else local 127.0.0.1:8904. UK_DIR: output dir.
import json, os, subprocess, sys, time, http.client, ssl, urllib.parse
W = os.environ.get("UK_DIR", os.getcwd())
PROD = os.environ.get("PROD") == "1"
if PROD:
    U = os.environ["UK_URL"]  # the deployment, behind an access proxy
    TOK = os.environ["UK_RUN_TOKEN"]
else:
    U = "http://127.0.0.1:8904"
    TOK = os.environ["UK_RUN_TOKEN"]
os.makedirs(f"{W}/raw", exist_ok=True)

def headers():
    h = {"authorization": f"Bearer {TOK}", "content-type": "application/json"}
    if PROD:
        h["cf-access-token"] = subprocess.run(["cloudflared", "access", "token", f"-app={U}"], capture_output=True, text=True).stdout.strip()
    return h

def conn():
    u = urllib.parse.urlparse(U)
    return http.client.HTTPSConnection(u.hostname, timeout=900, context=ssl.create_default_context()) if u.scheme == "https" else http.client.HTTPConnection(u.hostname, u.port, timeout=900)

def post(path, body, name, stream=False):
    h = headers(); c = conn(); data = json.dumps(body)
    t0 = time.time()
    c.request("POST", path, body=data, headers=h)
    r = c.getresponse()
    tH = time.time()
    out = open(f"{W}/raw/{name}.ndjson", "w")
    lines = []; first_byte = None
    if stream:
        buf = b""
        while True:
            ch = r.read1(65536) if hasattr(r, "read1") else r.read(65536)
            if not ch: break
            now = time.time()
            if first_byte is None: first_byte = now
            buf += ch
            while b"\n" in buf:
                l, buf = buf.split(b"\n", 1)
                ms = round((now - t0) * 1000)
                lines.append((ms, l.decode("utf8", "replace")))
                out.write(f"{ms} {l.decode('utf8', 'replace')}\n")
        if buf: lines.append((round((time.time() - t0) * 1000), buf.decode("utf8", "replace"))); out.write(f"{lines[-1][0]} {lines[-1][1]}\n")
    else:
        b = r.read().decode("utf8", "replace"); out.write(b); lines.append((round((time.time() - t0) * 1000), b))
    out.close()
    return r.status, t0, tH, first_byte, lines, time.time()

def summarize(name, status, t0, tH, fb, lines, tEnd):
    ms = lambda t: round((t - t0) * 1000) if t else None
    s = {"name": name, "http": status, "headersMs": ms(tH), "firstByteMs": ms(fb), "totalMs": ms(tEnd)}
    deltas = [m for m, l in lines if '"text_delta"' in l]
    s["firstTokenMs"] = deltas[0] if deltas else None
    s["lastTokenMs"] = deltas[-1] if deltas else None
    s["deltas"] = len(deltas)
    s["agentEndMs"] = next((m for m, l in lines if '"type":"agent_end"' in l), None)
    s["distinctArrivalMs"] = len(set(deltas))
    for m, l in lines:
        try: j = json.loads(l.split(" ", 1)[1] if l[:1].isdigit() and " {" in l[:20] else l)
        except Exception: continue
        if not isinstance(j, dict): continue
        if j.get("event") == "start":
            b = j.get("boot") or {}
            s.update({"readyMs": j.get("readyMs"), "wasRunning": j.get("wasRunning"), "path": b.get("path"), "restoreMs": b.get("restoreMs"), "hygiene": b.get("hygiene"), "isolate": j.get("isolate"), "bootTotalMs": b.get("totalMs")})
        if j.get("event") == "end": s.update({"exit": j.get("exit"), "llm": j.get("llm")})
        if j.get("event") == "error": s["error"] = j.get("error")
    return s

if __name__ == "__main__":
    op, name = sys.argv[1], sys.argv[2]
    if op == "exec":
        vm, cmd = sys.argv[3], sys.argv[4]
        body = {"cmd": cmd, "timeoutMs": int(sys.argv[5]) if len(sys.argv) > 5 else 300000}
        s = summarize(name, *post(f"/vm/{vm}/web/exec", body, name, stream=True))
        s["tail"] = open(f"{W}/raw/{name}.ndjson").read()[-600:] if os.environ.get("TAIL") else None
    elif op in ("warm", "clone"):
        img, vm = sys.argv[3], sys.argv[4]
        body = {"vm": vm, **({"tamperKernelSha": True} if len(sys.argv) > 5 else {})}
        st, t0, tH, fb, lines, tEnd = post(f"/warm/{img}" + ("/clone" if op == "clone" else ""), body, name)
        s = {"name": name, "http": st, "wallMs": round((tEnd - t0) * 1000), "body": lines[0][1][:1500]}
    else:
        st, t0, tH, fb, lines, tEnd = post(sys.argv[3], json.loads(sys.argv[4]), name)
        s = {"name": name, "http": st, "wallMs": round((tEnd - t0) * 1000), "body": lines[0][1][:1500]}
    line = json.dumps(s)
    open(f"{W}/results.ndjson", "a").write(line + "\n")
    print(line)
