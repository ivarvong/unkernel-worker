# SPDX-License-Identifier: MIT
# perf-table.py <dir>: one row per exp.sh result (<label>.json).
import glob, json, os, sys

print("| point | ok | req/s | p50 ms | p99 ms | errors | M insn/req (measured) | PHP ms/req | MariaDB ms/req | DB queries/req | page cache (n, p50 ms) | JIT | warm-up s | MIPS |")
print("|" + "---|" * 14)
order = ["base", "jit-tracing", "jit-function", "pagecache", "apcu", "all"]
files = sorted(glob.glob(os.path.join(sys.argv[1], "*.json")), key=lambda f: (order.index(os.path.basename(f)[:-5]) if os.path.basename(f)[:-5] in order else 99, f))
for f in files:
    if f.endswith((".reply.json", ".import.json")):
        continue
    try:
        r = json.load(open(f))
    except ValueError:
        continue
    b = r.get("bench")
    if not b or "measured" not in b:
        print(f"| {r.get('label')} | no: {r.get('error') or 'no bench JSON'} |" + " |" * 12)
        continue
    m, p, db = b["measured"], b["perRequestMs"], b["db"]
    pc = ", ".join(f"{k} {v['n']} @{v['p50']}" for k, v in (m.get("pageCache") or {}).items()) or "-"
    jit = (r.get("status") or {}).get("jit") or {}
    j = f"{jit.get('kind')}/{jit.get('opt_level')} used {round((jit.get('buffer_size', 0) - jit.get('buffer_free', 0)) / 1048576, 1)} MiB" if jit.get("enabled") else "off"
    print(f"| {r['label']} | yes | {m['rps']} | {m['latencyMs']['p50']} | {m['latencyMs']['p99']} | {m['errors']} | {r.get('measuredMinsnPerReq')} | {p['php']} | {p['mariadb']} | {db.get('queriesPerReq')} | {pc} | {j} | {round((r.get('warmMs') or 0) / 1000, 1)} | {r.get('mips')} |")
