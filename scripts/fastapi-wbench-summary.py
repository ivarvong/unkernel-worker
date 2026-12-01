#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Markdown table of scripts/fastapi-wbench-ab.sh output: per case and arm, medians over repeats of p50 ms and req/s.
# usage: fastapi-wbench-summary.py <jsonl> <arms,comma,separated>
import json, sys, statistics as st
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
arms = sys.argv[2].split(",")
cases = []
for r in rows:
    k = (r["bench"]["case"], r["bench"]["c"])
    if k not in cases: cases.append(k)
print("| case | c | " + " | ".join(f"{a} p50 ms" for a in arms) + " | " + " | ".join(f"{a} req/s" for a in arms) + " | non-2xx |")
print("|---|---:|" + "---:|" * (2 * len(arms)) + "---:|")
for k in cases:
    sel = lambda a: [r["bench"] for r in rows if r["arm"] == a and (r["bench"]["case"], r["bench"]["c"]) == k]
    g = lambda a, f: st.median([b[f] for b in sel(a)]) if sel(a) else float("nan")
    bad = sum(v for r in rows if (r["bench"]["case"], r["bench"]["c"]) == k for c, v in r["bench"]["codes"].items() if not c.startswith("2"))
    b0 = g(arms[0], "rps")
    print(f"| {k[0]} | {k[1]} | " + " | ".join(f"{g(a, 'p50Ms'):g}" for a in arms) + " | " + " | ".join(f"{g(a, 'rps'):g}" + ("" if a == arms[0] else f" ({(g(a, 'rps') / b0 - 1) * 100:+.0f}%)") for a in arms) + f" | {bad} |")
print(f"\n{len({r['rep'] for r in rows})} repeats, medians; n per run {rows[0]['bench']['n']}.")
