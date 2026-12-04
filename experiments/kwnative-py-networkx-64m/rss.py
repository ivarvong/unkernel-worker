import resource, subprocess, sys, json
# rss.py SHARDIDX|import : run in container, print child maxrss KiB
s = json.load(open('/w/shards32.json'))
a = sys.argv[1]
if a == 'import':
    cmd = ['python3','-B','-c','import networkx, pytest']
else:
    cmd = ['python3','-B','-m','pytest','-q','-p','no:cacheprovider','--rootdir=.','--doctest-modules'] + s[int(a)]
r = subprocess.run(cmd, capture_output=True, text=True, cwd='/r/spnx/networkx', env={'PYTHONPATH':'/r/spnx', 'PYTHONMALLOC': sys.argv[2] if len(sys.argv)>2 else 'pymalloc'})
print(a, sys.argv[2:] , 'maxrss_KiB', resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss, r.stdout.strip().splitlines()[-1:] , r.stderr[-300:])
