# s3.py: shared guest probe (S) and parser for session 3.
import json, re
S = ("echo \"@@ $(cat /proc/uptime)\"; "
     "grep -E '^(pswpin|pswpout|pgmajfault|pgscan_kswapd|pgscan_direct|pgsteal_kswapd|pgsteal_direct|workingset_refault_anon|workingset_refault_file) ' /proc/vmstat; "
     "grep -E '^(MemTotal|MemFree|MemAvailable|Cached|AnonPages|SwapTotal|SwapFree|SwapCached|Zswap|Zswapped):' /proc/meminfo; "
     "for p in $(pidof pi); do grep -E '^(VmRSS|VmSwap):' /proc/$p/status | sed 's/^/pi/'; done; "
     "awk '$4>0||$8>0{print \"ds\",$3,$4,$6,$8,$10}' /proc/diskstats; echo '@@end'")
def attrs(f, name):
    out = []
    for l in open(f):
        for m in re.finditer(r'"name":"%s","at":\d+,"clock":"[^"]+","attrs":(\{[^}]*\})' % re.escape(name), l):
            out.append(json.loads(m.group(1)))
    return out
def parse(f):
    ft = None; snaps = []; cur = None
    for l in open(f):
        a, _, x = l.rstrip("\n").partition(" ")
        if ft is None and '"text_delta"' in x: ft = int(a)
        if x.startswith("@@end"): cur = None; continue
        if x.startswith("@@ "): cur = {"t": int(a)}; snaps.append(cur); continue
        if cur is None: continue
        m = re.match(r'^(\w+):?\s+(\d+)', x)
        if m and not x.startswith("ds "): cur[m.group(1)] = int(m.group(2)); continue
        m = re.match(r'^ds (\S+) (\d+) (\d+) (\d+) (\d+)', x)
        if m: cur["rs_" + m.group(1)] = int(m.group(3)); cur["ws_" + m.group(1)] = int(m.group(5))
    cs, ce = attrs(f, "counters.start"), attrs(f, "counters.end")
    s, e = (cs[0] if cs else {}), (ce[-1] if ce else {})
    d = lambda k: e.get(k, 0) - s.get(k, 0)
    fl = attrs(f, "disk.flush")
    r = dict(firstText=ft, saves=d("saves"), syncMs=d("syncMs"), r2Chunks=d("r2Chunks"), blkWrites=d("blkWrites"), gated=d("sYieldGated"),
             isoKernels=s.get("isolateKernels"), wasmMiB=s.get("wasmMiB"),
             flushGuest=sum(1 for x in fl if x["why"] == "guest"), flushForced=sum(1 for x in fl if x["why"] == "forced"),
             flushBlocks=sum(x["blocks"] for x in fl), flushSyncMs=sum(x["syncMs"] for x in fl),
             flushForcedSyncMs=sum(x["syncMs"] for x in fl if x["why"] == "forced"), flushes=[[x["why"][0], x["blocks"], x["lo"], x["hi"], x["syncMs"]] for x in fl][:60])
    if len(snaps) >= 2:
        b, a2 = snaps[0], snaps[1]
        for k in ("pswpin", "pswpout", "pgmajfault", "pgscan_kswapd", "pgscan_direct", "pgsteal_kswapd", "pgsteal_direct", "workingset_refault_anon", "workingset_refault_file"):
            if k in b and k in a2: r["d_" + k] = a2[k] - b[k]
        for k in ("MemTotal", "MemFree", "MemAvailable", "Cached", "AnonPages", "SwapTotal", "SwapFree", "SwapCached", "Zswap", "piVmRSS", "piVmSwap"):
            if k in b: r["pre_" + k] = b[k]
            if k in a2: r["post_" + k] = a2[k]
        for k in list(b):
            if k.startswith(("rs_", "ws_")) and k in a2: r["d_" + k] = a2[k] - b[k]
    return r
