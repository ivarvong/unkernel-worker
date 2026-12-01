#!/usr/bin/env python3
"""Summarize scripts/fastapi-ab.sh JSON lines: per case and arm, each repeat's req/s and p50/p99, and the medians."""
import json, statistics, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
print("| case | c | bridge | req/s (3 runs) | median req/s | p50 ms (3 runs) | median p50 | median p99 | errors |")
print("|---|---:|---|---|---:|---|---:|---:|---:|")
for case, c in (("health", 1), ("post", 1), ("post", 8)):
    for pool in (0, 1):
        b = [r["bench"] for r in rows if r["pool"] == pool and r["bench"]["case"] == case and r["bench"]["c"] == c]
        if not b: continue
        name = "GET /health" if case == "health" else "POST /items"
        print(f"| {name} | {c} | {'keep-alive' if pool else 'CONNECT per request'} | {' / '.join(str(x['rps']) for x in b)} | {statistics.median(x['rps'] for x in b)} | {' / '.join(str(x['p50Ms']) for x in b)} | {statistics.median(x['p50Ms'] for x in b)} | {statistics.median(x['p99Ms'] for x in b)} | {sum(x['errors'] for x in b)} |")
