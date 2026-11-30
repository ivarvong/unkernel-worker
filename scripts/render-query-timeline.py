#!/usr/bin/env python3
"""Render a local WordPress/kotel query timeline PNG from queries.json."""
import json, sys
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch

src, out = sys.argv[1], sys.argv[2]
rep = json.loads(Path(src).read_text())
qs = rep["queries"]
if not qs:
    fig, ax = plt.subplots(figsize=(10, 2))
    ax.set_title("No queries decoded")
    ax.axis("off")
    fig.savefig(out, dpi=140, bbox_inches="tight")
    raise SystemExit(0)

# Use write-to-read rtt when present, else syscall dur (minimum bar 0.2 ms so it's visible)
t0 = 0.0
rows = []
for q in qs:
    start = q.get("tRelMs") or 0.0
    dur = q.get("rttMs") if q.get("rttMs") is not None else q.get("durMs") or 0.0
    dur = max(dur, 0.15)
    sql = " ".join((q.get("sql") or q.get("kind") or "").split())
    if len(sql) > 80:
        sql = sql[:77] + "..."
    rows.append((q["n"], start, dur, sql, q.get("kind")))

tmax = max(s + d for _, s, d, _, _ in rows)
fig_h = max(3.5, 0.32 * len(rows) + 1.8)
fig, ax = plt.subplots(figsize=(14, fig_h))
for i, (n, start, dur, sql, kind) in enumerate(rows):
    y = len(rows) - i
    color = "#2a6f97" if kind == "COM_QUERY" else "#bc4749"
    ax.barh(y, dur, left=start, height=0.6, color=color, edgecolor="none")
    ax.text(start + dur + tmax * 0.01, y, f"{n}. {sql}", va="center", ha="left", fontsize=7, family="monospace")
ax.set_yticks([])
ax.set_xlabel("milliseconds from first query (guest kwtel clock)")
title = f"WordPress post render — {len(rows)} SQL commands via kwtel/kotel (local)"
if rep.get("http"):
    title += f"  ·  HTTP {rep['http'].get('status')} in {rep['http'].get('wallMs')} ms"
ax.set_title(title)
ax.set_xlim(0, tmax * 1.55 + 1)
ax.set_ylim(0.3, len(rows) + 1.2)
ax.spines["top"].set_visible(False)
ax.spines["right"].set_visible(False)
ax.spines["left"].set_visible(False)
fig.tight_layout()
fig.savefig(out, dpi=140, bbox_inches="tight", facecolor="white")
print(f"wrote {out}")
