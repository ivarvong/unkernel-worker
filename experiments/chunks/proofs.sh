#!/bin/bash
# proofs.sh <instance> <layout>: local correctness and crash/reset proofs for one layout (evidence in proofs/<layout>-*.json)
# 1 regress-sync (sec): write + sync on a fresh VM gives synced:true, >= 1 save, reads back "base"
# 2 reset (speed): adversarial writes on a lazy shard, then prepare (reset): logical digest == the golden's
# 3 kill-mid-hop (reliab): a job writing checksummed files, workerd killed -9 mid-hop after a checkpoint, restarted:
#   the job resumes from the checkpoint (rollback) and every file verifies
S=$S
B=$S/chunks-devs; C=$B/c.sh; i=$1; L=$2; O=$S/chunks-sweep/proofs; mkdir -p $O; R=$(date +%s | tail -c 6)
G=mpl-8befb5c-v3s; GOLD=775f92e9abe19d942a2457457bd0d5dd0c27e650f59dee2160da4f54853a6711
# 1
V=chunks-local-sync-$L-$R
$C $i POST /run/$V "{\"cmds\":[\"echo base | sudo tee /data/base.txt >/dev/null; sync; cat /data/base.txt\"],\"timeoutSec\":300,\"disk\":{\"layout\":\"$L\"}}" > $O/$L-sync.json
python3 - $O/$L-sync.json <<'PY'
import json,sys;j=json.loads(open(sys.argv[1]).read().strip().split("\n")[-1]);d=j.get("disk",{})
ok=j.get("synced") is True and d.get("saves",0)>=1 and j["results"][0].get("out")=="base" and d.get("layout")==sys.argv[1].split("/")[-1].split("-sync")[0]
print("sync", "PASS" if ok else "FAIL", {"synced":j.get("synced"),"saves":d.get("saves"),"out":j["results"][0].get("out"),"layout":d.get("layout"),"rows":j.get("rowsWritten")})
PY
# 2
V=chunks-local-reset-$L-$R
$C $i POST /ci/vm/$V/prepare "{\"golden\":\"$G\",\"disk\":{\"layout\":\"$L\"}}" > $O/$L-reset-prep1.json
$C $i GET /ci/vm/$V/digest > $O/$L-reset-d0.json
ADV="echo $(base64 < $S/chunks-sweep/adv.sh | tr -d '\n') | base64 -d > /tmp/adv.sh && sh /tmp/adv.sh"
$C $i POST /run/$V "$(python3 -c 'import json,sys;print(json.dumps({"cmds":[sys.argv[1]],"memoryMiB":96,"timeoutSec":900,"disk":{"layout":sys.argv[2]}}))' "$ADV" $L)" > $O/$L-reset-adv.json
$C $i GET /ci/vm/$V/digest > $O/$L-reset-d1.json
$C $i POST /ci/vm/$V/prepare "{\"golden\":\"$G\",\"disk\":{\"layout\":\"$L\"}}" > $O/$L-reset-prep2.json
$C $i GET /ci/vm/$V/digest > $O/$L-reset-d2.json
python3 - $O $L $GOLD <<'PY'
import json,sys;O,L,G=sys.argv[1:]
r=lambda n: json.loads(open(f"{O}/{L}-{n}.json").read().strip().split("\n")[-1])
a=r("reset-adv");d0,d1,d2=r("reset-d0"),r("reset-d1"),r("reset-d2");p=r("reset-prep2")
ok=d0["sha256"]==G and d1["sha256"]!=G and d2["sha256"]==G
print("reset", "PASS" if ok else "FAIL", {"fresh==golden":d0["sha256"]==G,"after_adv!=golden":d1["sha256"]!=G,"after_reset==golden":d2["sha256"]==G,"adv_rows":a.get("rowsWritten"),"adv_out":(a.get("results") or [{}])[0].get("out","")[-200:],"dirty_rows":p.get("dirtyRows"),"reset_rows":p.get("rowsWritten"),"own_rows_after":d2.get("chunkRows",0)+d2.get("segRows",0)})
PY
