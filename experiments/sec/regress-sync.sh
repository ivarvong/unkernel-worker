#!/bin/bash
# regress-sync.sh <cf-worker dir> [port]: on a fresh local `cf dev`, POST /run/ of a /data write + sync
# on a fresh VM and require synced:true and at least one disk save. Exit 0 = pass.
# (Guards the sec.diff bug where FLUSH got EINVAL and data-disk saves silently never happened.)
set -u
D=$1; PORT=${2:-8813}; LOG=$(mktemp -t regress-sync); VARS_MADE=0
[ -f "$D/.dev.vars" ] || { printf 'VM_TOKEN=%s\nRUN_TOKEN=%s\n' "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" > "$D/.dev.vars"; chmod 600 "$D/.dev.vars"; VARS_MADE=1; }
TOK=$(grep RUN_TOKEN "$D/.dev.vars" | cut -d= -f2)
cleanup() { pkill -f "cf dev --port $PORT"; for p in $(pgrep -f "workerd serve"); do lsof -a -p $p -d cwd -Fn 2>/dev/null | grep -qx "n$D" && kill $p; done; [ $VARS_MADE = 1 ] && rm -f "$D/.dev.vars"; rm -f "$LOG"; }
trap cleanup EXIT
(cd "$D" && nohup npx cf dev --port $PORT > "$LOG" 2>&1 &)
for i in $(seq 1 90); do grep -q "Ready on" "$LOG" && break; sleep 1; done
VM=regress-sync-$(date +%s)-$RANDOM
R=$(curl -s -m 600 -X POST -H "authorization: Bearer $TOK" -H 'content-type: application/json' \
  --data '{"cmds":["echo base | sudo tee /data/base.txt >/dev/null; sync; cat /data/base.txt"],"timeoutSec":300}' http://127.0.0.1:$PORT/run/$VM | tr -d '\n')
echo "$R" | node -e '
let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => {
	const j = JSON.parse(s || "{}"), st = j.disk?.store ?? {}, saves = j.disk?.saves ?? st.saves ?? st.commits ?? 0;
	const out = j.results?.[0]?.out;
	console.log(JSON.stringify({ synced: j.synced, saves, done: j.done, out, failed: j.failed, error: j.error?.slice(0, 200), disk: j.disk }));
	process.exit(j.synced === true && saves >= 1 && out === "base" ? 0 : 1);
});'
