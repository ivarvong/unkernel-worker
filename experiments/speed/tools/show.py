import json, sys
d = json.loads(sys.stdin.read(), strict=False)
print({k: d.get(k) for k in ['id', 'state', 'counts', 'wallMs', 'busyMs', 'seedMs', 'rowsWritten', 'cost', 'pool']})
for s in d['shards']: print('  shard', {k: s[k] for k in ['idx', 'vm', 'state', 'seed_ms', 'jobs_run', 'busy_ms', 'rows', 'resets', 'reset_ms', 'reused', 'error']})
for j in d['jobs']: print('  job', j['name'], j['state'], j['mode'], j['wall_ms'], 'rows', j.get('rows'), 'exp', j.get('expect_ms'), (j.get('note') or '')[:60], '|', (j.get('tail') or '')[-80:].replace('\n', ' '))
