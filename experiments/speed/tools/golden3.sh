#!/bin/bash
# golden3.sh <name>: build golden <name> on the speed worker = mpl-8befb5c-v2 + every .ts module of the checkout
# in /data/w/cc (warm2.mjs: compiled, never run) + the 512M swapfile the CI setup makes. Raw replies in runs/g3-*.json.
cd $S/speed
set -a; . deploy/vm/.env; set +a
U=https://unkernel-speed.<account>.workers.dev; VM=speed-golden; NAME=$1
B64=$(base64 < guest/warm2.mjs | tr -d '\n')
run() { # run <tag> <cmd>
  body=$(node -e 'console.log(JSON.stringify({ memoryMiB: 96, timeoutSec: 400, cmds: [process.argv[1]] }))' "$2")
  curl -sS -m 600 -X POST "$U/run/$VM" -H "authorization: Bearer $RUN_TOKEN" -H "content-type: application/json" --data "$body" | tr -d '\n' > runs/g3-$1.json
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const x=r.results?.[0]??{};console.log(process.argv[2], JSON.stringify({failed:r.failed,error:r.error?.slice(0,200),synced:r.synced,state:x.state,code:x.code,ms:x.ms,insns:x.insns,mips:x.mips,rows:r.rowsWritten,out:String(x.out??"").slice(-400)}))' runs/g3-$1.json $1
}
curl -sS -m 600 -X POST "$U/ci/vm/$VM/prepare" -H "authorization: Bearer $RUN_TOKEN" -H "content-type: application/json" --data '{"golden":"mpl-8befb5c-v2"}' | tee runs/g3-prepare.json; echo
run w0 "echo $B64 | base64 -d > /data/w/warm2.mjs && sudo sh -c 'test -f /data/swapfile || { fallocate -l 512M /data/swapfile && chmod 600 /data/swapfile && mkswap /data/swapfile >/dev/null; }; swapon /data/swapfile' && cd /data/w/mpl && export NODE_COMPILE_CACHE=/data/w/cc && node /data/w/warm2.mjs /data/w/mpl 0 4 && node /data/w/warm2.mjs /data/w/mpl 1 4 && sync && ls /data/w/cc/*/ | wc -l"
run w1 "sudo sh -c 'test -f /data/swapfile || { fallocate -l 512M /data/swapfile && chmod 600 /data/swapfile && mkswap /data/swapfile >/dev/null; }; swapon /data/swapfile' && cd /data/w/mpl && export NODE_COMPILE_CACHE=/data/w/cc && node /data/w/warm2.mjs /data/w/mpl 2 4 && node /data/w/warm2.mjs /data/w/mpl 3 4 && sync && ls /data/w/cc/*/ | wc -l && du -sh /data/w/cc && ls -la /data/swapfile"
run check "cp -r /data/w/cc /tmp/cc && cd /data/w/mpl && NODE_COMPILE_CACHE=/tmp/cc NODE_DEBUG_NATIVE=COMPILE_CACHE node test/title.test.ts 2>&1 | grep -c 'success' ; ls /tmp/cc/*/ | wc -l; cd /data/w/mpl && git status --short | head -5; echo GIT_CLEAN_CHECK"
curl -sS -m 600 -X POST "$U/ci/golden/$NAME" -H "authorization: Bearer $RUN_TOKEN" -H "content-type: application/json" --data "{\"vm\":\"$VM\"}" | tee runs/g3-export.json; echo
