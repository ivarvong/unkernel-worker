#!/bin/bash
# setup-wasm.sh OUT [VM]: upload the output of tools/wasmexec/tools/build.sh (OUT) to /data/wasm on the VM
# (default hc1) of the hillclimb dev server (hillclimb/tokens.env). After it, each boot runs
# `sudo sh /data/wasm/install.sh` once and puts /data/wasm/bin first on PATH (bench-wasm.mjs does both).
set -euo pipefail
OUT=$1 VM=${2:-hc1}
cd "$(dirname "$0")/.."
set -a; . ./tokens.env; set +a
put() { curl -fsS -X PUT "$URL/run/$VM/file?path=$2" -H "authorization: Bearer $RUN_TOKEN" --data-binary @"$1" >/dev/null; echo "put $2"; }
run() { curl -fsS -X POST "$URL/run/$VM" -H "authorization: Bearer $RUN_TOKEN" -H 'content-type: application/json' -d "{\"cmds\":[\"$1\"]}" | tail -c 300; echo; }
run "sudo mkdir -p /data/wasm/bin /data/wasm/lib/tcc && sudo chown -R user:user /data/wasm"
put "$OUT/kwrun" /data/wasm/kwrun
put "$OUT/kwrun-proxy" /data/wasm/kwrun-proxy
for t in jq sed gawk tar tcc; do put "$OUT/bin/$t" "/data/wasm/bin/$t"; done
put "$OUT/install.sh" /data/wasm/install.sh
put "$OUT/lib/tcc/libtcc1.a" /data/wasm/lib/tcc/libtcc1.a
tar czf /tmp/hc-tcc-inc.tgz -C "$OUT/lib/tcc" include && put /tmp/hc-tcc-inc.tgz /data/wasm/tcc-inc.tgz
run "cd /data/wasm/lib/tcc && /bin/tar xzf /data/wasm/tcc-inc.tgz && rm /data/wasm/tcc-inc.tgz && ln -sf gawk /data/wasm/bin/awk && chmod 755 /data/wasm/kwrun /data/wasm/kwrun-proxy /data/wasm/bin/* && ls -l /data/wasm/bin"
