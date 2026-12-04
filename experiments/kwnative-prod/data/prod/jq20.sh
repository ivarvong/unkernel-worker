#!/bin/bash
# bis-jq20 TAG: 20 wasm-native runs in one boot: 10 x jq . 1MB.json, 5 x (bsdtar xzf + bsdtar czf) with verify
cd "$(dirname "$0")"
P='export PATH=/data/wasm/lbin:$PATH;'
JQ="$P cd /tmp && jq . /data/b/payload-1mb.json | /usr/bin/sha256sum | cut -c1-16"
TX="$P rm -rf /tmp/x && mkdir /tmp/x && tar xzf /data/b/tree.tgz -C /tmp/x && tar czf /tmp/t2.tgz -C /tmp/x tree && (cd /tmp/x && find tree -type f | sort | xargs /usr/bin/sha256sum | /usr/bin/sha256sum | cut -c1-16) && /usr/bin/wc -c < /tmp/t2.tgz && command gzip -dc /tmp/t2.tgz | /usr/bin/sha256sum | cut -c1-16"
./client.py run kwn64 "$1" "sudo sh /data/wasm/install.sh >/dev/null" "$JQ" "$TX" "$JQ" "$JQ" "$TX" "$JQ" "$JQ" "$TX" "$JQ" "$JQ" "$TX" "$JQ" "$JQ" "$TX" "$JQ" "sync; echo ok"
