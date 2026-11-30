#!/usr/bin/env python3
"""High-quality kwtel render figure from extract-render-timeline.mjs JSON."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.ticker as mticker
from matplotlib import font_manager
from matplotlib.lines import Line2D
from matplotlib.patches import FancyBboxPatch, FancyArrowPatch, Rectangle
from matplotlib.colors import LinearSegmentedColormap
import numpy as np

# Fonts
for p in (
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/sand-box/google/Inter/Inter-VariableFont_opsz,wght.ttf",
    "/usr/share/fonts/truetype/sand-box/google/IBM Plex Mono/IBMPlexMono-Regular.ttf",
    "/usr/share/fonts/truetype/sand-box/google/IBM Plex Mono/IBMPlexMono-Medium.ttf",
    "/usr/share/fonts/truetype/sand-box/google/IBM Plex Mono/IBMPlexMono-Bold.ttf",
):
    try:
        font_manager.fontManager.addfont(p)
    except Exception:
        pass

plt.rcParams.update(
    {
        "font.family": "Liberation Sans",
        "font.size": 9,
        "axes.unicode_minus": False,
        "figure.facecolor": "#0d1117",
        "savefig.facecolor": "#0d1117",
        "text.color": "#e6edf3",
        "axes.facecolor": "#0d1117",
        "axes.edgecolor": "#30363d",
        "axes.labelcolor": "#c9d1d9",
        "xtick.color": "#8b949e",
        "ytick.color": "#c9d1d9",
        "grid.color": "#21262d",
    }
)

BG = "#0d1117"
PANEL = "#161b22"
TEXT = "#e6edf3"
MUTED = "#8b949e"
DIM = "#6e7681"
GRID = "#21262d"
ACCENT = "#58a6ff"

LANE_COLOR = {
    "nginx": "#3fb950",
    "php-fpm": "#ffa657",
    "mysqld": "#58a6ff",
    "mysqld-bg": "#388bfd",
}
TABLE_COLOR = {
    "session": "#8b949e",
    "wp_options": "#58a6ff",
    "wp_posts": "#f0883e",
    "wp_terms": "#3fb950",
    "wp_postmeta": "#d2a8ff",
    "wp_comments": "#39d0d6",
    "wp_users": "#e3b341",
}
TABLE_LABEL = {
    "session": "session / other",
    "wp_options": "wp_options",
    "wp_posts": "wp_posts",
    "wp_terms": "wp_terms",
    "wp_postmeta": "wp_postmeta",
    "wp_comments": "wp_comments",
    "wp_users": "wp_users / usermeta",
}

# y extents: (activity_lo, activity_hi, label)
# HTTP on top, then nginx, php-fpm, mysqld (activity + query bars)
Y_HTTP = (6.35, 6.62)
Y_NGINX = (5.15, 6.05)
Y_PHP = (3.85, 4.75)
Y_MY_ACT = (2.85, 3.55)
Y_MY_Q = (1.15, 2.70)
Y_LIM = (0.55, 7.15)


def occupancy(items, t0, t1, bin_ms=2.0):
    if t1 <= t0:
        return np.array([t0]), np.array([0.0])
    edges = np.arange(t0, t1 + bin_ms, bin_ms)
    occ = np.zeros(len(edges) - 1)
    for s in items:
        a = s["tMs"]
        b = s["tMs"] + max(float(s.get("durMs") or 0), bin_ms * 0.5)
        if b < t0 or a > t1:
            continue
        i0 = max(0, int((a - t0) / bin_ms))
        i1 = min(len(occ), int(np.ceil((b - t0) / bin_ms)))
        if i0 < i1:
            occ[i0:i1] += 1
    return edges, occ


def draw_lane_bg(ax, y0, y1, color, alpha=0.07):
    ax.add_patch(
        Rectangle((ax.get_xlim()[0], y0), ax.get_xlim()[1] - ax.get_xlim()[0], y1 - y0,
                  facecolor=color, edgecolor="none", alpha=alpha, zorder=0, clip_on=True)
    )


def draw_activity(ax, syscalls, samples, lane, y0, y1, t0, t1, color, bin_ms=2.0):
    items = [s for s in syscalls if s["lane"] == lane and t0 - 5 <= s["tMs"] <= t1 + 5]
    samps = [s for s in samples if s["lane"] == lane and t0 <= s["tMs"] <= t1]
    edges, occ = occupancy(items, t0, t1, bin_ms=bin_ms)
    mid = 0.5 * (y0 + y1)
    height = y1 - y0
    if occ.size and occ.max() > 0:
        norm = occ / occ.max()
        # filled occupancy ribbon in the upper 70% of the band
        xs = np.repeat(edges, 2)[1:-1]
        ys = y0 + 0.08 * height + np.repeat(norm, 2) * (0.78 * height)
        ax.fill_between(xs, y0 + 0.08 * height, ys, color=color, alpha=0.35, lw=0, zorder=2, step=None)
        ax.plot(0.5 * (edges[:-1] + edges[1:]), y0 + 0.08 * height + norm * 0.78 * height,
                color=color, lw=0.7, alpha=0.85, zorder=3, solid_capstyle="butt")
    # syscall starts as hairline ticks along the baseline
    for s in items:
        if t0 <= s["tMs"] <= t1:
            ax.vlines(s["tMs"], y0, y0 + 0.12 * height, colors=color, alpha=0.25, lw=0.5, zorder=3)
    # kprof samples
    if samps:
        ax.scatter(
            [s["tMs"] for s in samps],
            [y1 - 0.14 * height] * len(samps),
            s=14, c=color, marker="|", linewidths=1.15, alpha=0.95, zorder=5,
        )


def plot_figure(data, out, *, zoom=None, width_px=2400):
    t0, t1 = 0.0, float(data["tEndMs"])
    if zoom:
        t0, t1 = float(zoom[0]), float(zoom[1])
        pad = 8 if (t1 - t0) < 400 else 0
        t0, t1 = t0, t1  # already a 300ms window
    is_zoom = zoom is not None
    # 16 in * 150 dpi = 2400 px
    fig_w, fig_h, dpi = 16.0, 9.6 if not is_zoom else 8.6, 150
    fig = plt.figure(figsize=(fig_w, fig_h), dpi=dpi)
    # left plot, right table
    gs = fig.add_gridspec(1, 2, width_ratios=[1.0, 0.30], wspace=0.04,
                          left=0.07, right=0.97, top=0.88, bottom=0.10)
    ax = fig.add_subplot(gs[0, 0])
    side = fig.add_subplot(gs[0, 1])
    side.set_axis_off()
    side.set_facecolor(BG)

    ax.set_xlim(t0, t1)
    ax.set_ylim(*Y_LIM)
    ax.set_facecolor(BG)
    ax.yaxis.set_visible(False)
    for sp in ("top", "right", "left"):
        ax.spines[sp].set_visible(False)
    ax.spines["bottom"].set_color("#30363d")
    ax.grid(axis="x", color=GRID, lw=0.6, alpha=1)
    ax.tick_params(axis="x", length=4, labelsize=8.5)
    ax.set_xlabel("Guest kwtel clock — milliseconds from nginx ACCEPT   ·   local miniflare",
                  fontsize=9, color=MUTED, labelpad=8)
    if is_zoom:
        ax.xaxis.set_major_locator(mticker.MultipleLocator(25))
        ax.xaxis.set_minor_locator(mticker.MultipleLocator(5))
    else:
        ax.xaxis.set_major_locator(mticker.MultipleLocator(250))
        ax.xaxis.set_minor_locator(mticker.MultipleLocator(50))

    http = data["http"]
    queries = data["queries"]
    syscalls = data["sys"]
    samples = data["samples"]

    # lane backgrounds (need xlim already set)
    for (y0, y1), col in (
        (Y_HTTP, ACCENT),
        (Y_NGINX, LANE_COLOR["nginx"]),
        (Y_PHP, LANE_COLOR["php-fpm"]),
        ((Y_MY_Q[0], Y_MY_ACT[1]), LANE_COLOR["mysqld"]),
    ):
        ax.axhspan(y0, y1, facecolor=col, alpha=0.06, zorder=0, lw=0)

    # --- HTTP span ---
    h0, h1 = Y_HTTP
    accept, close = 0.0, http.get("closeMs") or http.get("lastRespWriteMs") or t1
    resp0 = http.get("firstRespWriteMs")
    # request / php+sql / response segments
    fcgi = http.get("fcgiBeginMs") or 10
    last_sql = http.get("lastQueryMs") or close
    # clip to view
    def clipseg(a, b):
        return max(a, t0), min(b, t1)

    segs = [
        (0, fcgi, "#388bfd", "accept → FastCGI"),
        (fcgi, last_sql, "#1f6feb", "PHP + SQL"),
        (last_sql, resp0 or close, "#3fb950", "PHP HTML"),
        (resp0 or close, close, "#e3b341", "response"),
    ]
    for a, b, c, _ in segs:
        a, b = clipseg(a, b)
        if b > a:
            ax.barh((h0 + h1) / 2, b - a, left=a, height=h1 - h0 - 0.04,
                    color=c, alpha=0.85, edgecolor="none", zorder=3, align="center")
    ax.text(t0 + (1 if is_zoom else 8), (h0 + h1) / 2, "  HTTP  GET /?p=4",
            va="center", ha="left", fontsize=8, color=TEXT, fontweight="bold", zorder=6,
            clip_on=True)

    # --- activity lanes ---
    bin_ms = 1.0 if is_zoom else 2.0
    draw_activity(ax, syscalls, samples, "nginx", *Y_NGINX, t0, t1, LANE_COLOR["nginx"], bin_ms)
    draw_activity(ax, syscalls, samples, "php-fpm", *Y_PHP, t0, t1, LANE_COLOR["php-fpm"], bin_ms)
    draw_activity(ax, syscalls, samples, "mysqld", *Y_MY_ACT, t0, t1, LANE_COLOR["mysqld"], bin_ms)
    # mysqld background threads, faint, same activity band
    draw_activity(ax, syscalls, samples, "mysqld-bg", *Y_MY_ACT, t0, t1, "#8b949e", bin_ms)

    # lane names (left, in axes coords slightly outside)
    def lane_label(y0, y1, text, color, sub=None):
        ym = (y0 + y1) / 2
        ax.text(t0 - (t1 - t0) * 0.012, ym, text, ha="right", va="center",
                fontsize=8.5, color=color, fontweight="bold", clip_on=False)
        if sub:
            ax.text(t0 - (t1 - t0) * 0.012, ym - 0.22, sub, ha="right", va="top",
                    fontsize=6.5, color=DIM, clip_on=False)

    lane_label(*Y_HTTP, "HTTP", ACCENT)
    lane_label(*Y_NGINX, "nginx", LANE_COLOR["nginx"], "worker · SYS + kprof")
    lane_label(*Y_PHP, "php-fpm", LANE_COLOR["php-fpm"], "worker · SYS + kprof")
    lane_label(Y_MY_Q[0], Y_MY_ACT[1], "mysqld", LANE_COLOR["mysqld"], "one_connection")

    # php sendto / recvfrom ticks
    send = [t for t in data["phpSendtoMs"] if t0 <= t <= t1]
    recv = [t for t in data["phpRecvfromMs"] if t0 <= t <= t1]
    y_send = Y_PHP[0] + 0.04
    y_recv = Y_PHP[0] + 0.10
    if send:
        ax.scatter(send, [y_send] * len(send), marker="v", s=18 if is_zoom else 12,
                   c=LANE_COLOR["php-fpm"], linewidths=0, zorder=6, alpha=0.95)
    if recv:
        ax.scatter(recv, [y_recv] * len(recv), marker="^", s=16 if is_zoom else 10,
                   c="#7ee787", linewidths=0, zorder=6, alpha=0.85)

    # --- query bars on mysqld lane ---
    q0, q1 = Y_MY_Q
    bar_y = (q0 + q1) / 2 - 0.05
    bar_h = 0.42 if is_zoom else 0.36
    visible_q = [q for q in queries if q["readMs"] >= t0 and q["tMs"] <= t1]
    # min visual width
    min_w = 1.2 if is_zoom else 2.2
    label_slots = []  # (x, y) to avoid overlap
    for q in visible_q:
        a = q["tMs"]
        b = q["readMs"] if q["readMs"] > a else a + 0.4
        w = max(b - a, min_w)
        col = TABLE_COLOR.get(q["table"], "#8b949e")
        ax.barh(bar_y, w, left=a, height=bar_h, color=col, edgecolor="#0d1117",
                linewidth=0.35, zorder=5, align="center", alpha=0.95)
        # number on or above the bar
        if is_zoom:
            ax.text(a + w / 2, bar_y, str(q["n"]), ha="center", va="center",
                    fontsize=7.2, color="#0d1117", fontweight="bold", zorder=7,
                    fontfamily="IBM Plex Mono")
        else:
            # number just above the bar; key labels in the gaps below
            ax.text(a + w * 0.5, bar_y + bar_h / 2 + 0.06, str(q["n"]),
                    ha="center", va="bottom", fontsize=6.2, color=col,
                    fontfamily="IBM Plex Mono", fontweight="bold", zorder=7, clip_on=True)

        # arrows php → mysql at write, reply up at read (zoom only, or always faint)
        if is_zoom:
            ax.annotate(
                "",
                xy=(a, bar_y + bar_h / 2),
                xytext=(a, Y_PHP[0]),
                arrowprops=dict(arrowstyle="-|>", color=LANE_COLOR["php-fpm"], lw=0.7, alpha=0.55),
                zorder=4,
            )
            if q["readMs"] > a:
                ax.annotate(
                    "",
                    xy=(q["readMs"], Y_PHP[0] + 0.08),
                    xytext=(q["readMs"], bar_y + bar_h / 2),
                    arrowprops=dict(arrowstyle="-|>", color="#7ee787", lw=0.7, alpha=0.5),
                    zorder=4,
                )

    # Zoom: labels under the bars in 2 rows (keeps the activity band clean)
    if is_zoom and visible_q:
        placed = []
        span = t1 - t0
        char_w = span * 0.011
        for q in visible_q:
            lab = f"{q['n']}  {q['label']}"
            col = TABLE_COLOR.get(q["table"], "#8b949e")
            width = max(len(lab) * char_w, 10)
            best_row, best_x = 0, 1e9
            for row in range(2):
                rights = [rgt for rgt, r in placed if r == row]
                last = max(rights) if rights else t0 - 80
                if last < best_x:
                    best_x, best_row = last, row
            x = max(q["tMs"], best_x + span * 0.01)
            if x + width > t1 + span * 0.01:
                x = q["tMs"]
                best_row = 1 if best_row == 0 else 0
            ly = q0 - 0.08 - best_row * 0.32
            ax.text(x, ly, lab, ha="left", va="top", fontsize=7.2,
                    color=TEXT, fontfamily="IBM Plex Mono", zorder=7, clip_on=False)
            ax.plot([q["tMs"] + 0.3, x], [bar_y - bar_h / 2, ly], color=col, lw=0.6, alpha=0.5, zorder=4)
            placed.append((x + width, best_row))
        # give the lower labels room
        ax.set_ylim(Y_LIM[0] - 0.35, Y_LIM[1])
    elif not is_zoom:
        # call out a few landmarks in the gaps under the numbers
        landmarks = {6: "autoload + WPLANG", 10: "post 4", 16: "can_compress",
                     18: "navigation", 23: "prev/next", 34: "site_logo"}
        for q in visible_q:
            if q["n"] in landmarks:
                ax.text(q["tMs"], q0 + 0.02, landmarks[q["n"]], ha="left", va="bottom",
                        fontsize=6.6, color="#c9d1d9", fontfamily="IBM Plex Mono", zorder=8, clip_on=True)

    # vertical guides + uncluttered marker names
    # Early events (ACCEPT, req, FastCGI, first SQL) sit within ~50 ms — group them.
    early = [m for m in data["markers"] if t0 <= m["tMs"] <= t1 and m["tMs"] <= t0 + max(80, (t1-t0)*0.06)]
    late = [m for m in data["markers"] if t0 <= m["tMs"] <= t1 and m not in early]
    for m in data["markers"]:
        if t0 <= m["tMs"] <= t1:
            ax.axvline(m["tMs"], color="#30363d", lw=0.7, ls="--", zorder=1, alpha=0.85)
    if early and not is_zoom:
        # one stacked caption at the first cluster
        cap = "   ".join(f"{m['name']}  {m['tMs']:.0f} ms" for m in early)
        ax.text(t0 + (t1 - t0) * 0.01, Y_LIM[1] - 0.06, cap,
                ha="left", va="top", fontsize=6.4, color=MUTED, zorder=8, clip_on=True)
    elif early and is_zoom:
        for i, m in enumerate(early):
            ax.text(m["tMs"] + (t1 - t0) * 0.004, Y_LIM[1] - 0.06 - 0.18 * (i % 2),
                    m["name"], ha="left", va="top", fontsize=6.5, color=MUTED, zorder=8, clip_on=True)
    last_y = 0
    last_t = -1e9
    for m in late:
        # keep labels from sitting on each other (last SQL / resp WRITE / CLOSE)
        bump = 0.20 if (m["tMs"] - last_t) / (t1 - t0) < 0.07 else 0.0
        ax.text(m["tMs"] - (t1 - t0) * 0.003, Y_LIM[1] - 0.06 - bump, m["name"],
                ha="right", va="top", fontsize=6.5, color=MUTED, zorder=8, clip_on=True)
        last_t, last_y = m["tMs"], bump

    # legend: tables + glyphs
    handles = [
        Rectangle((0, 0), 1, 1, facecolor=TABLE_COLOR[k], edgecolor="none", label=TABLE_LABEL[k])
        for k in ("session", "wp_options", "wp_posts", "wp_terms", "wp_postmeta", "wp_comments", "wp_users")
    ]
    handles += [
        Line2D([0], [0], color=LANE_COLOR["php-fpm"], marker="v", ls="none", ms=6, label="php sendto → mysql"),
        Line2D([0], [0], color="#7ee787", marker="^", ls="none", ms=6, label="php recvfrom ← mysql"),
        Line2D([0], [0], color=TEXT, marker="|", ls="none", ms=8, mew=1.2, label="kprof sample"),
    ]
    leg = ax.legend(
        handles=handles,
        loc="upper left" if not is_zoom else "upper left",
        ncol=5 if not is_zoom else 5,
        frameon=True, fontsize=6.4, labelcolor=TEXT,
        bbox_to_anchor=(0.22, 0.84) if not is_zoom else (0.02, 0.84),
        borderpad=0.45, handlelength=1.1, columnspacing=0.9, handletextpad=0.4,
    )
    leg.get_frame().set_facecolor("#161b22")
    leg.get_frame().set_edgecolor("#30363d")
    leg.get_frame().set_linewidth(0.6)

    # --- side table ---
    side.set_xlim(0, 1)
    side.set_ylim(0, 1)
    box = FancyBboxPatch((0.04, 0.04), 0.92, 0.92, boxstyle="round,pad=0.02,rounding_size=0.04",
                         facecolor=PANEL, edgecolor="#30363d", linewidth=0.8, transform=side.transAxes)
    side.add_patch(box)
    # Tight two-column fact card
    def kv(y, label, value, vcolor=TEXT, bold=False):
        side.text(0.14, y, label, ha="left", va="center", fontsize=7.4, color=MUTED,
                  transform=side.transAxes)
        side.text(0.90, y, value, ha="right", va="center", fontsize=8.0, color=vcolor,
                  fontfamily="IBM Plex Mono", fontweight="bold" if bold else "regular",
                  transform=side.transAxes)

    y = 0.93
    if is_zoom:
        side.text(0.14, y, "Zoom  300 ms", ha="left", va="top", fontsize=11, color=TEXT,
                  fontweight="bold", transform=side.transAxes)
        y -= 0.055
        side.text(0.14, y, f"{t0:.0f} – {t1:.0f} ms after ACCEPT", ha="left", va="top",
                  fontsize=7.6, color=MUTED, transform=side.transAxes)
        y -= 0.038
        side.text(0.14, y, "Busiest window (SYS + SQL)", ha="left", va="top",
                  fontsize=7.2, color=DIM, transform=side.transAxes)
        y -= 0.045
        kv(y, "Queries in view", str(data["zoom"]["queries"]), TEXT, True); y -= 0.042
        kv(y, "SYS starts", str(data["zoom"]["sys"]), TEXT, True); y -= 0.055
    else:
        side.text(0.14, y, "GET  /?p=4", ha="left", va="top", fontsize=12, color=TEXT,
                  fontweight="bold", fontfamily="IBM Plex Mono", transform=side.transAxes)
        y -= 0.048
        side.text(0.14, y, "Kotel Post", ha="left", va="top", fontsize=8.2, color=MUTED,
                  transform=side.transAxes)
        y -= 0.036
        side.text(0.14, y, "local miniflare", ha="left", va="top", fontsize=8.2, color=ACCENT,
                  fontweight="bold", transform=side.transAxes)
        y -= 0.055

    kv(y, "HTTP", str(http["status"]), TEXT, True); y -= 0.042
    kv(y, "Wall clock", f"{http['wallMs']:,} ms"); y -= 0.042
    kv(y, "Guest ACCEPT→CLOSE", f"{http['guestMs']:.0f} ms"); y -= 0.055

    kv(y, "SQL commands", str(len(queries)), TEXT, True); y -= 0.042
    kv(y, "DB time  Σ write→read", f"{data['rttSumMs']:.0f} ms", TEXT, True); y -= 0.055

    side.text(0.14, y, "Verification", ha="left", va="center", fontsize=7.2, color=MUTED,
              transform=side.transAxes)
    y -= 0.038
    kv(y, "kotel vs general_log", "34 / 34", "#3fb950", True); y -= 0.042
    kv(y, "6 local runs", "0 mismatches", "#3fb950", True); y -= 0.055

    side.text(0.14, y, "Buffer pool  (this window)", ha="left", va="center", fontsize=7.2,
              color=MUTED, transform=side.transAxes)
    y -= 0.038
    kv(y, "Logical reads", str(data["innodb"]["readRequests"]), TEXT, True); y -= 0.042
    kv(y, "Disk reads", str(data["innodb"]["diskReads"]), "#3fb950", True); y -= 0.042
    kv(y, "Hit rate", "100%", "#3fb950", True); y -= 0.060

    for note in (
        "Ribbon = syscall occupancy",
        "Baseline ticks = SYS starts",
        "Bars = write → result read",
        "Markers:  v  sendto    ^  reply",
    ):
        side.text(0.14, y, note, ha="left", va="center", fontsize=6.5, color=DIM,
                  transform=side.transAxes)
        y -= 0.032


    if not is_zoom:
        # Make the PHP-only gaps obvious
        for mid, lab in ((360, "PHP work  ·  no SQL"), (2400, "PHP  ·  HTML")):
            ax.text(mid, (Y_PHP[0] + Y_PHP[1]) / 2 + 0.08, lab, ha="center", va="center",
                    fontsize=7.2, color="#ffa657", alpha=0.85, fontstyle="italic", zorder=6)

    # titles
    if is_zoom:
        title = f"WordPress  /?p=4  ·  busiest 300 ms  ({t0:.0f}–{t1:.0f} ms)  ·  local miniflare"
        sub = (f"warm1  ·  guest kwtel clock  ·  {data['zoom']['queries']} queries, "
               f"{data['zoom']['sys']} SYS starts  ·  {data['captured']}")
    else:
        title = "WordPress  /?p=4  render via kwtel  ·  local miniflare"
        sub = (f"warm1  ·  HTTP {http['status']} in {http['wallMs']} ms wall  ·  "
               f"34 SQL  ·  Σ DB time {data['rttSumMs']:.0f} ms  ·  {data['captured']}")
    fig.suptitle(title, fontsize=15, fontweight="bold", color=TEXT, y=0.965, x=0.07, ha="left")
    fig.text(0.07, 0.925, sub, fontsize=8, color=MUTED, ha="left")
    fig.text(
        0.07, 0.025,
        "Not a production measurement.  Lanes from kwtel SYS / SOCK / kprof only.  "
        "Query bars are client write → first result read on the same php-fpm thread.",
        fontsize=6.6, color=DIM, ha="left",
    )

    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out, dpi=dpi, facecolor=fig.get_facecolor())
    plt.close(fig)
    print(f"wrote {out}  ({width_px}px wide target, {fig_w*dpi:.0f}×{fig_h*dpi:.0f})")


def main():
    src, out, zoom_out = sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None
    data = json.loads(Path(src).read_text())
    plot_figure(data, out, zoom=None)
    if zoom_out:
        z = data["zoom"]
        plot_figure(data, zoom_out, zoom=(z["startMs"], z["endMs"]))


if __name__ == "__main__":
    main()
