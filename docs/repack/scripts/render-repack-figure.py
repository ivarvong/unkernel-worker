#!/usr/bin/env python3
"""Profile/timeline figure: local miniflare vs production unkernel-redis-poc vs native.

The production after-fix job (afternoon, kwtel armed on snapshot restore) is the
right-hand profile panel. Earlier same-day numbers stay in the table.
"""
from pathlib import Path
import json
from datetime import datetime

import matplotlib.pyplot as plt
from matplotlib.lines import Line2D
import matplotlib.gridspec as gridspec

DOCS = Path(__file__).resolve().parents[1]
PNG = DOCS / "repack-profile.png"
PROD_LD9_JSONL = DOCS / "logs/prod-ld9-progress.jsonl"
PROD_JSONL = DOCS / "logs/prod-progress.jsonl"

rows = [
    ["git clone --filter=blob:none", "135 s", "166 s", "436 s*", "6 s", "14,291 commits, shallow=false. *After-fix guest wall includes hop-1 died-early (132.7 s) and replay."],
    ["git repack -a -d", "29 s", "34 s", "66 s", "1 s", "1 pack, rc 0. After-fix pack ran on a restored hop and was profiled."],
    ["git clone (full, blobs)", "cancelled ~15 min", "—", "—", "10 s", "not the matching baseline; guest cancelled, native 182,787 objs / 99.15 MiB"],
    ["git repack -a -d -f --depth=50 --window=250", "ABORTED", "not run", "not run", "—", "local job cancelled at hops=4, pack still 32.15 MiB; dropped from the plan"],
]

# Production hop 3 of j-mx3pd15v-f89330 (restore / done): standard pack. Leaves as stored
# by the worker; anonymous addresses are not invented names.
ld9_h3 = [
    ("[anon 0xffff98c50e84]", 4.40),
    ("[anon 0xffff98dae2a8]", 3.02),
    ("musl +0x18200", 2.62),
    ("[anon 0xffff98d68270]", 2.18),
    ("[anon 0xffff98c50ee8]", 1.96),
    ("[anon 0xffff98dad410]", 1.92),
    ("[anon 0xaaaab86c95d0]", 1.85),
    ("[anon 0xaaaab8736648]", 1.69),
    ("[anon 0xffff98dad4c0]", 1.54),
    ("[anon 0xaaaab882d704]", 1.52),
    ("other", 77.30),
]

# Production hop 2 of the same job (restore / checkpoint): remaining blob:none clone.
ld9_h2 = [
    ("sha1_process", 23.93),
    ("libz +0x7f20", 7.34),
    ("refname_matches_neg_refspec", 3.79),
    ("adler32_z", 2.33),
    ("memmove", 2.27),
    ("[anon 0xffff98a182a8]", 2.17),
    ("musl +0x18200", 1.95),
    ("libz +0xad60", 1.87),
    ("inflate", 1.57),
    ("other", 52.78),
]


