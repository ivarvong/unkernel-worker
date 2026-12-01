#!/bin/bash
# migjob.sh: on d9 running the baseline code, start a job, kill workerd -9 mid-hop after its 2nd checkpoint,
# switch d9 to the new code (chunks-run), restart: the new code must roll back the legacy journal (blk_undo) and resume.
S=$S
B=$S/chunks-devs; O=$S/chunks-sweep/proofs
CMD='sudo install -d -o user /data/mj && cd /data/mj && for i in $(seq 1 160); do head -c 1048576 /dev/urandom > f$i; sha256sum f$i >> sums; sync; done; n=$(sha256sum -c sums 2>/dev/null | grep -c ": OK"); echo "verified $n/160"; [ $n = 160 ]'
J=$($B/c.sh 9 POST /job/chunks-local-mig-job2 "$(python3 -c 'import json,sys;print(json.dumps({"cmds":[sys.argv[1]],"memoryMiB":64,"budgetMs":8000,"timeoutSec":7200,"maxHops":300}))' "$CMD")")
ID=$(echo "$J" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])'); echo "job $ID"
for t in $(seq 1 300); do
  read cp state phase <<< "$($B/c.sh 9 GET /job/chunks-local-mig-job2/$ID | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("checkpoints",0), d.get("state"), (d.get("hop") or {}).get("phase"))')"
  [ "$state" != running ] && { echo "ended early: $state"; exit 1; }
  [ "$cp" -ge 2 ] && [ "$phase" = running ] && break; sleep 2
done
echo "kill at checkpoints=$cp phase=$phase"
for p in $(pgrep -f "workerd serve"); do lsof -a -p $p -d cwd -Fn 2>/dev/null | grep -q "chunks-devs/d9\$" && { kill -9 $p; echo "killed $p"; }; done
pkill -f "cf dev --port 9179"
sed -i '' "s#chunks-legacy/cf-worker#chunks-run/cf-worker#" $B/d9/cloudflare.config.ts
(cd $B/d9 && nohup npx cf dev --port 9179 --inspector-port 9309 > $B/dev-9.log 2>&1 &)
for t in $(seq 1 90); do grep -qE "Ready on|Error:" $B/dev-9.log && break; sleep 2; done; grep -E "Ready on|Error:" $B/dev-9.log
for t in $(seq 1 600); do st=$($B/c.sh 9 GET /job/chunks-local-mig-job2/$ID); s=$(echo "$st" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("state"))'); [ "$s" != running ] && break; sleep 5; done
echo "$st" > $O/mig-job.json
echo "$st" | python3 -c 'import json,sys;d=json.load(sys.stdin);h=d.get("hopLog",[]);print("migjob", d.get("state"), d.get("rc"), d.get("hops"), d.get("checkpoints"), [x.get("rolledBackBlocks") for x in h], d.get("outTail","")[-60:])'
