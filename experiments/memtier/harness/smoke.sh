#!/bin/bash
# smoke.sh inst vm diskjson: tmpfs fill of 120 MiB in a 64 MiB guest, md5 twice
B=$S/memtier-devs
body=$(python3 -c "
import json,sys
cmd='sudo mount -o remount,size=300M /dev/shm; t0=\$(date +%s%N); sudo dd if=/dev/urandom of=/dev/shm/x bs=1M count=120 2>&1 | tail -1; md5sum /dev/shm/x; dd if=/dev/zero of=/dev/shm/z bs=1M count=40 2>/dev/null; md5sum /dev/shm/x; md5sum /dev/shm/z; t1=\$(date +%s%N); echo ms \$(( (t1-t0)/1000000 )); grep -E \"pswp|zswp\" /proc/vmstat | tr \"\\n\" \" \"; free -m | tail -1'
print(json.dumps({'memoryMiB':64,'timeoutSec':900,'outMax':20000,'disk':json.loads(sys.argv[1]),'cmds':[cmd]}))" "$3")
TMO=1000 $B/c.sh $1 POST /run/$2 "$body" > $B/out/$2.json
python3 -c "
import json;j=json.loads(open('$B/out/$2.json').read().strip().split('\n')[-1]);r=j['results'][0];print('done',j.get('done'),j.get('error'),'code',r.get('code'),'ms',r.get('ms'),'rows',j.get('rowsWritten'),'elapsed',j.get('elapsedMs'));print(r.get('out'));print(j.get('memtierStats'))"
