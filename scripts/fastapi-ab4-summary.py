#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Markdown table of scripts/fastapi-ab4.sh output: per case and arm, the median over repeats of req/s and p50/p99.
# usage: fastapi-ab4-summary.py <jsonl> [arms=base,defer,app,both]
import json, sys, statistics as st
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
arms = (sys.argv[2] if len(sys.argv) > 2 else "base,defer,app,both").split(",")
cases = []
for r in rows:
    k = (r["bench"]["case"], r["bench"]["c"])
    if k not in cases: cases.append(k)
print("| case | c | " + " | ".join(f"{a} req/s" for a in arms) + " | " + " | ".join(f"{a} p50 ms" for a in arms) + " | errors |")
print("|---|---:|" + "---:|" * (2 * len(arms)) + "---:|")
for case, c in cases:
    def m(a, f):
        v = [r["bench"][f] for r in rows if r["arm"] == a and r["bench"]["case"] == case and r["bench"]["c"] == c]
        return st.median(v) if v else None
    errs = sum(r["bench"]["errors"] for r in rows if r["bench"]["case"] == case and r["bench"]["c"] == c)
    base_rps, base_p50 = m(arms[0], "rps"), m(arms[0], "p50Ms")
    def cell(v, b, inv=False):
        if v is None: return "-"
        if b and v != b and arms: return f"{v:.1f} ({(v / b - 1) * 100:+.0f}%)"
        return f"{v:.1f}"
    print(f"| {case} | {c} | " + " | ".join(cell(m(a, 'rps'), base_rps) for a in arms) + " | " + " | ".join(cell(m(a, 'p50Ms'), base_p50) for a in arms) + f" | {errs} |")
n = len({r["rep"] for r in rows})
print(f"\n{n} repeats, medians of repeats; n per run {rows[0]['bench']['n'] if rows else '?'}.")
