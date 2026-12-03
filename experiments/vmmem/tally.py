# tally.py: model requests/tokens this session = per vm, the largest ledger seen in any exec end event (ledger is per vm, cumulative).
import re,glob,collections
mx=collections.defaultdict(lambda:(0,0,0))
for f in glob.glob('raw/*-*.ndjson'):
    vm=f.split('/')[1].split('-',1)[1][:-7]
    if not re.match(r'(t0|t1|s[1-9]|src(pi112|pi128|pk112|pn96|pz128))',vm): continue
    for m in re.finditer(r'"llm":\{"requests":(\d+),"input":(\d+),"output":(\d+)',open(f).read()):
        v=tuple(map(int,m.groups()))
        if v[0]>mx[vm][0] or (v[0]==mx[vm][0] and v[1]>mx[vm][1]): mx[vm]=v
print("vms",len(mx),"requests",sum(v[0] for v in mx.values()),"in",sum(v[1] for v in mx.values()),"out",sum(v[2] for v in mx.values()))
