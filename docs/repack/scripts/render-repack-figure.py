#!/usr/bin/env python3
"""One profile/timeline figure for the local workerd git-repack experiment."""
from pathlib import Path
import json
from datetime import datetime
from collections import defaultdict

import matplotlib.pyplot as plt
from matplotlib.dates import DateFormatter, AutoDateLocator
from matplotlib.lines import Line2D
import matplotlib.gridspec as gridspec

OUT = Path("/workspace/unkernel-wp/out/repack")
JSONL = OUT / "logs/guest-progress.jsonl"
PNG = OUT / "repack-profile.png"

rows = [
    ["git clone --filter=blob:none", "135 s", "6 s", "22.5×", "rc 0 · 116,282 objects · 32.16 MiB pack · 14,291 commits"],
    ["git repack -a -d", "29 s", "1 s", "29×", "rc 0 · 32.15 MiB · 1 pack"],
    ["git repack -a -d -f --depth=50 --window=250", "running", "104 s", "—", "native rc 0 · 33.06 MiB · guest still running at figure time"],
]

leaf = [
    ("create_delta", 83.09),
    ("sha1_process", 2.47),
    ("pack sort helpers", 1.82),
    ("crc32_z + libz", 1.33),
    ("memcpy / memset", 1.13),
    ("memcmp", 0.89),
    ("inflate (leaf)", 0.22),
    ("other git / musl", 9.05),
]


def load_swap():
    pts = []
    if not JSONL.exists():
        return pts
    for line in JSONL.read_text().splitlines():
        if not line.strip():
            continue
        d = json.loads(line)
        if d.get("source") != "guest-sampler":
            continue
        ts, kb = d.get("ts"), d.get("swap_used_kb")
        if ts is None or kb is None:
            continue
        try:
            t = datetime.fromisoformat(ts)
            if t.tzinfo is not None:
                t = t.replace(tzinfo=None)  # already ET
        except ValueError:
            continue
        pts.append((t, kb / 1024.0, d.get("phase") or "", d.get("job") or ""))
    return pts


