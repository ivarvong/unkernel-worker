#!/usr/bin/env python3
"""Profile/timeline figure: local miniflare vs production unkernel-redis-poc vs native."""
from pathlib import Path
import json
from datetime import datetime
from collections import defaultdict

import matplotlib.pyplot as plt
from matplotlib.dates import DateFormatter, AutoDateLocator
from matplotlib.lines import Line2D
import matplotlib.gridspec as gridspec

OUT = Path("/workspace/unkernel-wp/out/repack")
LOCAL_JSONL = OUT / "logs/guest-progress.jsonl"
PROD_JSONL = OUT / "logs/prod-progress.jsonl"
PNG = OUT / "repack-profile.png"

rows = [
    ["git clone --filter=blob:none", "135 s", "166 s", "6 s", "local 22.5× · prod 27.7×  ·  14,291 commits, shallow=false"],
    ["git repack -a -d", "29 s", "34 s", "1 s", "local 29× · prod 34×  ·  1 pack, rc 0"],
    ["git clone (full, blobs)", "cancelled ~15 min", "—", "10 s", "not the matching baseline; guest cancelled, native 182,787 objs / 99.15 MiB"],
    ["git repack -a -d -f --depth=50 --window=250", "ABORTED", "not run", "—", "local job cancelled at hops=4, pack still 32.15 MiB; dropped from the plan"],
]

# Prod hop 2 is clone. Local hop 0 mixed standard + aborted aggressive — shown for contrast, labeled.
prod_leaf = [
    ("sha1_process", 41.69),
    ("inflate", 8.18),
    ("libz +0x7f20", 7.95),
    ("musl +0x18200", 5.85),
    ("libz +0xad60", 4.22),
    ("crc32_z", 3.61),
    ("memmove", 2.43),
    ("adler32_z", 1.62),
    ("memset", 1.31),
    ("other", 23.14),
]
local_leaf = [
    ("create_delta", 83.09),
    ("sha1_process", 2.47),
    ("pack sort helpers", 1.82),
    ("crc32_z + libz", 1.33),
    ("memcpy / memset", 1.13),
    ("memcmp", 0.89),
    ("inflate (leaf)", 0.22),
    ("other git / musl", 9.05),
]


def load_swap(path, site):
    pts = []
    if not path.exists():
        return pts
    for line in path.read_text().splitlines():
        if not line.strip():
            continue
        d = json.loads(line)
        if d.get("source") != "guest-sampler":
            continue
        ts, kb = d.get("ts"), d.get("swap_used_kb")
        if ts is None or kb is None:
            continue
        try:
            t = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
            if t.tzinfo is not None:
                t = t.replace(tzinfo=None)
        except ValueError:
            continue
        pts.append((t, kb / 1024.0, d.get("phase") or "", site))
    return pts


