#!/usr/bin/env python3
# floor.py: per job, the best clean duration seen in full run 2 (hop logs, died hops removed) and speed runs S2-S4
# (job API: CPU estimate + 10 s per 180 s hop; /run/: the passing attempt), then LPT on N shards.
import json, heapq, math, glob, os, sys
SP='$S'
best={}
def put(k,v):
    if v and v>0: best[k]=min(best.get(k,1e9),v)
# full2 clean (hop logs of died hops removed)
hop={}
for f in glob.glob(f'{SP}/speed/data/hop-*.json'):
    h=json.load(open(f))
    if h.get('state')!='done': continue
    ok=[x for x in h['hopLog'] if x.get('end') in ('checkpoint','done')]
    hop[h['id']]=sum(x.get('wallMs',0) for x in ok)/1000+8*(len(ok)-1)+3
d=json.loads(open(f'{SP}/head/full2-final.json').read(),strict=False)
for j in d['jobs']:
    if j['state']=='pass':
        l=j['history'][-1]; put(j['name'], hop.get(l.get('jobId'), l['ms']/1000))
for r in sys.argv[1:]:
    d=json.loads(open(r).read(),strict=False)
    for j in d['jobs']:
        if j['state']!='pass': continue
        l=j['history'][-1]
        if j['mode']=='job' and l.get('cpuMs'): put(j['name'], l['cpuMs']/1000+10*max(1,math.ceil(l['cpuMs']/180000)))
        else: put(j['name'], l['ms']/1000)
names=[n for n in best if n!='test:png-mem'] if any('png-mem[' in n for n in best) else list(best)
v={n:best[n] for n in names}
def lpt(durs,n):
    h=[2.0]*n
    for x in sorted(durs,reverse=True): t=heapq.heappop(h); heapq.heappush(h,t+x+1.5)
    return max(h)
print(len(v),'jobs, best-observed busy %.0f s'%sum(v.values()))
for k,x in sorted(v.items(),key=lambda kv:-kv[1])[:10]: print('  %6.0f %s'%(x,k))
for n in (16,32,64,128): print('shards %3d: LPT %4.0f s, bound %4.0f s'%(n, lpt(list(v.values()),n), max(max(v.values()),sum(v.values())/n)))
