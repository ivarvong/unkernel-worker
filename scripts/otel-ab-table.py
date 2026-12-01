#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Hop table of otel-collect.mjs summaries: per arm (dir name before the first '-') and kind, the median over repeats
# of each repeat's p50, with the min..max of the repeats. usage: otel-ab-table.py <dir>/*/summary.json
import json, sys, statistics as st
KEYS = ["client total", "client <-> Worker round trip (outside the Worker)", "Worker: arrival -> DO response head (Worker clock)",
        "Worker <-> DO trivial RPC round trip (ping, just before)", "DO time to response head (Worker clock - ping)", "DO total",
        "bridge connect (kwtty CONNECT)", "bridge wait first byte (total)", "guest: written -> asgi start",
        "guest: asgi (FastAPI) to response start", "guest: response start -> first byte at DO", "guest idle in DO window"]
by = {}
for f in sys.argv[1:]:
    arm = f.split("/")[-2].split("-")[0]
    for k in json.load(open(f))["kinds"]:
        by.setdefault((k["kind"], arm), []).append(k["p50"])
arms = sorted({a for _, a in by}, reverse=True)
for kind in ["health", "get", "post"]:
    print(f"\n**{kind}** (ms, p50 of 30 per repeat; median of repeats [min..max], n={len(by.get((kind, arms[0]), []))} repeats)\n")
    print("| hop | " + " | ".join(arms) + " |\n|---|" + "---|" * len(arms))
    for key in KEYS:
        cells = []
        for a in arms:
            v = [p[key] for p in by.get((kind, a), []) if p.get(key) is not None]
            cells.append(f"{st.median(v):.1f} [{min(v):.1f}..{max(v):.1f}]" if v else "-")
        print(f"| {key} | " + " | ".join(cells) + " |")