def main():
    plt.rcParams.update({
        "font.family": "DejaVu Sans",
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
    fig = plt.figure(figsize=(16, 9.6), dpi=150)
    fig.suptitle(
        "git pack-objects of cloudflare/workerd on unkernel  ·  local vs production",
        fontsize=16, color="#f1f3f4", y=0.985,
    )
    fig.text(
        0.5, 0.948,
        "96 MiB guest + 1 GiB swapfile   ·   pack.threads=1, windowMemory=16m, deltaCacheSize=8m   ·   "
        "clone --filter=blob:none   ·   native baseline is the same filter + standard pack only   ·   2026-11-30, America/New_York",
        ha="center", fontsize=7.8, color="#9aa0a6",
    )

    gs = gridspec.GridSpec(
        3, 2, figure=fig,
        left=0.07, right=0.98, top=0.915, bottom=0.065,
        hspace=0.55, wspace=0.28,
        height_ratios=[0.85, 1.15, 1.20],
        width_ratios=[1.0, 1.0],
    )

    ax_t = fig.add_subplot(gs[0, :])
    ax_t.set_axis_off()
    ax_t.set_title(
        "Wall time  ·  local miniflare vs production (unkernel-redis-poc) vs native (git 2.47.3)",
        loc="left", fontsize=11, color="#e8eaed", pad=4,
    )
    table = ax_t.table(
        cellText=rows,
        colLabels=["step", "local guest", "prod guest", "native", "notes"],
        loc="center", cellLoc="left",
        colWidths=[0.24, 0.10, 0.10, 0.07, 0.49],
    )
    table.auto_set_font_size(False)
    table.set_fontsize(7.4)
    table.scale(1, 1.62)
    for (r, c), cell in table.get_celld().items():
        cell.set_edgecolor("#3c4048")
        cell.set_linewidth(0.6)
        if r == 0:
            cell.set_facecolor("#2a2d34")
            cell.set_text_props(color="#e8eaed")
        else:
            cell.set_facecolor("#1c1f26" if r % 2 else "#16181d")
            color = "#d0d3d8"
            if r == 4:  # aborted row (1-based header + 3 data? r=4 is 4th data row)
                color = "#fdd663"
            if r == 3 and c in (1, 2):
                color = "#9aa0a6"
            if r == 4:
                color = "#fdd663"
            cell.set_text_props(color=color)
            if c in (1, 2, 3):
                cell._loc = "center"
                cell.set_text_props(ha="center", color=color)

    def bars(ax, data, title, xlabel, highlight):
        labels = [x[0] for x in data][::-1]
        vals = [x[1] for x in data][::-1]
        colors = ["#f28b82" if highlight in lab else "#8ab4f8" for lab in labels]
        ax.barh(range(len(labels)), vals, color=colors, height=0.72, edgecolor="none")
        ax.set_yticks(range(len(labels)), labels, fontsize=7.4)
        ax.set_xlim(0, 100)
        ax.set_xlabel(xlabel, fontsize=7)
        ax.set_title(title, loc="left", fontsize=10, color="#e8eaed", pad=5)
        ax.grid(axis="x", alpha=0.5)
        ax.spines["top"].set_visible(False)
        ax.spines["right"].set_visible(False)
        for y, v in enumerate(vals):
            ax.text(v + 1.0, y, f"{v:.1f}%", va="center", fontsize=7, color="#e8eaed")

    ax_b = fig.add_subplot(gs[1, 0])
    bars(
        ax_b, prod_leaf,
        "CPU leaf hot spots  ·  production hop 2 (clone)",
        "24,608 samples  ·  mid-clone checkpoint hop  ·  finishing hop 3 (standard pack) had no kwtel on restore",
        "sha1_process",
    )

    ax_c = fig.add_subplot(gs[1, 1])
    bars(
        ax_c, local_leaf,
        "CPU leaf hot spots  ·  local hop 0 (mixed; not standard-only)",
        "169,284 samples, 240 s  ·  29 s standard + start of aborted aggressive  ·  create_delta is mostly -f pack",
        "create_delta",
    )

    # --- swap: two panels would be tight; one axis with elapsed minutes per site ---
    ax_s = fig.add_subplot(gs[2, :])
    local_pts = load_swap(LOCAL_JSONL, "local")
    prod_pts = load_swap(PROD_JSONL, "prod")

    def elapsed(pts):
        if not pts:
            return []
        t0 = min(t for t, *_ in pts)
        return [((t - t0).total_seconds() / 60.0, mib, phase, site) for t, mib, phase, site in pts]

    phase_color = {
        "init": "#9aa0a6",
        "clone:filter=blob:none": "#81c995",
        "done": "#81c995",
        "repack:standard": "#8ab4f8",
        "repack:aggressive": "#f28b82",
        "repack": "#8ab4f8",
    }
    for pts, lw, alpha, label_site in (
        (elapsed(local_pts), 1.1, 0.9, "local"),
        (elapsed(prod_pts), 1.3, 1.0, "prod"),
    ):
        if not pts:
            continue
        xs = [x for x, *_ in pts]
        ys = [m for _, m, *_ in pts]
        ax_s.plot(xs, ys, color="#5f6368", lw=lw, alpha=0.7, zorder=2)
        for x, mib, phase, site in pts:
            ax_s.scatter(x, mib, s=16 if site == "prod" else 12,
                         color=phase_color.get(phase, "#9aa0a6"),
                         marker="o" if site == "prod" else "s",
                         zorder=3, linewidths=0, alpha=0.95)
        peak = max(pts, key=lambda p: p[1])
        if label_site == "prod" or peak[1] >= 3.0:
            ax_s.annotate(
                f"{label_site} peak {peak[1]:.2f} MiB  ({peak[2]})",
                xy=(peak[0], peak[1]),
                xytext=(8, 12 if label_site == "prod" else -16),
                textcoords="offset points",
                fontsize=7.5, color="#fdd663" if label_site == "prod" else "#c4c7ce",
                arrowprops=dict(arrowstyle="->", color="#fdd663" if label_site == "prod" else "#9aa0a6", lw=0.7),
            )

    ax_s.set_ylabel("SwapUsed (MiB)", fontsize=9)
    ax_s.set_xlabel("minutes from first sample of that run (America/New_York clocks in the JSONL)", fontsize=8)
    ax_s.set_title(
        "Guest SwapUsed  ·  20 s sampler  ·  1 GiB swapfile, zswap lz4 10%  ·  squares = local, circles = prod",
        loc="left", fontsize=11, color="#e8eaed",
    )
    ax_s.set_ylim(0, 8.5)
    ax_s.grid(True, alpha=0.5)
    ax_s.spines["top"].set_visible(False)
    ax_s.spines["right"].set_visible(False)
    handles = [
        Line2D([0], [0], marker="s", color="none", markerfacecolor="#81c995", markersize=7, label="local clone"),
        Line2D([0], [0], marker="s", color="none", markerfacecolor="#8ab4f8", markersize=7, label="local standard / aborted aggressive"),
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#81c995", markersize=8, label="prod clone"),
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#8ab4f8", markersize=8, label="prod standard"),
    ]
    ax_s.legend(handles=handles, loc="upper right", frameon=False, fontsize=7.5, labelcolor="#c4c7ce", ncol=2)

    # footer hops note
    fig.text(
        0.07, 0.012,
        "Production job j-mx3jl4fw-29ef7a on unkernel-redis-poc (VM repack): hop 0 platform reset of a fresh DO; hop 1 died at the 300 s isolate CPU limit mid-standard (disk rolled back); "
        "hop 2 checkpointed mid-clone; hop 3 finished clone 166 s + standard 34 s, rc 0. Redis PING PONG after deploy. Local aggressive cancelled 12:23:07 PM EST.",
        fontsize=6.6, color="#9aa0a6", ha="left",
    )

    fig.savefig(PNG, dpi=150, facecolor=fig.get_facecolor())
    print(f"wrote {PNG} {PNG.stat().st_size} bytes", flush=True)


if __name__ == "__main__":
    main()