def load_swap(path):
    pts = []
    if not path.exists():
        return pts
    for line in path.read_text().splitlines():
        if not line.strip():
            continue
        d = json.loads(line)
        if d.get("source") not in (None, "guest-sampler") and d.get("source") != "guest-sampler":
            # allow guest-sampler; skip control events
            if d.get("source") == "control":
                continue
        if d.get("source") == "control":
            continue
        ts, kb = d.get("ts"), d.get("swap_used_kb")
        if ts is None or kb is None:
            continue
        try:
            if isinstance(ts, (int, float)):
                t = datetime.fromtimestamp(ts)
            else:
                t = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
                if t.tzinfo is not None:
                    t = t.replace(tzinfo=None)
        except ValueError:
            continue
        pts.append((t, kb / 1024.0, d.get("phase") or ""))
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
    fig = plt.figure(figsize=(16, 10.2), dpi=150)
    fig.suptitle(
        "git pack-objects of cloudflare/workerd on unkernel  ·  kwtel on snapshot restore",
        fontsize=15.5, color="#f1f3f4", y=0.985,
    )
    fig.text(
        0.5, 0.952,
        "96 MiB guest + 1 GiB swapfile   ·   pack.threads=1, windowMemory=16m, deltaCacheSize=8m   ·   "
        "clone --filter=blob:none   ·   production is unkernel-redis-poc only   ·   2026-11-30, America/New_York",
        ha="center", fontsize=7.6, color="#9aa0a6",
    )

    gs = gridspec.GridSpec(
        3, 2, figure=fig,
        left=0.14, right=0.985, top=0.920, bottom=0.078,
        hspace=0.58, wspace=0.30,
        height_ratios=[0.82, 1.25, 1.15],
        width_ratios=[1.0, 1.0],
    )

    ax_t = fig.add_subplot(gs[0, :])
    ax_t.set_axis_off()
    ax_t.set_title(
        "Wall time  ·  local miniflare vs production (first run / after kwtel-on-restore) vs native (git 2.47.3)",
        loc="left", fontsize=10.5, color="#e8eaed", pad=4,
    )
    table = ax_t.table(
        cellText=rows,
        colLabels=["step", "local guest", "prod first", "prod after fix", "native", "notes"],
        loc="center", cellLoc="left",
        colWidths=[0.20, 0.09, 0.09, 0.10, 0.07, 0.45],
    )
    table.auto_set_font_size(False)
    table.set_fontsize(6.8)
    table.scale(1, 1.70)
    for (r, c), cell in table.get_celld().items():
        cell.set_edgecolor("#3c4048")
        cell.set_linewidth(0.6)
        if r == 0:
            cell.set_facecolor("#2a2d34")
            cell.set_text_props(color="#e8eaed")
        else:
            cell.set_facecolor("#1c1f26" if r % 2 else "#16181d")
            color = "#d0d3d8"
            if r == 4:
                color = "#fdd663"
            if r == 3 and c in (1, 2, 3):
                color = "#9aa0a6"
            if r == 4:
                color = "#fdd663"
            cell.set_text_props(color=color)
            if c in (1, 2, 3, 4):
                cell._loc = "center"
                cell.set_text_props(ha="center", color=color)

    def bars(ax, data, title, xlabel, highlight=None):
        labels = [x[0] for x in data][::-1]
        vals = [x[1] for x in data][::-1]
        colors = []
        for lab in labels:
            if highlight and highlight in lab:
                colors.append("#f28b82")
            elif lab == "other":
                colors.append("#5f6368")
            else:
                colors.append("#8ab4f8")
        ax.barh(range(len(labels)), vals, color=colors, height=0.72, edgecolor="none")
        ax.set_yticks(range(len(labels)), labels, fontsize=7.0)
        ax.set_xlim(0, 100)
        ax.set_xlabel(xlabel, fontsize=6.8)
        ax.set_title(title, loc="left", fontsize=10, color="#e8eaed", pad=5)
        ax.grid(axis="x", alpha=0.5)
        ax.spines["top"].set_visible(False)
        ax.spines["right"].set_visible(False)
        for y, v in enumerate(vals):
            ax.text(min(v + 1.0, 88 if v > 60 else v + 1.0), y, f"{v:.1f}%", va="center", fontsize=6.8, color="#e8eaed")

    ax_b = fig.add_subplot(gs[1, 0])
    bars(
        ax_b, ld9_h2,
        "After fix  ·  production hop 2 (restore, remaining clone)",
        "27,053 samples  ·  resume after hop-0 checkpoint  ·  before: a restore hop stored no kwtel",
        "sha1_process",
    )

    ax_c = fig.add_subplot(gs[1, 1])
    bars(
        ax_c, ld9_h3,
        "After fix  ·  production hop 3 (restore, standard pack)",
        "14,832 samples  ·  git repack -a -d in 66 s, rc 0  ·  leaves mostly anonymous; not renamed",
        None,
    )

    ax_s = fig.add_subplot(gs[2, :])
    first_pts = load_swap(PROD_JSONL)
    ld9_pts = load_swap(PROD_LD9_JSONL)
    phase_color = {
        "init": "#9aa0a6",
        "clone:filter=blob:none": "#81c995",
        "done": "#9aa0a6",
        "repack:standard": "#8ab4f8",
        "repack:aggressive": "#f28b82",
        "repack": "#8ab4f8",
    }

    def elapsed(pts):
        if not pts:
            return []
        t0 = min(t for t, *_ in pts)
        return [((t - t0).total_seconds() / 60.0, mib, phase) for t, mib, phase in pts]

    for pts, lw, marker, label_site in (
        (elapsed(first_pts), 1.0, "s", "prod first"),
        (elapsed(ld9_pts), 1.4, "o", "prod after fix"),
    ):
        if not pts:
            continue
        xs = [x for x, *_ in pts]
        ys = [m for _, m, *_ in pts]
        ax_s.plot(xs, ys, color="#5f6368", lw=lw, alpha=0.75, zorder=2)
        for x, mib, phase in pts:
            ax_s.scatter(x, mib, s=18 if label_site.endswith("fix") else 11,
                         color=phase_color.get(phase, "#9aa0a6"),
                         marker=marker, zorder=3, linewidths=0, alpha=0.95)
        peak = max(pts, key=lambda p: p[1])
        ax_s.annotate(
            f"{label_site} peak {peak[1]:.2f} MiB  ({peak[2]})",
            xy=(peak[0], peak[1]),
            xytext=(8, 14 if "fix" in label_site else -18),
            textcoords="offset points",
            fontsize=7.4, color="#fdd663" if "fix" in label_site else "#c4c7ce",
            arrowprops=dict(arrowstyle="->", color="#fdd663" if "fix" in label_site else "#9aa0a6", lw=0.7),
        )

    ax_s.set_ylabel("SwapUsed (MiB)", fontsize=9)
    ax_s.set_xlabel("minutes from first sample of that run (America/New_York)", fontsize=8)
    ax_s.set_title(
        "Guest SwapUsed  ·  20 s sampler  ·  1 GiB swapfile, zswap lz4 10%  ·  squares = first prod run, circles = after fix",
        loc="left", fontsize=10.5, color="#e8eaed",
    )
    ax_s.set_ylim(0, 8.5)
    ax_s.grid(True, alpha=0.5)
    ax_s.spines["top"].set_visible(False)
    ax_s.spines["right"].set_visible(False)
    handles = [
        Line2D([0], [0], marker="s", color="none", markerfacecolor="#81c995", markersize=7, label="first-run clone"),
        Line2D([0], [0], marker="s", color="none", markerfacecolor="#8ab4f8", markersize=7, label="first-run standard"),
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#81c995", markersize=8, label="after-fix clone"),
        Line2D([0], [0], marker="o", color="none", markerfacecolor="#8ab4f8", markersize=8, label="after-fix standard"),
    ]
    ax_s.legend(handles=handles, loc="upper right", frameon=False, fontsize=7.5, labelcolor="#c4c7ce", ncol=2)

    fig.text(
        0.10, 0.010,
        "After-fix job j-mx3pd15v-f89330 on unkernel-redis-poc (VM repack2, Worker 41d639f2…, 03:10:24–03:19:29 PM EST, 545 s, rc 0, hops 4, checkpoints 2). "
        "Hop 0 boot/checkpoint mid-clone, 22,710 samples. Hop 1 resume died-early (platform reset, no profile, disk rolled back). "
        "Hops 2–3 are snapshot restores with kwtel armed (27,053 and 14,832 samples). Before: job j-mx3jl4fw-29ef7a hop 3 restore had no kwtel. Redis PING PONG after deploy.",
        fontsize=6.2, color="#9aa0a6", ha="left",
    )

    fig.savefig(PNG, dpi=150, facecolor=fig.get_facecolor())
    print(f"wrote {PNG} {PNG.stat().st_size} bytes", flush=True)


if __name__ == "__main__":
    main()
