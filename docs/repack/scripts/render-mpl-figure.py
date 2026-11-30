#!/usr/bin/env python3
"""Profile figure: full clone + standard pack of ivarvong/mpl, prod vs native."""
from pathlib import Path
import json
from datetime import datetime
from collections import defaultdict

import matplotlib.pyplot as plt
from matplotlib.dates import DateFormatter, AutoDateLocator
from matplotlib.lines import Line2D
import matplotlib.gridspec as gridspec

OUT = Path("/workspace/unkernel-wp/out/repack")
JSONL = OUT / "logs/mpl-progress.jsonl"
PNG = OUT / "mpl-profile.png"

rows = [
    ["git clone (full, with blobs)", "65 s", "1.454 s", "44.7×", "rc 0 · 4,186 objects · 25.66 MiB pack · 98 commits · shallow=false"],
    ["git repack -a -d", "11 s", "0.118 s", "93.2×", "rc 0 · still 4,186 objects · 25.66 MiB · 1 pack"],
]

pack_leaf = [
    ("sha1_process", 56.75),
    ("crc32_z", 19.26),
    ("musl +0x18200", 6.53),
    ("busybox (sampler)", 2.08),
    ("memcmp", 1.61),
    ("sha1recompress", 1.15),
    ("memcpy", 0.97),
    ("libz / inflate", 1.10),
    ("other", 10.55),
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
            t = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
            if t.tzinfo is not None:
                t = t.replace(tzinfo=None)
        except ValueError:
            continue
        pts.append((t, kb / 1024.0, d.get("phase") or "", d.get("job") or ""))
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
        "git pack-objects of ivarvong/mpl on unkernel  ·  production vs native",
        fontsize=16, color="#f1f3f4", y=0.985,
    )
    fig.text(
        0.5, 0.948,
        "Full clone (with blobs)  ·  96 MiB guest + 1 GiB swapfile  ·  pack.threads=1, windowMemory=16m, deltaCacheSize=8m  ·  "
        "Worker unkernel-redis-poc only  ·  2026-11-30, America/New_York",
        ha="center", fontsize=8, color="#9aa0a6",
    )

    gs = gridspec.GridSpec(
        3, 2, figure=fig,
        left=0.10, right=0.98, top=0.915, bottom=0.07,
        hspace=0.55, wspace=0.28,
        height_ratios=[0.72, 1.20, 1.20],
        width_ratios=[1.15, 0.85],
    )

    ax_t = fig.add_subplot(gs[0, :])
    ax_t.set_axis_off()
    ax_t.set_title(
        "Wall time  ·  production guest (unkernel-redis-poc, VM mpl) vs native (git 2.47.3)",
        loc="left", fontsize=11, color="#e8eaed", pad=4,
    )
    table = ax_t.table(
        cellText=rows,
        colLabels=["step", "prod guest", "native", "slowdown", "result"],
        loc="center", cellLoc="left",
        colWidths=[0.24, 0.10, 0.10, 0.10, 0.46],
    )
    table.auto_set_font_size(False)
    table.set_fontsize(8)
    table.scale(1, 1.7)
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

    ax_b = fig.add_subplot(gs[1, 0])
    labels = [x[0] for x in pack_leaf][::-1]
    vals = [x[1] for x in pack_leaf][::-1]
    colors = ["#f28b82" if lab == "sha1_process" else ("#fdd663" if lab == "crc32_z" else "#8ab4f8") for lab in labels]
    ax_b.barh(range(len(labels)), vals, color=colors, height=0.72, edgecolor="none")
    ax_b.set_yticks(range(len(labels)), labels, fontsize=8)
    ax_b.set_xlim(0, 100)
    ax_b.set_xlabel("5,588 samples, period 250,000  ·  hop 0 of the pack-only job (fresh boot, not a restore)", fontsize=7.5)
    ax_b.set_title("CPU leaf hot spots  ·  production  git repack -a -d", loc="left", fontsize=11, color="#e8eaed", pad=5)
    ax_b.grid(axis="x", alpha=0.5)
    ax_b.spines["top"].set_visible(False)
    ax_b.spines["right"].set_visible(False)
    for y, v in enumerate(vals):
        ax_b.text(v + 1.0, y, f"{v:.1f}%", va="center", fontsize=7.5, color="#e8eaed")

    ax_n = fig.add_subplot(gs[1, 1])
    ax_n.set_axis_off()
    ax_n.set_title("What dominates", loc="left", fontsize=11, color="#e8eaed", pad=6)
    notes = (
        "Two production jobs on VM mpl, one hop each,\n"
        "rc 0. No isolate CPU-limit deaths, no\n"
        "checkpoints.\n\n"
        "The pack job started fresh after the clone\n"
        "job finished, so kwtel was armed at boot.\n"
        "(The SDK still skips forced telemetry on\n"
        "snapshot restore: kernel.ts, `&& !restore`.)\n\n"
        "Standard pack of an already-packed 25.66 MiB\n"
        "repo is SHA-1 + crc32, not create_delta:\n"
        "sha1_process 56.8%, crc32_z 19.3%. zlib\n"
        "inflate is under 2%. Peak SwapUsed 1.25 MiB\n"
        "during clone checkout; 0.63 MiB during pack.\n"
        "pswpin/pswpout stayed 0.\n\n"
        "Native baseline: same full clone + standard\n"
        "pack, git 2.47.3, same pack knobs."
    )
    ax_n.text(0.0, 0.98, notes, va="top", ha="left", fontsize=8.3, color="#c4c7ce",
              linespacing=1.38, transform=ax_n.transAxes)

    ax_s = fig.add_subplot(gs[2, :])
    pts = load_swap()
    phase_color = {
        "init": "#9aa0a6",
        "apk": "#9aa0a6",
        "clone:full": "#81c995",
        "done": "#81c995",
        "repack:standard": "#8ab4f8",
    }
    byjob = defaultdict(list)
    for t, mib, phase, job in pts:
        byjob[job or "?"].append((t, mib))
        ax_s.scatter(t, mib, s=16, color=phase_color.get(phase, "#9aa0a6"), zorder=3, linewidths=0)
    for job, seq in byjob.items():
        seq = sorted(seq)
        ax_s.plot([t for t, _ in seq], [m for _, m in seq], color="#5f6368", lw=0.9, alpha=0.85, zorder=2)
    if pts:
        peak = max(pts, key=lambda p: p[1])
        ax_s.annotate(
            f"peak {peak[1]:.2f} MiB  ({peak[2]})",
            xy=(peak[0], peak[1]),
            xytext=(10, 12), textcoords="offset points",
            fontsize=8, color="#fdd663",
            arrowprops=dict(arrowstyle="->", color="#fdd663", lw=0.8),
        )
    ax_s.set_ylabel("SwapUsed (MiB)", fontsize=9)
    ax_s.set_xlabel("guest sampler time (America/New_York)", fontsize=9)
    ax_s.set_title("Guest SwapUsed  ·  ~5 s sampler  ·  1 GiB swapfile, zswap lz4 10% pool", loc="left", fontsize=11, color="#e8eaed")
    ax_s.set_ylim(0, 2.0)
    ax_s.grid(True, alpha=0.5)
    ax_s.spines["top"].set_visible(False)
    ax_s.spines["right"].set_visible(False)
    ax_s.xaxis.set_major_formatter(DateFormatter("%H:%M:%S"))
    ax_s.xaxis.set_major_locator(AutoDateLocator())
    handles = [
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#81c995", markersize=7, label="full clone"),
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#8ab4f8", markersize=7, label="repack -a -d"),
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#9aa0a6", markersize=7, label="init / apk"),
    ]
    ax_s.legend(handles=handles, loc="upper left", frameon=False, fontsize=8, labelcolor="#c4c7ce")

    fig.text(
        0.10, 0.015,
        "Jobs j-mx3mgej5-3899a3 (clone, 1 hop, 83 s wall) and j-mx3miquz-2da488 (pack, 1 hop, 15 s wall)  ·  "
        "no redeploy  ·  Redis PING was PONG before and after  ·  guest git 2.54.1, native git 2.47.3",
        fontsize=6.8, color="#9aa0a6", ha="left",
    )
    fig.savefig(PNG, dpi=150, facecolor=fig.get_facecolor())
    print(f"wrote {PNG} {PNG.stat().st_size} bytes")


if __name__ == "__main__":
    main()
