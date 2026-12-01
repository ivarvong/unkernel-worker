#!/usr/bin/env python3
# mkjobs2.py <out.json> --pool P --shards N [--golden G] [--split] [--node-options '...'] [--cc-count]
# The CI run request for mpl's full `npm test` at 8befb5c, from the full-run-2 spec (head/full2.json, 123/123),
# with the speed agent's changes:
#  --split: test:png-mem as 3 jobs by node --test name pattern (the same file and code; the third skips exactly
#           the first two's tests (--test-skip-pattern), so a new test lands there), each failing unless it ran >= 1 test and 0 failed.
#  --cc-count: print the compile cache's entry count after the job (more than the golden's: the job missed it).
#  --node-options: NODE_OPTIONS for every job (issue14 keeps its own heap flag on top).
import json, sys, argparse
SP = '$S'
ap = argparse.ArgumentParser(); ap.add_argument('out'); ap.add_argument('--pool', required=True); ap.add_argument('--shards', type=int, default=32)
ap.add_argument('--golden', default='mpl-8befb5c-v2'); ap.add_argument('--split', action='store_true'); ap.add_argument('--cc-count', action='store_true')
ap.add_argument('--node-options', default=''); ap.add_argument('--prefix', default='speed'); ap.add_argument('--only', default='')
a = ap.parse_args()
base = json.load(open(f'{SP}/head/full2.json'))
jobs = []
GUARD = "> /tmp/t.out 2>&1; rc=$?; cat /tmp/t.out; [ $rc -eq 0 ] && grep -Eq '^[^ ]* pass [1-9]' /tmp/t.out && grep -Eq '^[^ ]* fail 0$' /tmp/t.out"
for j in base['jobs']:
    if a.split and j['name'] == 'test:png-mem':
        pats = [('clean-isolate', "--test-name-pattern='^clean-isolate'"), ('noise-max', "--test-name-pattern='^noise at max'"), ('rest', "--test-skip-pattern='^(clean-isolate|noise at max)'")]
        for tag, pat in pats:
            jobs.append({**j, 'name': f'test:png-mem[{tag}]', 'cmd': f"node --expose-gc --test --test-reporter=spec {pat} test/png-mem.test.ts {GUARD}",
                         **({'mode': 'job'} if tag == 'clean-isolate' else {'mode': 'run'} if tag == 'rest' else {})})
        continue
    jobs.append(dict(j))
if a.only: jobs = [j for j in jobs if any(o in j['name'] for o in a.only.split(','))]
setup = base['setup']
if a.node_options:
    setup = setup + f"; export NODE_OPTIONS='{a.node_options}'"
    for j in jobs:
        if 'NODE_OPTIONS=' in j['cmd']: j['cmd'] = j['cmd'].replace('NODE_OPTIONS=', f"NODE_OPTIONS='{a.node_options}' NODE_OPTIONS_EXTRA=").replace("NODE_OPTIONS_EXTRA=--max-old-space-size=1100", "") .replace(f"NODE_OPTIONS='{a.node_options}' ", f"NODE_OPTIONS='{a.node_options} --max-old-space-size=1100' ")
if a.cc_count:
    for j in jobs: j['cmd'] = f"( {j['cmd']} ); rc=$?; echo \"[cc] $(ls /tmp/cc/*/ 2>/dev/null | wc -l) entries\"; exit $rc"
req = {**{k: v for k, v in base.items() if k != 'jobs'}, 'golden': a.golden, 'shards': a.shards, 'pool': a.pool, 'vmPrefix': a.prefix, 'setup': setup, 'jobs': jobs}
json.dump(req, open(a.out, 'w'), indent=1)
print(len(jobs), 'jobs,', sum(1 for j in jobs if j.get('mode') == 'job'), 'via job API; shards', a.shards, 'pool', a.pool, 'golden', a.golden)
