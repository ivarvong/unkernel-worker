# SPDX-License-Identifier: MIT
# table.py <dir>...: one markdown row per wp-bench result JSON (wp-run.sh output) in the directories.
import glob, json, os, sys

print("| point | ok | req/s | p50 ms | p95 ms | p99 ms | errors | wall ms/req | php | mariadb | nginx | client | iowait | idle | swap-in pages/req | swap-out pages/req | zswpout/req | zswpwb/req | min avail MiB | peak swap MiB | SQLite rows/100 req (whole run) | DB writes/100 req (Com_ / Handler_) | DB MiB | warm-up s |")
print("|" + "---|" * 24)
for d in sys.argv[1:]:
    for f in sorted(glob.glob(os.path.join(d, "*.json"))):
        if f.endswith((".reply.json", ".import.json")):
            continue
        try:
            r = json.load(open(f))
        except ValueError:
            print(f"| {os.path.basename(f)[:-5]} | no: empty or partial reply (run lost or still running) |" + " |" * 23)
            continue
        h = r.get("host", {})
        lab = r.get("label") or os.path.basename(f)[:-5]
        if "measured" not in r:
            con = h.get("console", "") or ""
            why = "OOM kill" if "Out of memory" in con else (r.get("error") or h.get("error") or "?")
            print(f"| {lab} | no: {why} |" + " |" * 23)
            continue
        m, p, s, mem, db = r["measured"], r["perRequestMs"], r["swap"], r["memory"], r["db"]
        n = m["requests"]
        rows = round(100 * h["rowsWritten"] / n) if h.get("rowsWritten") is not None else ""
        print(f"| {lab} | yes | {m['rps']} | {m['latencyMs']['p50']} | {m['latencyMs']['p95']} | {m['latencyMs']['p99']} | {m['errors']} | {p['wall']} | {p['php']} | {p['mariadb']} | {p['nginx']} | {p['client']} | {p['iowait']} | {p['idle']} | {round(s['pswpin']/n,1)} | {round(s['pswpout']/n,1)} | {round((s.get('zswpout') or 0)/n,1)} | {round((s.get('zswpwb') or 0)/n,1)} | {mem['minAvailableMiB']} | {s.get('peakSwapUsedMiB')} | {rows} | {db.get('writeStatementsPer100')} / {db.get('handlerRowWritesPer100')} | {db['size']['mb'] if db.get('size') else ''} | {r['warmup']['seconds']} |")
