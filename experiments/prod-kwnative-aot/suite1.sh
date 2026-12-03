#!/bin/bash
# suite1.sh LABEL: kwlibc wasm-native jq/bsdtar/syscost vs the interpreted aarch64 tools, prod 64 MiB, n=3 (one /run each)
cd "$(dirname "$0")"; L=$1
ARM="sudo sh /data/wasm/install.sh >/dev/null"; P="export PATH=/data/wasm/lbin:\$PATH;"
TX="rm -rf /tmp/x && mkdir /tmp/x && tar xzf /data/b/tree.tgz -C /tmp/x && tar czf /tmp/t2.tgz -C /tmp/x tree && (cd /tmp/x && find tree -type f | sort | xargs /usr/bin/sha256sum | /usr/bin/sha256sum | cut -c1-16)"
JQ="jq . /data/b/payload-1mb.json | /usr/bin/sha256sum | cut -c1-16"
for r in 1 2 3; do
  ./pr.py run kwn64 s1-$L-sys-$r "$ARM" "/data/wasm/test/syscost 0" "/data/wasm/test/syscost 200000" "/data/wasm/test/hello one 'two words'; echo exit=\$?"
  ./pr.py run kwn64 s1-$L-native-$r "$ARM" "$P cd /tmp && $JQ" "$P cd /tmp && $JQ" "$P $TX" "$P $TX"
  ./pr.py run kwn64 s1-$L-interp-$r "true" "cd /tmp && /usr/bin/$JQ" "cd /tmp && /usr/bin/$JQ" "export PATH=/usr/bin:\$PATH; ${TX//tar /bsdtar }" "export PATH=/usr/bin:\$PATH; ${TX//tar /bsdtar }"
done
