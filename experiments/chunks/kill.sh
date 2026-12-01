#!/bin/bash
# kill.sh <instance> <layout>: kill-mid-hop proof. A job-API job (15 s hop budget, so it checkpoints often) writes 48
# files of 1 MiB with their sha256s and, between them, swaps (a 160 MiB node buffer at 64 MiB guest RAM). After the
# job's 2nd checkpoint, workerd is killed -9 mid-hop and the instance restarted; the job must resume from the last
# checkpoint (its disk rolled back) and end rc 0 with every file verified.
S=$S
B=$S/chunks-devs; C=$B/c.sh; i=$1; L=$2; O=$S/chunks-sweep/proofs; mkdir -p $O; R=$(date +%s | tail -c 6)
V=chunks-local-kill-$L-$R
CMD='sudo sh -c "fallocate -l 256M /data/ksw && chmod 600 /data/ksw && mkswap /data/ksw >/dev/null && swapon /data/ksw"; sudo install -d -o user /data/kt && cd /data/kt && for i in $(seq 1 48); do head -c 1048576 /dev/urandom > f$i; sha256sum f$i >> sums; sync; [ $((i % 12)) = 0 ] && node -e "const a=[];for(let i=0;i<160;i++)a.push(require(\"crypto\").randomFillSync(Buffer.alloc(1<<20)));let s=0;for(const b of a)s+=b[7];console.log(\"swapped\",s)"; done; n=$(sha256sum -c sums 2>/dev/null | grep -c ": OK"); echo "verified $n/48"; [ $n = 48 ]'
# On the golden (node is on it: no network in the job)
$C $i POST /ci/vm/$V/prepare "{\"golden\":\"mpl-8befb5c-v3s\",\"disk\":{\"layout\":\"$L\"}}" > /dev/null
J=$($C $i POST /job/$V "$(python3 -c 'import json,sys;print(json.dumps({"cmds":[sys.argv[1]],"memoryMiB":64,"budgetMs":15000,"timeoutSec":7200,"maxHops":200,"disk":{"layout":sys.argv[2],"memoryMiB":64}}))' "$CMD" $L)")
ID=$(echo "$J" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
echo "job $ID on $V"
killed=0
for t in $(seq 1 400); do
  sleep 5
  st=$($C $i GET /job/$V/$ID)
  cp=$(echo "$st" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("checkpoints",0), d.get("state"), (d.get("hop") or {}).get("phase"))' 2>/dev/null)
  set -- $cp
  if [ "$killed" = 0 ] && [ "${1:-0}" -ge 2 ] && [ "$3" = running ]; then
    P=""; for p in $(pgrep -f "workerd serve"); do lsof -a -p $p -d cwd -Fn 2>/dev/null | grep -q "chunks-devs/d$i\$" && P=$p; done
    echo "killing workerd $P of d$i at checkpoints=$1 (hop running)"; kill -9 $P; killed=1
    $B/start.sh $i; sleep 3; $C $i GET /job/$V/$ID > /dev/null
  fi
  [ "$2" != running ] && [ -n "$2" ] && break
done
echo "$st" > $O/$L-kill.json
python3 - $O/$L-kill.json $killed <<'PY'
import json,sys;d=json.load(open(sys.argv[1]));h=d.get("hopLog",[])
rb=[x.get("rolledBackBlocks") for x in h if x.get("rolledBackBlocks")]
ok=d.get("state")=="done" and d.get("rc")==0 and "verified 48/48" in d.get("outTail","") and sys.argv[2]=="1" and len(rb)>0
print("kill", "PASS" if ok else "FAIL", {"state":d.get("state"),"rc":d.get("rc"),"hops":d.get("hops"),"checkpoints":d.get("checkpoints"),"rolledBack":rb,"tail":d.get("outTail","")[-80:],"rows":d.get("rowsWritten")})
PY