def main():
    plt.rcParams.update({
        "font.family": "DejaVu Sans",
        "font.weight": "normal",
        "axes.facecolor": "#16181d",
        "figure.facecolor": "#0f1115",
        "text.color": "#e8eaed",
        "axes.labelcolor": "#c4c7ce",
        "xtick.color": "#9aa0a6",
        "ytick.color": "#9aa0a6",
        "axes.edgecolor": "#3c4048",
        "grid.color": "#2a2d34",
        "grid.linewidth": 0.6,
    })
    fig = plt.figure(figsize=(16, 9.6), dpi=150)  # 2400×1440
    fig.suptitle(
        "git repack of cloudflare/workerd on unkernel  ·  local miniflare",
        fontsize=17, color="#f1f3f4", y=0.985,
    )
    fig.text(
        0.5, 0.948,
        "96 MiB guest + 1 GiB swapfile   ·   pack.threads=1, pack.windowMemory=16m, pack.deltaCacheSize=8m   ·   "
        "clone is --filter=blob:none (full history, no blobs)   ·   2026-11-30, America/New_York",
        ha="center", fontsize=8, color="#9aa0a6",
    )

    gs = gridspec.GridSpec(
        3, 2, figure=fig,
        left=0.10, right=0.975, top=0.915, bottom=0.07,
        hspace=0.52, wspace=0.28,
        height_ratios=[0.72, 1.15, 1.25],
        width_ratios=[1.15, 0.85],
    )

    # --- table (full width) ---
    ax_t = fig.add_subplot(gs[0, :])
    ax_t.set_axis_off()
    ax_t.set_title("Wall time  ·  guest vs native", loc="left", fontsize=11, color="#e8eaed", pad=4)
    table = ax_t.table(
        cellText=rows,
        colLabels=["step", "guest", "native", "slowdown", "result"],
        loc="center", cellLoc="left",
        colWidths=[0.28, 0.08, 0.08, 0.08, 0.48],
    )
    table.auto_set_font_size(False)
    table.set_fontsize(8)
    table.scale(1, 1.55)
    for (r, c), cell in table.get_celld().items():
        cell.set_edgecolor("#3c4048")
        cell.set_linewidth(0.6)
        if r == 0:
            cell.set_facecolor("#2a2d34")
            cell.set_text_props(color="#e8eaed")
        else:
            cell.set_facecolor("#1c1f26" if r % 2 else "#16181d")
            cell.set_text_props(color="#d0d3d8")
            if c in (1, 2, 3):
                cell._loc = "center"
                cell.set_text_props(ha="center", color="#d0d3d8")

    # --- CPU bars ---
    ax_b = fig.add_subplot(gs[1, 0])
    labels = [x[0] for x in leaf][::-1]
    vals = [x[1] for x in leaf][::-1]
    colors = ["#f28b82" if "create_delta" in lab else "#8ab4f8" for lab in labels]
    ax_b.barh(range(len(labels)), vals, color=colors, height=0.7, edgecolor="none")
    ax_b.set_yticks(range(len(labels)), labels, fontsize=8)
    ax_b.set_xlim(0, 100)
    ax_b.set_xlabel("% of hop-0 kprof samples (169,284 samples, 240 s)    inclusive: pack-objects 97.9%, find_deltas 84.8%", fontsize=8)
    ax_b.set_title("CPU leaf hot spots  ·  hop 0", loc="left", fontsize=11, color="#e8eaed", pad=6)
    ax_b.grid(axis="x", alpha=0.5)
    ax_b.spines["top"].set_visible(False)
    ax_b.spines["right"].set_visible(False)
    for y, v in enumerate(vals):
        ax_b.text(v + 1.0, y, f"{v:.1f}%", va="center", fontsize=7.5, color="#e8eaed")

    # --- what dominates ---
    ax_n = fig.add_subplot(gs[1, 1])
    ax_n.set_axis_off()
    ax_n.set_title("What dominates", loc="left", fontsize=11, color="#e8eaed", pad=6)
    notes = (
        "Hop 0 kprof (user-instruction samples, period\n"
        "250,000) is almost entirely git pack-objects\n"
        "in userspace.\n\n"
        "83% of leaf samples are create_delta in\n"
        "diff-delta.c — the delta-search inner loop of\n"
        "the aggressive -f pack (window=250).\n"
        "find_deltas is 85% inclusive.\n\n"
        "zlib inflate / crc32 and SHA-1 are visible\n"
        "but small (~2% each). Syscalls are not in the\n"
        "CPU profile: 413k page faults cost 2.0 s total;\n"
        "write ×466k is 9 s; read ×14k waits 44 s.\n"
        "SwapUsed stays under 4 MiB — not swap-bound.\n\n"
        "A first /run hit the 120 s HTTP timeout; the\n"
        "pack ran as a /job with kprof on each hop.\n"
        "All numbers are local miniflare, not a deployed Worker."
    )
    ax_n.text(0.0, 0.98, notes, va="top", ha="left", fontsize=8.2, color="#c4c7ce",
              linespacing=1.38, transform=ax_n.transAxes)

    # --- swap timeline (full width) ---
    ax_s = fig.add_subplot(gs[2, :])
    pts = load_swap()
    phase_color = {
        "init": "#9aa0a6",
        "clone:filter=blob:none": "#81c995",
        "done": "#81c995",
        "repack:standard": "#8ab4f8",
        "repack:aggressive": "#fdd663",
        "repack": "#8ab4f8",
    }
    byjob = defaultdict(list)
    for t, mib, phase, job in pts:
        byjob[job or "?"].append((t, mib))
        ax_s.scatter(t, mib, s=14, color=phase_color.get(phase, "#9aa0a6"), zorder=3, linewidths=0)
    for job, seq in byjob.items():
        seq = sorted(seq)
        ax_s.plot([t for t, _ in seq], [m for _, m in seq], color="#5f6368", lw=0.8, alpha=0.85, zorder=2)
    if pts:
        peak = max(pts, key=lambda p: p[1])
        ax_s.annotate(
            f"peak {peak[1]:.2f} MiB  ({peak[2]})",
            xy=(peak[0], peak[1]),
            xytext=(12, 14), textcoords="offset points",
            fontsize=8, color="#fdd663",
            arrowprops=dict(arrowstyle="->", color="#fdd663", lw=0.8),
        )
    ax_s.set_ylabel("SwapUsed (MiB)", fontsize=9)
    ax_s.set_xlabel("guest sampler time (America/New_York)", fontsize=9)
    ax_s.set_title("Guest SwapUsed  ·  20 s sampler  ·  1 GiB swapfile, zswap lz4 10% pool", loc="left", fontsize=11, color="#e8eaed")
    ax_s.set_ylim(0, 5.5)
    ax_s.grid(True, alpha=0.5)
    ax_s.spines["top"].set_visible(False)
    ax_s.spines["right"].set_visible(False)
    ax_s.xaxis.set_major_formatter(DateFormatter("%H:%M"))
    ax_s.xaxis.set_major_locator(AutoDateLocator())
    handles = [
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#81c995", markersize=7, label="clone --filter=blob:none"),
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#8ab4f8", markersize=7, label="repack -a -d"),
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#fdd663", markersize=7, label="repack -a -d -f (aggressive)"),
    ]
    ax_s.legend(handles=handles, loc="upper left", frameon=False, fontsize=8, labelcolor="#c4c7ce")

    fig.savefig(PNG, dpi=150, facecolor=fig.get_facecolor())
    print(f"wrote {PNG} {PNG.stat().st_size} bytes")


if __name__ == "__main__":
    main()
