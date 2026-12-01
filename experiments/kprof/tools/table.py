# table.py <base-label> <label>...: overhead table from kprof-runs/<label>.json (rps, mean latency, MIPS, samples, drops)
import json, sys, os
R = '$S/kprof-runs/'
base = json.load(open(R + sys.argv[1] + '.json'))
b_rps = base['measured']['rps']
print('| run | period | req/s | vs off | mean ms | p95 ms | guest MIPS | samples | dropped | errors |')
print('|---|---|---|---|---|---|---|---|---|---|')
for l in sys.argv[1:]:
    if not os.path.exists(R + l + '.json'): continue
    d = json.load(open(R + l + '.json')); m = d.get('measured') or {}; h = d.get('host') or {}; t = h.get('telemetry') or {}
    rps = m.get('rps')
    print(f"| {l} | {t.get('period', 'off')} | {rps} | {((rps / b_rps - 1) * 100):+.1f}% | {m.get('latencyMs', {}).get('mean')} | {m.get('latencyMs', {}).get('p95')} | {h.get('mips')} | {t.get('samples', '-')} | {t.get('dropped', '-')} | {m.get('errors')} |")
